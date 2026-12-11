import { desc, eq } from 'drizzle-orm';
import type { CoinTxCategory, CoinTxType } from './coinLedger.ts';
import { SERVER_TASKS } from './gameEngine.ts';
import { db, withDbRetry } from './index.ts';
import {
  adminAuditLogs,
  adminUserRewards,
  coinTransactions,
  referrals,
  rewardClaims,
  sponsorChannels,
  tasks,
  users,
} from './schema.ts';

export type CoinHistoryFilter =
  | 'all'
  | 'income'
  | 'expense'
  | 'referral'
  | 'task'
  | 'other';

export interface CoinHistoryItemDTO {
  id: string;
  txType: CoinTxType;
  category: CoinTxCategory;
  categoryLabel: string;
  amount: number;
  balanceAfter: number | null;
  description: string;
  reason: string;
  createdAt: string;
  isHistoricalLegacy: boolean;
}

export interface CoinHistorySummaryDTO {
  currentBalance: number;
  totalReceived: number;
  totalSpent: number;
  transactionCount: number;
  postResetReceived: number;
  postResetSpent: number;
  untrackedDelta: number;
  globalBalanceResetAt: string | null;
  historicalNote: string | null;
}

export interface CoinHistoryCountsDTO {
  all: number;
  income: number;
  expense: number;
  referral: number;
  task: number;
  other: number;
}

