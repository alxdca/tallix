import axios from 'axios';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenantContext } from '../src/db/context.js';
import type { DbClient } from '../src/db/index.js';
import * as schema from '../src/db/schema.js';
import { getAccountsForYear } from '../src/services/accounts.js';
import {
  createYear,
  getBudgetDataForYear,
  getBudgetSummary,
  updateBudgetReleases,
  updateItem,
} from '../src/services/budget.js';

const client = postgres(process.env.MIGRATION_DATABASE_URL!);
const db = drizzle(client, { schema });
const email = 'budget-releases@test.com';
const year = 2025;

async function cleanup() {
  await db.execute(sql`DELETE FROM budgets WHERE user_id IN (SELECT id FROM users WHERE email = ${email})`);
  await db.delete(schema.users).where(eq(schema.users.email, email));
}

beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await client.end();
});

async function setup() {
  const [user] = await db.insert(schema.users).values({ email, passwordHash: 'test' }).returning();
  const [budget] = await db.insert(schema.budgets).values({ userId: user.id, startYear: year }).returning();
  const budgetId = budget.id;
  const [account] = await db.insert(schema.paymentMethods).values({ userId: user.id, name: 'Checking' }).returning();
  const [budgetYear] = await db.insert(schema.budgetYears).values({ budgetId, year }).returning();
  const yearId = budgetYear.id;
  await db.insert(schema.accountBalances).values({ yearId, paymentMethodId: account.id, initialBalance: '1000' });
  const [expense, income] = await db
    .insert(schema.budgetGroups)
    .values([
      { budgetId, name: 'Expenses', slug: 'expenses', type: 'expense' },
      { budgetId, name: 'Income', slug: 'income', type: 'income' },
    ])
    .returning();
  const [travel, car, rent, salary] = await db
    .insert(schema.budgetItems)
    .values([
      { yearId, groupId: expense.id, name: 'Travel', slug: 'travel', yearlyBudget: '100' },
      { yearId, groupId: expense.id, name: 'Car', slug: 'car', yearlyBudget: '200' },
      { yearId, groupId: expense.id, name: 'Rent', slug: 'rent' },
      { yearId, groupId: income.id, name: 'Salary', slug: 'salary' },
    ])
    .returning();
  await db.insert(schema.monthlyValues).values({ itemId: rent.id, month: 1, budget: '50' });
  const run = <T>(fn: (tx: DbClient) => Promise<T>) => withTenantContext(user.id, budgetId, fn);
  const spend = (itemId: number, amount: string, accountingMonth = 1) =>
    db.insert(schema.transactions).values({
      yearId,
      itemId,
      date: '2025-01-15',
      paymentMethodId: account.id,
      accountingMonth,
      accountingYear: year,
      amount,
    });
  const change = (items: { id: number; amount: number }[], action: 'release' | 'restore' = 'release') =>
    run((tx) => updateBudgetReleases(tx, year, budgetId, action, items));
  const data = (selected = year) => run((tx) => getBudgetDataForYear(tx, selected, budgetId, user.id));
  const summary = () => run((tx) => getBudgetSummary(tx, year, budgetId, user.id));
  const accounts = () => run((tx) => getAccountsForYear(tx, year, budgetId, user.id));
  return { run, user, budgetId, travel, car, rent, salary, spend, change, data, summary, accounts };
}

