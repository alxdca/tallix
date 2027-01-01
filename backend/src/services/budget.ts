import Decimal from 'decimal.js';
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { DbClient } from '../db/index.js';
import {
  accountBalances,
  budgetGroups,
  budgetItems,
  budgets,
  budgetYears,
  monthlyValues,
  paymentMethods,
  transactions,
  transfers,
} from '../db/schema.js';
import { AppError } from '../middleware/errorHandler.js';
import type { AnnualTotals, BudgetData, BudgetGroup, BudgetItem, BudgetSummary, MonthlyValue } from '../types.js';
import * as accountsSvc from './accounts.js';

// Configure Decimal.js for financial calculations
Decimal.set({ precision: 20, rounding: Decimal.ROUND_HALF_UP });

export const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

// Default unclassified category constants
export const UNCLASSIFIED_GROUP_NAME = 'Unclassified';
export const UNCLASSIFIED_GROUP_SLUG = 'non-classe';
export const UNCLASSIFIED_ITEM_NAME = 'Unclassified';
export const UNCLASSIFIED_ITEM_SLUG = 'non-classe';
export const UNCLASSIFIED_SORT_ORDER = 9999;

// Stable across year copies and backup restores, even if the display name changes.
export const INTEREST_ITEM_SLUG = 'system-interest-income';

// Savings category constants
export const SAVINGS_GROUP_NAME = 'Savings';
export const SAVINGS_GROUP_SLUG = 'epargne';
export const SAVINGS_GROUP_TYPE = 'savings';
export const SAVINGS_SORT_ORDER = 998;

export class BudgetYearNotFoundError extends Error {
  constructor() {
    super('Budget year not found');
    this.name = 'BudgetYearNotFoundError';
  }
}

export class BudgetYearAlreadyExistsError extends Error {
  constructor(year: number) {
    super(`Year ${year} already exists`);
    this.name = 'BudgetYearAlreadyExistsError';
  }
}

function itemInBudgetScope(budgetId: number) {
  return sql`${budgetItems.yearId} IN (
    SELECT ${budgetYears.id}
    FROM ${budgetYears}
    WHERE ${budgetYears.budgetId} = ${budgetId}
  )`;
}

async function getActiveSavingsAccountIds(tx: DbClient, userId: string): Promise<Set<number>> {
  const accounts = await tx.query.paymentMethods.findMany({
    where: and(eq(paymentMethods.isSavingsAccount, true), eq(paymentMethods.userId, userId)),
    columns: { id: true },
  });

  return new Set(accounts.map((account) => account.id));
}

export async function getBudgetYear(tx: DbClient, year: number, budgetId: number) {
  return await tx.query.budgetYears.findFirst({
    where: and(eq(budgetYears.budgetId, budgetId), eq(budgetYears.year, year)),
  });
}

export async function requireBudgetYear(tx: DbClient, year: number, budgetId: number) {
  const existing = await getBudgetYear(tx, year, budgetId);

  if (!existing) {
    throw new BudgetYearNotFoundError();
  }

  return existing;
}

// Get transaction totals per item per month for a year
async function getTransactionTotals(tx: DbClient, yearId: number, budgetYear: number): Promise<Map<string, number>> {
  const result = await tx
    .select({
      itemId: transactions.itemId,
      month: transactions.accountingMonth,
      total: sql<string>`SUM(${transactions.amount})`,
    })
    .from(transactions)
    .where(and(eq(transactions.yearId, yearId), eq(transactions.accountingYear, budgetYear)))
    .groupBy(transactions.itemId, transactions.accountingMonth);

  const totalsMap = new Map<string, number>();
  for (const row of result) {
    if (row.itemId !== null) {
      const key = `${row.itemId}-${row.month}`;
      totalsMap.set(key, parseFloat(row.total || '0'));
    }
  }

  return totalsMap;
}

// Get transfer totals for savings accounts per month
async function getSavingsTransferTotals(
  tx: DbClient,
  budgetId: number,
  budgetYear: number,
  savingsAccountIds: Set<number>
): Promise<Map<string, number>> {
  if (savingsAccountIds.size === 0) {
    return new Map();
  }

  const accountIdsArray = [...savingsAccountIds];

  // Get all transfers involving savings accounts for this year
  const transferRecords = await tx
    .select({
      sourceAccountId: transfers.sourceAccountId,
      destinationAccountId: transfers.destinationAccountId,
      accountingMonth: transfers.accountingMonth,
      accountingYear: transfers.accountingYear,
      destinationAccountingMonth: transfers.destinationAccountingMonth,
      destinationAccountingYear: transfers.destinationAccountingYear,
      amount: transfers.amount,
    })
    .from(transfers)
    .innerJoin(budgetYears, eq(transfers.yearId, budgetYears.id))
    .where(
      and(
        eq(budgetYears.budgetId, budgetId),
        or(
          eq(transfers.accountingYear, budgetYear),
          sql`COALESCE(${transfers.destinationAccountingYear}, ${transfers.accountingYear}) = ${budgetYear}`
        ),
        or(
          inArray(transfers.sourceAccountId, accountIdsArray),
          inArray(transfers.destinationAccountId, accountIdsArray)
        )
      )
    );

  // Calculate net impact per savings account per month
  const totalsMap = new Map<string, number>();

  for (const t of transferRecords) {
    const amount = parseFloat(t.amount);

    // If destination is a savings account: positive (money in)
    if (
      savingsAccountIds.has(t.destinationAccountId) &&
      (t.destinationAccountingYear ?? t.accountingYear) === budgetYear
    ) {
      const key = `savings-${t.destinationAccountId}-${t.destinationAccountingMonth ?? t.accountingMonth}`;
      const current = totalsMap.get(key) || 0;
      totalsMap.set(key, current + amount);
    }

    // If source is a savings account: negative (money out)
    if (savingsAccountIds.has(t.sourceAccountId) && t.accountingYear === budgetYear) {
      const key = `savings-${t.sourceAccountId}-${t.accountingMonth}`;
      const current = totalsMap.get(key) || 0;
      totalsMap.set(key, current - amount);
    }
  }

  return totalsMap;
}

