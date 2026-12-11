import crypto from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { db, pool, withDbRetry, withTransactionDeadlockRetry } from './index.ts';
import { recordCoinTransactionInTx } from './coinLedger.ts';
import { getUzbekistanMonthKey } from './leaderboard.ts';
import * as schema from './schema.ts';
import { coinTransactions, rewardClaims, sponsorChannelClaims, users, type UserRecord } from './schema.ts';
import { getTaskTitleMap } from './tasks.ts';
import {
  checkTapRateLimit,
  evaluateAcceptedTapAnomalies,
  formatRestrictionErrorMessage,
  getActiveRewardRestriction,
  getAntiFraudConfig,
  getRateLimiterStoreMode,
  recordFraudSignalInTx,
  recordTapBehaviorObservation,
  recordTapInvalidAttempt,
  type AcceptedTapBatchSample,
  type RewardRestrictionInfo,
} from '../../server/antiFraud.ts';

/**
 * Preserves the exact existing TAPUZ energy regeneration interval (1.5 seconds per tick),
 * default max energy (100), and default regeneration rate (+1 energy per tick).
 */
export const ENERGY_REGEN_INTERVAL_MS = 1500;
export const DEFAULT_MAX_ENERGY = 100;
export const DEFAULT_RECHARGE_RATE = 1;
export const MAX_RECHARGE_SPEED_LEVEL = 5;
export const MAX_TAPS_PER_REQUEST = 50;

export const SERVER_DAILY_REWARDS: ReadonlyArray<{ day: number; reward: number }> = [
  { day: 1, reward: 500 },
  { day: 2, reward: 1000 },
  { day: 3, reward: 2000 },
  { day: 4, reward: 3500 },
  { day: 5, reward: 5000 },
  { day: 6, reward: 7500 },
  { day: 7, reward: 15000 },
];

export const SERVER_TASKS: ReadonlyArray<{
  id: string;
  title: string;
  reward: number;
  targetTaps?: number;
}> = [
  {
    id: 'task_tg_official',
    title: "TapUz rasmiy kanaliga obuna bo'ling",
    reward: 1500,
  },
  {
    id: 'task_tap_50',
    title: '50 marta tanga bosing',
    reward: 750,
    targetTaps: 50,
  },
  {
    id: 'task_instagram',
    title: 'Instagram sahifamizni kuzating',
    reward: 1200,
  },
  {
    id: 'task_youtube',
    title: "YouTube kanalga a'zo bo'ling",
    reward: 2000,
  },
  {
    id: 'task_chat',
    title: "TapUz muhokama guruhiga qo'shiling",
    reward: 1000,
  },
  {
    id: 'task_tap_250',
    title: '250 marta tanga bosing',
    reward: 3000,
    targetTaps: 250,
  },
];

export interface ComputedEnergyState {
  energy: number;
  maxEnergy: number;
  rechargeRate: number;
  regenerated: number;
  nextEnergyUpdatedAt: Date;
  changed: boolean;
}

/**
 * Pure server-side offline & online energy regeneration calculation.
 * Strictly computes ONLY energy based on real elapsed time since energyUpdatedAt.
 * Respects maxEnergy cap and rechargeRate per 1500ms tick.
 * NEVER computes or modifies coin balance.
 */
export function computeRegeneratedEnergy(params: {
  energy: number;
  maxEnergy: number;
  rechargeRate: number;
  energyUpdatedAt: Date;
  now?: Date;
}): ComputedEnergyState {
  const now = params.now ?? new Date();
  const maxEnergy = Math.max(1, Math.floor(params.maxEnergy));
  const rechargeRate = Math.max(1, Math.floor(params.rechargeRate));
  const currentEnergy = Math.max(0, Math.min(maxEnergy, Math.floor(params.energy)));

  if (currentEnergy >= maxEnergy) {
    return {
      energy: maxEnergy,
      maxEnergy,
      rechargeRate,
      regenerated: 0,
      nextEnergyUpdatedAt: now,
      changed: currentEnergy !== params.energy,
    };
  }

  const lastMs = params.energyUpdatedAt.getTime();
  const elapsedMs = Math.max(0, now.getTime() - lastMs);
  const ticks = Math.floor(elapsedMs / ENERGY_REGEN_INTERVAL_MS);

  if (ticks <= 0) {
    return {
      energy: currentEnergy,
      maxEnergy,
      rechargeRate,
      regenerated: 0,
      nextEnergyUpdatedAt: params.energyUpdatedAt,
      changed: false,
    };
  }

  const gained = ticks * rechargeRate;
  const newEnergy = Math.min(maxEnergy, currentEnergy + gained);
  const regenerated = newEnergy - currentEnergy;
  // Advance energyUpdatedAt strictly by consumed ticks so sub-tick progress is preserved,
  // or snap to `now` once energy reaches full capacity.
  const nextEnergyUpdatedAt =
    newEnergy >= maxEnergy
      ? now
      : new Date(lastMs + ticks * ENERGY_REGEN_INTERVAL_MS);

  return {
    energy: newEnergy,
    maxEnergy,
    rechargeRate,
    regenerated,
    nextEnergyUpdatedAt,
    changed: regenerated > 0 || nextEnergyUpdatedAt.getTime() !== lastMs,
  };
}

/**
 * Recalculates and persists ONLY regenerated energy (and energy_updated_at) for a user.
 * Strictly isolated from coin balances: NEVER modifies balance, total_earned,
 * referral_earnings, total_taps, or any reward record.
 */
export async function syncUserEnergyOnly(
  userId: string,
  now: Date = new Date(),
): Promise<{ user: UserRecord; regenerated: number } | null> {
  return withDbRetry(async () => {
    return await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('update')
        .limit(1);
      const user = rows[0];
      if (!user) return null;

      const calc = computeRegeneratedEnergy({
        energy: user.energy,
        maxEnergy: user.maxEnergy,
        rechargeRate: user.rechargeRate,
        energyUpdatedAt: user.energyUpdatedAt,
        now,
      });

      if (!calc.changed) {
        return { user, regenerated: 0 };
      }

      const updatedRows = await tx
        .update(users)
        .set({
          energy: calc.energy,
          energyUpdatedAt: calc.nextEnergyUpdatedAt,
        })
        .where(eq(users.id, user.id))
        .returning();

      return {
        user: updatedRows[0] ?? {
          ...user,
          energy: calc.energy,
          energyUpdatedAt: calc.nextEnergyUpdatedAt,
        },
        regenerated: calc.regenerated,
      };
    });
  }, 'syncUserEnergyOnly');
}

