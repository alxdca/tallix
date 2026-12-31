import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, it } from 'vitest';

it('bootstraps an empty or legacy installation only once from the server', async () => {
  const name = `setup_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1 });
  const url = new URL(process.env.MIGRATION_DATABASE_URL!);
  const appUrl = new URL(process.env.DATABASE_URL!);
  url.pathname = appUrl.pathname = `/${name}`;
  const db = postgres(url.href, { max: 1 });
  function setup(email: string) {
    return spawnSync('pnpm', ['admin:setup', email], {
      env: { ...process.env, MODE: '', DATABASE_URL: appUrl.href },
      input: 'admin-test-password\n',
      encoding: 'utf8',
    });
  }
  try {
    await admin`CREATE DATABASE ${admin(name)}`;
    await migrate(drizzle(db), { migrationsFolder: './drizzle' });
    await db`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO tallix_app`;
    await db`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO tallix_app`;

    const first = setup('owner@example.com');
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).not.toContain('admin-test-password');
    const [user] = await db`SELECT * FROM users`;
    expect(user.is_admin).toBe(true);
    expect(await bcrypt.compare('admin-test-password', user.password_hash)).toBe(true);
    expect(setup('second@example.com').status).toBe(1);
    expect(await db`SELECT id FROM users`).toHaveLength(1);

    await db`DELETE FROM users`;
    const placeholder = '00000000-0000-0000-0000-000000000001';
    await db`INSERT INTO users (id, email, password_hash) VALUES (${placeholder}, 'default@tallix.local', 'placeholder')`;
    await db`INSERT INTO budgets (user_id, description, start_year) VALUES (${placeholder}, 'Existing budget', 2025)`;
    const legacy = setup('legacy@example.com');
    expect(legacy.status, legacy.stderr).toBe(0);
    expect(await db`SELECT id, email, is_admin FROM users`).toEqual([
      { id: placeholder, email: 'legacy@example.com', is_admin: true },
    ]);
    expect(await db`SELECT description FROM budgets`).toEqual([{ description: 'Existing budget' }]);
  } finally {
    await db.end();
    await admin`DROP DATABASE IF EXISTS ${admin(name)}`;
    await admin.end();
  }
}, 20000);
