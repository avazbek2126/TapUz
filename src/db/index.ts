import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    const parsedPoolMax = Number(process.env.SQL_POOL_MAX);
    const poolMax =
      Number.isFinite(parsedPoolMax) && parsedPoolMax >= 5 && parsedPoolMax <= 50
        ? Math.floor(parsedPoolMax)
        : 20;

    global._postgresPool = new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: poolMax,
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: 15_000,
      query_timeout: 15_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

export const pool = createPool();

export const db = drizzle(pool, { schema });

export function isTransientDbError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: string; message?: string; cause?: unknown };
  const code = String(err.code ?? '');
  const msg = String(err.message ?? '').toLowerCase();

  // PostgreSQL transient / Cloud SQL scale-to-zero wakeup & dropped socket codes
  const transientCodes = new Set([
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EPIPE',
    'ENOTFOUND',
    '57P01', // admin_shutdown
    '57P02', // crash_shutdown
    '57P03', // cannot_connect_now (starting up)
    '08000', // connection_exception
    '08001', // sqlclient_unable_to_establish_sqlconnection
    '08003', // connection_does_not_exist
    '08006', // connection_failure
  ]);

  if (transientCodes.has(code)) return true;
  if (
    msg.includes('connection terminated') ||
    msg.includes('connection reset') ||
    msg.includes('client has encountered a connection error') ||
    msg.includes('the database system is starting up') ||
    msg.includes('timeout exceeded when trying to connect')
  ) {
    return true;
  }

  return err.cause ? isTransientDbError(err.cause) : false;
}

/**
 * Retries transient PostgreSQL connection errors (e.g., Cloud SQL Developer Edition
 * waking from scale-to-zero or recycling idle connections) with short backoff.
 */
export async function withDbRetry<T>(
  operation: () => Promise<T>,
  label: string,
  maxAttempts = 3,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts && isTransientDbError(error)) {
        const delayMs = attempt === 1 ? 250 : 750;
        console.warn(
          `Transient DB error in ${label} (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export function isDeadlockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; cause?: unknown };
  if (err.code === '40P01') return true;
  return err.cause ? isDeadlockError(err.cause) : false;
}

/**
 * Retries PostgreSQL deadlocks (SQLSTATE 40P01) strictly at complete transaction boundaries.
 * Callers MUST pass an entire self-contained transaction (BEGIN..COMMIT), never partial inner statements.
 */
export async function withTransactionDeadlockRetry<T>(
  transactionOp: () => Promise<T>,
  label: string,
  maxAttempts = 3,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await transactionOp();
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts && isDeadlockError(error)) {
        const delayMs = 20 * attempt + Math.floor(Math.random() * 25);
        console.warn(
          `Deadlock (40P01) in ${label} (attempt ${attempt}/${maxAttempts}), retrying full transaction in ${delayMs}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export async function closePool(): Promise<void> {
  if (global._postgresPool) {
    try {
      await global._postgresPool.end();
    } catch {
      // Ignore errors during graceful shutdown
    } finally {
      global._postgresPool = undefined;
    }
  }
}