function getTashkentDateKey(now: Date = new Date()): string {
  // Uzbekistan standard time is fixed UTC+5 (no DST)
  const uzMs = now.getTime() + 5 * 60 * 60 * 1000;
  const uz = new Date(uzMs);
  const y = uz.getUTCFullYear();
  const m = String(uz.getUTCMonth() + 1).padStart(2, '0');
  const d = String(uz.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDateKeyDiff(fromDateKey: string, toDateKey: string): number {
  const [fy, fm, fd] = fromDateKey.split('-').map(Number);
  const [ty, tm, td] = toDateKey.split('-').map(Number);
  const fromUtc = Date.UTC(fy, fm - 1, fd);
  const toUtc = Date.UTC(ty, tm - 1, td);
  return Math.round((toUtc - fromUtc) / 86_400_000);
}

function getServerStreakMultiplier(consecutiveDay: number): number {
  const day = Math.max(1, consecutiveDay);
  if (day <= 6) {
    return Number((1 + (day - 1) * 0.2).toFixed(2));
  }
  if (day === 7) return 2.5;
  return Math.min(5.0, Number((2.5 + (day - 7) * 0.25).toFixed(2)));
}

function formatClaimActivityTitle(
  claimType: string,
  claimKey: string,
  taskTitleMap?: Map<string, string>,
): string {
  switch (claimType) {
    case 'starting_bonus':
      return "Yangi o'yinchi boshlang'ich bonusi";
    case 'referral_bonus':
      return "Do'st taklif bonusi";
    case 'sponsor_channel':
      return 'Homiy kanal obuna bonusi';
    case 'daily_reward':
      return `Kunlik mukofot (${claimKey.replace(/^daily:/, '')})`;
    case 'task': {
      const taskId = claimKey.replace(/^task:/, '');
      const dbTitle = taskTitleMap?.get(taskId);
      if (dbTitle) return `Vazifa: ${dbTitle}`;
      const task = SERVER_TASKS.find((t) => t.id === taskId);
      return task ? `Vazifa: ${task.title}` : 'Vazifa mukofoti';
    }
    default:
      return 'Mukofot';
  }
}

export interface AuthoritativeGameState {
  balance: number;
  totalEarned: number;
  referralEarnings: number;
  totalTaps: number;
  energy: number;
  maxEnergy: number;
  rechargeRate: number;
  regenIntervalMs: number;
  energyUpdatedAt: string;
  serverTime: string;
  energyRegenerated: number;
  tapPower: number;
  tapPowerLevel: number;
  energyLimitLevel: number;
  rechargeSpeedLevel: number;
  freeRefillsLeft: number;
  dailyStreak: number;
  longestDailyStreak: number;
  lastDailyClaimDate: string | null;
  completedTasks: string[];
  claimedSponsors: string[];
  activities: Array<{
    id: string;
    title: string;
    amount: number;
    time: string;
    type: 'earn' | 'spend';
  }>;
  rewardRestriction?: RewardRestrictionInfo | null;
}

export async function buildAuthoritativeGameStateFromUser(
  user: UserRecord,
  regenerated: number = 0,
  now: Date = new Date(),
): Promise<AuthoritativeGameState> {
  const [claims, ledgerRows, sponsorClaims, taskTitleMap] = await Promise.all([
    withDbRetry(
      () =>
        db
          .select()
          .from(rewardClaims)
          .where(and(eq(rewardClaims.userId, user.id), eq(rewardClaims.status, 'credited')))
          .orderBy(desc(rewardClaims.createdAt))
          .limit(50),
      'getAuthoritativeGameState.rewardClaims',
    ),
    withDbRetry(
      () =>
        db
          .select()
          .from(coinTransactions)
          .where(eq(coinTransactions.userId, user.id))
          .orderBy(desc(coinTransactions.createdAt), desc(coinTransactions.id))
          .limit(20),
      'getAuthoritativeGameState.coinTransactions',
    ),
    withDbRetry(
      () =>
        db
          .select({ channelId: sponsorChannelClaims.channelId })
          .from(sponsorChannelClaims)
          .where(eq(sponsorChannelClaims.userId, user.id)),
      'getAuthoritativeGameState.sponsorClaims',
    ),
    getTaskTitleMap().catch(() => new Map<string, string>()),
  ]);

  const completedTasks = claims
    .filter((c) => c.claimType === 'task' && c.claimKey.startsWith('task:'))
    .map((c) => c.claimKey.slice('task:'.length));

  const claimedSponsors = sponsorClaims.map((s) => s.channelId);

  const seenClaimIds = new Set(
    ledgerRows
      .filter((t) => t.sourceTable === 'reward_claims' && t.sourceId)
      .map((t) => t.sourceId as string),
  );
  const seenIdemKeys = new Set(ledgerRows.map((t) => t.idempotencyKey));

  const mergedActivities: Array<{
    id: string;
    title: string;
    amount: number;
    time: string;
    type: 'earn' | 'spend';
    sortMs: number;
  }> = [
    ...ledgerRows.map((t) => ({
      id: t.id,
      title: t.description,
      amount: t.amount,
      time: t.createdAt.toLocaleDateString('uz-UZ'),
      type: (t.txType === 'expense' ? 'spend' : 'earn') as 'earn' | 'spend',
      sortMs: t.createdAt.getTime(),
    })),
    ...claims
      .filter(
        (c) =>
          !seenClaimIds.has(c.id) &&
          !seenIdemKeys.has(`${c.claimType}:${c.claimKey}`) &&
          !seenIdemKeys.has(c.claimKey),
      )
      .slice(0, 20)
      .map((c) => ({
        id: c.id,
        title: formatClaimActivityTitle(c.claimType, c.claimKey, taskTitleMap),
        amount: c.amount,
        time: c.createdAt.toLocaleDateString('uz-UZ'),
        type: 'earn' as const,
        sortMs: c.createdAt.getTime(),
      })),
  ]
    .sort((a, b) => b.sortMs - a.sortMs)
    .slice(0, 20);

  const activities = mergedActivities.map(({ sortMs: _s, ...item }) => item);

  return {
    balance: user.balance,
    totalEarned: user.totalEarned,
    referralEarnings: user.referralEarnings,
    totalTaps: user.totalTaps,
    energy: user.energy,
    maxEnergy: user.maxEnergy,
    rechargeRate: user.rechargeRate,
    regenIntervalMs: ENERGY_REGEN_INTERVAL_MS,
    energyUpdatedAt: user.energyUpdatedAt.toISOString(),
    serverTime: now.toISOString(),
    energyRegenerated: regenerated,
    tapPower: user.tapPower,
    tapPowerLevel: user.tapPowerLevel,
    energyLimitLevel: user.energyLimitLevel,
    rechargeSpeedLevel: user.rechargeSpeedLevel,
    freeRefillsLeft: user.freeRefillsLeft,
    dailyStreak: user.dailyStreak,
    longestDailyStreak: user.longestDailyStreak,
    lastDailyClaimDate: user.lastDailyClaimDate,
    completedTasks,
    claimedSponsors,
    activities,
    rewardRestriction: getActiveRewardRestriction(user, now),
  };
}

export async function getAuthoritativeGameState(
  userId: string,
  now: Date = new Date(),
): Promise<AuthoritativeGameState | null> {
  const synced = await syncUserEnergyOnly(userId, now);
  if (!synced) return null;
  return buildAuthoritativeGameStateFromUser(synced.user, synced.regenerated, now);
}

export type TapProcessResult =
  | {
      ok: true;
      acceptedTaps: number;
      coinsEarned: number;
      balance: number;
      totalEarned: number;
      totalTaps: number;
      energy: number;
      maxEnergy: number;
      rechargeRate: number;
      tapPower: number;
      energyUpdatedAt: string;
      serverTime: string;
      deduplicated?: boolean;
    }
  | {
      ok: false;
      status: number;
      error: string;
      balance?: number;
      totalEarned?: number;
      totalTaps?: number;
      energy?: number;
      maxEnergy?: number;
      energyUpdatedAt?: string;
      serverTime?: string;
    };

const TAP_BATCH_ID_REGEX = /^[A-Za-z0-9_-]{6,80}$/;
const TAP_BATCH_CACHE_TTL_MS = 5 * 60 * 1000;
const TAP_BATCH_CACHE_MAX_ENTRIES = 5000;

const completedTapBatches = new Map<string, { expiresAt: number; result: TapProcessResult }>();
const inFlightTapBatches = new Map<string, Promise<TapProcessResult>>();

export function clearLocalTapBatchCache(userId?: string) {
  if (!userId) {
    completedTapBatches.clear();
    return;
  }
  const prefix = `${userId}:`;
  for (const key of completedTapBatches.keys()) {
    if (key.startsWith(prefix)) {
      completedTapBatches.delete(key);
    }
  }
}

function pruneTapBatchCache(nowMs: number) {
  if (completedTapBatches.size < TAP_BATCH_CACHE_MAX_ENTRIES) return;
  for (const [key, entry] of completedTapBatches) {
    if (entry.expiresAt <= nowMs || completedTapBatches.size >= TAP_BATCH_CACHE_MAX_ENTRIES) {
      completedTapBatches.delete(key);
    }
    if (completedTapBatches.size < Math.floor(TAP_BATCH_CACHE_MAX_ENTRIES * 0.8)) {
      break;
    }
  }
}

interface AtomicTapRow {
  status: string;
  is_duplicate: boolean;
  accepted_taps: number;
  coins_earned: number;
  balance: number;
  total_earned: number;
  total_taps: number;
  energy: number;
  max_energy: number;
  recharge_rate: number;
  tap_power: number;
  energy_updated_at: Date | string;
}

/**
 * Single-round-trip atomic PostgreSQL tap processing:
 * - Acquires a row-level FOR UPDATE lock on the user's row
 * - Deduplicates repeated batchIds against coin_transactions
 * - Computes exact elapsed energy regeneration (1500ms ticks, rechargeRate, maxEnergy)
 * - Clamps accepted taps to floor(energy / tapPower)
 * - Atomically credits balance/total_earned/total_taps, updates energy/energy_updated_at,
 *   and inserts a tap income record into coin_transactions
 */
const ATOMIC_TAP_SQL = `
WITH locked AS (
  SELECT
    id,
    status,
    balance,
    total_earned,
    total_taps,
    GREATEST(1, max_energy) AS max_energy,
    GREATEST(1, recharge_rate) AS recharge_rate,
    GREATEST(1, tap_power) AS tap_power,
    energy AS raw_energy,
    LEAST(GREATEST(1, max_energy), GREATEST(0, energy)) AS clamped_energy,
    energy_updated_at
  FROM users
  WHERE id = $1
  FOR UPDATE
),
dup AS (
  SELECT
    EXISTS (
      SELECT 1
      FROM coin_transactions ct
      WHERE ct.user_id = $1
        AND ct.idempotency_key = $7::text
        AND ($8::boolean OR $7::text <> '')
    ) AS is_duplicate
),
regen AS (
  SELECT
    l.*,
    d.is_duplicate,
    CASE
      WHEN l.clamped_energy >= l.max_energy THEN 0::bigint
      ELSE GREATEST(
        0::bigint,
        FLOOR(EXTRACT(EPOCH FROM ($3::timestamptz - l.energy_updated_at)) * 1000.0 / 1500.0)::bigint
      )
    END AS ticks
  FROM locked l
  CROSS JOIN dup d
),
calc AS (
  SELECT
    r.*,
    CASE
      WHEN r.clamped_energy >= r.max_energy THEN r.max_energy
      WHEN r.ticks <= 0 THEN r.clamped_energy
      ELSE LEAST(r.max_energy::bigint, r.clamped_energy::bigint + r.ticks * r.recharge_rate::bigint)::integer
    END AS calc_energy,
    CASE
      WHEN r.clamped_energy >= r.max_energy THEN $3::timestamptz
      WHEN r.ticks <= 0 THEN r.energy_updated_at
      WHEN (r.clamped_energy::bigint + r.ticks * r.recharge_rate::bigint) >= r.max_energy::bigint THEN $3::timestamptz
      ELSE r.energy_updated_at + (r.ticks * INTERVAL '1500 milliseconds')
    END AS next_energy_updated_at
  FROM regen r
),
plan AS (
  SELECT
    c.*,
    CASE
      WHEN c.is_duplicate THEN 0::integer
      ELSE LEAST($2::integer, FLOOR(c.calc_energy::numeric / c.tap_power::numeric)::integer)
    END AS accepted_taps
  FROM calc c
),
final_calc AS (
  SELECT
    p.*,
    (p.accepted_taps * p.tap_power)::integer AS coins_earned,
    GREATEST(0, p.calc_energy - (p.accepted_taps * p.tap_power))::integer AS new_energy,
    CASE
      WHEN p.accepted_taps > 0 THEN
        CASE WHEN p.calc_energy >= p.max_energy THEN $3::timestamptz ELSE p.next_energy_updated_at END
      ELSE p.next_energy_updated_at
    END AS final_energy_updated_at,
    (
      NOT p.is_duplicate AND p.status IN ('active', 'flagged') AND (
        p.accepted_taps > 0
        OR p.clamped_energy <> p.raw_energy
        OR p.calc_energy <> p.clamped_energy
        OR p.next_energy_updated_at <> p.energy_updated_at
      )
    ) AS should_update
  FROM plan p
),
updated AS (
  UPDATE users u
  SET
    balance = CASE WHEN f.accepted_taps > 0 THEN u.balance + f.coins_earned ELSE u.balance END,
    total_earned = CASE WHEN f.accepted_taps > 0 THEN u.total_earned + f.coins_earned ELSE u.total_earned END,
    monthly_tap_earned = CASE
      WHEN f.accepted_taps > 0 THEN
        CASE WHEN u.monthly_tap_month = $4::text THEN u.monthly_tap_earned + f.coins_earned ELSE f.coins_earned END
      ELSE u.monthly_tap_earned
    END,
    monthly_tap_month = CASE WHEN f.accepted_taps > 0 THEN $4::text ELSE u.monthly_tap_month END,
    total_taps = CASE WHEN f.accepted_taps > 0 THEN u.total_taps + f.accepted_taps ELSE u.total_taps END,
    energy = f.new_energy,
    energy_updated_at = f.final_energy_updated_at,
    last_active_at = CASE WHEN f.accepted_taps > 0 THEN $3::timestamptz ELSE u.last_active_at END
  FROM final_calc f
  WHERE u.id = f.id AND f.should_update
  RETURNING
    u.balance,
    u.total_earned,
    u.total_taps,
    u.energy,
    u.max_energy,
    u.recharge_rate,
    u.energy_updated_at
),
tx_insert AS (
  INSERT INTO coin_transactions (
    id,
    user_id,
    tx_type,
    category,
    amount,
    balance_after,
    description,
    reason,
    source_table,
    source_id,
    idempotency_key,
    created_at
  )
  SELECT
    $5::text,
    f.id,
    'income',
    'tap',
    f.coins_earned,
    u.balance,
    'Tanga bosish (' || f.accepted_taps || ' marta)',
    'Har bosishda +' || f.tap_power || ' TapCoin',
    'users',
    $6::text,
    $7::text,
    $3::timestamptz
  FROM final_calc f
  JOIN updated u ON true
  WHERE NOT f.is_duplicate
    AND f.accepted_taps > 0
    AND f.coins_earned > 0
  ON CONFLICT (user_id, idempotency_key) DO NOTHING
  RETURNING id
)
SELECT
  f.status,
  f.is_duplicate,
  f.accepted_taps,
  f.coins_earned,
  COALESCE(u.balance, f.balance) AS balance,
  COALESCE(u.total_earned, f.total_earned) AS total_earned,
  COALESCE(u.total_taps, f.total_taps) AS total_taps,
  COALESCE(u.energy, f.new_energy) AS energy,
  COALESCE(u.max_energy, f.max_energy) AS max_energy,
  COALESCE(u.recharge_rate, f.recharge_rate) AS recharge_rate,
  f.tap_power AS tap_power,
  COALESCE(u.energy_updated_at, f.final_energy_updated_at) AS energy_updated_at
FROM final_calc f
LEFT JOIN updated u ON true
LEFT JOIN tx_insert ti ON true
`;

interface PgLockedUserRow {
  id: string;
  status: string;
  balance: number;
  total_earned: number;
  monthly_tap_earned: number;
  monthly_tap_month: string | null;
  total_taps: number;
  energy: number;
  max_energy: number;
  recharge_rate: number;
  tap_power: number;
  energy_updated_at: Date | string;
}

interface PgCombinedStep2Row {
  is_duplicate: boolean;
  allowed: boolean;
  prev_req_count: number;
  oldest_req_ts: string | number;
  observed_requests: number;
  next_accepted_ts: unknown;
  next_accepted_counts: unknown;
  balance: number | null;
  total_earned: number | null;
  total_taps: number | null;
  energy: number | null;
  energy_updated_at: Date | string | null;
  tx_id: string | null;
}

const PG_LOCK_USER_SQL = `
  SELECT
    id,
    status,
    balance,
    total_earned,
    monthly_tap_earned,
    monthly_tap_month,
    total_taps,
    energy,
    max_energy,
    recharge_rate,
    tap_power,
    energy_updated_at
  FROM users
  WHERE id = $1
  FOR UPDATE
  LIMIT 1
`;

const PG_COMBINED_STEP_2_SQL = `
  WITH dup AS (
    SELECT
      EXISTS (
        SELECT 1
        FROM coin_transactions ct
        WHERE ct.user_id = $1
          AND ct.idempotency_key = $3::text
          AND ($2::boolean OR $3::text <> '')
      ) AS is_duplicate
  ),
  win_existing AS (
    SELECT
      w.user_id,
      w.req_ts,
      w.accepted_ts,
      w.accepted_counts,
      w.invalid_ts,
      w.expires_at
    FROM tap_rate_windows w
    CROSS JOIN dup d
    WHERE w.user_id = $1
      AND NOT d.is_duplicate
    FOR UPDATE OF w
  ),
  win_pruned AS (
    SELECT
      d.is_duplicate,
      (we.user_id IS NOT NULL) AS had_existing,
      COALESCE(
        (SELECT array_agg(x ORDER BY ord)
         FROM unnest(COALESCE(we.req_ts, '{}'::bigint[])) WITH ORDINALITY AS t(x, ord)
         WHERE x > $5::bigint),
        '{}'::bigint[]
      ) AS active_req_ts,
      COALESCE(
        (SELECT array_agg(ts_val ORDER BY ord)
         FROM unnest(
           COALESCE(we.accepted_ts, '{}'::bigint[]),
           COALESCE(we.accepted_counts, '{}'::integer[])
         ) WITH ORDINALITY AS t(ts_val, cnt_val, ord)
         WHERE ts_val IS NOT NULL AND cnt_val IS NOT NULL AND ts_val > $6::bigint AND cnt_val > 0),
        '{}'::bigint[]
      ) AS active_accepted_ts,
      COALESCE(
        (SELECT array_agg(cnt_val ORDER BY ord)
         FROM unnest(
           COALESCE(we.accepted_ts, '{}'::bigint[]),
           COALESCE(we.accepted_counts, '{}'::integer[])
         ) WITH ORDINALITY AS t(ts_val, cnt_val, ord)
         WHERE ts_val IS NOT NULL AND cnt_val IS NOT NULL AND ts_val > $6::bigint AND cnt_val > 0),
        '{}'::integer[]
      ) AS active_accepted_counts,
      COALESCE(
        (SELECT array_agg(x ORDER BY ord)
         FROM unnest(COALESCE(we.invalid_ts, '{}'::bigint[])) WITH ORDINALITY AS t(x, ord)
         WHERE x > $7::bigint),
        '{}'::bigint[]
      ) AS active_invalid_ts,
      CASE
        WHEN we.expires_at IS NOT NULL AND we.expires_at >= $11::timestamptz THEN we.expires_at
        ELSE $12::timestamptz
      END AS next_expires_at
    FROM dup d
    LEFT JOIN win_existing we ON true
  ),
  win_plan AS (
    SELECT
      wp.is_duplicate,
      wp.had_existing,
      (NOT wp.is_duplicate AND COALESCE(array_length(wp.active_req_ts, 1), 0) < $8::integer) AS allowed,
      COALESCE(array_length(wp.active_req_ts, 1), 0) AS prev_req_count,
      COALESCE(wp.active_req_ts[1], $4::bigint) AS oldest_req_ts,
      CASE
        WHEN wp.is_duplicate THEN wp.active_req_ts
        WHEN COALESCE(array_length(wp.active_req_ts, 1), 0) >= $8::integer THEN
          CASE
            WHEN COALESCE(array_length(wp.active_req_ts, 1), 0) > $8::integer
            THEN wp.active_req_ts[(array_length(wp.active_req_ts, 1) - $8::integer + 1):]
            ELSE wp.active_req_ts
          END
        ELSE
          CASE
            WHEN COALESCE(array_length(wp.active_req_ts, 1), 0) + 1 > $8::integer
            THEN (wp.active_req_ts || $4::bigint)[(array_length(wp.active_req_ts, 1) + 2 - $8::integer):]
            ELSE wp.active_req_ts || $4::bigint
          END
      END AS next_req_ts,
      CASE
        WHEN NOT wp.is_duplicate
          AND COALESCE(array_length(wp.active_req_ts, 1), 0) < $8::integer
          AND $13::integer > 0 THEN
          CASE
            WHEN COALESCE(array_length(wp.active_accepted_ts, 1), 0) + 1 > $9::integer
            THEN (wp.active_accepted_ts || $4::bigint)[(array_length(wp.active_accepted_ts, 1) + 2 - $9::integer):]
            ELSE wp.active_accepted_ts || $4::bigint
          END
        ELSE
          CASE
            WHEN COALESCE(array_length(wp.active_accepted_ts, 1), 0) > $9::integer
            THEN wp.active_accepted_ts[(array_length(wp.active_accepted_ts, 1) - $9::integer + 1):]
            ELSE wp.active_accepted_ts
          END
      END AS next_accepted_ts,
      CASE
        WHEN NOT wp.is_duplicate
          AND COALESCE(array_length(wp.active_req_ts, 1), 0) < $8::integer
          AND $13::integer > 0 THEN
          CASE
            WHEN COALESCE(array_length(wp.active_accepted_counts, 1), 0) + 1 > $9::integer
            THEN (wp.active_accepted_counts || $13::integer)[(array_length(wp.active_accepted_counts, 1) + 2 - $9::integer):]
            ELSE wp.active_accepted_counts || $13::integer
          END
        ELSE
          CASE
            WHEN COALESCE(array_length(wp.active_accepted_counts, 1), 0) > $9::integer
            THEN wp.active_accepted_counts[(array_length(wp.active_accepted_counts, 1) - $9::integer + 1):]
            ELSE wp.active_accepted_counts
          END
      END AS next_accepted_counts,
      CASE
        WHEN COALESCE(array_length(wp.active_invalid_ts, 1), 0) > $10::integer
        THEN wp.active_invalid_ts[(array_length(wp.active_invalid_ts, 1) - $10::integer + 1):]
        ELSE wp.active_invalid_ts
      END AS next_invalid_ts,
      wp.next_expires_at
    FROM win_pruned wp
  ),
  win_upsert AS (
    INSERT INTO tap_rate_windows (
      user_id,
      req_ts,
      accepted_ts,
      accepted_counts,
      invalid_ts,
      expires_at
    )
    SELECT
      $1,
      p.next_req_ts,
      p.next_accepted_ts,
      p.next_accepted_counts,
      p.next_invalid_ts,
      p.next_expires_at
    FROM win_plan p
    WHERE NOT p.is_duplicate
      AND (p.allowed OR p.had_existing)
    ON CONFLICT (user_id) DO UPDATE SET
      req_ts = EXCLUDED.req_ts,
      accepted_ts = EXCLUDED.accepted_ts,
      accepted_counts = EXCLUDED.accepted_counts,
      invalid_ts = EXCLUDED.invalid_ts,
      expires_at = EXCLUDED.expires_at
    RETURNING user_id
  ),
  user_upd AS (
    UPDATE users u
    SET
      balance = CASE WHEN $13::integer > 0 THEN u.balance + $14::integer ELSE u.balance END,
      total_earned = CASE WHEN $13::integer > 0 THEN u.total_earned + $14::integer ELSE u.total_earned END,
      monthly_tap_earned = CASE
        WHEN $13::integer > 0 THEN
          CASE
            WHEN u.monthly_tap_month = $15::text THEN u.monthly_tap_earned + $14::integer
            ELSE $14::integer
          END
        ELSE u.monthly_tap_earned
      END,
      monthly_tap_month = CASE WHEN $13::integer > 0 THEN $15::text ELSE u.monthly_tap_month END,
      total_taps = CASE WHEN $13::integer > 0 THEN u.total_taps + $13::integer ELSE u.total_taps END,
      energy = $16::integer,
      energy_updated_at = $17::timestamptz,
      last_active_at = CASE WHEN $13::integer > 0 THEN $18::timestamptz ELSE u.last_active_at END
    FROM win_plan p
    WHERE u.id = $1
      AND NOT p.is_duplicate
      AND p.allowed
      AND ($13::integer > 0 OR $19::boolean)
    RETURNING
      u.balance,
      u.total_earned,
      u.total_taps,
      u.energy,
      u.energy_updated_at
  ),
  tx_ins AS (
    INSERT INTO coin_transactions (
      id,
      user_id,
      tx_type,
      category,
      amount,
      balance_after,
      description,
      reason,
      source_table,
      source_id,
      idempotency_key,
      created_at
    )
    SELECT
      $20::text,
      $1,
      'income',
      'tap',
      $14::integer,
      uu.balance,
      $21::text,
      $22::text,
      'users',
      $23::text,
      $3::text,
      $18::timestamptz
    FROM user_upd uu
    WHERE $13::integer > 0 AND $14::integer > 0
    ON CONFLICT (user_id, idempotency_key) DO NOTHING
    RETURNING id
  )
  SELECT
    p.is_duplicate,
    p.allowed,
    p.prev_req_count,
    p.oldest_req_ts,
    COALESCE(array_length(p.next_req_ts, 1), 0) AS observed_requests,
    p.next_accepted_ts,
    p.next_accepted_counts,
    uu.balance,
    uu.total_earned,
    uu.total_taps,
    uu.energy,
    uu.energy_updated_at,
    ti.id AS tx_id
  FROM win_plan p
  LEFT JOIN win_upsert wu ON true
  LEFT JOIN user_upd uu ON true
  LEFT JOIN tx_ins ti ON true
`;

export async function processAuthoritativeTaps(
  userId: string,
  rawTapCount: number,
  rawBatchId?: string | null,
  now: Date = new Date(),
  options?: { skipLocalCache?: boolean },
): Promise<TapProcessResult> {
  const storeMode = getRateLimiterStoreMode();
  const skipLocalCache = options?.skipLocalCache === true;
  const nowMs = now.getTime();

  const requestedTaps = Math.floor(Number(rawTapCount));
  if (!Number.isFinite(requestedTaps) || requestedTaps < 1 || requestedTaps > MAX_TAPS_PER_REQUEST) {
    await recordTapInvalidAttempt({
      userId,
      requestedTaps: Number.isFinite(requestedTaps) ? requestedTaps : 0,
      nowMs,
    });
    return {
      ok: false,
      status: 400,
      error: `Bosishlar soni 1 dan ${MAX_TAPS_PER_REQUEST} gacha bo'lishi kerak`,
    };
  }

  let normalizedBatchId: string | null = null;
  if (rawBatchId !== undefined && rawBatchId !== null && String(rawBatchId).trim() !== '') {
    const trimmed = String(rawBatchId).trim();
    if (!TAP_BATCH_ID_REGEX.test(trimmed)) {
      await recordTapInvalidAttempt({
        userId,
        requestedTaps,
        nowMs,
      });
      return {
        ok: false,
        status: 400,
        error: "Noto'g'ri batchId formati",
      };
    }
    normalizedBatchId = trimmed;
  }

  const dedupeKey = normalizedBatchId ? `${userId}:${normalizedBatchId}` : null;

  if (dedupeKey && !skipLocalCache) {
    const cached = completedTapBatches.get(dedupeKey);
    if (cached) {
      if (cached.expiresAt > nowMs) {
        return cached.result.ok
          ? { ...cached.result, deduplicated: true }
          : cached.result;
      }
      completedTapBatches.delete(dedupeKey);
    }

    const existingPromise = inFlightTapBatches.get(dedupeKey);
    if (existingPromise) {
      const existingResult = await existingPromise;
      return existingResult.ok
        ? { ...existingResult, deduplicated: true }
        : existingResult;
    }
  }

  const executeMemoryMode = async (): Promise<TapProcessResult> => {
    const rateLimit = checkTapRateLimit(userId, nowMs);
    if (!rateLimit.allowed) {
      await recordTapBehaviorObservation({
        userId,
        requestedTaps,
        acceptedTaps: 0,
        rejectedReason: 'rate_limit',
        batchId: normalizedBatchId,
        nowMs,
      });
      return {
        ok: false,
        status: 429,
        error: `Juda tez bosish aniqlandi. ${rateLimit.retryAfterSec} soniya kuting.`,
      };
    }

    const monthKey = getUzbekistanMonthKey(now);
    const txId = `ctx_${crypto.randomBytes(6).toString('hex')}`;
    const idempotencyKey = normalizedBatchId
      ? `tap_batch:${normalizedBatchId}`
      : `tap_srv:${txId}`;
    const hasBatchId = normalizedBatchId !== null;

    const queryResult = await withDbRetry(
      () =>
        pool.query<AtomicTapRow>(ATOMIC_TAP_SQL, [
          userId,
          requestedTaps,
          now.toISOString(),
          monthKey,
          txId,
          normalizedBatchId,
          idempotencyKey,
          hasBatchId,
        ]),
      'processAuthoritativeTaps.memory',
    );

    const row = queryResult.rows[0];
    if (!row || (row.status !== 'active' && row.status !== 'flagged')) {
      return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
    }

    const energyUpdatedAtIso =
      row.energy_updated_at instanceof Date
        ? row.energy_updated_at.toISOString()
        : new Date(row.energy_updated_at).toISOString();

    if (row.is_duplicate) {
      return {
        ok: true as const,
        acceptedTaps: 0,
        coinsEarned: 0,
        balance: Number(row.balance),
        totalEarned: Number(row.total_earned),
        totalTaps: Number(row.total_taps),
        energy: Number(row.energy),
        maxEnergy: Number(row.max_energy),
        rechargeRate: Number(row.recharge_rate),
        tapPower: Number(row.tap_power),
        energyUpdatedAt: energyUpdatedAtIso,
        serverTime: now.toISOString(),
        deduplicated: true,
      };
    }

    const acceptedTaps = Number(row.accepted_taps);
    if (acceptedTaps <= 0) {
      await recordTapBehaviorObservation({
        userId,
        requestedTaps,
        acceptedTaps: 0,
        rejectedReason: 'energy_depleted',
        batchId: normalizedBatchId,
        nowMs,
      });
      return {
        ok: false as const,
        status: 400,
        error: 'Energiya tugadi! Tiklanishini kuting yoki + tugmasini bosing.',
        balance: Number(row.balance),
        totalEarned: Number(row.total_earned),
        totalTaps: Number(row.total_taps),
        energy: Number(row.energy),
        maxEnergy: Number(row.max_energy),
        energyUpdatedAt: energyUpdatedAtIso,
        serverTime: now.toISOString(),
      };
    }

    await recordTapBehaviorObservation({
      userId,
      requestedTaps,
      acceptedTaps,
      batchId: normalizedBatchId,
      nowMs,
    });

    return {
      ok: true as const,
      acceptedTaps,
      coinsEarned: Number(row.coins_earned),
      balance: Number(row.balance),
      totalEarned: Number(row.total_earned),
      totalTaps: Number(row.total_taps),
      energy: Number(row.energy),
      maxEnergy: Number(row.max_energy),
      rechargeRate: Number(row.recharge_rate),
      tapPower: Number(row.tap_power),
      energyUpdatedAt: energyUpdatedAtIso,
      serverTime: now.toISOString(),
    };
  };

  const executePostgresMode = async (): Promise<TapProcessResult> => {
    const cfg = getAntiFraudConfig();
    const monthKey = getUzbekistanMonthKey(now);
    const txId = `ctx_${crypto.randomBytes(6).toString('hex')}`;
    const idempotencyKey = normalizedBatchId
      ? `tap_batch:${normalizedBatchId}`
      : `tap_srv:${txId}`;
    const hasBatchId = normalizedBatchId !== null;
    const nowIso = now.toISOString();

    return withDbRetry(async () => {
      return await withTransactionDeadlockRetry(async () => {
        const client = await pool.connect();
        let txClosed = false;
        let destroyClient = false;

        try {
          // 1. BEGIN explicit transaction
          await client.query('BEGIN');

          // 2. Lock 1: users FOR UPDATE (strict global lock order)
          const userRes = await client.query<PgLockedUserRow>({
            name: 'pg_tap_lock_user_v1',
            text: PG_LOCK_USER_SQL,
            values: [userId],
          });

          const user = userRes.rows[0];
          if (!user || (user.status !== 'active' && user.status !== 'flagged')) {
            await client.query('ROLLBACK');
            txClosed = true;
            return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
          }

          const userEnergyUpdatedAt =
            user.energy_updated_at instanceof Date
              ? user.energy_updated_at
              : new Date(user.energy_updated_at);
          const maxEnergy = Math.max(1, Number(user.max_energy));
          const rechargeRate = Math.max(1, Number(user.recharge_rate));
          const tapPower = Math.max(1, Number(user.tap_power));
          const balance = Number(user.balance);
          const totalEarned = Number(user.total_earned);
          const totalTaps = Number(user.total_taps);
          const rawEnergy = Number(user.energy);

          const clampedEnergy = Math.min(maxEnergy, Math.max(0, rawEnergy));
          const energyCalc = computeRegeneratedEnergy({
            energy: rawEnergy,
            maxEnergy,
            rechargeRate,
            energyUpdatedAt: userEnergyUpdatedAt,
            now,
          });
          const calcEnergy = energyCalc.energy;
          const acceptedTaps = Math.min(requestedTaps, Math.floor(calcEnergy / tapPower));
          const coinsEarned = acceptedTaps * tapPower;
          const newEnergy = Math.max(0, calcEnergy - coinsEarned);
          const finalEnergyUpdatedAt =
            acceptedTaps > 0 && calcEnergy >= maxEnergy ? now : energyCalc.nextEnergyUpdatedAt;
          const finalEnergyUpdatedAtIso = finalEnergyUpdatedAt.toISOString();
          const shouldUpdateUser =
            acceptedTaps > 0 ||
            clampedEnergy !== rawEnergy ||
            calcEnergy !== clampedEnergy ||
            finalEnergyUpdatedAt.getTime() !== userEnergyUpdatedAt.getTime();

          // 3. Single combined statement AFTER users FOR UPDATE completed:
          //    Fresh READ COMMITTED snapshot dup check + Lock 2 tap_rate_windows + window prune/upsert
          //    + Lock 3 users update + coin_transactions insert
          const reqCutoff = nowMs - cfg.tapLimits.rateWindowMs;
          const acceptedCutoff = nowMs - 90_000;
          const invalidCutoff = nowMs - 30_000;
          const ttlRefreshThresholdIso = new Date(nowMs + 4 * 60_000).toISOString();
          const newExpiresAtIso = new Date(nowMs + 10 * 60_000).toISOString();

          const step2Res = await client.query<PgCombinedStep2Row>({
            name: 'pg_tap_combined_step2_v2',
            text: PG_COMBINED_STEP_2_SQL,
            values: [
              user.id,
              hasBatchId,
              idempotencyKey,
              nowMs,
              reqCutoff,
              acceptedCutoff,
              invalidCutoff,
              cfg.tapLimits.maxRequestsPerWindow,
              80,
              30,
              ttlRefreshThresholdIso,
              newExpiresAtIso,
              acceptedTaps,
              coinsEarned,
              monthKey,
              newEnergy,
              finalEnergyUpdatedAtIso,
              nowIso,
              shouldUpdateUser,
              txId,
              `Tanga bosish (${acceptedTaps} marta)`,
              `Har bosishda +${tapPower} TapCoin`,
              normalizedBatchId,
            ],
          });

          const step2 = step2Res.rows[0];
          if (!step2) {
            throw new Error('Tap step2 query returned empty result');
          }

          if (step2.is_duplicate) {
            await client.query('COMMIT');
            txClosed = true;
            return {
              ok: true as const,
              acceptedTaps: 0,
              coinsEarned: 0,
              balance,
              totalEarned,
              totalTaps,
              energy: clampedEnergy,
              maxEnergy,
              rechargeRate,
              tapPower,
              energyUpdatedAt: userEnergyUpdatedAt.toISOString(),
              serverTime: nowIso,
              deduplicated: true,
            };
          }

          if (!step2.allowed) {
            const hourBucket = Math.floor(nowMs / 3_600_000);
            const oldestReqMs = Number(step2.oldest_req_ts ?? nowMs);
            const retryAfterSec = Math.max(
              1,
              Math.ceil((oldestReqMs + cfg.tapLimits.rateWindowMs - nowMs) / 1000),
            );
            const clientTx = drizzle(client, { schema });
            await recordFraudSignalInTx(clientTx, {
              userId: user.id,
              signalCode: 'SUSPICIOUS_TAP_BURST',
              category: 'tap',
              severity: 'medium',
              points: 30,
              description: `Qisqa vaqtda haddan tashqari ko'p tap so'rovlari (${cfg.tapLimits.maxRequestsPerWindow}+ / 10s)`,
              evidence: {
                windowMs: cfg.tapLimits.rateWindowMs,
                limit: cfg.tapLimits.maxRequestsPerWindow,
                observedRequests: Number(step2.observed_requests),
              },
              dedupeKey: `SUSPICIOUS_TAP_BURST:${hourBucket}`,
              now,
            });
            await client.query('COMMIT');
            txClosed = true;
            return {
              ok: false as const,
              status: 429,
              error: `Juda tez bosish aniqlandi. ${retryAfterSec} soniya kuting.`,
            };
          }

          if (acceptedTaps <= 0) {
            await client.query('COMMIT');
            txClosed = true;
            return {
              ok: false as const,
              status: 400,
              error: 'Energiya tugadi! Tiklanishini kuting yoki + tugmasini bosing.',
              balance,
              totalEarned,
              totalTaps,
              energy: newEnergy,
              maxEnergy,
              energyUpdatedAt: finalEnergyUpdatedAtIso,
              serverTime: nowIso,
            };
          }

          // Evaluate accepted tap anomalies in memory from returned sliding window arrays
          const rawAccTs = Array.isArray(step2.next_accepted_ts) ? step2.next_accepted_ts : [];
          const rawAccCnt = Array.isArray(step2.next_accepted_counts)
            ? step2.next_accepted_counts
            : [];
          const pairLen = Math.min(rawAccTs.length, rawAccCnt.length);
          const acceptedBatches: AcceptedTapBatchSample[] = [];
          for (let i = 0; i < pairLen; i++) {
            const tsVal = Number(rawAccTs[i]);
            const cntVal = Number(rawAccCnt[i]);
            if (Number.isFinite(tsVal) && Number.isFinite(cntVal) && cntVal > 0) {
              acceptedBatches.push({ ts: tsVal, acceptedTaps: cntVal });
            }
          }

          const anomalies = evaluateAcceptedTapAnomalies({
            userId: user.id,
            acceptedBatches,
            nowMs,
          });
          if (anomalies.length > 0) {
            const clientTx = drizzle(client, { schema });
            for (const signal of anomalies) {
              await recordFraudSignalInTx(clientTx, signal);
            }
          }

          // 4. COMMIT atomic transaction
          await client.query('COMMIT');
          txClosed = true;

          const updatedEnergyAt = step2.energy_updated_at
            ? step2.energy_updated_at instanceof Date
              ? step2.energy_updated_at.toISOString()
              : new Date(step2.energy_updated_at).toISOString()
            : finalEnergyUpdatedAtIso;

          return {
            ok: true as const,
            acceptedTaps,
            coinsEarned,
            balance: Number(step2.balance ?? balance + coinsEarned),
            totalEarned: Number(step2.total_earned ?? totalEarned + coinsEarned),
            totalTaps: Number(step2.total_taps ?? totalTaps + acceptedTaps),
            energy: Number(step2.energy ?? newEnergy),
            maxEnergy,
            rechargeRate,
            tapPower,
            energyUpdatedAt: updatedEnergyAt,
            serverTime: nowIso,
          };
        } catch (err) {
          if (!txClosed) {
            try {
              await client.query('ROLLBACK');
            } catch {
              destroyClient = true;
            }
          }
          throw err;
        } finally {
          client.release(destroyClient);
        }
      }, 'processAuthoritativeTaps');
    }, 'processAuthoritativeTaps');
  };

  const execute = storeMode === 'memory' ? executeMemoryMode : executePostgresMode;

  if (!dedupeKey || skipLocalCache) {
    return execute();
  }

  const promise = execute();
  inFlightTapBatches.set(dedupeKey, promise);
  try {
    const result = await promise;
    if (result.ok) {
      pruneTapBatchCache(Date.now());
      completedTapBatches.set(dedupeKey, {
        expiresAt: Date.now() + TAP_BATCH_CACHE_TTL_MS,
        result,
      });
    }
    return result;
  } finally {
    inFlightTapBatches.delete(dedupeKey);
  }
}

/**
 * Uses a free full-energy refill on the server.
 * Updates ONLY energy, energy_updated_at, and free_refills_left — NEVER modifies coins.
 */
export async function useServerFreeEnergyRefill(
  userId: string,
  now: Date = new Date(),
): Promise<
  | {
      ok: true;
      energy: number;
      maxEnergy: number;
      freeRefillsLeft: number;
      energyUpdatedAt: string;
      serverTime: string;
    }
  | { ok: false; status: number; error: string }
> {
  return withDbRetry(async () => {
    return await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('update')
        .limit(1);
      const user = rows[0];
      if (!user || (user.status !== 'active' && user.status !== 'flagged')) {
        return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
      }

      const calc = computeRegeneratedEnergy({
        energy: user.energy,
        maxEnergy: user.maxEnergy,
        rechargeRate: user.rechargeRate,
        energyUpdatedAt: user.energyUpdatedAt,
        now,
      });

      if (user.freeRefillsLeft <= 0) {
        return { ok: false as const, status: 400, error: "Bepul to'ldirishlar tugagan" };
      }
      if (calc.energy >= calc.maxEnergy) {
        return { ok: false as const, status: 400, error: "Energiya allaqachon to'liq" };
      }

      const updatedRows = await tx
        .update(users)
        .set({
          energy: calc.maxEnergy,
          energyUpdatedAt: now,
          freeRefillsLeft: user.freeRefillsLeft - 1,
          lastActiveAt: now,
        })
        .where(eq(users.id, user.id))
        .returning({
          energy: users.energy,
          maxEnergy: users.maxEnergy,
          freeRefillsLeft: users.freeRefillsLeft,
          energyUpdatedAt: users.energyUpdatedAt,
        });

      const updated = updatedRows[0];
      return {
        ok: true as const,
        energy: updated.energy,
        maxEnergy: updated.maxEnergy,
        freeRefillsLeft: updated.freeRefillsLeft,
        energyUpdatedAt: updated.energyUpdatedAt.toISOString(),
        serverTime: now.toISOString(),
      };
    });
  }, 'useServerFreeEnergyRefill');
}

