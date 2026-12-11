import crypto from 'node:crypto';
import { and, desc, eq, ilike, ne, or, sql } from 'drizzle-orm';
import { db, withDbRetry, withTransactionDeadlockRetry } from './index.ts';
import {
  adminAuditLogs,
  adminUserRewards,
  rewardClaims,
  users,
  type AdminUserRewardRecord,
} from './schema.ts';
import {
  formatPublicRewardRecipientLabel,
  publishRewardAnnouncementToChannel,
  REWARD_ANNOUNCEMENT_CHANNEL,
} from '../../server/telegramBot.ts';
import { recordCoinTransactionInTx } from './coinLedger.ts';

export const MIN_ADMIN_REWARD_AMOUNT = 1;
export const MAX_ADMIN_REWARD_AMOUNT = 10_000_000;

export interface AdminUserSearchResult {
  id: string;
  telegramId: string | null;
  username: string | null;
  firstName: string;
  balance: number;
  status: string;
  isTelegramVerified: boolean;
  createdAt: string;
}

export interface AdminUserRewardEntry {
  id: string;
  transactionRef: string;
  adminTelegramId: string;
  recipientUserId: string;
  recipientTelegramId: string | null;
  recipientUsername: string | null;
  recipientPublicLabel: string;
  recipientFirstName: string | null;
  amount: number;
  reason: string;
  announcementChannel: string;
  announcementStatus: 'pending' | 'sent' | 'failed';
  announcementMessageId: number | null;
  announcementError: string | null;
  announcementAttempts: number;
  announcedAt: string | null;
  createdAt: string;
}