export interface UserCoinHistoryResponse {
  summary: CoinHistorySummaryDTO;
  filter: CoinHistoryFilter;
  counts: CoinHistoryCountsDTO;
  items: CoinHistoryItemDTO[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

const VALID_CATEGORIES = new Set<CoinTxCategory>([
  'tap',
  'referral',
  'task',
  'daily',
  'achievement',
  'admin_reward',
  'upgrade',
  'adjustment',
]);

function normalizeCategory(raw: string): CoinTxCategory {
  return VALID_CATEGORIES.has(raw as CoinTxCategory)
    ? (raw as CoinTxCategory)
    : 'adjustment';
}

function getCategoryLabel(category: CoinTxCategory): string {
  switch (category) {
    case 'tap':
      return 'Tanga bosish';
    case 'referral':
      return 'Referal mukofoti';
    case 'task':
      return 'Vazifa mukofoti';
    case 'daily':
      return 'Kunlik mukofot';
    case 'achievement':
      return 'Yutuq mukofoti';
    case 'admin_reward':
      return 'Admin mukofoti';
    case 'upgrade':
      return 'Kuchaytirish';
    case 'adjustment':
    default:
      return 'Balans amali';
  }
}

export function normalizeCoinHistoryFilter(raw: unknown): CoinHistoryFilter {
  const val = String(raw ?? 'all').trim().toLowerCase();
  switch (val) {
    case 'income':
    case 'expense':
    case 'referral':
    case 'task':
    case 'other':
      return val;
    default:
      return 'all';
  }
}

function matchesFilter(item: CoinHistoryItemDTO, filter: CoinHistoryFilter): boolean {
  switch (filter) {
    case 'income':
      return item.txType === 'income';
    case 'expense':
      return item.txType === 'expense';
    case 'referral':
      return item.category === 'referral';
    case 'task':
      return item.category === 'task';
    case 'other':
      return item.category !== 'referral' && item.category !== 'task';
    case 'all':
    default:
      return true;
  }
}

/**
 * Authoritative, read-only query of a user's TapCoin transaction history.
 * - Combines granular coin_transactions with deduplicated legacy reward_claims.
 * - Never fabricates historical rows or balanceAfter values for legacy claims.
 * - Never leaks private user data (no Telegram IDs, device hashes, or internal keys).
 */
export async function getUserCoinTransactionHistory(
  userId: string,
  options?: {
    filter?: CoinHistoryFilter;
    page?: number;
    limit?: number;
  },
): Promise<UserCoinHistoryResponse | null> {
  const filter = normalizeCoinHistoryFilter(options?.filter);
  const rawLimit = Number(options?.limit ?? 15);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(1, Math.floor(rawLimit)), 50)
    : 15;
  const rawPage = Number(options?.page ?? 1);
  const requestedPage = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage)) : 1;

  const userRows = await withDbRetry(
    () => db.select().from(users).where(eq(users.id, userId)).limit(1),
    'getUserCoinTransactionHistory.user',
  );
  const user = userRows[0];
  if (!user || user.status === 'removed') {
    return null;
  }

  const [
    ledgerRows,
    claimRows,
    adminRewardRows,
    resetAuditRows,
    taskRows,
    sponsorRows,
    referralUserRows,
  ] = await Promise.all([
    withDbRetry(
      () =>
        db
          .select()
          .from(coinTransactions)
          .where(eq(coinTransactions.userId, user.id))
          .orderBy(desc(coinTransactions.createdAt), desc(coinTransactions.id)),
      'getUserCoinTransactionHistory.coinTransactions',
    ),
    withDbRetry(
      () =>
        db
          .select()
          .from(rewardClaims)
          .where(eq(rewardClaims.userId, user.id))
          .orderBy(desc(rewardClaims.createdAt), desc(rewardClaims.id)),
      'getUserCoinTransactionHistory.rewardClaims',
    ),
    withDbRetry(
      () =>
        db
          .select({
            transactionRef: adminUserRewards.transactionRef,
            reason: adminUserRewards.reason,
          })
          .from(adminUserRewards)
          .where(eq(adminUserRewards.recipientUserId, user.id)),
      'getUserCoinTransactionHistory.adminRewards',
    ),
    withDbRetry(
      () =>
        db
          .select({ createdAt: adminAuditLogs.createdAt })
          .from(adminAuditLogs)
          .where(eq(adminAuditLogs.action, 'GLOBAL_BALANCE_RESET'))
          .orderBy(desc(adminAuditLogs.createdAt))
          .limit(1),
      'getUserCoinTransactionHistory.resetLog',
    ),
    withDbRetry(
      () => db.select({ id: tasks.id, title: tasks.title }).from(tasks),
      'getUserCoinTransactionHistory.tasks',
    ),
    withDbRetry(
      () =>
        db
          .select({ id: sponsorChannels.id, title: sponsorChannels.title })
          .from(sponsorChannels),
      'getUserCoinTransactionHistory.sponsors',
    ),
    withDbRetry(
      () =>
        db
          .select({
            referredUserId: referrals.referredUserId,
            firstName: users.firstName,
          })
          .from(referrals)
          .leftJoin(users, eq(referrals.referredUserId, users.id))
          .where(eq(referrals.referrerUserId, user.id)),
      'getUserCoinTransactionHistory.referrals',
    ),
  ]);

  const taskTitleMap = new Map<string, string>();
  for (const st of SERVER_TASKS) {
    taskTitleMap.set(st.id, st.title);
  }
  for (const t of taskRows) {
    taskTitleMap.set(t.id, t.title);
  }

  const sponsorTitleMap = new Map<string, string>();
  for (const s of sponsorRows) {
    sponsorTitleMap.set(s.id, s.title);
  }

  const adminReasonMap = new Map<string, string>();
  for (const ar of adminRewardRows) {
    if (ar.transactionRef && ar.reason) {
      adminReasonMap.set(ar.transactionRef, ar.reason);
    }
  }

  const referredNameMap = new Map<string, string>();
  for (const r of referralUserRows) {
    const cleanFirst = (r.firstName ?? '').trim();
    if (r.referredUserId && cleanFirst) {
      referredNameMap.set(r.referredUserId, cleanFirst);
    }
  }

  const seenClaimIds = new Set<string>();
  const seenIdemKeys = new Set<string>();
  for (const row of ledgerRows) {
    if (row.sourceTable === 'reward_claims' && row.sourceId) {
      seenClaimIds.add(row.sourceId);
    }
    if (row.idempotencyKey) {
      seenIdemKeys.add(row.idempotencyKey);
    }
  }

  type InternalItem = CoinHistoryItemDTO & { sortMs: number };
  const allItems: InternalItem[] = [];

  for (const row of ledgerRows) {
    const category = normalizeCategory(row.category);
    const txType: CoinTxType = row.txType === 'expense' ? 'expense' : 'income';
    allItems.push({
      id: row.id,
      txType,
      category,
      categoryLabel: getCategoryLabel(category),
      amount: Math.max(0, Number(row.amount) || 0),
      balanceAfter:
        row.balanceAfter !== null && row.balanceAfter !== undefined
          ? Math.max(0, Number(row.balanceAfter) || 0)
          : null,
      description: row.description,
      reason: row.reason,
      createdAt: row.createdAt.toISOString(),
      isHistoricalLegacy: false,
      sortMs: row.createdAt.getTime(),
    });
  }

  for (const claim of claimRows) {
    if (claim.status !== 'credited') continue;
    if (seenClaimIds.has(claim.id)) continue;
    if (
      seenIdemKeys.has(`${claim.claimType}:${claim.claimKey}`) ||
      seenIdemKeys.has(claim.claimKey)
    ) {
      continue;
    }

    let category: CoinTxCategory = 'adjustment';
    let categoryLabel = 'Balans amali';
    let description = 'TapCoin mukofoti';
    let reason = 'Server tomonidan tasdiqlangan';

    if (claim.claimType === 'starting_bonus') {
      category = 'adjustment';
      categoryLabel = "Boshlang'ich bonus";
      description = "Boshlang'ich ro'yxatdan o'tish bonusi";
      reason = 'Yangi foydalanuvchi bonusi';
    } else if (claim.claimType === 'referral_bonus') {
      const referredId = claim.claimKey.replace(/^referral:/, '');
      const friendName = referredNameMap.get(referredId);
      category = 'referral';
      categoryLabel = 'Referal mukofoti';
      description = 'Referal mukofoti';
      reason = friendName
        ? `${friendName} taklifi tasdiqlandi`
        : "Tasdiqlangan do'st taklifi";
    } else if (claim.claimType === 'task') {
      const taskId = claim.claimKey.replace(/^task:/, '');
      const taskTitle = taskTitleMap.get(taskId);
      category = 'task';
      categoryLabel = 'Vazifa mukofoti';
      description = taskTitle ? `Vazifa: ${taskTitle}` : 'Vazifa mukofoti';
      reason = 'Vazifa muvaffaqiyatli bajarildi';
    } else if (claim.claimType === 'sponsor_channel') {
      const channelId = claim.claimKey.replace(/^sponsor:/, '');
      const channelTitle = sponsorTitleMap.get(channelId);
      category = 'task';
      categoryLabel = 'Homiy kanal';
      description = channelTitle
        ? `Homiy kanal: ${channelTitle}`
        : 'Homiy kanal obuna mukofoti';
      reason = 'Telegram kanal obunasi tasdiqlandi';
    } else if (claim.claimType === 'daily_reward') {
      const dateKey = claim.claimKey.replace(/^daily:/, '');
      category = 'daily';
      categoryLabel = 'Kunlik mukofot';
      description = dateKey ? `Kunlik mukofot (${dateKey})` : 'Kunlik mukofot';
      reason = 'Kunlik kirish bonusi';
    } else if (claim.claimType === 'admin_reward' || claim.claimType === 'admin_manual_reward') {
      const txRef = claim.claimKey.replace(/^admin_reward:/, '');
      category = 'admin_reward';
      categoryLabel = 'Admin mukofoti';
      description = 'Administrator mukofoti';
      reason = adminReasonMap.get(txRef) || 'Administrator tomonidan berilgan mukofot';
    }

    allItems.push({
      id: claim.id,
      txType: 'income',
      category,
      categoryLabel,
      amount: Math.max(0, Number(claim.amount) || 0),
      balanceAfter: null,
      description,
      reason,
      createdAt: claim.createdAt.toISOString(),
      isHistoricalLegacy: true,
      sortMs: claim.createdAt.getTime(),
    });
  }

  allItems.sort((a, b) => b.sortMs - a.sortMs || b.id.localeCompare(a.id));

  const latestResetDate = resetAuditRows[0]?.createdAt ?? null;
  const resetMs = latestResetDate ? latestResetDate.getTime() : null;

  let totalReceived = 0;
  let totalSpent = 0;
  let postResetReceived = 0;
  let postResetSpent = 0;

  const counts: CoinHistoryCountsDTO = {
    all: allItems.length,
    income: 0,
    expense: 0,
    referral: 0,
    task: 0,
    other: 0,
  };

  for (const item of allItems) {
    if (item.txType === 'income') {
      totalReceived += item.amount;
      counts.income += 1;
      if (resetMs === null || item.sortMs >= resetMs) {
        postResetReceived += item.amount;
      }
    } else {
      totalSpent += item.amount;
      counts.expense += 1;
      if (resetMs === null || item.sortMs >= resetMs) {
        postResetSpent += item.amount;
      }
    }

    if (item.category === 'referral') {
      counts.referral += 1;
    } else if (item.category === 'task') {
      counts.task += 1;
    } else {
      counts.other += 1;
    }
  }

  const currentBalance = Math.max(0, Number(user.balance) || 0);
  const postResetNet = postResetReceived - postResetSpent;
  const untrackedDelta = currentBalance - postResetNet;

  const hasPreResetActivityOrUser =
    resetMs !== null &&
    (user.createdAt.getTime() < resetMs || allItems.some((item) => item.sortMs < resetMs));

  let historicalNote: string | null = null;
  if (hasPreResetActivityOrUser) {
    historicalNote =
      untrackedDelta !== 0
        ? "Tarixiy ma'lumot: avvalgi global balans nolga tushirilishidan oldingi mukofotlar ma'lumot uchun saqlangan; jurnal ishga tushishidan avvalgi bosish va kuchaytirish amallari tafsilotlari serverda alohida saqlanmagan."
        : "Tarixiy ma'lumot: global balans nolga tushirilishidan oldingi mukofotlar tarixda ma'lumot sifatida ko'rsatilmoqda.";
  } else if (untrackedDelta !== 0) {
    historicalNote =
      "Tarixiy ma'lumot: tranzaksiya jurnali joriy etilishidan avvalgi ayrim bosish yoki kuchaytirish amallari serverda alohida qator sifatida saqlanmagan.";
  }

  const filteredItems = allItems.filter((item) => matchesFilter(item, filter));
  const total = filteredItems.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * limit;
  const pagedItems = filteredItems
    .slice(start, start + limit)
    .map(({ sortMs: _s, ...dto }) => dto);

  return {
    summary: {
      currentBalance,
      totalReceived,
      totalSpent,
      transactionCount: allItems.length,
      postResetReceived,
      postResetSpent,
      untrackedDelta,
      globalBalanceResetAt: latestResetDate ? latestResetDate.toISOString() : null,
      historicalNote,
    },
    filter,
    counts,
    items: pagedItems,
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}
