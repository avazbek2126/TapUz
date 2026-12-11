import crypto from 'node:crypto';
import { and, eq, gte, sql } from 'drizzle-orm';
import { db, withDbRetry } from './index.ts';
import { rewardClaims, users } from './schema.ts';

export const UZBEKISTAN_OFFSET_MS = 5 * 60 * 60 * 1000;

/**
 * Known non-production demo, preview, fraud-test, and diagnostic accounts seeded in the
 * development database. Excluding them in queries preserves all database records and balances
 * without ever deleting rows or misclassifying real Telegram players.
 */
export const SEEDED_DEMO_USER_IDS = new Set<string>([
  'usr_primary',
  'usr_nilufar',
  'usr_javohir',
  'usr_quiet_legit',
  'usr_sus_farmer',
  'usr_fake_1',
  'usr_fake_2',
  'usr_fake_3',
]);

export const TEST_DEMO_USER_ID_PREFIXES = [
  'usr_fake_',
  'usr_tap_diag_',
  'usr_e2e_',
  'usr_test_',
] as const;

export const VALID_TELEGRAM_ID_REGEX = /^[0-9]{5,15}$/;

export function isRealVerifiedPlayerRecord(user: {
  id: string;
  status: string;
  isTelegramVerified: boolean;
  telegramId: string | null;
}): boolean {
  if (user.status !== 'active') return false;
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

const SERVER_LEVELS: ReadonlyArray<{ level: number; name: string; minCoins: number }> = [
  { level: 1, name: 'Bronza', minCoins: 0 },
  { level: 2, name: 'Kumush', minCoins: 13000 },
  { level: 3, name: 'Oltin', minCoins: 25000 },
  { level: 4, name: 'Platina', minCoins: 50000 },
  { level: 5, name: 'Olmos', minCoins: 100000 },
  { level: 6, name: 'Usta', minCoins: 250000 },
  { level: 7, name: 'Afsona', minCoins: 500000 },
];

export function getServerPlayerLevel(balance: number): { level: number; name: string } {
  let current = SERVER_LEVELS[0];
  for (const lvl of SERVER_LEVELS) {
    if (balance >= lvl.minCoins) {
      current = lvl;
    }
  }
  return { level: current.level, name: current.name };
}

export function getUzbekistanMonthKey(now: Date = new Date()): string {
  const uz = new Date(now.getTime() + UZBEKISTAN_OFFSET_MS);
  const year = uz.getUTCFullYear();
  const month = String(uz.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export function getUzbekistanMonthStartUtc(now: Date = new Date()): Date {
  const uz = new Date(now.getTime() + UZBEKISTAN_OFFSET_MS);
  const startUzMs = Date.UTC(uz.getUTCFullYear(), uz.getUTCMonth(), 1, 0, 0, 0, 0);
  return new Date(startUzMs - UZBEKISTAN_OFFSET_MS);
}

export type LeaderboardMode = 'monthly' | 'all';

export interface RealLeaderboardPlayerDTO {
  playerKey: string;
  rank: number;
  displayName: string;
  level: number;
  levelName: string;
  balance: number;
  monthlyCoins: number;
  totalCoins: number;
  isCurrentUser: boolean;
}

export interface RealLeaderboardCurrentUserDTO {
  displayName: string;
  level: number;
  levelName: string;
  balance: number;
  monthlyCoins: number;
  totalCoins: number;
  rank: number | null;
  inLeaderboard: boolean;
}

export interface RealLeaderboardResponse {
  mode: LeaderboardMode;
  monthKey: string;
  updatedAt: string;
  totalRealPlayers: number;
  players: RealLeaderboardPlayerDTO[];
  currentUser: RealLeaderboardCurrentUserDTO | null;
}

function buildOpaquePlayerKey(userId: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`tapuz-lb-key-v1:${userId}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
  return `lb_${hash}`;
}

function sanitizeDisplayName(rawName: string | null | undefined): string {
  const cleaned = typeof rawName === 'string' ? rawName.trim() : '';
  return cleaned.length > 0 ? cleaned : "O'yinchi";
}

/**
 * Authoritative PostgreSQL real-player leaderboard.
 * - Includes ONLY active, Telegram-verified real users with valid numeric Telegram IDs.
 * - Excludes all mock/demo/seeded/flagged/suspended/removed accounts without modifying DB records.
 * - Computes "monthly" ("Shu oyda") from real Uzbekistan-month reward_claims + real monthly tap earnings.
 * - Computes "all" ("Umumiy reyting") from real all-time total_earned TapCoins.
 */
export async function getRealLeaderboard(
  currentUserId: string,
  mode: LeaderboardMode = 'monthly',
  limit = 100,
  now: Date = new Date(),
): Promise<RealLeaderboardResponse> {
  const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 200);
  const monthKey = getUzbekistanMonthKey(now);
  const monthStartUtc = getUzbekistanMonthStartUtc(now);

  const [candidateUsers, monthlyClaimsRows] = await Promise.all([
    withDbRetry(
      () =>
        db
          .select({
            id: users.id,
            telegramId: users.telegramId,
            firstName: users.firstName,
            balance: users.balance,
            totalEarned: users.totalEarned,
            monthlyTapEarned: users.monthlyTapEarned,
            monthlyTapMonth: users.monthlyTapMonth,
            totalTaps: users.totalTaps,
            status: users.status,
            isTelegramVerified: users.isTelegramVerified,
            createdAt: users.createdAt,
          })
          .from(users)
          .where(and(eq(users.status, 'active'), eq(users.isTelegramVerified, true))),
      'getRealLeaderboard.users',
    ),
    withDbRetry(
      () =>
        db
          .select({
            userId: rewardClaims.userId,
            monthlyClaimSum: sql<number>`coalesce(sum(${rewardClaims.amount}), 0)::int`,
          })
          .from(rewardClaims)
          .where(
            and(
              eq(rewardClaims.status, 'credited'),
              gte(rewardClaims.createdAt, monthStartUtc),
            ),
          )
          .groupBy(rewardClaims.userId),
      'getRealLeaderboard.monthlyClaims',
    ),
  ]);

  const monthlyClaimsMap = new Map<string, number>();
  for (const row of monthlyClaimsRows) {
    monthlyClaimsMap.set(row.userId, Math.max(0, Number(row.monthlyClaimSum) || 0));
  }

  const computeMonthlyCoins = (u: {
    id: string;
    totalEarned: number;
    monthlyTapEarned: number;
    monthlyTapMonth: string | null;
    createdAt: Date;
  }): number => {
    const tapCoinsThisMonth =
      u.monthlyTapMonth === monthKey ? Math.max(0, Number(u.monthlyTapEarned) || 0) : 0;
    const claimCoinsThisMonth = monthlyClaimsMap.get(u.id) ?? 0;
    const combined = tapCoinsThisMonth + claimCoinsThisMonth;
    // If the player registered in the current Uzbekistan calendar month, all of their
    // totalEarned was earned during this month (covers taps made before monthly_tap_earned existed).
    if (u.createdAt.getTime() >= monthStartUtc.getTime()) {
      return Math.max(Math.max(0, u.totalEarned), combined);
    }
    return Math.min(Math.max(0, u.totalEarned), combined);
  };

  const realPlayers = candidateUsers
    .filter((u) => isRealVerifiedPlayerRecord(u))
    .map((u) => {
      const levelInfo = getServerPlayerLevel(u.balance);
      const monthlyCoins = computeMonthlyCoins(u);
      const totalCoins = Math.max(0, u.totalEarned);

      return {
        id: u.id,
        firstName: u.firstName,
        level: levelInfo.level,
        levelName: levelInfo.name,
        balance: Math.max(0, u.balance),
        monthlyCoins,
        totalCoins,
        totalTaps: Math.max(0, u.totalTaps),
        createdAtMs: u.createdAt.getTime(),
      };
    });

  realPlayers.sort((a, b) => {
    const primaryDiff =
      mode === 'monthly' ? b.monthlyCoins - a.monthlyCoins : b.totalCoins - a.totalCoins;
    if (primaryDiff !== 0) return primaryDiff;
    if (b.totalCoins !== a.totalCoins) return b.totalCoins - a.totalCoins;
    if (b.balance !== a.balance) return b.balance - a.balance;
    if (b.totalTaps !== a.totalTaps) return b.totalTaps - a.totalTaps;
    return a.createdAtMs - b.createdAtMs;
  });

  let currentUserRank: number | null = null;
  let currentUserEntry: RealLeaderboardCurrentUserDTO | null = null;

  const rankedAll: RealLeaderboardPlayerDTO[] = realPlayers.map((p, index) => {
    const rank = index + 1;
    const isCurrentUser = p.id === currentUserId;
    const displayName = sanitizeDisplayName(p.firstName);
    if (isCurrentUser) {
      currentUserRank = rank;
      currentUserEntry = {
        displayName,
        level: p.level,
        levelName: p.levelName,
        balance: p.balance,
        monthlyCoins: p.monthlyCoins,
        totalCoins: p.totalCoins,
        rank,
        inLeaderboard: true,
      };
    }

    return {
      playerKey: buildOpaquePlayerKey(p.id),
      rank,
      displayName,
      level: p.level,
      levelName: p.levelName,
      balance: p.balance,
      monthlyCoins: p.monthlyCoins,
      totalCoins: p.totalCoins,
      isCurrentUser,
    };
  });

  if (!currentUserEntry && currentUserId) {
    const selfRows = await withDbRetry(
      () =>
        db
          .select({
            id: users.id,
            firstName: users.firstName,
            balance: users.balance,
            totalEarned: users.totalEarned,
            monthlyTapEarned: users.monthlyTapEarned,
            monthlyTapMonth: users.monthlyTapMonth,
            createdAt: users.createdAt,
          })
          .from(users)
          .where(eq(users.id, currentUserId))
          .limit(1),
      'getRealLeaderboard.self',
    );
    const selfUser = selfRows[0];
    if (selfUser) {
      const lvl = getServerPlayerLevel(selfUser.balance);
      currentUserEntry = {
        displayName: sanitizeDisplayName(selfUser.firstName),
        level: lvl.level,
        levelName: lvl.name,
        balance: Math.max(0, selfUser.balance),
        monthlyCoins: computeMonthlyCoins(selfUser),
        totalCoins: Math.max(0, selfUser.totalEarned),
        rank: currentUserRank,
        inLeaderboard: false,
      };
    }
  }

  return {
    mode,
    monthKey,
    updatedAt: now.toISOString(),
    totalRealPlayers: rankedAll.length,
    players: rankedAll.slice(0, safeLimit),
    currentUser: currentUserEntry,
  };
}
