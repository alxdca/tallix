import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import bcrypt from 'bcrypt';
import express from 'express';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { errorHandler, notFoundHandler } from '../src/middleware/errorHandler.js';
import adminUsers from '../src/routes/adminUsers.js';
import auth from '../src/routes/auth.js';

const db = postgres(process.env.MIGRATION_DATABASE_URL!);
const prefix = `admin-users-${randomUUID()}`;
const adminEmail = `${prefix}-admin@example.com`;
const memberEmail = `${prefix}-member@example.com`;
const password = 'initial-password';
const users = '/admin/users';
let server: Server;
let baseUrl: string;
let admin: string;
let adminId: string;
let member: string;

async function request(method: string, path: string, token?: string, body?: object) {
  const response = await fetch(baseUrl + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

function login(email: string, value = password) {
  return request('POST', '/auth/login', undefined, { email, password: value });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', auth);
  app.use('/api/admin/users', adminUsers);
  app.use(notFoundHandler);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected an HTTP test port');
  baseUrl = `http://127.0.0.1:${address.port}/api`;

  const hash = await bcrypt.hash(password, 4);
  await db`INSERT INTO users (email, password_hash, is_admin)
    VALUES (${adminEmail}, ${hash}, true), (${memberEmail}, ${hash}, false)`;
  const { data } = await login(adminEmail);
  expect(data.user.isAdmin).toBe(true);
  admin = data.token;
  adminId = data.user.id;
  member = (await login(memberEmail)).data.token;
});

afterAll(async () => {
  server?.close();
  await db`DELETE FROM budgets WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${`${prefix}-%`})`;
  await db`DELETE FROM users WHERE email LIKE ${`${prefix}-%`}`;
  await db.end();
});

it.each([
  ['owner@example.com', '2026-02-01', true],
  ['owner@example.com', '2026-01-01', false],
  ['demo@tallix.org', '2026-02-01', false],
  ['default@tallix.local', '2026-02-01', false],
] as const)('only promotes an unambiguous original owner (%s, second signup %s)', async (email, secondSignup, promote) => {
  const migration = readFileSync(new URL('../drizzle/0038_admin_users.sql', import.meta.url), 'utf8');
  await db.begin(async (tx) => {
    // Keep both the backfill and the trigger function local to this test connection.
    await tx`SET LOCAL search_path TO pg_temp`;
    await tx`CREATE TEMP TABLE users (email text, created_at timestamp) ON COMMIT DROP`;
    await tx`INSERT INTO users VALUES (${email}, '2026-01-01'), ('second@example.com', ${secondSignup})`;
    await tx.unsafe(migration);
    const admins = await tx`SELECT email, session_version FROM users WHERE is_admin`;
    expect(admins).toEqual(promote ? [{ email, session_version: 1 }] : []);
  });
});

it('removes public registration and requires admin privileges for every management action', async () => {
  const credentials = { email: `${prefix}-blocked@example.com`, password };
  expect((await request('POST', '/auth/register', undefined, credentials)).status).toBe(404);
  const profile = await request('PATCH', '/auth/me', member, { name: 'Member', isAdmin: true });
  expect(profile.data.user.isAdmin).toBe(false);
  for (const [token, status] of [
    [undefined, 401],
    [member, 403],
  ] as const) {
    expect((await request('GET', users, token)).status).toBe(status);
    expect((await request('POST', users, token, credentials)).status).toBe(status);
    expect((await request('PATCH', `${users}/${adminId}/password`, token, { newPassword: password })).status).toBe(
      status
    );
    expect((await request('DELETE', `${users}/${adminId}`, token)).status).toBe(status);
  }
  expect(await db`SELECT id FROM users WHERE email = ${credentials.email}`).toHaveLength(0);
});

it('disables management in demo mode and rechecks roles on each request', async () => {
  try {
    vi.stubEnv('MODE', 'demo');
    expect((await request('GET', users, admin)).status).toBe(403);
    vi.unstubAllEnvs();
    await db`UPDATE users SET is_admin = false WHERE id = ${adminId}`;
    expect((await request('GET', users, admin)).status).toBe(403);
  } finally {
    vi.unstubAllEnvs();
    await db`UPDATE users SET is_admin = true WHERE id = ${adminId}`;
  }
});

it('rejects self-management and malformed target IDs', async () => {
  expect((await request('PATCH', `${users}/${adminId}/password`, admin, { newPassword: password })).status).toBe(403);
  expect((await request('DELETE', `${users}/${adminId}`, admin)).status).toBe(403);
  expect((await request('DELETE', `${users}/invalid`, admin)).status).toBe(400);
});

it('protects other admins and leaves the personal password form available', async () => {
  const email = `${prefix}-second-admin@example.com`;
  const [other] = await db`INSERT INTO users (email, password_hash, is_admin)
    VALUES (${email}, ${await bcrypt.hash(password, 4)}, true) RETURNING id`;
  const newPassword = 'another-password';
  expect((await request('DELETE', `${users}/${other.id}`, admin)).status).toBe(404);
  expect((await request('PATCH', `${users}/${other.id}/password`, admin, { newPassword })).status).toBe(404);
  const token = (await login(email)).data.token;
  const change = (currentPassword: string) =>
    request('POST', '/auth/change-password', token, { currentPassword, newPassword });
  expect((await change('wrong-password')).status).toBe(400);
  expect((await change(password)).status).toBe(200);
  expect((await login(email, newPassword)).data.user.isAdmin).toBe(true);
});

it('creates a regular user without issuing a session, then resets their password and revokes existing sessions', async () => {
  const email = `${prefix}-new@example.com`;
  expect((await request('POST', users, admin, { email: 'invalid', password })).status).toBe(400);
  expect((await request('POST', users, admin, { email, password: 'short' })).status).toBe(400);
  expect((await request('POST', users, admin, { email, password: 'é'.repeat(37) })).status).toBe(400);
  const created = await request('POST', users, admin, {
    email: email.toUpperCase(),
    password,
    name: 'New user',
    isAdmin: true,
  });
  expect(created.status).toBe(201);
  const { id } = created.data.user;
  expect(created.data).toMatchObject({ user: { email, name: 'New user', isAdmin: false } });
  expect(created.data).not.toHaveProperty('token');
  expect(created.data.user).not.toHaveProperty('passwordHash');
  expect((await request('POST', users, admin, { email, password })).status).toBe(409);
  const list = await request('GET', users, admin);
  expect(list.status).toBe(200);
  expect(list.data.users).toContainEqual(expect.objectContaining({ id, email, isAdmin: false }));
  expect(list.data.users).not.toContainEqual(expect.objectContaining({ passwordHash: expect.anything() }));
  expect(await db`SELECT id FROM budgets WHERE user_id = ${id}`).toHaveLength(1);

  const session = (await login(email)).data.token;
  expect((await request('GET', '/auth/me', session)).status).toBe(200);
  const path = `${users}/${id}/password`;
  expect((await request('PATCH', path, admin, { newPassword: 'short' })).status).toBe(400);
  const newPassword = 'replacement-password';
  expect(await request('PATCH', path, admin, { newPassword })).toEqual({ status: 200, data: { success: true } });
  expect((await request('GET', '/auth/me', session)).status).toBe(401);
  expect((await request('PATCH', '/auth/me', session, { name: 'Old session' })).status).toBe(401);
  expect((await login(email)).status).toBe(401);
  expect((await login(email, newPassword)).status).toBe(200);
  expect((await request('GET', '/auth/me', admin)).data.user.id).toBe(adminId);
});

it('deletes owned data and shares while preserving transactions in another owner’s budget', async () => {
  const email = `${prefix}-delete@example.com`;
  const { data } = await request('POST', users, admin, { email, password });
  const id = data.user.id;
  const session = (await login(email)).data.token;
  const [shared] = await db`INSERT INTO budgets (user_id, start_year) VALUES (${adminId}, 2026) RETURNING id`;
  await db`INSERT INTO budget_shares (budget_id, user_id, role) VALUES (${shared.id}, ${id}, 'write')`;
  await db`INSERT INTO budget_years (budget_id, year) VALUES (${shared.id}, 2026)`;
  await db`INSERT INTO payment_methods (user_id, name) VALUES (${adminId}, 'Checking'), (${id}, 'Checking')`;
  const entries = await db`
    INSERT INTO transactions (year_id, date, amount, accounting_month, accounting_year, payment_method_id, created_by_user_id)
    SELECT y.id, '2026-01-01', 25, 1, 2026, p.id, ${id}
    FROM budgets b JOIN budget_years y ON y.budget_id = b.id JOIN payment_methods p ON p.user_id = b.user_id
    WHERE b.user_id = ${id} OR b.id = ${shared.id}
    RETURNING id`;
  expect(entries).toHaveLength(2);
  await expect(db`UPDATE transactions SET created_by_user_id = NULL WHERE id = ${entries[0].id}`).rejects.toThrow(
    'Transaction creator cannot be changed'
  );
  expect(await request('DELETE', `${users}/${id}`, admin)).toEqual({ status: 200, data: { success: true } });
  expect((await request('GET', '/auth/me', session)).status).toBe(401);
  expect(await db`SELECT id FROM users WHERE id = ${id}`).toHaveLength(0);
  expect(await db`SELECT id FROM budgets WHERE user_id = ${id}`).toHaveLength(0);
  expect(await db`SELECT id FROM budget_shares WHERE user_id = ${id}`).toHaveLength(0);
  expect(
    await db`SELECT created_by_user_id FROM transactions WHERE id IN (${entries[0].id}, ${entries[1].id})`
  ).toEqual([{ created_by_user_id: null }]);
});
