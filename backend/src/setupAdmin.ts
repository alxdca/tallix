import { readFileSync } from 'node:fs';
import { db } from './db/index.js';
import { AppError } from './middleware/errorHandler.js';
import { createUser } from './services/auth.js';

// Run locally on the server. Keep the password out of command history and process arguments.
try {
  if (process.stdin.isTTY || !process.argv[2]) {
    throw new AppError(400, 'Provide the administrator email as an argument and pipe the password through stdin.');
  }
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  await createUser(process.argv[2], password, undefined, true);
  console.log('Administrator created. Sign in to Tallix to manage users.');
} catch (error) {
  console.error(
    error instanceof AppError ? error.message : 'Setup failed. Check the database connection and migrations.'
  );
  process.exitCode = 1;
} finally {
  await db.$client.end();
}
