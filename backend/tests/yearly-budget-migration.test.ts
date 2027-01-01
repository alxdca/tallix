import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { integer, numeric, pgTable, serial, varchar } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { expect, test } from 'vitest';
import { withTenantContext, withUserContext } from '../src/db/context.js';
import * as schema from '../src/db/schema.js';
import { createYear } from '../src/services/budget.js';
import {
  createYearlyBudget,
  getAccessibleBudget,
  listAccessibleBudgets,
  shareBudgetWithUser,
} from '../src/services/budgets.js';

const {
  users,
  budgets,
  budgetShares,
  budgetYears,
  budgetGroups,
  monthlyValues,
  transactions,
  paymentMethods,
  accountBalances,
  transfers,
  entryOrderOverrides,
  assets,
  assetValues,
} = schema;

// This fixture runs against 0031 and 0032, before budget_items had released_amount.
const budgetItems = pgTable('budget_items', {
  id: serial('id').primaryKey(),
  yearId: integer('year_id').notNull(),
  groupId: integer('group_id'),
  name: varchar('name').notNull(),
  slug: varchar('slug').notNull(),
  yearlyBudget: numeric('yearly_budget').notNull(),
  savingsAccountId: integer('savings_account_id'),
});

const here = dirname(fileURLToPath(import.meta.url));
const drizzleDir = resolve(here, '../drizzle');
const migrationSql = readFileSync(resolve(drizzleDir, '0032_split_yearly_budgets.sql'), 'utf8');