// Get transaction totals for savings accounts (transactions where paymentMethodId is a savings account)
// This captures direct deposits/withdrawals from savings accounts
async function getSavingsAccountTransactionTotals(
  tx: DbClient,
  yearId: number,
  budgetYear: number,
  savingsAccountIds: Set<number>
): Promise<Map<string, number>> {
  if (savingsAccountIds.size === 0) {
    return new Map();
  }

  const accountIdsArray = [...savingsAccountIds];

  // A credit on a linked method lands in its funding account, just as in getAccountsForYear.
  const creditedAccount = sql<number>`CASE
    WHEN ${budgetGroups.type} = 'income' AND ${budgetItems.slug} = ${INTEREST_ITEM_SLUG}
    THEN COALESCE(${paymentMethods.linkedPaymentMethodId}, ${transactions.paymentMethodId})
    ELSE ${transactions.paymentMethodId}
  END`;
  // Sign depends on budget group type: income = positive, expense = negative
  const result = await tx
    .select({
      paymentMethodId: transactions.paymentMethodId,
      month: transactions.accountingMonth,
      itemId: budgetItems.id,
      slug: budgetItems.slug,
      groupType: budgetGroups.type,
      balanceChange: sql<string>`SUM(
        CASE
          WHEN ${budgetGroups.type} = 'income' THEN ${transactions.amount}
          WHEN ${budgetGroups.type} = 'expense' THEN -${transactions.amount}
          ELSE -${transactions.amount}
        END
      )`,
    })
    .from(transactions)
    .innerJoin(paymentMethods, eq(paymentMethods.id, transactions.paymentMethodId))
    .leftJoin(budgetItems, eq(transactions.itemId, budgetItems.id))
    .leftJoin(budgetGroups, eq(budgetItems.groupId, budgetGroups.id))
    .where(
      and(
        eq(transactions.yearId, yearId),
        eq(transactions.accountingYear, budgetYear),
        inArray(creditedAccount, accountIdsArray)
      )
    )
    .groupBy(transactions.paymentMethodId, transactions.accountingMonth, budgetItems.id, budgetGroups.type);

  const totalsMap = new Map<string, number>();
  for (const row of result) {
    if (row.paymentMethodId !== null) {
      // Track interest separately so it counts as neither spendable income nor a savings contribution.
      const key =
        row.groupType === 'income' && row.slug === INTEREST_ITEM_SLUG
          ? `interest-${row.itemId}-${row.month}`
          : `savings-${row.paymentMethodId}-${row.month}`;
      totalsMap.set(key, new Decimal(totalsMap.get(key) ?? 0).plus(row.balanceChange).toNumber());
    }
  }

  return totalsMap;
}

// Types for database query results
interface MonthlyValueRecord {
  month: number;
  budget: string;
  actual: string;
}

interface ItemWithMonthlyValues {
  id: number;
  name: string;
  slug: string;
  sortOrder: number;
  yearlyBudget: string;
  releasedAmount: string;
  savingsAccountId?: number | null;
  monthlyValues?: MonthlyValueRecord[];
}

// Format item with monthly values and transaction actuals
function formatItem(
  item: ItemWithMonthlyValues,
  transactionTotals: Map<string, number>,
  savingsBalanceChanges: Map<string, number>,
  isExpense: boolean
): BudgetItem {
  const months: MonthlyValue[] = Array(12)
    .fill(null)
    .map((_, i) => {
      const monthData = item.monthlyValues?.find((mv) => mv.month === i + 1);
      const transactionKey = `${item.id}-${i + 1}`;
      const transactionActual = transactionTotals.get(transactionKey) || 0;
      const savingsInterest = savingsBalanceChanges.get(`interest-${transactionKey}`) ?? 0;

      // For savings items, add balance changes from transfers and transactions on the savings account
      let savingsBalanceChange = 0;
      if (item.savingsAccountId) {
        const savingsKey = `savings-${item.savingsAccountId}-${i + 1}`;
        savingsBalanceChange = savingsBalanceChanges.get(savingsKey) || 0;
      }

      return {
        budget: monthData ? parseFloat(monthData.budget) : 0,
        // Only interest credited to payment accounts belongs in budget income.
        actual: new Decimal(transactionActual).minus(savingsInterest).plus(savingsBalanceChange).toNumber(),
      };
    });

  return {
    id: item.id,
    name: item.name,
    slug: item.slug,
    yearlyBudget: parseFloat(item.yearlyBudget || '0'),
    releasedAmount: isExpense ? parseFloat(item.releasedAmount || '0') : 0,
    months,
  };
}

