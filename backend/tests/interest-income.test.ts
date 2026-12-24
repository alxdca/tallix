import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { withTenantContext } from '../src/db/context.js';
import type { DbClient } from '../src/db/index.js';
import * as schema from '../src/db/schema.js';
import { getAccountsForYear } from '../src/services/accounts.js';
import { getAssets } from '../src/services/assets.js';
import { createYear, getBudgetDataForYear, getBudgetSummary } from '../src/services/budget.js';
import {
  bulkCreateTransactions,
  createTransaction,
  deleteTransaction,
  getTransactionsForYear,
  updateTransaction,
} from '../src/services/transactions.js';
import { createTransfer } from '../src/services/transfers.js';

const adminClient = postgres(process.env.DATABASE_URL!.replace(/tallix_app:tallix_app_secret/, 'tallix:tallix_secret'));
const adminDb = drizzle(adminClient, { schema });
const email = 'interest-income@test.com';

async function cleanup() {
  await adminDb.execute(sql`DELETE FROM budgets WHERE user_id IN (SELECT id FROM users WHERE email = ${email})`);
  await adminDb.execute(sql`DELETE FROM users WHERE email = ${email}`);
}

async function setup(budgetYear = 2025) {
  const [user] = await adminDb.insert(schema.users).values({ email, passwordHash: 'test' }).returning();
  const [budget] = await adminDb.insert(schema.budgets).values({ userId: user.id, startYear: budgetYear }).returning();
  const [checking, savings] = await adminDb
    .insert(schema.paymentMethods)
    .values([
      { userId: user.id, name: 'Checking' },
      { userId: user.id, name: 'Savings', isSavingsAccount: true },
    ])
    .returning();
  const run = <T>(fn: (tx: DbClient) => Promise<T>) => withTenantContext(user.id, budget.id, fn);
  const year = await run((tx) => createYear(tx, budgetYear, 0, budget.id, user.id));
  const data = await run((tx) => getBudgetDataForYear(tx, year.year, budget.id, user.id));
  const items = data.groups.filter((g) => g.type === 'income').flatMap((g) => g.items);
  expect(items).toMatchObject([{ name: 'Interest income', slug: 'system-interest-income' }]);
  const credit = { itemId: items[0].id, date: `${budgetYear}-12-31`, paymentMethodId: savings.id, amount: 125.5 };
  const add = (data = credit) => run((tx) => createTransaction(tx, user.id, budget.id, { ...data, yearId: year.id }));
  const list = () => run((tx) => getTransactionsForYear(tx, year.year, budget.id));
  const summary = () => run((tx) => getBudgetSummary(tx, year.year, budget.id, user.id));
  const accounts = () => run((tx) => getAccountsForYear(tx, year.year, budget.id, user.id));
  return { user, budget, checking, savings, year, run, credit, add, list, summary, accounts };
}

beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await adminClient.end();
});