export type UpgradeType = 'tap_power' | 'energy_limit' | 'recharge_speed';

export async function purchaseServerUpgrade(
  userId: string,
  upgradeType: UpgradeType,
  now: Date = new Date(),
  options?: { idempotencyKey?: string; expectedLevel?: number },
): Promise<
  | {
      ok: true;
      upgradeType: UpgradeType;
      cost: number;
      balance: number;
      tapPower: number;
      tapPowerLevel: number;
      energy: number;
      maxEnergy: number;
      energyLimitLevel: number;
      rechargeRate: number;
      rechargeSpeedLevel: number;
      energyUpdatedAt: string;
      serverTime: string;
      deduplicated?: boolean;
    }
  | { ok: false; status: number; error: string }
> {
  const rawClientKey =
    typeof options?.idempotencyKey === 'string' ? options.idempotencyKey.trim() : '';
  const cleanClientKey =
    rawClientKey && /^[A-Za-z0-9_:-]{6,96}$/.test(rawClientKey) ? rawClientKey : null;
  const fallbackOpKey = `upg_op_${crypto.randomBytes(8).toString('hex')}`;
  const sourceOpId = `${upgradeType}:${cleanClientKey ?? fallbackOpKey}`;
  const ledgerIdemKeyOverride = cleanClientKey
    ? `upgrade:${upgradeType}:req:${cleanClientKey}`
    : null;
  const expectedLevel =
    options?.expectedLevel !== undefined && Number.isInteger(options.expectedLevel)
      ? options.expectedLevel
      : null;

  return withDbRetry(async () => {
    return await withTransactionDeadlockRetry(async () => {
      return await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(users)
          .where(eq(users.id, userId))
          .for('update')
          .limit(1);
        const user = rows[0];
        if (!user || (user.status !== 'active' && user.status !== 'flagged')) {
          return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
        }

        // Check if this exact operation or client idempotencyKey already committed (e.g., ambiguous COMMIT retry or parallel duplicate)
        const existingTxRows = await tx
          .select({ amount: coinTransactions.amount })
          .from(coinTransactions)
          .where(
            ledgerIdemKeyOverride
              ? and(
                  eq(coinTransactions.userId, user.id),
                  eq(coinTransactions.idempotencyKey, ledgerIdemKeyOverride),
                )
              : and(
                  eq(coinTransactions.userId, user.id),
                  eq(coinTransactions.sourceTable, 'users_upgrade'),
                  eq(coinTransactions.sourceId, sourceOpId),
                ),
          )
          .limit(1);

        if (existingTxRows.length > 0) {
          return {
            ok: true as const,
            upgradeType,
            cost: existingTxRows[0].amount,
            balance: user.balance,
            tapPower: user.tapPower,
            tapPowerLevel: user.tapPowerLevel,
            energy: user.energy,
            maxEnergy: user.maxEnergy,
            energyLimitLevel: user.energyLimitLevel,
            rechargeRate: user.rechargeRate,
            rechargeSpeedLevel: user.rechargeSpeedLevel,
            energyUpdatedAt: user.energyUpdatedAt.toISOString(),
            serverTime: now.toISOString(),
            deduplicated: true,
          };
        }

        const calc = computeRegeneratedEnergy({
          energy: user.energy,
          maxEnergy: user.maxEnergy,
          rechargeRate: user.rechargeRate,
          energyUpdatedAt: user.energyUpdatedAt,
          now,
        });

        let cost = 0;
        let currentLevel = 0;
        let nextLevel = 0;
        let upgradeDescription = '';
        let upgradeReason = '';
        const nextValues: Partial<typeof users.$inferInsert> = {
          energy: calc.energy,
          energyUpdatedAt: calc.nextEnergyUpdatedAt,
          lastActiveAt: now,
        };

        if (upgradeType === 'tap_power') {
          currentLevel = user.tapPowerLevel;
          cost = 1000 * user.tapPowerLevel * user.tapPowerLevel;
          nextLevel = user.tapPowerLevel + 1;
          nextValues.tapPower = user.tapPower + 1;
          nextValues.tapPowerLevel = nextLevel;
          upgradeDescription = `Kuchaytirish: Bosish kuchi (${nextLevel}-daraja)`;
          upgradeReason = `Har bosish kuchi +${user.tapPower + 1} TapCoin ga oshirildi`;
        } else if (upgradeType === 'energy_limit') {
          currentLevel = user.energyLimitLevel;
          cost = 1000 * user.energyLimitLevel * user.energyLimitLevel;
          nextLevel = user.energyLimitLevel + 1;
          nextValues.maxEnergy = user.maxEnergy + 50;
          nextValues.energy = Math.min(user.maxEnergy + 50, calc.energy + 50);
          nextValues.energyLimitLevel = nextLevel;
          nextValues.energyUpdatedAt = now;
          upgradeDescription = `Kuchaytirish: Energiya sig'imi (${nextLevel}-daraja)`;
          upgradeReason = `Maksimal energiya ${user.maxEnergy + 50} ga oshirildi`;
        } else if (upgradeType === 'recharge_speed') {
          currentLevel = user.rechargeSpeedLevel;
          if (user.rechargeSpeedLevel >= MAX_RECHARGE_SPEED_LEVEL) {
            return { ok: false as const, status: 400, error: 'Tiklanish tezligi maksimal darajada' };
          }
          cost = 1500 * user.rechargeSpeedLevel * user.rechargeSpeedLevel;
          nextLevel = user.rechargeSpeedLevel + 1;
          nextValues.rechargeRate = user.rechargeRate + 1;
          nextValues.rechargeSpeedLevel = nextLevel;
          upgradeDescription = `Kuchaytirish: Tiklanish tezligi (${nextLevel}-daraja)`;
          upgradeReason = `Tiklanish tezligi +${user.rechargeRate + 1}/tik ga oshirildi`;
        } else {
          return { ok: false as const, status: 400, error: "Noto'g'ri kuchaytirgich turi" };
        }

        if (expectedLevel !== null && currentLevel !== expectedLevel) {
          return {
            ok: false as const,
            status: 409,
            error: "Ushbu daraja allaqachon yangilangan, sahifani yangilang",
          };
        }

        if (user.balance < cost) {
          return { ok: false as const, status: 400, error: 'TapCoin balansi yetarli emas' };
        }

        const updatedRows = await tx
          .update(users)
          .set({
            ...nextValues,
            balance: sql`${users.balance} - ${cost}`,
          })
          .where(and(eq(users.id, user.id), sql`${users.balance} >= ${cost}`))
          .returning();

        const updated = updatedRows[0];
        if (!updated) {
          return { ok: false as const, status: 400, error: 'TapCoin balansi yetarli emas' };
        }

        const insertedTxId = await recordCoinTransactionInTx(tx, {
          userId: user.id,
          txType: 'expense',
          category: 'upgrade',
          amount: cost,
          balanceAfter: updated.balance,
          description: upgradeDescription,
          reason: upgradeReason,
          sourceTable: 'users_upgrade',
          sourceId: sourceOpId,
          idempotencyKey: ledgerIdemKeyOverride ?? `upgrade:${upgradeType}:lvl_${nextLevel}`,
          createdAt: now,
        });

        if (ledgerIdemKeyOverride && !insertedTxId) {
          throw new Error('DUPLICATE_UPGRADE_IDEMPOTENCY');
        }

        return {
          ok: true as const,
          upgradeType,
          cost,
          balance: updated.balance,
          tapPower: updated.tapPower,
          tapPowerLevel: updated.tapPowerLevel,
          energy: updated.energy,
          maxEnergy: updated.maxEnergy,
          energyLimitLevel: updated.energyLimitLevel,
          rechargeRate: updated.rechargeRate,
          rechargeSpeedLevel: updated.rechargeSpeedLevel,
          energyUpdatedAt: updated.energyUpdatedAt.toISOString(),
          serverTime: now.toISOString(),
        };
      });
    }, 'purchaseServerUpgrade');
  }, 'purchaseServerUpgrade');
}