// Calculate totals for groups
function calculateTotals(groups: BudgetGroup[]): {
  income: AnnualTotals;
  expenses: AnnualTotals;
  savings: AnnualTotals;
} {
  let incomeBudget = new Decimal(0);
  let incomeActual = new Decimal(0);
  let expensesBudget = new Decimal(0);
  let expensesActual = new Decimal(0);
  let savingsBudget = new Decimal(0);
  let savingsActual = new Decimal(0);

  groups.forEach((group) => {
    group.items.forEach((item) => {
      const yearlyBudget = new Decimal(item.yearlyBudget || 0);

      if (group.type === 'income') {
        incomeBudget = incomeBudget.plus(yearlyBudget);
      } else if (group.type === 'expense') {
        expensesBudget = expensesBudget.plus(yearlyBudget);
      } else if (group.type === 'savings') {
        savingsBudget = savingsBudget.plus(yearlyBudget);
      }

      item.months.forEach((month) => {
        if (group.type === 'income') {
          incomeBudget = incomeBudget.plus(month.budget);
          incomeActual = incomeActual.plus(month.actual);
        } else if (group.type === 'expense') {
          expensesBudget = expensesBudget.plus(month.budget);
          expensesActual = expensesActual.plus(month.actual);
        } else if (group.type === 'savings') {
          savingsBudget = savingsBudget.plus(month.budget);
          savingsActual = savingsActual.plus(month.actual);
        }
      });
    });
  });

  return {
    income: { budget: incomeBudget.toNumber(), actual: incomeActual.toNumber() },
    expenses: { budget: expensesBudget.toNumber(), actual: expensesActual.toNumber() },
    savings: { budget: savingsBudget.toNumber(), actual: savingsActual.toNumber() },
  };
}

function calculateExpectedTotals(
  groups: BudgetGroup[],
  currentMonthIndex: number
): {
  income: number;
  expenses: number;
  savings: number;
} {
  const totals = {
    income: new Decimal(0),
    expenses: new Decimal(0),
    savings: new Decimal(0),
  };

  for (const group of groups) {
    if (group.type !== 'income' && group.type !== 'expense' && group.type !== 'savings') {
      continue;
    }

    for (const item of group.items) {
      for (let i = 0; i < 12; i++) {
        const monthData = item.months[i];
        const budget = monthData?.budget || 0;
        const actual = monthData?.actual || 0;
        // Completed months use strict actuals.
        // Current/future months use actual if present, otherwise budget.
        const value = i < currentMonthIndex ? actual : actual !== 0 ? actual : budget;
        if (group.type === 'income') {
          totals.income = totals.income.plus(value);
        } else if (group.type === 'expense') {
          totals.expenses = totals.expenses.plus(value);
        } else {
          totals.savings = totals.savings.plus(value);
        }
      }

      const yearlyBudget = item.yearlyBudget || 0;
      if (yearlyBudget !== 0) {
        const actualSpent = item.months.reduce((sum, month) => sum.plus(month.actual), new Decimal(0));
        // A late charge can consume previously released funds, never create a negative reserve.
        const remaining = Decimal.max(0, new Decimal(yearlyBudget).minus(actualSpent).minus(item.releasedAmount));
        if (group.type === 'income') {
          totals.income = totals.income.plus(remaining);
        } else if (group.type === 'expense') {
          totals.expenses = totals.expenses.plus(remaining);
        } else {
          totals.savings = totals.savings.plus(remaining);
        }
      }
    }
  }

  return {
    income: totals.income.toNumber(),
    expenses: totals.expenses.toNumber(),
    savings: totals.savings.toNumber(),
  };
}

export function getExpectedBudgetMonthIndex(year: number, now = new Date()): number {
  const currentYear = now.getFullYear();
  if (year < currentYear) return 12;
  if (year > currentYear) return 0;
  return now.getMonth();
}

// Get full budget data for a year
export async function getBudgetDataForYear(
  tx: DbClient,
  year: number,
  budgetId: number,
  userId: string
): Promise<BudgetData> {
  const budgetYear = await requireBudgetYear(tx, year, budgetId);
  const activeSavingsAccountIds = await getActiveSavingsAccountIds(tx, userId);
  const transactionTotals = await getTransactionTotals(tx, budgetYear.id, year);
  const transferTotals = await getSavingsTransferTotals(tx, budgetId, year, activeSavingsAccountIds);
  const savingsAccountTransactionTotals = await getSavingsAccountTransactionTotals(
    tx,
    budgetYear.id,
    year,
    activeSavingsAccountIds
  );

  // Combine transfer totals and savings account transaction totals into one map
  const savingsBalanceChanges = new Map<string, number>();
  for (const [key, value] of transferTotals) {
    savingsBalanceChanges.set(key, (savingsBalanceChanges.get(key) || 0) + value);
  }
  for (const [key, value] of savingsAccountTransactionTotals) {
    savingsBalanceChanges.set(key, (savingsBalanceChanges.get(key) || 0) + value);
  }

  const groups = await tx.query.budgetGroups.findMany({
    where: eq(budgetGroups.budgetId, budgetId),
    orderBy: [asc(budgetGroups.sortOrder)],
    with: {
      items: {
        where: eq(budgetItems.yearId, budgetYear.id),
        orderBy: [asc(budgetItems.sortOrder)],
        with: {
          monthlyValues: {
            orderBy: [asc(monthlyValues.month)],
          },
        },
      },
    },
  });

  const formattedGroups: BudgetGroup[] = groups.flatMap((group) => {
    const isSavingsGroup = group.type === SAVINGS_GROUP_TYPE;
    const visibleItems = group.items
      .filter((item) => item.groupId !== null)
      .filter(
        (item) =>
          // For savings groups: ONLY show items with a valid savingsAccountId that is active
          // All savings items must be linked to a savings account
          !isSavingsGroup || (item.savingsAccountId !== null && activeSavingsAccountIds.has(item.savingsAccountId))
      )
      .map((item) => formatItem(item, transactionTotals, savingsBalanceChanges, group.type === 'expense'));

    if (isSavingsGroup && visibleItems.length === 0) {
      return [];
    }

    return [
      {
        id: group.id,
        name: group.name,
        slug: group.slug,
        type: group.type as BudgetGroup['type'],
        sortOrder: group.sortOrder,
        items: visibleItems,
      },
    ];
  });

  return {
    yearId: budgetYear.id,
    year: budgetYear.year,
    initialBalance: parseFloat(budgetYear.initialBalance),
    groups: formattedGroups,
  };
}