function buildSuperuserUrl(databaseName?: string) {
  const base = process.env.DATABASE_URL
    ? process.env.DATABASE_URL.replace(/tallix_app:tallix_app_secret/, 'tallix:tallix_secret')
    : `postgresql://${process.env.POSTGRES_USER || 'tallix'}:${process.env.POSTGRES_PASSWORD || 'tallix_secret'}@${process.env.DB_HOST || 'localhost'}:${process.env.DB_PORT || '5432'}/${process.env.DB_NAME || 'tallix'}`;
  if (!databaseName) return base;
  const url = new URL(base);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

async function withIsolatedMigratedDb<T>(
  fn: (db: ReturnType<typeof drizzle<typeof schema>>) => Promise<T>
): Promise<T> {
  const databaseName = `tallix_yearly_migration_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const admin = postgres(buildSuperuserUrl(), { max: 1 });
  let isolatedClient: postgres.Sql | null = null;

  try {
    await admin.unsafe(`CREATE DATABASE ${databaseName}`);
    isolatedClient = postgres(buildSuperuserUrl(databaseName), { max: 1 });

    for (const file of readdirSync(drizzleDir)
      .filter((name) => /^\d+_.*\.sql$/.test(name))
      .sort()) {
      if (file >= '0032_split_yearly_budgets.sql') break;
      await isolatedClient.unsafe(readFileSync(resolve(drizzleDir, file), 'utf8'));
    }

    return await fn(drizzle(isolatedClient, { schema }));
  } finally {
    if (isolatedClient) await isolatedClient.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
  }
}

test('yearly split migration preserves moved year data and copied shares', async () => {
  await withIsolatedMigratedDb(async (db) => {
    const [owner] = await db.execute<{ id: string }>(sql`
      INSERT INTO users (email, password_hash, name) VALUES ('yearly-migration-owner@test.com', 'hash', 'Owner') RETURNING id
    `);
    const [collaborator] = await db.execute<{ id: string }>(sql`
      INSERT INTO users (email, password_hash, name) VALUES ('yearly-migration-collab@test.com', 'hash', 'Collaborator') RETURNING id
    `);

    const [budget] = await db.execute<{ id: number }>(sql`
      INSERT INTO budgets (user_id, description, start_year)
      VALUES (${owner.id}, 'Legacy household', 9024)
      RETURNING id
    `);
    await db.insert(budgetShares).values({ budgetId: budget.id, userId: collaborator.id, role: 'write' });

    const [year2024] = await db.insert(budgetYears).values({ budgetId: budget.id, year: 9024 }).returning();
    const [year2025] = await db.insert(budgetYears).values({ budgetId: budget.id, year: 9025 }).returning();
    const [group] = await db
      .insert(budgetGroups)
      .values({ budgetId: budget.id, name: 'Housing', slug: 'housing', type: 'expense', sortOrder: 0 })
      .returning();
    const [movedItem] = await db
      .insert(budgetItems)
      .values({ yearId: year2024.id, groupId: group.id, name: 'Rent', slug: 'rent', yearlyBudget: '1200.00' })
      .returning();
    const [keptItem] = await db
      .insert(budgetItems)
      .values({ yearId: year2025.id, groupId: group.id, name: 'Rent', slug: 'rent', yearlyBudget: '1300.00' })
      .returning();

    const [account] = await db.insert(paymentMethods).values({ userId: owner.id, name: 'Checking' }).returning();
    const [savingsAccount] = await db
      .insert(paymentMethods)
      .values({ userId: owner.id, name: 'Savings', isSavingsAccount: true, savingsType: 'epargne' })
      .returning();
    const [movedSavingsItem] = await db
      .insert(budgetItems)
      .values({
        yearId: year2024.id,
        groupId: group.id,
        name: 'Emergency fund',
        slug: 'emergency-fund',
        yearlyBudget: '2400.00',
        savingsAccountId: savingsAccount.id,
      })
      .returning();
    const [movedMonthlyValue] = await db
      .insert(monthlyValues)
      .values({ itemId: movedItem.id, month: 1, budget: '100.00', actual: '90.00' })
      .returning();
    const [movedSavingsMonthlyValue] = await db
      .insert(monthlyValues)
      .values({ itemId: movedSavingsItem.id, month: 2, budget: '200.00', actual: '180.00' })
      .returning();
    const [transaction] = await db
      .insert(transactions)
      .values({
        yearId: year2024.id,
        itemId: movedItem.id,
        date: '9024-01-02',
        amount: '100.00',
        paymentMethodId: account.id,
        accountingMonth: 1,
        accountingYear: 9024,
        createdByUserId: owner.id,
      })
      .returning();
    const [balance] = await db.execute<{ id: number }>(sql`
      INSERT INTO account_balances (year_id, payment_method_id, initial_balance)
      VALUES (${year2024.id}, ${account.id}, '345.67')
      RETURNING id
    `);
    // This fixture deliberately uses the schema before migration 0032.
    const [transfer] = await db.execute<{ id: number }>(sql`
      INSERT INTO transfers (year_id, date, amount, description, source_account_id, destination_account_id, accounting_month, accounting_year)
      VALUES (${year2024.id}, '9024-02-03', '50.25', 'Move to savings', ${account.id}, ${savingsAccount.id}, 2, 9024)
      RETURNING id
    `);
    const [transactionOrder] = await db
      .insert(entryOrderOverrides)
      .values({ yearId: year2024.id, entryType: 'transaction', entryId: transaction.id, sortOffset: -1 })
      .returning();
    const [transferOrder] = await db
      .insert(entryOrderOverrides)
      .values({ yearId: year2024.id, entryType: 'transfer', entryId: transfer.id, sortOffset: 2 })
      .returning();

    const [parentAsset] = await db
      .insert(assets)
      .values({ budgetId: budget.id, name: 'Real Estate', sortOrder: 1 })
      .returning();
    const [childAsset] = await db
      .insert(assets)
      .values({ budgetId: budget.id, name: 'Apartment', sortOrder: 2, parentAssetId: parentAsset.id })
      .returning();
    const [movedAssetValue] = await db
      .insert(assetValues)
      .values({ assetId: childAsset.id, yearId: year2024.id, value: '250000.00' })
      .returning();
    const [keptAssetValue] = await db
      .insert(assetValues)
      .values({ assetId: childAsset.id, yearId: year2025.id, value: '260000.00' })
      .returning();

    await db.execute(sql.raw(migrationSql));

    const ownerBudgets = await db
      .select({ id: budgets.id, startYear: budgets.startYear })
      .from(budgets)
      .where(eq(budgets.userId, owner.id))
      .orderBy(budgets.startYear);
    expect(ownerBudgets.map((row) => row.startYear)).toEqual([9024, 9025]);

    const movedBudget = ownerBudgets[0];
    const originalBudget = ownerBudgets[1];
    expect(originalBudget.id).toBe(budget.id);
    expect(originalBudget.startYear).toBe(9025);
    expect(movedBudget.id).not.toBe(budget.id);
    const movedShares = await db.select().from(budgetShares).where(eq(budgetShares.budgetId, movedBudget.id));
    expect(movedShares).toMatchObject([{ userId: collaborator.id, role: 'write' }]);

    const [movedYear] = await db.select().from(budgetYears).where(eq(budgetYears.id, year2024.id));
    expect(movedYear.budgetId).toBe(movedBudget.id);
    const [keptYear] = await db.select().from(budgetYears).where(eq(budgetYears.id, year2025.id));
    expect(keptYear.budgetId).toBe(originalBudget.id);

    const [updatedMovedItem] = await db.select().from(budgetItems).where(eq(budgetItems.id, movedItem.id));
    const [movedGroup] = await db.select().from(budgetGroups).where(eq(budgetGroups.id, updatedMovedItem.groupId!));
    const [updatedMovedSavingsItem] = await db
      .select()
      .from(budgetItems)
      .where(eq(budgetItems.id, movedSavingsItem.id));
    const [updatedKeptItem] = await db.select().from(budgetItems).where(eq(budgetItems.id, keptItem.id));
    const [originalGroup] = await db.select().from(budgetGroups).where(eq(budgetGroups.id, group.id));
    expect({
      movedItem: {
        id: updatedMovedItem.id,
        yearId: updatedMovedItem.yearId,
        groupChanged: updatedMovedItem.groupId !== group.id,
        groupBudgetId: movedGroup.budgetId,
        yearlyBudget: updatedMovedItem.yearlyBudget,
      },
      movedSavingsItem: {
        id: updatedMovedSavingsItem.id,
        yearId: updatedMovedSavingsItem.yearId,
        groupId: updatedMovedSavingsItem.groupId,
        savingsAccountId: updatedMovedSavingsItem.savingsAccountId,
        yearlyBudget: updatedMovedSavingsItem.yearlyBudget,
      },
      keptItem: {
        id: updatedKeptItem.id,
        yearId: updatedKeptItem.yearId,
        groupId: updatedKeptItem.groupId,
        groupBudgetId: originalGroup.budgetId,
      },
    }).toEqual({
      movedItem: {
        id: movedItem.id,
        yearId: year2024.id,
        groupChanged: true,
        groupBudgetId: movedBudget.id,
        yearlyBudget: '1200.00',
      },
      movedSavingsItem: {
        id: movedSavingsItem.id,
        yearId: year2024.id,
        groupId: movedGroup.id,
        savingsAccountId: savingsAccount.id,
        yearlyBudget: '2400.00',
      },
      keptItem: {
        id: keptItem.id,
        yearId: year2025.id,
        groupId: group.id,
        groupBudgetId: originalBudget.id,
      },
    });

    const [updatedMovedMonthlyValue] = await db
      .select()
      .from(monthlyValues)
      .where(eq(monthlyValues.id, movedMonthlyValue.id));
    const [updatedMovedSavingsMonthlyValue] = await db
      .select()
      .from(monthlyValues)
      .where(eq(monthlyValues.id, movedSavingsMonthlyValue.id));
    expect([
      {
        id: updatedMovedMonthlyValue.id,
        itemId: updatedMovedMonthlyValue.itemId,
        month: updatedMovedMonthlyValue.month,
        budget: updatedMovedMonthlyValue.budget,
        actual: updatedMovedMonthlyValue.actual,
      },
      {
        id: updatedMovedSavingsMonthlyValue.id,
        itemId: updatedMovedSavingsMonthlyValue.itemId,
        month: updatedMovedSavingsMonthlyValue.month,
        budget: updatedMovedSavingsMonthlyValue.budget,
        actual: updatedMovedSavingsMonthlyValue.actual,
      },
    ]).toEqual([
      { id: movedMonthlyValue.id, itemId: movedItem.id, month: 1, budget: '100.00', actual: '90.00' },
      {
        id: movedSavingsMonthlyValue.id,
        itemId: movedSavingsItem.id,
        month: 2,
        budget: '200.00',
        actual: '180.00',
      },
    ]);

    const [updatedTransaction] = await db.select().from(transactions).where(eq(transactions.id, transaction.id));
    const [updatedBalance] = await db
      .select({
        id: accountBalances.id,
        yearId: accountBalances.yearId,
        paymentMethodId: accountBalances.paymentMethodId,
        initialBalance: accountBalances.initialBalance,
      })
      .from(accountBalances)
      .where(eq(accountBalances.id, balance.id));
    const [updatedTransfer] = await db
      .select({
        id: transfers.id,
        yearId: transfers.yearId,
        amount: transfers.amount,
        sourceAccountId: transfers.sourceAccountId,
        destinationAccountId: transfers.destinationAccountId,
      })
      .from(transfers)
      .where(eq(transfers.id, transfer.id));
    const movedOrderRows = await db
      .select()
      .from(entryOrderOverrides)
      .where(eq(entryOrderOverrides.yearId, year2024.id))
      .orderBy(entryOrderOverrides.entryType);
    expect({
      transaction: {
        id: updatedTransaction.id,
        yearId: updatedTransaction.yearId,
        itemId: updatedTransaction.itemId,
        amount: updatedTransaction.amount,
      },
      balance: {
        id: updatedBalance.id,
        yearId: updatedBalance.yearId,
        paymentMethodId: updatedBalance.paymentMethodId,
        initialBalance: updatedBalance.initialBalance,
      },
      transfer: {
        id: updatedTransfer.id,
        yearId: updatedTransfer.yearId,
        amount: updatedTransfer.amount,
        sourceAccountId: updatedTransfer.sourceAccountId,
        destinationAccountId: updatedTransfer.destinationAccountId,
      },
      orderOverrides: movedOrderRows.map((row) => ({
        id: row.id,
        entryType: row.entryType,
        entryId: row.entryId,
        sortOffset: row.sortOffset,
      })),
    }).toEqual({
      transaction: { id: transaction.id, yearId: year2024.id, itemId: movedItem.id, amount: '100.00' },
      balance: { id: balance.id, yearId: year2024.id, paymentMethodId: account.id, initialBalance: '345.67' },
      transfer: {
        id: transfer.id,
        yearId: year2024.id,
        amount: '50.25',
        sourceAccountId: account.id,
        destinationAccountId: savingsAccount.id,
      },
      orderOverrides: [
        { id: transactionOrder.id, entryType: 'transaction', entryId: transaction.id, sortOffset: -1 },
        { id: transferOrder.id, entryType: 'transfer', entryId: transfer.id, sortOffset: 2 },
      ],
    });

    const [movedValue] = await db.select().from(assetValues).where(eq(assetValues.yearId, year2024.id));
    const [movedChildAsset] = await db.select().from(assets).where(eq(assets.id, movedValue.assetId));
    const [movedParentAsset] = await db.select().from(assets).where(eq(assets.id, movedChildAsset.parentAssetId!));
    const [updatedKeptValue] = await db.select().from(assetValues).where(eq(assetValues.id, keptAssetValue.id));
    const [updatedOriginalChildAsset] = await db.select().from(assets).where(eq(assets.id, childAsset.id));
    expect({
      movedValue: {
        id: movedValue.id,
        value: movedValue.value,
        yearId: movedValue.yearId,
        assetChanged: movedValue.assetId !== childAsset.id,
      },
      movedChildAsset: {
        budgetId: movedChildAsset.budgetId,
        name: movedChildAsset.name,
        parentAssetId: movedChildAsset.parentAssetId,
      },
      movedParentAsset: {
        budgetId: movedParentAsset.budgetId,
        name: movedParentAsset.name,
        parentAssetId: movedParentAsset.parentAssetId,
      },
      keptValue: {
        id: updatedKeptValue.id,
        assetId: updatedKeptValue.assetId,
        yearId: updatedKeptValue.yearId,
        value: updatedKeptValue.value,
      },
      originalChildAsset: {
        id: updatedOriginalChildAsset.id,
        budgetId: updatedOriginalChildAsset.budgetId,
        parentAssetId: updatedOriginalChildAsset.parentAssetId,
      },
    }).toEqual({
      movedValue: { id: movedAssetValue.id, value: '250000.00', yearId: year2024.id, assetChanged: true },
      movedChildAsset: {
        budgetId: movedBudget.id,
        name: 'Apartment',
        parentAssetId: movedParentAsset.id,
      },
      movedParentAsset: {
        budgetId: movedBudget.id,
        name: 'Real Estate',
        parentAssetId: null,
      },
      keptValue: { id: keptAssetValue.id, assetId: childAsset.id, yearId: year2025.id, value: '260000.00' },
      originalChildAsset: {
        id: childAsset.id,
        budgetId: originalBudget.id,
        parentAssetId: parentAsset.id,
      },
    });
  });
});

test('yearly split migration keeps the current calendar year on the original budget id when a future year exists', async () => {
  await withIsolatedMigratedDb(async (db) => {
    const [{ currentYear }] = await db.execute<{ currentYear: number }>(
      sql`SELECT EXTRACT(YEAR FROM now())::integer AS "currentYear"`
    );
    const [owner] = await db.execute<{ id: string }>(sql`
      INSERT INTO users (email, password_hash, name) VALUES ('yearly-migration-current-owner@test.com', 'hash', 'Owner') RETURNING id
    `);
    const [budget] = await db.execute<{ id: number }>(sql`
      INSERT INTO budgets (user_id, description, start_year)
      VALUES (${owner.id}, 'Current year wins', ${currentYear - 1})
      RETURNING id
    `);
    const [pastYear] = await db
      .insert(budgetYears)
      .values({ budgetId: budget.id, year: currentYear - 1 })
      .returning();
    const [keptCurrentYear] = await db
      .insert(budgetYears)
      .values({ budgetId: budget.id, year: currentYear })
      .returning();
    const [futureYear] = await db
      .insert(budgetYears)
      .values({ budgetId: budget.id, year: currentYear + 1 })
      .returning();

    await db.execute(sql.raw(migrationSql));

    const migratedBudgets = await db
      .select({ id: budgets.id, startYear: budgets.startYear })
      .from(budgets)
      .where(eq(budgets.userId, owner.id));
    const [updatedOriginalBudget] = migratedBudgets.filter((row) => row.id === budget.id);
    const [updatedPastYear] = await db.select().from(budgetYears).where(eq(budgetYears.id, pastYear.id));
    const [updatedCurrentYear] = await db.select().from(budgetYears).where(eq(budgetYears.id, keptCurrentYear.id));
    const [updatedFutureYear] = await db.select().from(budgetYears).where(eq(budgetYears.id, futureYear.id));

    expect({
      budgetCount: migratedBudgets.length,
      originalBudget: { id: updatedOriginalBudget.id, startYear: updatedOriginalBudget.startYear },
      currentYearBudgetId: updatedCurrentYear.budgetId,
    }).toEqual({
      budgetCount: 3,
      originalBudget: { id: budget.id, startYear: currentYear },
      currentYearBudgetId: budget.id,
    });
    expect(updatedPastYear.budgetId).not.toBe(budget.id);
    expect(updatedFutureYear.budgetId).not.toBe(budget.id);
    expect(updatedPastYear.budgetId).not.toBe(updatedFutureYear.budgetId);
  });
});

test('same-year budgets remain independently shareable under RLS', async () => {
  const superuserClient = postgres(buildSuperuserUrl(), { max: 1 });
  const superuserDb = drizzle(superuserClient, { schema });
  const ownerEmail = `yearly-share-owner-${Date.now()}@test.com`;
  const collaboratorEmail = `yearly-share-collab-${Date.now()}@test.com`;
  try {
    const [owner] = await superuserDb.insert(users).values({ email: ownerEmail, passwordHash: 'hash' }).returning();
    const [collaborator] = await superuserDb
      .insert(users)
      .values({ email: collaboratorEmail, passwordHash: 'hash' })
      .returning();

    const budgetA = await withUserContext(owner.id, (tx) => createYearlyBudget(tx, owner.id, 9040, 'A'));
    const budgetB = await withUserContext(owner.id, (tx) => createYearlyBudget(tx, owner.id, 9040, 'B'));

    await withTenantContext(owner.id, budgetA.id, (tx) =>
      shareBudgetWithUser(tx, budgetA.id, owner.id, collaboratorEmail, 'read')
    );

    await expect(
      withUserContext(collaborator.id, (tx) => getAccessibleBudget(tx, collaborator.id, budgetA.id))
    ).resolves.toMatchObject({ role: 'read' });
    await expect(
      withUserContext(collaborator.id, (tx) => getAccessibleBudget(tx, collaborator.id, budgetB.id))
    ).resolves.toBeNull();

    await superuserDb
      .update(budgetShares)
      .set({ role: 'write' })
      .where(sql`budget_id = ${budgetA.id} AND user_id = ${collaborator.id}`);

    await expect(
      withUserContext(collaborator.id, (tx) => getAccessibleBudget(tx, collaborator.id, budgetA.id))
    ).resolves.toMatchObject({ role: 'write' });
    await expect(
      withUserContext(collaborator.id, (tx) => getAccessibleBudget(tx, collaborator.id, budgetB.id))
    ).resolves.toBeNull();

    await superuserDb.delete(budgetShares).where(sql`budget_id = ${budgetA.id} AND user_id = ${collaborator.id}`);

    await expect(
      withUserContext(collaborator.id, (tx) => getAccessibleBudget(tx, collaborator.id, budgetA.id))
    ).resolves.toBeNull();
    await expect(
      withUserContext(collaborator.id, (tx) => getAccessibleBudget(tx, collaborator.id, budgetB.id))
    ).resolves.toBeNull();
  } finally {
    await superuserDb.delete(users).where(sql`email IN (${ownerEmail}, ${collaboratorEmail})`);
    await superuserClient.end();
  }
});

test('accessible budget listing loads years for owned and shared budgets under RLS', async () => {
  const superuserClient = postgres(buildSuperuserUrl(), { max: 1 });
  const superuserDb = drizzle(superuserClient, { schema });
  const ownerEmail = `yearly-list-owner-${Date.now()}@test.com`;
  const collaboratorEmail = `yearly-list-collab-${Date.now()}@test.com`;
  try {
    const [owner] = await superuserDb.insert(users).values({ email: ownerEmail, passwordHash: 'hash' }).returning();
    const [collaborator] = await superuserDb
      .insert(users)
      .values({ email: collaboratorEmail, passwordHash: 'hash' })
      .returning();

    const household = await withUserContext(owner.id, (tx) => createYearlyBudget(tx, owner.id, 9050, 'Household'));
    const personal = await withUserContext(owner.id, (tx) => createYearlyBudget(tx, owner.id, 9052, 'Personal'));
    await superuserDb.insert(budgetYears).values({ budgetId: household.id, year: 9051 });

    await withTenantContext(owner.id, household.id, (tx) =>
      shareBudgetWithUser(tx, household.id, owner.id, collaboratorEmail, 'read')
    );

    const ownerBudgets = await withUserContext(owner.id, (tx) => listAccessibleBudgets(tx, owner.id));
    expect(ownerBudgets.find((budget) => budget.id === household.id)?.years).toEqual([9050, 9051]);
    expect(ownerBudgets.find((budget) => budget.id === personal.id)?.years).toEqual([9052]);

    const collaboratorBudgets = await withUserContext(collaborator.id, (tx) =>
      listAccessibleBudgets(tx, collaborator.id)
    );
    expect(collaboratorBudgets).toHaveLength(1);
    expect(collaboratorBudgets[0]).toMatchObject({
      id: household.id,
      role: 'read',
      years: [9050, 9051],
    });
  } finally {
    await superuserDb.delete(users).where(sql`email IN (${ownerEmail}, ${collaboratorEmail})`);
    await superuserClient.end();
  }
});

test('top-level write shares allow creating future years while read shares only list them', async () => {
  const superuserClient = postgres(buildSuperuserUrl(), { max: 1 });
  const superuserDb = drizzle(superuserClient, { schema });
  const ownerEmail = `yearly-write-share-owner-${Date.now()}@test.com`;
  const collaboratorEmail = `yearly-write-share-collab-${Date.now()}@test.com`;
  try {
    const [owner] = await superuserDb.insert(users).values({ email: ownerEmail, passwordHash: 'hash' }).returning();
    const [collaborator] = await superuserDb
      .insert(users)
      .values({ email: collaboratorEmail, passwordHash: 'hash' })
      .returning();

    const household = await withUserContext(owner.id, (tx) => createYearlyBudget(tx, owner.id, 9060, 'Household'));
    const personal = await withUserContext(owner.id, (tx) => createYearlyBudget(tx, owner.id, 9065, 'Personal'));

    await withTenantContext(owner.id, household.id, (tx) =>
      shareBudgetWithUser(tx, household.id, owner.id, collaboratorEmail, 'write')
    );
    await withTenantContext(collaborator.id, household.id, (tx) => createYear(tx, 9061, 0, household.id, owner.id));

    await superuserDb
      .update(budgetShares)
      .set({ role: 'read' })
      .where(sql`budget_id = ${household.id} AND user_id = ${collaborator.id}`);

    const collaboratorBudgets = await withUserContext(collaborator.id, (tx) =>
      listAccessibleBudgets(tx, collaborator.id)
    );
    expect(collaboratorBudgets).toHaveLength(1);
    expect(collaboratorBudgets[0]).toMatchObject({
      id: household.id,
      role: 'read',
      years: [9060, 9061],
    });
    expect(collaboratorBudgets.some((budget) => budget.id === personal.id)).toBe(false);

    await expect(
      withTenantContext(collaborator.id, household.id, (tx) => createYear(tx, 9062, 0, household.id, owner.id))
    ).rejects.toThrow();
  } finally {
    await superuserDb.delete(users).where(sql`email IN (${ownerEmail}, ${collaboratorEmail})`);
    await superuserClient.end();
  }
});
