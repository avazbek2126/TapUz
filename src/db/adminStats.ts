import { and, eq } from 'drizzle-orm';
import { db, withDbRetry } from './index.ts';
import {
  isRealVerifiedPlayerRecord,
  SEEDED_DEMO_USER_IDS,
  TEST_DEMO_USER_ID_PREFIXES,
  UZBEKISTAN_OFFSET_MS,
  VALID_TELEGRAM_ID_REGEX,
} from './leaderboard.ts';
import { referrals, rewardClaims, users } from './schema.ts';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export interface AdminStatisticsDTO {
  totalRegisteredUsers: number | null;
  newUsersToday: number | null;
  activeUsersLast7Days: number | null;
  totalRealReferrals: number | null;
  totalCompletedTasks: number | null;
  generatedAt: string;
  timezone: 'UTC+5';
}

export function getUzbekistanTodayStartUtc(now: Date = new Date()): Date {
  const uz = new Date(now.getTime() + UZBEKISTAN_OFFSET_MS);
  const startUzMs = Date.UTC(
    uz.getUTCFullYear(),
    uz.getUTCMonth(),
    uz.getUTCDate(),
    0,
    0,
    0,
    0,
  );
  return new Date(startUzMs - UZBEKISTAN_OFFSET_MS);
}

function isRealRegisteredUser(user: {
  id: string;
  status: string;
  isTelegramVerified: boolean;
  telegramId: string | null;
}): boolean {
  if (user.status === 'removed') return false;
  if (!user.isTelegramVerified) return false;
  if (!user.telegramId || !VALID_TELEGRAM_ID_REGEX.test(user.telegramId.trim())) {
    return false;
  }
  if (SEEDED_DEMO_USER_IDS.has(user.id)) return false;
  if (TEST_DEMO_USER_ID_PREFIXES.some((prefix) => user.id.startsWith(prefix))) {
    return false;
  }
  return true;
}

/**
 * Computes the 5 authoritative Admin Panel statistics from PostgreSQL.
 * - Excludes seeded demo, fake, and test accounts.
 * - Deduplicates users, referrals, and task completions.
 * - Isolates failures per query so unavailable metrics return null ("Data unavailable")
 *   instead of guessing or fabricating numbers.
 */