function serializeRewardRecord(
  row: AdminUserRewardRecord,
  recipientFirstName: string | null = null,
): AdminUserRewardEntry {
  const status: 'pending' | 'sent' | 'failed' =
    row.announcementStatus === 'sent'
      ? 'sent'
      : row.announcementStatus === 'failed'
        ? 'failed'
        : 'pending';

  return {
    id: row.id,
    transactionRef: row.transactionRef,
    adminTelegramId: row.adminTelegramId,
    recipientUserId: row.recipientUserId,
    recipientTelegramId: row.recipientTelegramId,
    recipientUsername: row.recipientUsername,
    recipientPublicLabel: formatPublicRewardRecipientLabel(row.recipientUsername),
    recipientFirstName,
    amount: row.amount,
    reason: row.reason,
    announcementChannel: row.announcementChannel,
    announcementStatus: status,
    announcementMessageId: row.announcementMessageId,
    announcementError: row.announcementError,
    announcementAttempts: row.announcementAttempts,
    announcedAt: row.announcedAt ? row.announcedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Safely searches registered non-removed users by Telegram ID or Telegram username.
 * Parameterized Drizzle queries only.
 */
export async function searchUsersForAdminReward(rawQuery: string): Promise<AdminUserSearchResult[]> {
  const trimmed = rawQuery.trim().slice(0, 64);
  if (!trimmed) {
    // Return latest active/registered users for quick browse when query is empty
    const recent = await db
      .select()
      .from(users)
      .where(ne(users.status, 'removed'))
      .orderBy(desc(users.lastActiveAt))
      .limit(15);

    return recent.map((u) => ({
      id: u.id,
      telegramId: u.telegramId,
      username: u.username,
      firstName: u.firstName,
      balance: u.balance,
      status: u.status,
      isTelegramVerified: u.isTelegramVerified,
      createdAt: u.createdAt.toISOString(),
    }));
  }

  const normalizedUsername = trimmed.replace(/^@+/, '');
  const escapedForLike = normalizedUsername.replace(/[%_\\]/g, '\\$&');
  const likePattern = `%${escapedForLike}%`;
  const isDigits = /^\d{1,20}$/.test(trimmed);

  const condition = isDigits
    ? or(
        eq(users.telegramId, trimmed),
        ilike(users.telegramId, `${trimmed}%`),
        ilike(users.username, likePattern),
      )
    : or(
        ilike(users.username, likePattern),
        ilike(users.firstName, likePattern),
        eq(users.telegramId, normalizedUsername),
      );

  const matched = await db
    .select()
    .from(users)
    .where(and(ne(users.status, 'removed'), condition))
    .orderBy(desc(users.lastActiveAt))
    .limit(25);

  const lowerNeedle = normalizedUsername.toLowerCase();
  const sorted = [...matched].sort((a, b) => {
    const aExact =
      a.telegramId === trimmed || (a.username ?? '').toLowerCase() === lowerNeedle ? 1 : 0;
    const bExact =
      b.telegramId === trimmed || (b.username ?? '').toLowerCase() === lowerNeedle ? 1 : 0;
    if (bExact !== aExact) return bExact - aExact;
    return b.lastActiveAt.getTime() - a.lastActiveAt.getTime();
  });

  return sorted.slice(0, 20).map((u) => ({
    id: u.id,
    telegramId: u.telegramId,
    username: u.username,
    firstName: u.firstName,
    balance: u.balance,
    status: u.status,
    isTelegramVerified: u.isTelegramVerified,
    createdAt: u.createdAt.toISOString(),
  }));
}

export type IssueAdminRewardResult =
  | {
      ok: true;
      duplicate: boolean;
      reward: AdminUserRewardEntry;
      recipient: {
        id: string;
        telegramId: string | null;
        username: string | null;
        firstName: string;
        previousBalance: number;
        newBalance: number;
      };
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

/**
 * Atomically credits a manual admin reward to ONLY the selected user's existing balance
 * inside a single PostgreSQL transaction with idempotency protection (unique transaction_ref),
 * then publishes the privacy-safe announcement to @tapuz_news without ever reversing or duplicating credit.
 */
export async function issueAdminUserReward(params: {
  adminTelegramId: string;
  adminActor: string;
  recipientUserId: string;
  amount: unknown;
  reason: unknown;
  transactionRef?: unknown;
  botToken: string;
}): Promise<IssueAdminRewardResult> {
  const recipientUserId =
    typeof params.recipientUserId === 'string' ? params.recipientUserId.trim() : '';
  if (!recipientUserId || recipientUserId.length > 80) {
    return { ok: false, status: 400, error: 'Mukofot oluvchi foydalanuvchi tanlanmagan' };
  }

  const parsedAmount =
    typeof params.amount === 'number'
      ? params.amount
      : typeof params.amount === 'string' && params.amount.trim() !== ''
        ? Number(params.amount.replace(/[\s,]/g, ''))
        : NaN;

  if (
    !Number.isFinite(parsedAmount) ||
    !Number.isInteger(parsedAmount) ||
    parsedAmount < MIN_ADMIN_REWARD_AMOUNT ||
    parsedAmount > MAX_ADMIN_REWARD_AMOUNT
  ) {
    return {
      ok: false,
      status: 400,
      error: `Mukofot miqdori ${MIN_ADMIN_REWARD_AMOUNT} dan ${MAX_ADMIN_REWARD_AMOUNT.toLocaleString('en-US')} gacha musbat butun son bo'lishi kerak`,
    };
  }

  const reason = typeof params.reason === 'string' ? params.reason.trim().replace(/\s+/g, ' ') : '';
  if (reason.length < 3 || reason.length > 200) {
    return {
      ok: false,
      status: 400,
      error: "Mukofot sababi 3 dan 200 tagacha belgidan iborat bo'lishi shart",
    };
  }

  const rawRef =
    typeof params.transactionRef === 'string' ? params.transactionRef.trim() : '';
  const transactionRef =
    rawRef && /^[A-Za-z0-9_-]{8,80}$/.test(rawRef)
      ? rawRef
      : `arwtx_${crypto.randomBytes(10).toString('hex')}`;

  try {
    // PHASE A: Single Atomic PostgreSQL Transaction (Balance + Reward Record + Ledger + Audit)
    const txOutcome = await withDbRetry(
      () =>
        withTransactionDeadlockRetry(
          () =>
            db.transaction(async (tx) => {
              // Lock recipient user row FIRST (global lock order) to serialize cleanly with concurrent rewards/taps
              const recipientRows = await tx
                .select()
                .from(users)
                .where(eq(users.id, recipientUserId))
                .for('update')
                .limit(1);
              const recipient = recipientRows[0];
              if (!recipient || recipient.status === 'removed') {
                // Fallback idempotency lookup in case recipient was removed after reward existed
                const existingByRef = await tx
                  .select()
                  .from(adminUserRewards)
                  .where(eq(adminUserRewards.transactionRef, transactionRef))
                  .limit(1);
                if (existingByRef.length > 0) {
                  const existingReward = existingByRef[0];
                  return {
                    status: 'duplicate' as const,
                    reward: existingReward,
                    recipientFirstName: recipient?.firstName ?? null,
                    previousBalance: Math.max(0, (recipient?.balance ?? 0) - existingReward.amount),
                    newBalance: recipient?.balance ?? existingReward.amount,
                  };
                }
                return {
                  status: 'not_found' as const,
                  error: 'Tanlangan foydalanuvchi topilmadi yoki faol emas',
                };
              }

              // Idempotency fast-path check inside transaction
              const existingByRef = await tx
                .select()
                .from(adminUserRewards)
                .where(eq(adminUserRewards.transactionRef, transactionRef))
                .limit(1);

              if (existingByRef.length > 0) {
                const existingReward = existingByRef[0];
                return {
                  status: 'duplicate' as const,
                  reward: existingReward,
                  recipientFirstName: recipient.firstName,
                  previousBalance: Math.max(0, recipient.balance - existingReward.amount),
                  newBalance: recipient.balance,
                };
              }

      const now = new Date();
      const rewardId = `arw_${crypto.randomBytes(6).toString('hex')}`;
      const claimId = `clm_${crypto.randomBytes(6).toString('hex')}`;
      const auditId = `aud_${crypto.randomBytes(6).toString('hex')}`;

      // Insert reward record first using unique transaction_ref to block concurrent races
      const insertedRewardRows = await tx
        .insert(adminUserRewards)
        .values({
          id: rewardId,
          transactionRef,
          adminTelegramId: params.adminTelegramId,
          recipientUserId: recipient.id,
          recipientTelegramId: recipient.telegramId,
          recipientUsername: recipient.username,
          amount: parsedAmount,
          reason,
          announcementChannel: REWARD_ANNOUNCEMENT_CHANNEL,
          announcementStatus: 'pending',
          announcementMessageId: null,
          announcementError: null,
          announcementAttempts: 0,
          announcedAt: null,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning();

      if (insertedRewardRows.length === 0) {
        // Concurrent identical transaction_ref already committed
        const raced = await tx
          .select()
          .from(adminUserRewards)
          .where(eq(adminUserRewards.transactionRef, transactionRef))
          .limit(1);
        const racedReward = raced[0];
        return {
          status: 'duplicate' as const,
          reward: racedReward,
          recipientFirstName: recipient.firstName,
          previousBalance: recipient.balance,
          newBalance: recipient.balance,
        };
      }

      const insertedReward = insertedRewardRows[0];

      // Strictly ADD reward to selected user's existing balance — NEVER replace or touch other tables
      const updatedUserRows = await tx
        .update(users)
        .set({
          balance: sql`${users.balance} + ${parsedAmount}`,
          totalEarned: sql`${users.totalEarned} + ${parsedAmount}`,
          lastActiveAt: now,
        })
        .where(eq(users.id, recipient.id))
        .returning({ balance: users.balance });

      const newBalance = updatedUserRows[0]?.balance ?? recipient.balance + parsedAmount;
      const previousBalance = newBalance - parsedAmount;

      await tx.insert(rewardClaims).values({
        id: claimId,
        userId: recipient.id,
        claimType: 'admin_manual_reward',
        claimKey: `admin_reward:${transactionRef}`,
        amount: parsedAmount,
        status: 'credited',
        createdAt: now,
      });

      await recordCoinTransactionInTx(tx, {
        userId: recipient.id,
        txType: 'income',
        category: 'admin_reward',
        amount: parsedAmount,
        balanceAfter: newBalance,
        description: 'Admin mukofoti',
        reason,
        sourceTable: 'reward_claims',
        sourceId: claimId,
        idempotencyKey: `admin_reward:${transactionRef}`,
        createdAt: now,
      });

      await tx.insert(adminAuditLogs).values({
        id: auditId,
        adminActor: params.adminActor,
        action: 'ADMIN_USER_REWARDED',
        targetUserId: recipient.id,
        details: JSON.stringify({
          rewardId: insertedReward.id,
          transactionRef,
          adminTelegramId: params.adminTelegramId,
          recipientUserId: recipient.id,
          recipientUsername: recipient.username,
          amount: parsedAmount,
          reason,
          previousBalance,
          newBalance,
        }),
        createdAt: now,
      });

              return {
                status: 'credited' as const,
                reward: insertedReward,
                recipientFirstName: recipient.firstName,
                previousBalance,
                newBalance,
              };
            }),
          'issueAdminUserReward',
        ),
      'issueAdminUserReward',
    );

    if (txOutcome.status === 'not_found') {
      return { ok: false, status: 404, error: txOutcome.error };
    }

    if (txOutcome.status === 'duplicate') {
      return {
        ok: true,
        duplicate: true,
        reward: serializeRewardRecord(txOutcome.reward, txOutcome.recipientFirstName),
        recipient: {
          id: txOutcome.reward.recipientUserId,
          telegramId: txOutcome.reward.recipientTelegramId,
          username: txOutcome.reward.recipientUsername,
          firstName: txOutcome.recipientFirstName ?? 'Foydalanuvchi',
          previousBalance: txOutcome.previousBalance,
          newBalance: txOutcome.newBalance,
        },
      };
    }

    // PHASE B: Post-Commit Telegram Channel Announcement (@tapuz_news)
    // Failure here NEVER reverses or duplicates the already-credited reward.
    let finalRewardRecord = txOutcome.reward;
    try {
      const pubRes = await publishRewardAnnouncementToChannel(params.botToken, {
        channel: REWARD_ANNOUNCEMENT_CHANNEL,
        recipientUsername: txOutcome.reward.recipientUsername,
        amount: txOutcome.reward.amount,
        reason: txOutcome.reward.reason,
      });

      const announcedNow = new Date();
      if (pubRes.ok) {
        const updatedRows = await db
          .update(adminUserRewards)
          .set({
            announcementStatus: 'sent',
            announcementMessageId: pubRes.messageId,
            announcementError: null,
            announcementAttempts: sql`${adminUserRewards.announcementAttempts} + 1`,
            announcedAt: announcedNow,
          })
          .where(eq(adminUserRewards.id, txOutcome.reward.id))
          .returning();

        if (updatedRows[0]) finalRewardRecord = updatedRows[0];

        await db.insert(adminAuditLogs).values({
          id: `aud_${crypto.randomBytes(6).toString('hex')}`,
          adminActor: params.adminActor,
          action: 'ADMIN_REWARD_ANNOUNCEMENT_SENT',
          targetUserId: txOutcome.reward.recipientUserId,
          details: JSON.stringify({
            rewardId: txOutcome.reward.id,
            channel: REWARD_ANNOUNCEMENT_CHANNEL,
            messageId: pubRes.messageId,
          }),
          createdAt: announcedNow,
        });
      } else {
        const updatedRows = await db
          .update(adminUserRewards)
          .set({
            announcementStatus: 'failed',
            announcementError: pubRes.error.slice(0, 300),
            announcementAttempts: sql`${adminUserRewards.announcementAttempts} + 1`,
          })
          .where(eq(adminUserRewards.id, txOutcome.reward.id))
          .returning();

        if (updatedRows[0]) finalRewardRecord = updatedRows[0];

        await db.insert(adminAuditLogs).values({
          id: `aud_${crypto.randomBytes(6).toString('hex')}`,
          adminActor: params.adminActor,
          action: 'ADMIN_REWARD_ANNOUNCEMENT_FAILED',
          targetUserId: txOutcome.reward.recipientUserId,
          details: JSON.stringify({
            rewardId: txOutcome.reward.id,
            channel: REWARD_ANNOUNCEMENT_CHANNEL,
            error: pubRes.error.slice(0, 240),
          }),
          createdAt: announcedNow,
        });
      }
    } catch {
      const failedRows = await db
        .update(adminUserRewards)
        .set({
          announcementStatus: 'failed',
          announcementError: "Telegram kanaliga e'lon yuborishda kutilmagan xatolik",
          announcementAttempts: sql`${adminUserRewards.announcementAttempts} + 1`,
        })
        .where(eq(adminUserRewards.id, txOutcome.reward.id))
        .returning();
      if (failedRows[0]) finalRewardRecord = failedRows[0];
    }

    return {
      ok: true,
      duplicate: false,
      reward: serializeRewardRecord(finalRewardRecord, txOutcome.recipientFirstName),
      recipient: {
        id: finalRewardRecord.recipientUserId,
        telegramId: finalRewardRecord.recipientTelegramId,
        username: finalRewardRecord.recipientUsername,
        firstName: txOutcome.recipientFirstName ?? 'Foydalanuvchi',
        previousBalance: txOutcome.previousBalance,
        newBalance: txOutcome.newBalance,
      },
    };
  } catch (error) {
    console.error('Database write failed (issueAdminUserReward):', error);
    return { ok: false, status: 500, error: 'Mukofotni saqlashda xatolik yuz berdi' };
  }
}

export type RetryAnnouncementResult =
  | { ok: true; reward: AdminUserRewardEntry }
  | { ok: false; status: number; error: string };

/**
 * Retries publishing a failed or pending @tapuz_news announcement WITHOUT issuing coins again.
 */
export async function retryAdminRewardAnnouncement(params: {
  rewardId: string;
  adminActor: string;
  botToken: string;
}): Promise<RetryAnnouncementResult> {
  const rewardId = params.rewardId.trim();
  if (!rewardId) {
    return { ok: false, status: 400, error: 'Mukofot ID topilmadi' };
  }

  try {
    const rows = await db
      .select({
        reward: adminUserRewards,
        firstName: users.firstName,
      })
      .from(adminUserRewards)
      .leftJoin(users, eq(users.id, adminUserRewards.recipientUserId))
      .where(eq(adminUserRewards.id, rewardId))
      .limit(1);

    const existing = rows[0];
    if (!existing) {
      return { ok: false, status: 404, error: 'Mukofot yozuvi topilmadi' };
    }

    if (existing.reward.announcementStatus === 'sent') {
      return {
        ok: false,
        status: 409,
        error: "Ushbu mukofot e'loni allaqachon @tapuz_news kanaliga yuborilgan",
      };
    }

    const pubRes = await publishRewardAnnouncementToChannel(params.botToken, {
      channel: existing.reward.announcementChannel || REWARD_ANNOUNCEMENT_CHANNEL,
      recipientUsername: existing.reward.recipientUsername,
      amount: existing.reward.amount,
      reason: existing.reward.reason,
    });

    const now = new Date();
    let updatedRow = existing.reward;

    if (pubRes.ok) {
      const updated = await db
        .update(adminUserRewards)
        .set({
          announcementStatus: 'sent',
          announcementMessageId: pubRes.messageId,
          announcementError: null,
          announcementAttempts: sql`${adminUserRewards.announcementAttempts} + 1`,
          announcedAt: now,
        })
        .where(
          and(
            eq(adminUserRewards.id, rewardId),
            ne(adminUserRewards.announcementStatus, 'sent'),
          ),
        )
        .returning();

      if (updated[0]) updatedRow = updated[0];

      await db.insert(adminAuditLogs).values({
        id: `aud_${crypto.randomBytes(6).toString('hex')}`,
        adminActor: params.adminActor,
        action: 'ADMIN_REWARD_ANNOUNCEMENT_RETRIED',
        targetUserId: existing.reward.recipientUserId,
        details: JSON.stringify({
          rewardId,
          status: 'sent',
          channel: existing.reward.announcementChannel,
          messageId: pubRes.messageId,
        }),
        createdAt: now,
      });
    } else {
      const updated = await db
        .update(adminUserRewards)
        .set({
          announcementStatus: 'failed',
          announcementError: pubRes.error.slice(0, 300),
          announcementAttempts: sql`${adminUserRewards.announcementAttempts} + 1`,
        })
        .where(
          and(
            eq(adminUserRewards.id, rewardId),
            ne(adminUserRewards.announcementStatus, 'sent'),
          ),
        )
        .returning();

      if (updated[0]) updatedRow = updated[0];

      await db.insert(adminAuditLogs).values({
        id: `aud_${crypto.randomBytes(6).toString('hex')}`,
        adminActor: params.adminActor,
        action: 'ADMIN_REWARD_ANNOUNCEMENT_RETRIED',
        targetUserId: existing.reward.recipientUserId,
        details: JSON.stringify({
          rewardId,
          status: 'failed',
          channel: existing.reward.announcementChannel,
          error: pubRes.error.slice(0, 240),
        }),
        createdAt: now,
      });
    }

    return {
      ok: true,
      reward: serializeRewardRecord(updatedRow, existing.firstName ?? null),
    };
  } catch (error) {
    console.error('Database write failed (retryAdminRewardAnnouncement):', error);
    return { ok: false, status: 500, error: "E'lonni qayta yuborishda xatolik yuz berdi" };
  }
}

export async function listAdminUserRewards(limit = 50): Promise<{
  summary: {
    totalCount: number;
    totalAmount: number;
    sentCount: number;
    failedCount: number;
    pendingCount: number;
  };
  rewards: AdminUserRewardEntry[];
}> {
  const rows = await db
    .select({
      reward: adminUserRewards,
      firstName: users.firstName,
    })
    .from(adminUserRewards)
    .leftJoin(users, eq(users.id, adminUserRewards.recipientUserId))
    .orderBy(desc(adminUserRewards.createdAt))
    .limit(Math.min(Math.max(limit, 1), 200));

  const totals = await db
    .select({
      totalCount: sql<number>`count(*)::int`,
      totalAmount: sql<number>`coalesce(sum(${adminUserRewards.amount}), 0)::int`,
      sentCount: sql<number>`count(*) filter (where ${adminUserRewards.announcementStatus} = 'sent')::int`,
      failedCount: sql<number>`count(*) filter (where ${adminUserRewards.announcementStatus} = 'failed')::int`,
      pendingCount: sql<number>`count(*) filter (where ${adminUserRewards.announcementStatus} = 'pending')::int`,
    })
    .from(adminUserRewards);

  const summary = totals[0] ?? {
    totalCount: 0,
    totalAmount: 0,
    sentCount: 0,
    failedCount: 0,
    pendingCount: 0,
  };

  return {
    summary,
    rewards: rows.map((r) => serializeRewardRecord(r.reward, r.firstName ?? null)),
  };
}