export async function updateBudgetReleases(
  tx: DbClient,
  year: number,
  budgetId: number,
  action: 'release' | 'restore',
  items: { id: number; amount: number }[]
) {
  if (
    (action !== 'release' && action !== 'restore') ||
    !Array.isArray(items) ||
    items.length === 0 ||
    items.some(
      (item) =>
        !Number.isSafeInteger(item?.id) ||
        item.id <= 0 ||
        !Number.isFinite(item.amount) ||
        item.amount <= 0 ||
        new Decimal(item.amount).decimalPlaces() > 2
    ) ||
    new Set(items.map((item) => item.id)).size !== items.length
  ) {
    throw new AppError(400, 'Invalid budget release', { code: 'INVALID_BUDGET_RELEASE' });
  }

  const budgetYear = await getBudgetYear(tx, year, budgetId);
  if (!budgetYear) throw new AppError(404, 'Budget year not found');

  // Lock in a consistent order before rechecking the entire year's variable expenses.
  const expenses = await tx
    .select({ id: budgetItems.id, planned: budgetItems.yearlyBudget, released: budgetItems.releasedAmount })
    .from(budgetItems)
    .innerJoin(budgetGroups, eq(budgetItems.groupId, budgetGroups.id))
    .where(
      and(
        eq(budgetItems.yearId, budgetYear.id),
        eq(budgetGroups.budgetId, budgetId),
        eq(budgetGroups.type, 'expense'),
        gt(action === 'release' ? budgetItems.yearlyBudget : budgetItems.releasedAmount, '0')
      )
    )
    .orderBy(asc(budgetItems.id))
    .for('update', { of: budgetItems });

  const expected = new Map<number, Decimal>();
  if (action === 'release') {
    const actuals = await getTransactionTotals(tx, budgetYear.id, year);
    const overspent: number[] = [];
    for (const item of expenses) {
      let unused = new Decimal(item.planned);
      for (let month = 1; month <= 12; month++) {
        unused = unused.minus(actuals.get(`${item.id}-${month}`) ?? 0);
      }
      if (unused.lt(0)) overspent.push(item.id);
      expected.set(item.id, unused.minus(item.released));
    }
    if (overspent.length) {
      throw new AppError(409, 'Resolve overspent variable expenses before releasing funds', {
        code: 'BUDGET_RELEASE_OVERSPENT',
        params: { itemIds: overspent },
      });
    }
  } else {
    // Restore the original release even when a late charge has consumed it.
    for (const item of expenses) expected.set(item.id, new Decimal(item.released));
  }

  if (items.some(({ id, amount }) => !expected.get(id)?.equals(amount))) {
    throw new AppError(409, 'Budget amounts have changed. Review the selection and try again.', {
      code: 'BUDGET_RELEASE_STALE',
    });
  }

  for (const { id, amount } of items) {
    await tx
      .update(budgetItems)
      .set({
        releasedAmount: action === 'restore' ? '0' : sql`${budgetItems.releasedAmount} + ${amount}`,
        updatedAt: new Date(),
      })
      .where(and(eq(budgetItems.id, id), eq(budgetItems.yearId, budgetYear.id)));
  }
}

// Get budget summary for a year
export async function getBudgetSummary(
  tx: DbClient,
  year: number,
  budgetId: number,
  userId: string
): Promise<BudgetSummary> {
  const data = await getBudgetDataForYear(tx, year, budgetId, userId);
  const { income, expenses, savings } = calculateTotals(data.groups);
  const currentMonthIndex = getExpectedBudgetMonthIndex(year);
  const expectedTotals = calculateExpectedTotals(data.groups, currentMonthIndex);

  const paymentMethodAccounts = await tx
    .select({ id: paymentMethods.id })
    .from(paymentMethods)
    .where(
      and(
        eq(paymentMethods.isSavingsAccount, false),
        eq(paymentMethods.userId, userId),
        isNull(paymentMethods.linkedPaymentMethodId)
      )
    );

  const paymentMethodIds = new Set(paymentMethodAccounts.map((pm) => pm.id));

  const effectiveInitialBalances = await accountsSvc.getEffectiveInitialBalanceMap(tx, year, budgetId, userId);

  const initialBalance = Array.from(effectiveInitialBalances.entries())
    .filter(([paymentMethodId]) => paymentMethodIds.has(paymentMethodId))
    .reduce((sum, [, balance]) => sum.plus(balance), new Decimal(0))
    .toNumber();

  const remainingBalance = new Decimal(initialBalance)
    .plus(expectedTotals.income)
    .minus(expectedTotals.expenses)
    .minus(expectedTotals.savings)
    .toNumber();

  return {
    initialBalance,
    totalIncome: income,
    totalExpenses: expenses,
    totalSavings: savings,
    expectedIncome: expectedTotals.income,
    expectedExpenses: expectedTotals.expenses,
    expectedSavings: expectedTotals.savings,
    remainingBalance,
  };
}

// Get all years
export async function getAllYears(tx: DbClient, budgetId: number) {
  const years = await tx.query.budgetYears.findMany({
    where: eq(budgetYears.budgetId, budgetId),
    orderBy: [asc(budgetYears.year)],
  });
  return years.map((y) => ({
    id: y.id,
    year: y.year,
    initialBalance: parseFloat(y.initialBalance),
  }));
}

