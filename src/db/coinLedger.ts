import crypto from 'node:crypto';
import type { db } from './index.ts';
import { coinTransactions } from './schema.ts';

export type CoinTxType = 'income' | 'expense';

export type CoinTxCategory =
  | 'tap'
  | 'referral'
  | 'task'
  | 'daily'
  | 'achievement'
  | 'admin_reward'
  | 'upgrade'
  | 'adjustment';

export interface RecordCoinTxParams {
  userId: string;
  txType: CoinTxType;
  category: CoinTxCategory;
  amount: number;
  balanceAfter: number;
  description: string;
  reason?: string;
  sourceTable?: string | null;
  sourceId?: string | null;
  idempotencyKey: string;
  createdAt?: Date;
}

type DrizzleTx = Parameters<Parameters<typeof db.transaction>[0]>[0] | typeof db;

/**
 * Atomically records a single TapCoin transaction inside an active database transaction.
 * Uses a PostgreSQL unique constraint on (user_id, idempotency_key) with ON CONFLICT DO NOTHING
 * so duplicate or retried requests can never produce duplicate ledger entries.
 */
export async function recordCoinTransactionInTx(
  tx: DrizzleTx,
  params: RecordCoinTxParams,
): Promise<string | null> {
  const safeAmount = Math.floor(Number(params.amount));
  if (!Number.isFinite(safeAmount) || safeAmount <= 0) {
    return null;
  }
  const safeBalanceAfter = Math.max(0, Math.floor(Number(params.balanceAfter) || 0));
  const id = `ctx_${crypto.randomBytes(6).toString('hex')}`;

  const inserted = await tx
    .insert(coinTransactions)
    .values({
      id,
      userId: params.userId,
      txType: params.txType,
      category: params.category,
      amount: safeAmount,
      balanceAfter: safeBalanceAfter,
      description: params.description.trim().slice(0, 180) || 'TapCoin amali',
      reason: (params.reason ?? '').trim().slice(0, 240),
      sourceTable: params.sourceTable ?? null,
      sourceId: params.sourceId ?? null,
      idempotencyKey: params.idempotencyKey.trim().slice(0, 160),
      createdAt: params.createdAt ?? new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: coinTransactions.id });

  return inserted[0]?.id ?? null;
}