describe('variable expense releases', () => {
  it('excludes released funds from Copilot forecasts while preserving the original plan', async () => {
    const { user, budgetId, travel, spend, change, run } = await setup();
    await db.insert(schema.monthlyValues).values({ itemId: travel.id, month: 1, budget: '0' });
    await spend(travel.id, '30');
    await change([{ id: travel.id, amount: 70 }]);
    await spend(travel.id, '10');
    vi.stubEnv('DEEPSEEK_API_KEY', 'test-key');
    const response = (content: object) => ({ data: { choices: [{ message: { content: JSON.stringify(content) } }] } });
    const post = vi
      .spyOn(axios, 'post')
      .mockResolvedValueOnce(response({ needsTransactions: true, needsBudgetData: true }))
      .mockResolvedValue(response({ summary: 'Test', why: [], confidence: 'high' }));
    try {
      const { askCopilot } = await import('../src/services/copilot.js');
      await run((tx) =>
        askCopilot(tx, 'What are the projected expenses?', {
          userId: user.id,
          budgetId,
          currentYear: year,
          language: 'en',
          country: 'CH',
        })
      );
      const prompt = post.mock.calls[1][1] as { messages: { content: string }[] };
      expect(prompt.messages[0].content).toContain('"releaseLimit":70');
      expect(prompt.messages[0].content).toContain('Planned expenses: 150.00');
      expect(prompt.messages[0].content).toContain('Projected expenses: 90.00');
    } finally {
      post.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('releases the selected reserve only, keeps the plan and balances intact and handles late charges', async () => {
    const { travel, rent, spend, change, data, summary, accounts } = await setup();
    await spend(travel.id, '30.10');
    await spend(travel.id, '0.20', 2);
    await spend(rent.id, '50');
    const balances = await accounts();
    expect(await summary()).toMatchObject({ remainingBalance: 650 });
    const selection = [{ id: travel.id, amount: 69.7 }];
    await change(selection);
    expect(await summary()).toMatchObject({
      remainingBalance: 719.7,
      totalExpenses: { budget: 350, actual: 80.3 },
      expectedExpenses: 280.3,
      expectedSavings: 0,
    });
    expect(await accounts()).toEqual(balances);
    await spend(travel.id, '30', 12);
    expect(await summary()).toMatchObject({ remainingBalance: 689.7 });
    expect((await data()).groups.flatMap((g) => g.items)).toContainEqual(
      expect.objectContaining({ id: travel.id, releasedAmount: 69.7, yearlyBudget: 100 })
    );
    await change(selection, 'restore');
    expect(await summary()).toMatchObject({ remainingBalance: 650 });
  });

  it('blocks all releases for one cent of overspending elsewhere, but allows restoring or fixing the plan', async () => {
    const { travel, car, change, spend, summary, run, budgetId } = await setup();
    const first = [{ id: travel.id, amount: 100 }];
    const second = [{ id: car.id, amount: 200 }];
    await change(first);
    await spend(travel.id, '100.01');
    await expect(change(second)).rejects.toMatchObject({
      statusCode: 409,
      code: 'BUDGET_RELEASE_OVERSPENT',
      params: { itemIds: [travel.id] },
    });
    expect(await summary()).toMatchObject({ remainingBalance: 699.99 });
    await change(first, 'restore');
    await run((tx) => updateItem(tx, travel.id, { yearlyBudget: 100.01 }, budgetId));
    await change(second);
    expect(await summary()).toMatchObject({ remainingBalance: 899.99 });
  });

  it('rejects duplicates, stale confirmations, non-variable and non-expense items atomically', async () => {
    const { travel, car, rent, salary, change, summary, run, budgetId } = await setup();
    await run((tx) => updateItem(tx, salary.id, { yearlyBudget: 60 }, budgetId));
    const valid = { id: travel.id, amount: 100 };
    await expect(change([valid, valid])).rejects.toMatchObject({ statusCode: 400 });
    await expect(change([{ ...valid, amount: 100.001 }])).rejects.toMatchObject({ statusCode: 400 });
    for (const invalid of [
      { id: car.id, amount: 199 },
      { id: rent.id, amount: 50 },
      { id: salary.id, amount: 60 },
    ]) {
      await expect(change([valid, invalid])).rejects.toMatchObject({ code: 'BUDGET_RELEASE_STALE' });
    }
    expect(await summary()).toMatchObject({ expectedExpenses: 300, expectedIncome: 60 });
    await change([valid, { id: car.id, amount: 200 }]);
    expect(await summary()).toMatchObject({ expectedExpenses: 0, expectedIncome: 60 });
  });

  it('serializes concurrent requests and keeps future years independent', async () => {
    const { travel, change, data, run, budgetId, user } = await setup();
    const release = () => change([{ id: travel.id, amount: 100 }]);
    const results = await Promise.allSettled([release(), release()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual(
      expect.objectContaining({ reason: expect.objectContaining({ code: 'BUDGET_RELEASE_STALE' }) })
    );
    await run((tx) => createYear(tx, year + 1, 0, budgetId, user.id));
    const copy = (await data(year + 1)).groups.flatMap((g) => g.items).find((item) => item.slug === 'travel')!;
    expect(copy).toMatchObject({ yearlyBudget: 100, releasedAmount: 0 });
    await expect(change([{ id: copy.id, amount: 100 }])).rejects.toMatchObject({ code: 'BUDGET_RELEASE_STALE' });
  });
});