// Serialize deletions per budget so concurrent requests cannot remove its last two years.
export async function deleteYear(tx: DbClient, year: number, budgetId: number, userId: string) {
  const ownedBudgets = await tx.execute(sql`
    SELECT ${budgets.id} FROM ${budgets}
    WHERE ${budgets.id} = ${budgetId} AND ${budgets.userId} = ${userId}
    FOR UPDATE
  `);
  if (ownedBudgets.length === 0) {
    throw new AppError(403, 'Only the budget owner can perform this action');
  }

  const existing = await getBudgetYear(tx, year, budgetId);
  if (!existing) return null;
  const years = await getAllYears(tx, budgetId);
  if (years.length <= 1) {
    throw new AppError(400, 'Cannot delete the last year of a budget', { code: 'CANNOT_DELETE_LAST_BUDGET_YEAR' });
  }

  // Year-owned data cascades; shared groups, assets, accounts and access remain.
  const [deleted] = await tx
    .delete(budgetYears)
    .where(and(eq(budgetYears.id, existing.id), eq(budgetYears.budgetId, budgetId)))
    .returning({ id: budgetYears.id });
  return deleted ?? null;
}

// Create a new year
export async function createYear(
  tx: DbClient,
  year: number,
  initialBalance: number = 0,
  budgetId: number,
  userId: string,
  copyParentCategories?: (yearId: number) => Promise<void>
) {
  const newYear = await insertBudgetYear(tx, year, initialBalance, budgetId);

  await copyPreviousYearItems(tx, newYear.id, year, budgetId);
  await createOpeningBalancesFromPreviousYear(tx, newYear.id, year, budgetId, userId);

  // Create budget items for existing savings accounts that were not present in the previous year.
  const savingsAccounts = await tx.query.paymentMethods.findMany({
    where: and(eq(paymentMethods.isSavingsAccount, true), eq(paymentMethods.userId, userId)),
  });

  for (const sa of savingsAccounts) {
    await createSavingsItemForYear(tx, newYear.id, sa.id, sa.name, sa.institution, budgetId);
  }

  await copyParentCategories?.(newYear.id);
  await ensureInterestItem(tx, newYear.id, budgetId);

  return {
    id: newYear.id,
    year: newYear.year,
    initialBalance: parseFloat(newYear.initialBalance),
  };
}

async function insertBudgetYear(tx: DbClient, year: number, initialBalance: number, budgetId: number) {
  try {
    const [newYear] = await tx
      .insert(budgetYears)
      .values({
        budgetId,
        year,
        initialBalance: initialBalance.toString(),
      })
      .returning();
    return newYear;
  } catch (err: unknown) {
    if (isUniqueViolation(err)) {
      throw new BudgetYearAlreadyExistsError(year);
    }
    throw err;
  }
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  if ('code' in error && error.code === '23505') {
    return true;
  }
  if ('cause' in error && error.cause && typeof error.cause === 'object' && 'code' in error.cause) {
    return error.cause.code === '23505';
  }
  return false;
}

async function getPreviousBudgetYear(tx: DbClient, year: number, budgetId: number) {
  return await tx.query.budgetYears.findFirst({
    where: and(eq(budgetYears.budgetId, budgetId), sql`${budgetYears.year} < ${year}`),
    orderBy: [desc(budgetYears.year)],
  });
}

async function copyPreviousYearItems(tx: DbClient, newYearId: number, year: number, budgetId: number) {
  const previousYear = await getPreviousBudgetYear(tx, year, budgetId);
  if (!previousYear) {
    return;
  }

  const previousItems = await tx.query.budgetItems.findMany({
    where: eq(budgetItems.yearId, previousYear.id),
    orderBy: [asc(budgetItems.sortOrder), asc(budgetItems.id)],
    with: {
      monthlyValues: { columns: { month: true, budget: true } },
    },
  });

  for (const previousItem of previousItems) {
    const [newItem] = await tx
      .insert(budgetItems)
      .values({
        yearId: newYearId,
        groupId: previousItem.groupId,
        name: previousItem.name,
        slug: previousItem.slug,
        sortOrder: previousItem.sortOrder,
        yearlyBudget: previousItem.yearlyBudget,
        savingsAccountId: previousItem.savingsAccountId,
      })
      .returning();

    const monthlyBudgets = new Map(previousItem.monthlyValues.map((value) => [value.month, value.budget]));
    await tx.insert(monthlyValues).values(
      Array.from({ length: 12 }, (_, index) => ({
        itemId: newItem.id,
        month: index + 1,
        budget: monthlyBudgets.get(index + 1) ?? '0',
        actual: '0',
      }))
    );
  }
}

async function createOpeningBalancesFromPreviousYear(
  tx: DbClient,
  newYearId: number,
  year: number,
  budgetId: number,
  userId: string
) {
  const previousYear = await getPreviousBudgetYear(tx, year, budgetId);
  if (!previousYear) {
    return;
  }

  const budget = await tx.query.budgets.findFirst({
    where: eq(budgets.id, budgetId),
    columns: { startYear: true, parentBudgetId: true },
  });
  // A recreated child start year inherits its parent without a stored snapshot.
  // An inherited=false snapshot here would look like a legacy manual override.
  if (budget?.parentBudgetId != null && budget.startYear === year) return;

  const { accounts } = await accountsSvc.getAccountsForYear(tx, previousYear.year, budgetId, userId);
  const openingBalances = accounts.map((account) => ({
    yearId: newYearId,
    paymentMethodId: account.id,
    initialBalance: new Decimal(String(account.monthlyBalances[11] ?? 0)).toDecimalPlaces(2).toFixed(2),
  }));

  if (openingBalances.length > 0) {
    await tx.insert(accountBalances).values(openingBalances);
  }
}

// Update a year
export async function updateYear(tx: DbClient, id: number, initialBalance: number, budgetId: number) {
  const existing = await tx.query.budgetYears.findFirst({
    where: and(eq(budgetYears.id, id), eq(budgetYears.budgetId, budgetId)),
  });

  if (!existing) return null;

  const [updated] = await tx
    .update(budgetYears)
    .set({ initialBalance: initialBalance.toString(), updatedAt: new Date() })
    .where(and(eq(budgetYears.id, id), eq(budgetYears.budgetId, budgetId)))
    .returning();

  if (!updated) return null;

  return {
    id: updated.id,
    year: updated.year,
    initialBalance: parseFloat(updated.initialBalance),
  };
}

