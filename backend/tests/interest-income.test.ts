import { readFileSync } from 'node:fs';
import axios from 'axios';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantContext } from '../src/db/context.js';
import type { DbClient } from '../src/db/index.js';
import * as schema from '../src/db/schema.js';
import { getAccountsForYear } from '../src/services/accounts.js';
import { getAssets } from '../src/services/assets.js';
import { createYear, getBudgetDataForYear, getBudgetSummary, updateMonthlyValue } from '../src/services/budget.js';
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
      totalIncome: { actual: 0 },
      expectedIncome: 0,
      totalSavings: { actual: 0 },
      remainingBalance: 0,
    });
    expect((await accounts()).accounts.find((a) => a.id === savings.id)?.endOfYearBalance).toBe(125.5);

    await run((tx) =>
      updateTransaction(tx, user.id, budget.id, entry.id, { paymentMethodId: checking.id, amount: 12 })
    );
    expect(await summary()).toMatchObject({
      totalIncome: { actual: 12 },
      expectedIncome: 12,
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
    expect(incomeItems[0].months[11].actual).toBe(50);
    expect((await list()).map((t) => t.itemId)).toEqual([entry.itemId, entry.itemId]);
    expect(await summary()).toMatchObject({
      totalIncome: { actual: 50 },
      expectedIncome: 50,
      totalSavings: { actual: 20 },
      remainingBalance: 30,
    });
    expect((await accounts()).accounts.find((a) => a.id === savings.id)?.endOfYearBalance).toBe(145.5);
  });

  it('follows the funding account for linked methods and excludes investment returns', async () => {
    const { user, checking, savings, add, credit, summary, accounts } = await setup();
    const [linkedSavings, linkedChecking, investment] = await adminDb
      .insert(schema.paymentMethods)
      .values([
        { userId: user.id, name: 'Linked savings', linkedPaymentMethodId: savings.id },
        { userId: user.id, name: 'Linked checking', linkedPaymentMethodId: checking.id },
        { userId: user.id, name: 'Brokerage', isSavingsAccount: true, savingsType: 'investissements' },
      ])
      .returning();
    await add({ ...credit, paymentMethodId: linkedSavings.id });
    await add({ ...credit, paymentMethodId: linkedChecking.id, amount: 0.15 });
    await add({ ...credit, paymentMethodId: investment.id, amount: 16000 });
    expect(await summary()).toMatchObject({
      totalIncome: { actual: 0.15 },
      expectedIncome: 0.15,
      totalSavings: { actual: 0 },
      remainingBalance: 0.15,
    });
    const balances = (await accounts()).accounts;
    expect(balances.find((a) => a.id === savings.id)?.endOfYearBalance).toBe(125.5);
    expect(balances.find((a) => a.id === checking.id)?.endOfYearBalance).toBe(0.15);
    expect(balances.find((a) => a.id === investment.id)?.endOfYearBalance).toBe(16000);
  });

  it('keeps planned payment interest until interest actually reaches a payment account', async () => {
    const { budget, checking, run, credit, add, summary } = await setup(new Date().getFullYear());
    await run((tx) => updateMonthlyValue(tx, credit.itemId, 12, { budget: 30 }, budget.id));
    await add();
    expect(await summary()).toMatchObject({ totalIncome: { actual: 0 }, expectedIncome: 30, remainingBalance: 30 });
    await add({ ...credit, paymentMethodId: checking.id, amount: 28 });
    expect(await summary()).toMatchObject({ totalIncome: { actual: 28 }, expectedIncome: 28, remainingBalance: 28 });
  });

  it('keeps retained interest visible to Copilot without adding it to cash flow', async () => {
    const { user, budget, year, checking, run, credit, add } = await setup();
    await add({ ...credit, date: '2025-01-01' });
    await add({ ...credit, date: '2025-01-01', paymentMethodId: checking.id, amount: 10 });
    vi.stubEnv('DEEPSEEK_API_KEY', 'test-key');
    const response = (content: object) => ({ data: { choices: [{ message: { content: JSON.stringify(content) } }] } });
    const post = vi
      .spyOn(axios, 'post')
      .mockResolvedValueOnce(response({ needsTransactions: true, needsBudgetData: true }))
      .mockResolvedValue(response({ summary: 'Test', why: [], confidence: 'high' }));
    try {
      const { askCopilot } = await import('../src/services/copilot.js');
      await run((tx) =>
        askCopilot(tx, 'How much income?', {
          userId: user.id,
          budgetId: budget.id,
          currentYear: year.year,
          language: 'en',
          country: 'CH',
        })
      );
      const prompt = post.mock.calls[1][1] as { messages: { content: string }[] };
      expect(prompt.messages[0].content).toContain('125.5');
      expect(prompt.messages[0].content).toContain('Total income: 10.00');
      expect(prompt.messages[0].content).toContain('Projected income: 10.00');
    } finally {
      post.mockRestore();
      vi.unstubAllEnvs();
    }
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