export async function claimServerDailyReward(
  userId: string,
  now: Date = new Date(),
): Promise<
  | {
      ok: true;
      streak: number;
      longestStreak: number;
      multiplier: number;
      rewardAmount: number;
      lastDailyClaimDate: string;
      balance: number;
      totalEarned: number;
    }
  | { ok: false; status: number; error: string }
> {
  const todayKey = getTashkentDateKey(now);

  return withDbRetry(async () => {
    return await withTransactionDeadlockRetry(async () => {
      return await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('update')
        .limit(1);
      const user = rows[0];
      if (!user || (user.status !== 'active' && user.status !== 'flagged')) {
        return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
      }
      const restriction = getActiveRewardRestriction(user, now);
      if (restriction) {
        return { ok: false as const, status: 403, error: formatRestrictionErrorMessage(restriction) };
      }

      const dayGap = user.lastDailyClaimDate
        ? getDateKeyDiff(user.lastDailyClaimDate, todayKey)
        : null;
      if (dayGap === 0) {
        return { ok: false as const, status: 409, error: 'Bugungi mukofot allaqachon olingan!' };
      }

      const continuingStreak = dayGap === 1 ? user.dailyStreak : 0;
      const nextStreak = continuingStreak + 1;
      const longestStreak = Math.max(user.longestDailyStreak, nextStreak);
      const cycleDay = ((nextStreak - 1) % 7) + 1;
      const baseReward =
        SERVER_DAILY_REWARDS.find((d) => d.day === cycleDay)?.reward ??
        SERVER_DAILY_REWARDS[0].reward;
      const multiplier = getServerStreakMultiplier(nextStreak);
      const rewardAmount = Math.round(baseReward * multiplier);

      const claimId = `clm_${crypto.randomBytes(6).toString('hex')}`;
      const claimInsert = await tx
        .insert(rewardClaims)
        .values({
          id: claimId,
          userId: user.id,
          claimType: 'daily_reward',
          claimKey: `daily:${todayKey}`,
          amount: rewardAmount,
          status: 'credited',
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning();

      if (claimInsert.length === 0) {
        return { ok: false as const, status: 409, error: 'Bugungi mukofot allaqachon olingan!' };
      }

      const updatedRows = await tx
        .update(users)
        .set({
          balance: sql`${users.balance} + ${rewardAmount}`,
          totalEarned: sql`${users.totalEarned} + ${rewardAmount}`,
          dailyStreak: nextStreak,
          longestDailyStreak: longestStreak,
          lastDailyClaimDate: todayKey,
          lastActiveAt: now,
        })
        .where(eq(users.id, user.id))
        .returning({ balance: users.balance, totalEarned: users.totalEarned });

      await recordCoinTransactionInTx(tx, {
        userId: user.id,
        txType: 'income',
        category: 'daily',
        amount: rewardAmount,
        balanceAfter: updatedRows[0].balance,
        description: `Kunlik mukofot (${nextStreak}-kun)`,
        reason: `${todayKey} · ${multiplier}x seriya koeffitsiyenti`,
        sourceTable: 'reward_claims',
        sourceId: claimId,
        idempotencyKey: `daily_reward:daily:${todayKey}`,
        createdAt: now,
      });

        return {
          ok: true as const,
          streak: nextStreak,
          longestStreak,
          multiplier,
          rewardAmount,
          lastDailyClaimDate: todayKey,
          balance: updatedRows[0].balance,
          totalEarned: updatedRows[0].totalEarned,
        };
      });
    }, 'claimServerDailyReward');
  }, 'claimServerDailyReward');
}