// Create a new group
export async function createGroup(
  tx: DbClient,
  data: {
    budgetId: number;
    name: string;
    slug: string;
    type?: 'income' | 'expense';
    sortOrder?: number;
  }
) {
  const [newGroup] = await tx
    .insert(budgetGroups)
    .values({
      budgetId: data.budgetId,
      name: data.name,
      slug: data.slug,
      type: data.type ?? 'expense',
      sortOrder: data.sortOrder ?? 0,
    })
    .returning();

  return newGroup;
}

// Update a group
export async function updateGroup(
  tx: DbClient,
  id: number,
  data: {
    name?: string;
    slug?: string;
    type?: 'income' | 'expense';
    sortOrder?: number;
  },
  budgetId: number
) {
  const existing = await tx.query.budgetGroups.findFirst({
    where: and(eq(budgetGroups.id, id), eq(budgetGroups.budgetId, budgetId)),
  });

  if (!existing) return null;

  const [updated] = await tx
    .update(budgetGroups)
    .set({ ...data, updatedAt: new Date() })
    .where(and(eq(budgetGroups.id, id), eq(budgetGroups.budgetId, budgetId)))
    .returning();

  return updated || null;
}

// Reorder groups
export async function reorderGroups(tx: DbClient, groups: { id: number; sortOrder: number }[], budgetId: number) {
  const groupIds = groups.map((g) => g.id);
  const existingGroups = await tx.query.budgetGroups.findMany({
    where: and(sql`${budgetGroups.id} IN ${groupIds}`, eq(budgetGroups.budgetId, budgetId)),
  });

  if (existingGroups.length !== groupIds.length) {
    throw new Error('One or more groups not found or do not belong to your budget');
  }

  for (const { id, sortOrder } of groups) {
    await tx
      .update(budgetGroups)
      .set({ sortOrder, updatedAt: new Date() })
      .where(and(eq(budgetGroups.id, id), eq(budgetGroups.budgetId, budgetId)));
  }
}

// Reorder items within a group
export async function reorderItems(tx: DbClient, items: { id: number; sortOrder: number }[], budgetId: number) {
  const itemIds = items.map((i) => i.id);
  const existingItems = await tx.query.budgetItems.findMany({
    where: sql`${budgetItems.id} IN ${itemIds}`,
    with: {
      year: true,
    },
  });

  const invalidItems = existingItems.filter((item) => item.year.budgetId !== budgetId);
  if (invalidItems.length > 0 || existingItems.length !== itemIds.length) {
    throw new Error('One or more items not found or do not belong to your budget');
  }

  for (const { id, sortOrder } of items) {
    await tx
      .update(budgetItems)
      .set({ sortOrder, updatedAt: new Date() })
      .where(and(eq(budgetItems.id, id), itemInBudgetScope(budgetId)));
  }
}

// Delete a group and all its items
export async function deleteGroup(tx: DbClient, id: number, budgetId: number): Promise<boolean> {
  const existing = await tx.query.budgetGroups.findFirst({
    where: and(eq(budgetGroups.id, id), eq(budgetGroups.budgetId, budgetId)),
  });

  if (!existing) {
    return false;
  }

  const items = await tx.query.budgetItems.findMany({
    where: eq(budgetItems.groupId, id),
  });

  for (const item of items) {
    await tx.delete(monthlyValues).where(eq(monthlyValues.itemId, item.id));
  }

  await tx.delete(budgetItems).where(and(eq(budgetItems.groupId, id), itemInBudgetScope(budgetId)));
  await tx.delete(budgetGroups).where(and(eq(budgetGroups.id, id), eq(budgetGroups.budgetId, budgetId)));

  return true;
}

// Create a new item
export async function createItem(
  tx: DbClient,
  data: {
    yearId: number;
    groupId?: number | null;
    name: string;
    slug: string;
    sortOrder?: number;
  },
  budgetId: number
) {
  const year = await tx.query.budgetYears.findFirst({
    where: and(eq(budgetYears.id, data.yearId), eq(budgetYears.budgetId, budgetId)),
  });

  if (!year) {
    throw new Error('Year not found or does not belong to your budget');
  }

  if (data.groupId) {
    const group = await tx.query.budgetGroups.findFirst({
      where: and(eq(budgetGroups.id, data.groupId), eq(budgetGroups.budgetId, budgetId)),
    });

    if (!group) {
      throw new Error('Group not found or does not belong to your budget');
    }

    // Prevent creating savings items through the generic create function
    // Savings items must be created through createSavingsBudgetItems() or createSavingsItemForYear()
    if (group.type === SAVINGS_GROUP_TYPE) {
      throw new Error(
        'Cannot create savings items manually. Savings items are automatically created from savings accounts.'
      );
    }
  }

  return insertItemWithMonths(tx, {
    yearId: data.yearId,
    groupId: data.groupId || null,
    name: data.name,
    slug: data.slug,
    sortOrder: data.sortOrder ?? 0,
  });
}

async function insertItemWithMonths(tx: DbClient, item: typeof budgetItems.$inferInsert) {
  const [newItem] = await tx.insert(budgetItems).values(item).returning();

  const monthlyData = Array(12)
    .fill(null)
    .map((_, i) => ({
      itemId: newItem.id,
      month: i + 1,
      budget: '0',
      actual: '0',
    }));
  await tx.insert(monthlyValues).values(monthlyData);

  return newItem;
}

