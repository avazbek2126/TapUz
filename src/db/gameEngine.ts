import crypto from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db, pool, withDbRetry } from './index.ts';
import { rewardClaims, sponsorChannelClaims, users, type UserRecord } from './schema.ts';
import { getTaskTitleMap } from './tasks.ts';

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
}

export async function getAuthoritativeGameState(
  userId: string,
  now: Date = new Date(),
): Promise<AuthoritativeGameState | null> {
  const synced = await syncUserEnergyOnly(userId, now);
  if (!synced) return null;
  const { user, regenerated } = synced;

  const [claims, sponsorClaims, taskTitleMap] = await Promise.all([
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

  const activities = claims.slice(0, 20).map((c) => ({
    id: c.id,
    title: formatClaimActivityTitle(c.claimType, c.claimKey, taskTitleMap),
    amount: c.amount,
    time: c.createdAt.toLocaleDateString('uz-UZ'),
    type: 'earn' as const,
  }));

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
  };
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
  accepted_taps: number;
  coins_earned: number;
  balance: number;
  total_earned: number;
  total_taps: number;
  energy: number;
  max_energy: number;
  recharge_rate: number;
  energy_updated_at: Date | string;
}

/**
 * Single-round-trip atomic PostgreSQL tap processing:
 * - Acquires a row-level FOR UPDATE lock on the user's row
 * - Computes exact elapsed energy regeneration (1500ms ticks, rechargeRate, maxEnergy)
 * - Clamps accepted taps to floor(energy / tapPower)
 * - Atomically credits balance/total_earned/total_taps and updates energy/energy_updated_at
 * - Returns authoritative balances and energy in 1 network round-trip (vs 4 previously)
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
regen AS (
  SELECT
    l.*,
    CASE
      WHEN l.clamped_energy >= l.max_energy THEN 0::bigint
      ELSE GREATEST(
        0::bigint,
        FLOOR(EXTRACT(EPOCH FROM ($3::timestamptz - l.energy_updated_at)) * 1000.0 / 1500.0)::bigint
      )
    END AS ticks
  FROM locked l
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
    LEAST($2::integer, FLOOR(c.calc_energy::numeric / c.tap_power::numeric)::integer) AS accepted_taps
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
      p.status = 'active' AND (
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
)
SELECT
  f.status,
  f.accepted_taps,
  f.coins_earned,
  COALESCE(u.balance, f.balance) AS balance,
  COALESCE(u.total_earned, f.total_earned) AS total_earned,
  COALESCE(u.total_taps, f.total_taps) AS total_taps,
  COALESCE(u.energy, f.new_energy) AS energy,
  COALESCE(u.max_energy, f.max_energy) AS max_energy,
  COALESCE(u.recharge_rate, f.recharge_rate) AS recharge_rate,
  COALESCE(u.energy_updated_at, f.final_energy_updated_at) AS energy_updated_at
FROM final_calc f
LEFT JOIN updated u ON true
`;

export async function processAuthoritativeTaps(
  userId: string,
  rawTapCount: number,
  rawBatchId?: string | null,
  now: Date = new Date(),
): Promise<TapProcessResult> {
  const requestedTaps = Math.floor(Number(rawTapCount));
  if (!Number.isFinite(requestedTaps) || requestedTaps < 1 || requestedTaps > MAX_TAPS_PER_REQUEST) {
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
      return {
        ok: false,
        status: 400,
        error: "Noto'g'ri batchId formati",
      };
    }
    normalizedBatchId = trimmed;
  }

  const dedupeKey = normalizedBatchId ? `${userId}:${normalizedBatchId}` : null;
  const nowMs = now.getTime();

  if (dedupeKey) {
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

  const execute = async (): Promise<TapProcessResult> => {
    const queryResult = await withDbRetry(
      () => pool.query<AtomicTapRow>(ATOMIC_TAP_SQL, [userId, requestedTaps, now.toISOString()]),
      'processAuthoritativeTaps',
    );

    const row = queryResult.rows[0];
    if (!row || row.status !== 'active') {
      return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
    }

    const energyUpdatedAtIso =
      row.energy_updated_at instanceof Date
        ? row.energy_updated_at.toISOString()
        : new Date(row.energy_updated_at).toISOString();

    const acceptedTaps = Number(row.accepted_taps);
    if (acceptedTaps <= 0) {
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
      energyUpdatedAt: energyUpdatedAtIso,
      serverTime: now.toISOString(),
    };
  };

  if (!dedupeKey) {
    return execute();
  }

  const promise = execute();
  inFlightTapBatches.set(dedupeKey, promise);
  try {
    const result = await promise;
    pruneTapBatchCache(Date.now());
    completedTapBatches.set(dedupeKey, {
      expiresAt: Date.now() + TAP_BATCH_CACHE_TTL_MS,
      result,
    });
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
      if (!user || user.status !== 'active') {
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
      if (!user || user.status !== 'active') {
        return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
      }

      const calc = computeRegeneratedEnergy({
        energy: user.energy,
        maxEnergy: user.maxEnergy,
        rechargeRate: user.rechargeRate,
        energyUpdatedAt: user.energyUpdatedAt,
        now,
      });

      let cost = 0;
      const nextValues: Partial<typeof users.$inferInsert> = {
        energy: calc.energy,
        energyUpdatedAt: calc.nextEnergyUpdatedAt,
        lastActiveAt: now,
      };

      if (upgradeType === 'tap_power') {
        cost = 1000 * user.tapPowerLevel * user.tapPowerLevel;
        nextValues.tapPower = user.tapPower + 1;
        nextValues.tapPowerLevel = user.tapPowerLevel + 1;
      } else if (upgradeType === 'energy_limit') {
        cost = 1000 * user.energyLimitLevel * user.energyLimitLevel;
        nextValues.maxEnergy = user.maxEnergy + 50;
        nextValues.energy = Math.min(user.maxEnergy + 50, calc.energy + 50);
        nextValues.energyLimitLevel = user.energyLimitLevel + 1;
        nextValues.energyUpdatedAt = now;
      } else if (upgradeType === 'recharge_speed') {
        if (user.rechargeSpeedLevel >= MAX_RECHARGE_SPEED_LEVEL) {
          return { ok: false as const, status: 400, error: 'Tiklanish tezligi maksimal darajada' };
        }
        cost = 1500 * user.rechargeSpeedLevel * user.rechargeSpeedLevel;
        nextValues.rechargeRate = user.rechargeRate + 1;
        nextValues.rechargeSpeedLevel = user.rechargeSpeedLevel + 1;
      } else {
        return { ok: false as const, status: 400, error: "Noto'g'ri kuchaytirgich turi" };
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
        .where(eq(users.id, user.id))
        .returning();

      const updated = updatedRows[0];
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
    return await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('update')
        .limit(1);
      const user = rows[0];
      if (!user || user.status !== 'active') {
        return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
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

      const claimInsert = await tx
        .insert(rewardClaims)
        .values({
          id: `clm_${crypto.randomBytes(6).toString('hex')}`,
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
    return await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('update')
        .limit(1);
      const user = rows[0];
      if (!user || user.status !== 'active') {
        return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
      }

      if (task.targetTaps && user.totalTaps < task.targetTaps) {
        return {
          ok: false as const,
          status: 400,
          error: `Ushbu vazifa uchun kamida ${task.targetTaps} marta tanga bosish kerak`,
        };
      }

      const claimInsert = await tx
        .insert(rewardClaims)
        .values({
          id: `clm_${crypto.randomBytes(6).toString('hex')}`,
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
}