export async function claimServerTaskReward(
  userId: string,
  taskId: string,
  now: Date = new Date(),
): Promise<
  | {
      ok: true;
      taskId: string;
      title: string;
      rewardAmount: number;
      balance: number;
      totalEarned: number;
    }
  | { ok: false; status: number; error: string }
> {
  const task = SERVER_TASKS.find((t) => t.id === taskId);
  if (!task) {
    return { ok: false, status: 404, error: 'Vazifa topilmadi' };
  }

  return withDbRetry(async () => {
    return await withTransactionDeadlockRetry(async () => {
      return await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('update')
        .limit(1);
      const user = rows[0];
      if (!user || (user.status !== 'active' && user.status !== 'flagged')) {
        return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
      }
      const restriction = getActiveRewardRestriction(user, now);
      if (restriction) {
        return { ok: false as const, status: 403, error: formatRestrictionErrorMessage(restriction) };
      }

      if (task.targetTaps && user.totalTaps < task.targetTaps) {
        return {
          ok: false as const,
          status: 400,
          error: `Ushbu vazifa uchun kamida ${task.targetTaps} marta tanga bosish kerak`,
        };
      }

      const claimId = `clm_${crypto.randomBytes(6).toString('hex')}`;
      const claimInsert = await tx
        .insert(rewardClaims)
        .values({
          id: claimId,
          userId: user.id,
          claimType: 'task',
          claimKey: `task:${task.id}`,
          amount: task.reward,
          status: 'credited',
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning();

      if (claimInsert.length === 0) {
        return { ok: false as const, status: 409, error: 'Ushbu vazifa mukofoti allaqachon olingan' };
      }

      const updatedRows = await tx
        .update(users)
        .set({
          balance: sql`${users.balance} + ${task.reward}`,
          totalEarned: sql`${users.totalEarned} + ${task.reward}`,
          lastActiveAt: now,
        })
        .where(eq(users.id, user.id))
        .returning({ balance: users.balance, totalEarned: users.totalEarned });

      await recordCoinTransactionInTx(tx, {
        userId: user.id,
        txType: 'income',
        category: 'task',
        amount: task.reward,
        balanceAfter: updatedRows[0].balance,
        description: `Vazifa: ${task.title}`,
        reason: task.targetTaps ? 'Bosish maqsadi bajarildi' : 'Vazifa bajarildi',
        sourceTable: 'reward_claims',
        sourceId: claimId,
        idempotencyKey: `task:${task.id}`,
        createdAt: now,
      });

        return {
          ok: true as const,
          taskId: task.id,
          title: task.title,
          rewardAmount: task.reward,
          balance: updatedRows[0].balance,
          totalEarned: updatedRows[0].totalEarned,
        };
      });
    }, 'claimServerTaskReward');
  }, 'claimServerTaskReward');
}