// A copied year or restored backup may already contain this category.
export async function ensureInterestItem(tx: DbClient, yearId: number, budgetId: number) {
  const existing = await tx.query.budgetItems.findFirst({
    where: and(eq(budgetItems.yearId, yearId), eq(budgetItems.slug, INTEREST_ITEM_SLUG)),
    columns: { id: true },
  });
  if (existing) return;

  const income = await tx.query.budgetGroups.findFirst({
    where: and(eq(budgetGroups.budgetId, budgetId), eq(budgetGroups.type, 'income')),
    orderBy: [asc(budgetGroups.sortOrder), asc(budgetGroups.id)],
    columns: { id: true },
  });
  const group = income ?? (await createGroup(tx, { budgetId, name: 'Income', slug: 'system-income', type: 'income' }));
  await insertItemWithMonths(tx, {
    yearId,
    groupId: group.id,
    name: 'Interest income',
    slug: INTEREST_ITEM_SLUG,
    sortOrder: 999,
  });
}

// Get or create the unclassified item for a year
export async function getOrCreateUnclassifiedItem(tx: DbClient, yearId: number, budgetId: number): Promise<number> {
  let unclassifiedGroup = await tx.query.budgetGroups.findFirst({
    where: and(eq(budgetGroups.budgetId, budgetId), eq(budgetGroups.slug, UNCLASSIFIED_GROUP_SLUG)),
  });

  if (!unclassifiedGroup) {
    const [newGroup] = await tx
      .insert(budgetGroups)
      .values({
        budgetId,
        name: UNCLASSIFIED_GROUP_NAME,
        slug: UNCLASSIFIED_GROUP_SLUG,
        type: 'expense',
        sortOrder: UNCLASSIFIED_SORT_ORDER,
      })
      .returning();
    unclassifiedGroup = newGroup;
  }

  let unclassifiedItem = await tx.query.budgetItems.findFirst({
    where: and(
      eq(budgetItems.yearId, yearId),
      eq(budgetItems.groupId, unclassifiedGroup.id),
      eq(budgetItems.slug, UNCLASSIFIED_ITEM_SLUG)
    ),
  });

  if (!unclassifiedItem) {
    const [newItem] = await tx
      .insert(budgetItems)
      .values({
        yearId,
        groupId: unclassifiedGroup.id,
        name: UNCLASSIFIED_ITEM_NAME,
        slug: UNCLASSIFIED_ITEM_SLUG,
        sortOrder: 0,
      })
      .returning();
    unclassifiedItem = newItem;
  }

  const existingMonthlyValues = await tx.query.monthlyValues.findFirst({
    where: eq(monthlyValues.itemId, unclassifiedItem.id),
  });

  if (!existingMonthlyValues) {
    const monthlyData = Array(12)
      .fill(null)
      .map((_, i) => ({
        itemId: unclassifiedItem!.id,
        month: i + 1,
        budget: '0',
        actual: '0',
      }));
    await tx.insert(monthlyValues).values(monthlyData);
  }

  return unclassifiedItem.id;
}

// Update an item
export async function updateItem(
  tx: DbClient,
  id: number,
  data: {
    name?: string;
    slug?: string;
    sortOrder?: number;
    yearlyBudget?: number;
  },
  budgetId: number
) {
  const existing = await tx.query.budgetItems.findFirst({
    where: eq(budgetItems.id, id),
    with: {
      year: true,
    },
  });

  if (!existing || existing.year.budgetId !== budgetId) {
    return null;
  }

  const updateData: Record<string, unknown> = { updatedAt: new Date() };
  if (data.name !== undefined) updateData.name = data.name;
  if (data.slug !== undefined && existing.slug !== INTEREST_ITEM_SLUG) updateData.slug = data.slug;
  if (data.sortOrder !== undefined) updateData.sortOrder = data.sortOrder;
  if (data.yearlyBudget !== undefined) updateData.yearlyBudget = data.yearlyBudget.toString();

  const [updated] = await tx
    .update(budgetItems)
    .set(updateData)
    .where(and(eq(budgetItems.id, id), itemInBudgetScope(budgetId)))
    .returning();

  return updated || null;
}

// Move item to a group (or unassign)
export async function moveItem(tx: DbClient, itemId: number, groupId: number | null, budgetId: number) {
  const existing = await tx.query.budgetItems.findFirst({
    where: eq(budgetItems.id, itemId),
    with: {
      year: true,
    },
  });

  if (!existing || existing.year.budgetId !== budgetId) {
    return null;
  }

  if (groupId) {
    const group = await tx.query.budgetGroups.findFirst({
      where: and(eq(budgetGroups.id, groupId), eq(budgetGroups.budgetId, budgetId)),
    });

    if (!group) {
      return null;
    }

    // Prevent moving items into savings groups
    // Savings items must be created through createSavingsBudgetItems() or createSavingsItemForYear()
    if (group.type === SAVINGS_GROUP_TYPE) {
      throw new Error(
        'Cannot move items into savings groups. Savings items are automatically managed based on savings accounts.'
      );
    }
  }

  const [updated] = await tx
    .update(budgetItems)
    .set({ groupId: groupId || null, updatedAt: new Date() })
    .where(and(eq(budgetItems.id, itemId), itemInBudgetScope(budgetId)))
    .returning();

  return updated || null;
}

// Delete an item
export async function deleteItem(tx: DbClient, id: number, budgetId: number): Promise<boolean> {
  const existing = await tx.query.budgetItems.findFirst({
    where: eq(budgetItems.id, id),
    with: {
      year: true,
    },
  });

  if (!existing || existing.year.budgetId !== budgetId) {
    return false;
  }

  await tx.delete(budgetItems).where(and(eq(budgetItems.id, id), itemInBudgetScope(budgetId)));
  return true;
}