describe('interest income', () => {
  it('backfills existing years once, reusing income groups and preserving existing entries', async () => {
    const migration = readFileSync(new URL('../drizzle/0037_add_interest_income.sql', import.meta.url), 'utf8');
    await adminClient.begin(async (tx) => {
      // Shadow only the migration tables so the backfill never touches other test budgets.
      for (const table of ['budget_years', 'budget_groups', 'budget_items', 'monthly_values']) {
        await tx`CREATE TEMP TABLE ${tx(table)} (LIKE ${tx(table)} INCLUDING DEFAULTS) ON COMMIT DROP`;
      }
      await tx`INSERT INTO budget_years (id, budget_id, year) VALUES (1, 10, 2025), (2, 10, 2026), (3, 20, 2026)`;
      await tx`INSERT INTO budget_groups (id, budget_id, name, slug, type) VALUES (-1, 10, 'Pay', 'pay', 'income')`;
      await tx`INSERT INTO budget_items (year_id, group_id, name, slug) VALUES (1, -1, 'Yield', 'system-interest-income')`;
      await tx.unsafe(migration);
      await tx.unsafe(migration);
      const items = await tx`SELECT year_id, group_id, name FROM budget_items ORDER BY year_id`;
      expect(items).toMatchObject([
        { year_id: 1, group_id: -1, name: 'Yield' },
        { year_id: 2, group_id: -1, name: 'Interest income' },
        { year_id: 3, name: 'Interest income' },
      ]);
      expect(await tx`SELECT * FROM monthly_values`).toHaveLength(24);
    });
  });

  it('records a regular transaction and recalculates spendable funds when edited or deleted', async () => {
    const { user, budget, checking, savings, run, add, list, summary, accounts } = await setup();
    const entry = await add();
    expect(await list()).toMatchObject([
      { id: entry.id, groupType: 'income', amount: 125.5, paymentMethodId: savings.id, accountingMonth: 12 },
    ]);
    expect(await summary()).toMatchObject({
      totalIncome: { actual: 125.5 },
      totalSavings: { actual: 0 },
      remainingBalance: 0,
    });
    expect((await accounts()).accounts.find((a) => a.id === savings.id)?.endOfYearBalance).toBe(125.5);

    await run((tx) =>
      updateTransaction(tx, user.id, budget.id, entry.id, { paymentMethodId: checking.id, amount: 12 })
    );
    expect(await summary()).toMatchObject({
      totalIncome: { actual: 12 },
      totalSavings: { actual: 0 },
      remainingBalance: 12,
    });
    const balances = (await accounts()).accounts;
    expect(balances.find((a) => a.id === checking.id)?.endOfYearBalance).toBe(12);
    expect(balances.find((a) => a.id === savings.id)?.endOfYearBalance).toBe(0);

    await run((tx) => deleteTransaction(tx, entry.id, budget.id));
    expect(await list()).toEqual([]);
    expect(await summary()).toMatchObject({ totalIncome: { actual: 0 }, remainingBalance: 0 });
  });

  it('shares one income category across imports and manual entries without hiding real savings contributions', async () => {
    const { user, budget, checking, savings, year, run, credit, add, list, summary, accounts } = await setup();
    await run((tx) => bulkCreateTransactions(tx, user.id, budget.id, year.id, [credit]));
    const entry = await add({ ...credit, paymentMethodId: checking.id, amount: 50 });
    await run((tx) =>
      createTransfer(
        tx,
        year.year,
        { date: credit.date, amount: 20, sourceAccountId: checking.id, destinationAccountId: savings.id },
        budget.id,
        user.id
      )
    );
    const data = await run((tx) => getBudgetDataForYear(tx, year.year, budget.id, user.id));
    const incomeItems = data.groups.filter((group) => group.type === 'income').flatMap((group) => group.items);
    expect(incomeItems).toMatchObject([{ id: entry.itemId, slug: 'system-interest-income' }]);
    expect((await list()).map((t) => t.itemId)).toEqual([entry.itemId, entry.itemId]);
    expect(await summary()).toMatchObject({
      totalIncome: { actual: 175.5 },
      totalSavings: { actual: 20 },
      remainingBalance: 30,
    });
    expect((await accounts()).accounts.find((a) => a.id === savings.id)?.endOfYearBalance).toBe(145.5);
  });

  it('uses the funding account for an interest credit entered through a linked payment method', async () => {
    const { user, savings, add, credit, summary, accounts } = await setup();
    const [linked] = await adminDb
      .insert(schema.paymentMethods)
      .values({ userId: user.id, name: 'Linked method', linkedPaymentMethodId: savings.id })
      .returning();
    await add({ ...credit, paymentMethodId: linked.id });
    expect(await summary()).toMatchObject({
      totalIncome: { actual: 125.5 },
      totalSavings: { actual: 0 },
      remainingBalance: 0,
    });
    expect((await accounts()).accounts.find((a) => a.id === savings.id)?.endOfYearBalance).toBe(125.5);
  });

  it('carries the category and account balance forward once, without copying income', async () => {
    const currentYear = new Date().getFullYear();
    const { user, budget, savings, run, add, credit } = await setup(currentYear);
    const [first, second] = await Promise.all([add(), add({ ...credit, amount: 0.15 })]);
    expect(first.itemId).toBe(second.itemId);
    const { assets } = await run((tx) => getAssets(tx, budget.id, user.id));
    expect(assets.find((asset) => asset.savingsType === 'epargne')?.yearlyValues[currentYear]).toBe(125.65);
    await run((tx) => createYear(tx, currentYear + 1, 0, budget.id, user.id));
    const next = await run((tx) => getAccountsForYear(tx, currentYear + 1, budget.id, user.id));
    expect(next.accounts.find((a) => a.id === savings.id)?.initialBalance).toBe(125.65);
    const data = await run((tx) => getBudgetDataForYear(tx, currentYear + 1, budget.id, user.id));
    const income = data.groups.filter((group) => group.type === 'income').flatMap((group) => group.items);
    expect(income).toMatchObject([{ slug: 'system-interest-income' }]);
    expect(income[0].months.every((month) => month.actual === 0)).toBe(true);
  });
});