export async function getAdminStatistics(now: Date = new Date()): Promise<AdminStatisticsDTO> {
  const todayStartUtc = getUzbekistanTodayStartUtc(now);
  const sevenDaysAgoUtc = new Date(now.getTime() - SEVEN_DAYS_MS);

  const [usersResult, referralsResult, taskClaimsResult] = await Promise.allSettled([
    withDbRetry(
      () =>
        db
          .select({
            id: users.id,
            telegramId: users.telegramId,
            status: users.status,
            isTelegramVerified: users.isTelegramVerified,
            createdAt: users.createdAt,
            lastActiveAt: users.lastActiveAt,
          })
          .from(users),
      'admin_stats_users',
    ),
    withDbRetry(
      () =>
        db
          .select({
            referrerUserId: referrals.referrerUserId,
            referredUserId: referrals.referredUserId,
          })
          .from(referrals)
          .where(eq(referrals.rewardStatus, 'credited')),
      'admin_stats_referrals',
    ),
    withDbRetry(
      () =>
        db
          .select({
            userId: rewardClaims.userId,
            claimKey: rewardClaims.claimKey,
          })
          .from(rewardClaims)
          .where(
            and(
              eq(rewardClaims.claimType, 'task'),
              eq(rewardClaims.status, 'credited'),
            ),
          ),
      'admin_stats_task_claims',
    ),
  ]);

  if (usersResult.status !== 'fulfilled') {
    console.error(
      'Admin statistics users query failed:',
      usersResult.reason instanceof Error ? usersResult.reason.message : 'unknown',
    );
    return {
      totalRegisteredUsers: null,
      newUsersToday: null,
      activeUsersLast7Days: null,
      totalRealReferrals: null,
      totalCompletedTasks: null,
      generatedAt: now.toISOString(),
      timezone: 'UTC+5',
    };
  }

  const realRegisteredUserIds = new Set<string>();
  const realRegisteredTelegramIds = new Set<string>();
  const realActiveVerifiedUserById = new Map<
    string,
    {
      id: string;
      telegramId: string;
      status: string;
      isTelegramVerified: boolean;
      createdAt: Date;
      lastActiveAt: Date;
    }
  >();

  let newUsersToday = 0;
  let activeUsersLast7Days = 0;

  for (const row of usersResult.value) {
    if (!isRealRegisteredUser(row)) continue;

    const tgId = row.telegramId!.trim();
    if (realRegisteredTelegramIds.has(tgId)) continue;

    realRegisteredTelegramIds.add(tgId);
    realRegisteredUserIds.add(row.id);

    const createdAtMs = row.createdAt instanceof Date ? row.createdAt.getTime() : NaN;
    if (Number.isFinite(createdAtMs) && createdAtMs >= todayStartUtc.getTime()) {
      newUsersToday += 1;
    }

    if (isRealVerifiedPlayerRecord(row)) {
      realActiveVerifiedUserById.set(row.id, {
        id: row.id,
        telegramId: tgId,
        status: row.status,
        isTelegramVerified: row.isTelegramVerified,
        createdAt: row.createdAt,
        lastActiveAt: row.lastActiveAt,
      });

      const lastActiveMs = row.lastActiveAt instanceof Date ? row.lastActiveAt.getTime() : NaN;
      if (Number.isFinite(lastActiveMs) && lastActiveMs >= sevenDaysAgoUtc.getTime()) {
        activeUsersLast7Days += 1;
      }
    }
  }

  let totalRealReferrals: number | null = null;
  if (referralsResult.status === 'fulfilled') {
    const countedReferredUserIds = new Set<string>();
    const countedReferredTelegramIds = new Set<string>();

    for (const ref of referralsResult.value) {
      if (!ref.referrerUserId || !ref.referredUserId) continue;
      if (ref.referrerUserId === ref.referredUserId) continue;
      if (!realRegisteredUserIds.has(ref.referrerUserId)) continue;

      const referredUser = realActiveVerifiedUserById.get(ref.referredUserId);
      if (!referredUser) continue;

      if (
        countedReferredUserIds.has(referredUser.id) ||
        countedReferredTelegramIds.has(referredUser.telegramId)
      ) {
        continue;
      }

      countedReferredUserIds.add(referredUser.id);
      countedReferredTelegramIds.add(referredUser.telegramId);
    }

    totalRealReferrals = countedReferredUserIds.size;
  } else {
    console.error(
      'Admin statistics referrals query failed:',
      referralsResult.reason instanceof Error ? referralsResult.reason.message : 'unknown',
    );
  }

  let totalCompletedTasks: number | null = null;
  if (taskClaimsResult.status === 'fulfilled') {
    const countedTaskCompletions = new Set<string>();

    for (const claim of taskClaimsResult.value) {
      if (!realRegisteredUserIds.has(claim.userId)) continue;
      const claimKey = claim.claimKey?.trim();
      if (!claimKey) continue;

      const dedupeKey = `${claim.userId}:${claimKey}`;
      countedTaskCompletions.add(dedupeKey);
    }

    totalCompletedTasks = countedTaskCompletions.size;
  } else {
    console.error(
      'Admin statistics task claims query failed:',
      taskClaimsResult.reason instanceof Error ? taskClaimsResult.reason.message : 'unknown',
    );
  }

  return {
    totalRegisteredUsers: realRegisteredUserIds.size,
    newUsersToday,
    activeUsersLast7Days,
    totalRealReferrals,
    totalCompletedTasks,
    generatedAt: now.toISOString(),
    timezone: 'UTC+5',
  };
}