// Update monthly values
export async function updateMonthlyValue(
  tx: DbClient,
  itemId: number,
  month: number,
  data: {
    budget?: number;
    actual?: number;
  },
  budgetId: number
) {
  const item = await tx.query.budgetItems.findFirst({
    where: eq(budgetItems.id, itemId),
    with: {
      year: true,
    },
  });

  if (!item || item.year.budgetId !== budgetId) {
    throw new Error('Item not found or does not belong to your budget');
  }

  const existing = await tx.query.monthlyValues.findFirst({
    where: (mv, { and }) => and(eq(mv.itemId, itemId), eq(mv.month, month)),
  });

  const isCreate = !existing;
  const budgetValue = data.budget?.toString() ?? existing?.budget ?? '0';
  const actualValue = data.actual?.toString() ?? existing?.actual ?? '0';

  const [result] = await tx
    .insert(monthlyValues)
    .values({
      itemId,
      month,
      budget: budgetValue,
      actual: actualValue,
    })
    .onConflictDoUpdate({
      target: [monthlyValues.itemId, monthlyValues.month],
      set: {
        budget: budgetValue,
        actual: actualValue,
        updatedAt: new Date(),
      },
    })
    .returning();

  return {
    budget: parseFloat(result.budget),
    actual: parseFloat(result.actual),
    created: isCreate,
  };
}

// ============ SAVINGS CATEGORY MANAGEMENT ============

export async function getOrCreateSavingsGroup(tx: DbClient, budgetId: number): Promise<number> {
  const existingGroup = await tx.query.budgetGroups.findFirst({
    where: and(eq(budgetGroups.budgetId, budgetId), eq(budgetGroups.slug, SAVINGS_GROUP_SLUG)),
  });

  if (existingGroup) {
    return existingGroup.id;
  }

  const [newGroup] = await tx
    .insert(budgetGroups)
    .values({
      budgetId,
      name: SAVINGS_GROUP_NAME,
      slug: SAVINGS_GROUP_SLUG,
      type: SAVINGS_GROUP_TYPE,
      sortOrder: SAVINGS_SORT_ORDER,
    })
    .returning();

  return newGroup.id;
}

export async function createSavingsBudgetItems(
  tx: DbClient,
  savingsAccountId: number,
  savingsAccountName: string,
  savingsAccountInstitution: string | null,
  budgetId: number
): Promise<Map<number, number>> {
  const groupId = await getOrCreateSavingsGroup(tx, budgetId);

  const years = await tx.query.budgetYears.findMany({
    where: eq(budgetYears.budgetId, budgetId),
  });

  const itemName = savingsAccountInstitution
    ? `${savingsAccountName} (${savingsAccountInstitution})`
    : savingsAccountName;
  const itemSlug = `savings-${savingsAccountId}`;

  const createdItems = new Map<number, number>();

  for (const year of years) {
    const existingItem = await tx.query.budgetItems.findFirst({
      where: and(eq(budgetItems.yearId, year.id), eq(budgetItems.savingsAccountId, savingsAccountId)),
    });

    if (existingItem) {
      createdItems.set(year.id, existingItem.id);
      continue;
    }

    const newItem = await insertItemWithMonths(tx, {
      yearId: year.id,
      groupId,
      name: itemName,
      slug: itemSlug,
      sortOrder: 0,
      savingsAccountId,
    });
    createdItems.set(year.id, newItem.id);
  }

  return createdItems;
}

export async function deleteSavingsBudgetItems(tx: DbClient, savingsAccountId: number): Promise<void> {
  await tx.delete(budgetItems).where(eq(budgetItems.savingsAccountId, savingsAccountId));
}

export async function updateSavingsBudgetItemsName(
  tx: DbClient,
  savingsAccountId: number,
  newName: string,
  newInstitution: string | null
): Promise<void> {
  const itemName = newInstitution ? `${newName} (${newInstitution})` : newName;

  await tx
    .update(budgetItems)
    .set({ name: itemName, updatedAt: new Date() })
    .where(eq(budgetItems.savingsAccountId, savingsAccountId));
}

export async function createSavingsItemForYear(
  tx: DbClient,
  yearId: number,
  savingsAccountId: number,
  savingsAccountName: string,
  savingsAccountInstitution: string | null,
  budgetId: number
): Promise<number> {
  const groupId = await getOrCreateSavingsGroup(tx, budgetId);

  const itemName = savingsAccountInstitution
    ? `${savingsAccountName} (${savingsAccountInstitution})`
    : savingsAccountName;
  const itemSlug = `savings-${savingsAccountId}`;

  const existingItem = await tx.query.budgetItems.findFirst({
    where: and(
      eq(budgetItems.yearId, yearId),
      or(eq(budgetItems.slug, itemSlug), eq(budgetItems.savingsAccountId, savingsAccountId))
    ),
    columns: { id: true },
  });
  if (existingItem) {
    return existingItem.id;
  }

  const newItem = await insertItemWithMonths(tx, {
    yearId,
    groupId,
    name: itemName,
    slug: itemSlug,
    sortOrder: 0,
    savingsAccountId,
  });
  return newItem.id;
}

// Get the selected budget year for the legacy start-year API
export async function getStartYear(tx: DbClient, budgetId: number): Promise<number> {
  const budget = await tx.query.budgets.findFirst({
    where: eq(budgets.id, budgetId),
    columns: { startYear: true },
  });

  if (!budget) {
    throw new Error('Budget not found');
  }

  // Keep startYear as the parent-inheritance anchor even when that year is removed.
  const years = await getAllYears(tx, budgetId);
  return years.some((year) => year.year === budget.startYear) ? budget.startYear : (years[0]?.year ?? budget.startYear);
}
