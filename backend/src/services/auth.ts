import bcrypt from 'bcrypt';
import { and, eq, sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../config/security.js';
import { withUserContext } from '../db/context.js';
import { rawDb as db } from '../db/index.js';
import { budgets, users } from '../db/schema.js';
import { AppError } from '../middleware/errorHandler.js';
import { getOrCreateDefaultBudget } from './budgets.js';

const DEFAULT_USER_ID = '00000000-0000-0000-0000-000000000001';
const DEFAULT_USER_EMAIL = 'default@tallix.local';
const DEMO_EMAIL = 'demo@tallix.org';

const managedFields = { id: users.id, email: users.email, name: users.name, isAdmin: users.isAdmin };
const profileFields = { ...managedFields, language: users.language, country: users.country };

export type AuthUser = Pick<typeof users.$inferSelect, keyof typeof profileFields>;

export async function login(email: string, password: string) {
  const [record] = await db
    .select({ ...profileFields, passwordHash: users.passwordHash, sessionVersion: users.sessionVersion })
    .from(users)
    .where(eq(users.email, email.toLowerCase()));

  if (!record || record.email === DEFAULT_USER_EMAIL || !(await bcrypt.compare(password, record.passwordHash))) {
    throw new Error('Invalid email or password');
  }

  const { passwordHash: _hash, sessionVersion, ...user } = record;
  const token = jwt.sign({ userId: user.id, email: user.email, sessionVersion }, getJwtSecret(), { expiresIn: '7d' });
  return { user, token };
}

export async function getSessionUser(token: string): Promise<AuthUser | null> {
  const decoded = jwt.verify(token, getJwtSecret());
  if (typeof decoded === 'string' || typeof decoded.userId !== 'string') return null;
  // Tokens issued before session versioning are valid until the first reset.
  const [user] = await db
    .select(profileFields)
    .from(users)
    .where(and(eq(users.id, decoded.userId), eq(users.sessionVersion, decoded.sessionVersion ?? 0)));
  return user ?? null;
}

export function listUsers() {
  return db.select(managedFields).from(users).orderBy(users.email);
}

function hashNewPassword(password: unknown) {
  if (typeof password !== 'string' || password.length < 8) {
    throw new AppError(400, 'Password must be at least 8 characters', { code: 'AUTH_PASSWORD_MIN' });
  }
  if (Buffer.byteLength(password) > 72) {
    throw new AppError(400, 'Password exceeds 72 bytes', { code: 'AUTH_PASSWORD_MAX' });
  }
  return bcrypt.hash(password, 10);
}

export async function createUser(email: unknown, password: unknown, name?: unknown, initialAdmin = false) {
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (
    normalizedEmail.length > 255 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) ||
    [DEFAULT_USER_EMAIL, DEMO_EMAIL].includes(normalizedEmail)
  ) {
    throw new AppError(400, 'Invalid email address', { code: 'AUTH_INVALID_EMAIL' });
  }
  if (name != null && (typeof name !== 'string' || name.length > 255)) {
    throw new AppError(400, 'Invalid name');
  }
  const fields = {
    email: normalizedEmail,
    passwordHash: await hashNewPassword(password),
    name: name?.trim() || null,
    language: 'en',
    isAdmin: initialAdmin,
  };

  return db.transaction(async (tx) => {
    // Only the server-side setup command can take this path.
    let claimPlaceholder = false;
    if (initialAdmin) {
      await tx.execute(sql`LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`);
      const existing = await tx.select({ id: users.id, email: users.email, isAdmin: users.isAdmin }).from(users);
      if (existing.some((user) => user.isAdmin) || process.env.MODE === 'demo') {
        throw new AppError(403, 'First administrator setup is unavailable');
      }
      claimPlaceholder = existing.some((user) => user.id === DEFAULT_USER_ID && user.email === DEFAULT_USER_EMAIL);
    }

    if (claimPlaceholder) {
      await tx.execute(sql`SELECT set_config('app.user_id', ${DEFAULT_USER_ID}, true)`);
    }
    const [user] = claimPlaceholder
      ? await tx
          .update(users)
          .set({ ...fields, updatedAt: new Date() })
          .where(eq(users.id, DEFAULT_USER_ID))
          .returning(managedFields)
      : await tx.insert(users).values(fields).onConflictDoNothing().returning(managedFields);
    if (!user) {
      throw new AppError(409, 'Email already registered', { code: 'AUTH_EMAIL_EXISTS' });
    }

    await tx.execute(sql`SELECT set_config('app.user_id', ${user.id}, true)`);
    await getOrCreateDefaultBudget(tx, user.id);
    return user;
  });
}

export async function resetUserPassword(userId: string, password: unknown) {
  const passwordHash = await hashNewPassword(password);
  const [updated] = await withUserContext(userId, (tx) =>
    tx
      .update(users)
      .set({ passwordHash, sessionVersion: sql`${users.sessionVersion} + 1`, updatedAt: new Date() })
      .where(and(eq(users.id, userId), eq(users.isAdmin, false)))
      .returning({ id: users.id })
  );
  if (!updated) throw new AppError(404, 'User not found', { code: 'AUTH_USER_NOT_FOUND' });
}

export async function deleteUser(userId: string) {
  await withUserContext(userId, async (tx) => {
    const [target] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.isAdmin, false)))
      .for('update');
    if (!target) throw new AppError(404, 'User not found', { code: 'AUTH_USER_NOT_FOUND' });

    // Remove owned transactions before their payment methods (ON DELETE RESTRICT).
    await tx.delete(budgets).where(eq(budgets.userId, userId));
    await tx.delete(users).where(eq(users.id, userId));
  });
}

export async function updateUser(
  userId: string,
  updates: { name?: string; language?: string; country?: string }
): Promise<AuthUser> {
  const [user] = await withUserContext(userId, (tx) =>
    tx
      .update(users)
      .set({
        ...(updates.name !== undefined && { name: updates.name || null }),
        ...(updates.language !== undefined && { language: updates.language }),
        ...(updates.country !== undefined && { country: updates.country || null }),
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId))
      .returning(profileFields)
  );
  if (!user) throw new Error('User not found');
  return user;
}

export async function changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
  await withUserContext(userId, async (tx) => {
    const [user] = await tx
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
    if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      throw new Error('Invalid current password');
    }
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await tx.update(users).set({ passwordHash, updatedAt: new Date() }).where(eq(users.id, userId));
  });
}
