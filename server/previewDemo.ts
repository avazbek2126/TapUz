import crypto from 'node:crypto';
import type { CoinHistoryFilter, CoinHistoryItemDTO, UserCoinHistoryResponse } from '../src/db/coinHistory.ts';
import type { CoinTxCategory, CoinTxType } from '../src/db/coinLedger.ts';
import type { SessionPayload } from './telegramAuth.ts';

/**
 * Strictly isolated in-memory Demo Preview store for Google AI Studio Preview.
 *
 * SECURITY GUARANTEES:
 * 1. NEVER imports or accesses PostgreSQL (`db`, `pool`, `users`, `coin_transactions`, etc.).
 * 2. Active ONLY when `process.env.NODE_ENV !== 'production'`.
 * 3. Only accepts sessions issued as `sub === PREVIEW_DEMO_USER_ID`, `verified === false`,
 *    and a valid `demoSid` claim. Real user IDs (e.g. `usr_primary`) are NEVER accepted here.
 * 4. Demo balances and transactions are ephemeral and NEVER merge into any real account.
 */
export const PREVIEW_DEMO_USER_ID = 'usr_preview_demo';

const DEMO_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_DEMO_SESSIONS = 120;
const ENERGY_REGEN_INTERVAL_MS = 1500;
const MAX_TAPS_PER_REQUEST = 50;
const MAX_RECHARGE_SPEED_LEVEL = 5;

const DEMO_DAILY_REWARDS: ReadonlyArray<{ day: number; reward: number }> = [
  { day: 1, reward: 500 },
  { day: 2, reward: 1000 },
  { day: 3, reward: 2000 },
  { day: 4, reward: 3500 },
  { day: 5, reward: 5000 },
  { day: 6, reward: 7500 },
  { day: 7, reward: 15000 },
];

export type DemoUpgradeType = 'tap_power' | 'energy_limit' | 'recharge_speed';

interface DemoActivityItem {
  id: string;
  title: string;
  amount: number;
  time: string;
  type: 'earn' | 'spend';
}

interface DemoTapBatchCached {
  expiresAt: number;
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
}

interface PreviewDemoAccount {
  demoSid: string;
  createdAtMs: number;
  lastAccessMs: number;
  balance: number;
  totalEarned: number;
  totalTaps: number;
  energy: number;
  maxEnergy: number;
  rechargeRate: number;
  energyUpdatedAt: Date;
  tapPower: number;
  tapPowerLevel: number;
  energyLimitLevel: number;
  rechargeSpeedLevel: number;
  freeRefillsLeft: number;
  dailyStreak: number;
  longestDailyStreak: number;
  lastDailyClaimDate: string | null;
  completedTasks: string[];
  activities: DemoActivityItem[];
  transactions: CoinHistoryItemDTO[];
  tapBatchCache: Map<string, DemoTapBatchCached>;
}

const demoSessions = new Map<string, PreviewDemoAccount>();

export function isPreviewDemoEnabled(): boolean {
  return process.env.NODE_ENV !== 'production';
}

export function isIsolatedPreviewDemoSession(session?: SessionPayload): boolean {
  if (!isPreviewDemoEnabled()) return false;
  return Boolean(
    session &&
      session.role === 'user' &&
      session.verified === false &&
      session.sub === PREVIEW_DEMO_USER_ID &&
      typeof session.demoSid === 'string' &&
      session.demoSid.length >= 8,
  );
}

export function createPreviewDemoSid(): string {
  return `demo_${crypto.randomBytes(10).toString('hex')}`;
}

function pruneExpiredDemoSessions(nowMs: number): void {
  for (const [sid, acc] of demoSessions.entries()) {
    if (nowMs - acc.lastAccessMs > DEMO_SESSION_TTL_MS) {
      demoSessions.delete(sid);
    }
  }
  while (demoSessions.size >= MAX_DEMO_SESSIONS) {
    const oldestKey = demoSessions.keys().next().value;
    if (oldestKey === undefined) break;
    demoSessions.delete(oldestKey);
  }
}

function createFreshDemoAccount(demoSid: string, now: Date): PreviewDemoAccount {
  return {
    demoSid,
    createdAtMs: now.getTime(),
    lastAccessMs: now.getTime(),
    balance: 0,
    totalEarned: 0,
    totalTaps: 0,
    energy: 100,
    maxEnergy: 100,
    rechargeRate: 1,
    energyUpdatedAt: now,
    tapPower: 1,
    tapPowerLevel: 1,
    energyLimitLevel: 1,
    rechargeSpeedLevel: 1,
    freeRefillsLeft: 3,
    dailyStreak: 0,
    longestDailyStreak: 0,
    lastDailyClaimDate: null,
    completedTasks: [],
    activities: [],
    transactions: [],
    tapBatchCache: new Map(),
  };
}

export function initPreviewDemoSession(demoSid: string, now: Date = new Date()): PreviewDemoAccount {
  pruneExpiredDemoSessions(now.getTime());
  const existing = demoSessions.get(demoSid);
  if (existing) {
    existing.lastAccessMs = now.getTime();
    return existing;
  }
  const fresh = createFreshDemoAccount(demoSid, now);
  demoSessions.set(demoSid, fresh);
  return fresh;
}

function getOrCreateDemoAccount(demoSid: string, now: Date = new Date()): PreviewDemoAccount {
  const nowMs = now.getTime();
  const existing = demoSessions.get(demoSid);
  if (existing && nowMs - existing.lastAccessMs <= DEMO_SESSION_TTL_MS) {
    existing.lastAccessMs = nowMs;
    return existing;
  }
  return initPreviewDemoSession(demoSid, now);
}

function syncDemoEnergy(acc: PreviewDemoAccount, now: Date): number {
  const maxEnergy = Math.max(1, acc.maxEnergy);
  const rechargeRate = Math.max(1, acc.rechargeRate);
  const currentEnergy = Math.max(0, Math.min(maxEnergy, Math.floor(acc.energy)));

  if (currentEnergy >= maxEnergy) {
    acc.energy = maxEnergy;
    acc.energyUpdatedAt = now;
    return 0;
  }

  const lastMs = acc.energyUpdatedAt.getTime();
  const elapsedMs = Math.max(0, now.getTime() - lastMs);
  const ticks = Math.floor(elapsedMs / ENERGY_REGEN_INTERVAL_MS);
  if (ticks <= 0) {
    acc.energy = currentEnergy;
    return 0;
  }

  const newEnergy = Math.min(maxEnergy, currentEnergy + ticks * rechargeRate);
  const regenerated = newEnergy - currentEnergy;
  acc.energy = newEnergy;
  acc.energyUpdatedAt =
    newEnergy >= maxEnergy ? now : new Date(lastMs + ticks * ENERGY_REGEN_INTERVAL_MS);
  return regenerated;
}

function getTashkentDateKey(now: Date = new Date()): string {
  const uz = new Date(now.getTime() + 5 * 60 * 60 * 1000);
  const y = uz.getUTCFullYear();
  const m = String(uz.getUTCMonth() + 1).padStart(2, '0');
  const d = String(uz.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDateKeyDiff(fromDateKey: string, toDateKey: string): number {
  const [fy, fm, fd] = fromDateKey.split('-').map(Number);
  const [ty, tm, td] = toDateKey.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

function getStreakMultiplier(consecutiveDay: number): number {
  const day = Math.max(1, consecutiveDay);
  if (day <= 6) return Number((1 + (day - 1) * 0.2).toFixed(2));
  if (day === 7) return 2.5;
  return Math.min(5.0, Number((2.5 + (day - 7) * 0.25).toFixed(2)));
}

function recordDemoTransaction(
  acc: PreviewDemoAccount,
  params: {
    txType: CoinTxType;
    category: CoinTxCategory;
    categoryLabel: string;
    amount: number;
    balanceAfter: number;
    description: string;
    reason: string;
    now: Date;
  },
) {
  acc.transactions.unshift({
    id: `demo_tx_${crypto.randomBytes(5).toString('hex')}`,
    txType: params.txType,
    category: params.category,
    categoryLabel: params.categoryLabel,
    amount: params.amount,
    balanceAfter: params.balanceAfter,
    description: params.description,
    reason: params.reason,
    createdAt: params.now.toISOString(),
    isHistoricalLegacy: false,
  });
  if (acc.transactions.length > 200) {
    acc.transactions.length = 200;
  }
}

function pushDemoActivity(acc: PreviewDemoAccount, item: Omit<DemoActivityItem, 'id' | 'time'>) {
  acc.activities.unshift({
    id: `demo_act_${crypto.randomBytes(4).toString('hex')}`,
    title: item.title,
    amount: item.amount,
    time: 'Hozirgina (Demo)',
    type: item.type,
  });
  if (acc.activities.length > 20) {
    acc.activities.length = 20;
  }
}

export function getDemoGameState(demoSid: string, now: Date = new Date()) {
  const acc = getOrCreateDemoAccount(demoSid, now);
  const regenerated = syncDemoEnergy(acc, now);
  return {
    balance: acc.balance,
    totalEarned: acc.totalEarned,
    referralEarnings: 0,
    totalTaps: acc.totalTaps,
    energy: acc.energy,
    maxEnergy: acc.maxEnergy,
    rechargeRate: acc.rechargeRate,
    regenIntervalMs: ENERGY_REGEN_INTERVAL_MS,
    energyUpdatedAt: acc.energyUpdatedAt.toISOString(),
    serverTime: now.toISOString(),
    energyRegenerated: regenerated,
    tapPower: acc.tapPower,
    tapPowerLevel: acc.tapPowerLevel,
    energyLimitLevel: acc.energyLimitLevel,
    rechargeSpeedLevel: acc.rechargeSpeedLevel,
    freeRefillsLeft: acc.freeRefillsLeft,
    dailyStreak: acc.dailyStreak,
    longestDailyStreak: acc.longestDailyStreak,
    lastDailyClaimDate: acc.lastDailyClaimDate,
    completedTasks: [...acc.completedTasks],
    claimedSponsors: [],
    activities: [...acc.activities],
    rewardRestriction: null,
  };
}

export function processDemoTaps(
  demoSid: string,
  requestedTaps: number,
  batchId?: string,
  now: Date = new Date(),
) {
  const acc = getOrCreateDemoAccount(demoSid, now);
  const count = Math.floor(Number(requestedTaps));
  if (!Number.isFinite(count) || count < 1 || count > MAX_TAPS_PER_REQUEST) {
    return {
      ok: false as const,
      status: 400,
      error: `Bir so'rovda bosishlar soni 1 dan ${MAX_TAPS_PER_REQUEST} gacha bo'lishi kerak`,
    };
  }

  const normalizedBatchId =
    typeof batchId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(batchId.trim())
      ? batchId.trim()
      : null;

  if (normalizedBatchId) {
    const cached = acc.tapBatchCache.get(normalizedBatchId);
    if (cached && cached.expiresAt > now.getTime()) {
      return {
        ok: true as const,
        acceptedTaps: cached.acceptedTaps,
        coinsEarned: cached.coinsEarned,
        balance: cached.balance,
        totalEarned: cached.totalEarned,
        totalTaps: cached.totalTaps,
        energy: cached.energy,
        maxEnergy: cached.maxEnergy,
        rechargeRate: cached.rechargeRate,
        tapPower: cached.tapPower,
        energyUpdatedAt: cached.energyUpdatedAt,
        serverTime: now.toISOString(),
        deduplicated: true,
        demoMode: true,
      };
    }
  }

  syncDemoEnergy(acc, now);
  const tapPower = Math.max(1, acc.tapPower);
  const maxAffordable = Math.floor(acc.energy / tapPower);
  const acceptedTaps = Math.min(count, maxAffordable);

  if (acceptedTaps <= 0) {
    return {
      ok: false as const,
      status: 400,
      error: 'Energiya tugadi! Tiklanishini kuting yoki + tugmasini bosing.',
      balance: acc.balance,
      totalEarned: acc.totalEarned,
      totalTaps: acc.totalTaps,
      energy: acc.energy,
      maxEnergy: acc.maxEnergy,
      energyUpdatedAt: acc.energyUpdatedAt.toISOString(),
      serverTime: now.toISOString(),
    };
  }

  const wasFullEnergy = acc.energy >= acc.maxEnergy;
  const energySpent = acceptedTaps * tapPower;
  const coinsEarned = acceptedTaps * tapPower;

  acc.energy = Math.max(0, acc.energy - energySpent);
  if (wasFullEnergy && acc.energy < acc.maxEnergy) {
    acc.energyUpdatedAt = now;
  }
  acc.balance += coinsEarned;
  acc.totalEarned += coinsEarned;
  acc.totalTaps += acceptedTaps;

  recordDemoTransaction(acc, {
    txType: 'income',
    category: 'tap',
    categoryLabel: 'Tap',
    amount: coinsEarned,
    balanceAfter: acc.balance,
    description: `${acceptedTaps} marta bosish (Demo)`,
    reason: 'Demo bosish mukofoti',
    now,
  });

  const energyUpdatedAtIso = acc.energyUpdatedAt.toISOString();
  const serverTimeIso = now.toISOString();

  if (normalizedBatchId) {
    if (acc.tapBatchCache.size > 200) {
      const oldest = acc.tapBatchCache.keys().next().value;
      if (oldest !== undefined) acc.tapBatchCache.delete(oldest);
    }
    acc.tapBatchCache.set(normalizedBatchId, {
      expiresAt: now.getTime() + 120_000,
      acceptedTaps,
      coinsEarned,
      balance: acc.balance,
      totalEarned: acc.totalEarned,
      totalTaps: acc.totalTaps,
      energy: acc.energy,
      maxEnergy: acc.maxEnergy,
      rechargeRate: acc.rechargeRate,
      tapPower,
      energyUpdatedAt: energyUpdatedAtIso,
      serverTime: serverTimeIso,
    });
  }

  return {
    ok: true as const,
    acceptedTaps,
    coinsEarned,
    balance: acc.balance,
    totalEarned: acc.totalEarned,
    totalTaps: acc.totalTaps,
    energy: acc.energy,
    maxEnergy: acc.maxEnergy,
    rechargeRate: acc.rechargeRate,
    tapPower,
    energyUpdatedAt: energyUpdatedAtIso,
    serverTime: serverTimeIso,
    demoMode: true,
  };
}

export function useDemoFreeEnergyRefill(demoSid: string, now: Date = new Date()) {
  const acc = getOrCreateDemoAccount(demoSid, now);
  syncDemoEnergy(acc, now);

  if (acc.freeRefillsLeft <= 0) {
    return { ok: false as const, status: 400, error: "Bepul to'ldirishlar tugagan" };
  }
  if (acc.energy >= acc.maxEnergy) {
    return { ok: false as const, status: 400, error: "Energiya allaqachon to'liq" };
  }

  acc.energy = acc.maxEnergy;
  acc.energyUpdatedAt = now;
  acc.freeRefillsLeft -= 1;

  return {
    ok: true as const,
    energy: acc.energy,
    maxEnergy: acc.maxEnergy,
    freeRefillsLeft: acc.freeRefillsLeft,
    energyUpdatedAt: acc.energyUpdatedAt.toISOString(),
    serverTime: now.toISOString(),
    demoMode: true,
  };
}

export function purchaseDemoUpgrade(
  demoSid: string,
  upgradeType: DemoUpgradeType,
  now: Date = new Date(),
) {
  const acc = getOrCreateDemoAccount(demoSid, now);
  syncDemoEnergy(acc, now);

  let cost = 0;
  let description = '';
  let reason = '';

  if (upgradeType === 'tap_power') {
    cost = 1000 * acc.tapPowerLevel * acc.tapPowerLevel;
    if (acc.balance < cost) {
      return { ok: false as const, status: 400, error: 'Demo TapCoin balansi yetarli emas' };
    }
    acc.balance -= cost;
    acc.tapPower += 1;
    acc.tapPowerLevel += 1;
    description = `Kuchaytirish: Bosish kuchi (${acc.tapPowerLevel}-daraja, Demo)`;
    reason = `Har bosish kuchi +${acc.tapPower} TapCoin ga oshirildi`;
  } else if (upgradeType === 'energy_limit') {
    cost = 1000 * acc.energyLimitLevel * acc.energyLimitLevel;
    if (acc.balance < cost) {
      return { ok: false as const, status: 400, error: 'Demo TapCoin balansi yetarli emas' };
    }
    acc.balance -= cost;
    acc.maxEnergy += 50;
    acc.energy = Math.min(acc.maxEnergy, acc.energy + 50);
    acc.energyUpdatedAt = now;
    acc.energyLimitLevel += 1;
    description = `Kuchaytirish: Energiya sig'imi (${acc.energyLimitLevel}-daraja, Demo)`;
    reason = `Maksimal energiya ${acc.maxEnergy} ga oshirildi`;
  } else if (upgradeType === 'recharge_speed') {
    if (acc.rechargeSpeedLevel >= MAX_RECHARGE_SPEED_LEVEL) {
      return { ok: false as const, status: 400, error: 'Tiklanish tezligi maksimal darajada' };
    }
    cost = 1500 * acc.rechargeSpeedLevel * acc.rechargeSpeedLevel;
    if (acc.balance < cost) {
      return { ok: false as const, status: 400, error: 'Demo TapCoin balansi yetarli emas' };
    }
    acc.balance -= cost;
    acc.rechargeRate += 1;
    acc.rechargeSpeedLevel += 1;
    description = `Kuchaytirish: Tiklanish tezligi (${acc.rechargeSpeedLevel}-daraja, Demo)`;
    reason = `Tiklanish tezligi +${acc.rechargeRate}/tik ga oshirildi`;
  } else {
    return { ok: false as const, status: 400, error: "Noto'g'ri kuchaytirgich turi" };
  }

  recordDemoTransaction(acc, {
    txType: 'expense',
    category: 'upgrade',
    categoryLabel: 'Kuchaytirish',
    amount: cost,
    balanceAfter: acc.balance,
    description,
    reason,
    now,
  });
  pushDemoActivity(acc, { title: description, amount: cost, type: 'spend' });

  return {
    ok: true as const,
    upgradeType,
    cost,
    balance: acc.balance,
    tapPower: acc.tapPower,
    tapPowerLevel: acc.tapPowerLevel,
    energy: acc.energy,
    maxEnergy: acc.maxEnergy,
    energyLimitLevel: acc.energyLimitLevel,
    rechargeRate: acc.rechargeRate,
    rechargeSpeedLevel: acc.rechargeSpeedLevel,
    energyUpdatedAt: acc.energyUpdatedAt.toISOString(),
    serverTime: now.toISOString(),
    demoMode: true,
  };
}

export function claimDemoDailyReward(demoSid: string, now: Date = new Date()) {
  const acc = getOrCreateDemoAccount(demoSid, now);
  const todayKey = getTashkentDateKey(now);

  if (acc.lastDailyClaimDate === todayKey) {
    return {
      ok: false as const,
      status: 409,
      error: 'Bugungi demo kunlik mukofot allaqachon olingan',
    };
  }

  let nextStreak = 1;
  if (acc.lastDailyClaimDate) {
    const diff = getDateKeyDiff(acc.lastDailyClaimDate, todayKey);
    if (diff === 1) {
      nextStreak = acc.dailyStreak + 1;
    }
  }

  const slotDay = ((nextStreak - 1) % 7) + 1;
  const baseReward =
    DEMO_DAILY_REWARDS.find((d) => d.day === slotDay)?.reward ?? DEMO_DAILY_REWARDS[0].reward;
  const multiplier = getStreakMultiplier(nextStreak);
  const finalReward = Math.round(baseReward * multiplier);

  acc.balance += finalReward;
  acc.totalEarned += finalReward;
  acc.dailyStreak = nextStreak;
  acc.longestDailyStreak = Math.max(acc.longestDailyStreak, nextStreak);
  acc.lastDailyClaimDate = todayKey;

  const desc = `${nextStreak}-kunlik mukofot (${multiplier}x, Demo)`;
  recordDemoTransaction(acc, {
    txType: 'income',
    category: 'daily',
    categoryLabel: 'Kunlik mukofot',
    amount: finalReward,
    balanceAfter: acc.balance,
    description: desc,
    reason: 'Demo kunlik seriya mukofoti',
    now,
  });
  pushDemoActivity(acc, { title: desc, amount: finalReward, type: 'earn' });

  return {
    ok: true as const,
    day: slotDay,
    streak: nextStreak,
    longestStreak: acc.longestDailyStreak,
    multiplier,
    baseReward,
    rewardAmount: finalReward,
    balance: acc.balance,
    totalEarned: acc.totalEarned,
    lastDailyClaimDate: todayKey,
    demoMode: true,
  };
}

export function getDemoCoinHistory(
  demoSid: string,
  options: { filter: CoinHistoryFilter; page: number; limit: number },
): UserCoinHistoryResponse {
  const acc = getOrCreateDemoAccount(demoSid);
  const all = acc.transactions;

  let totalReceived = 0;
  let totalSpent = 0;
  let incomeCount = 0;
  let expenseCount = 0;
  let referralCount = 0;
  let taskCount = 0;
  let otherCount = 0;

  for (const tx of all) {
    if (tx.txType === 'income') {
      totalReceived += tx.amount;
      incomeCount += 1;
    } else {
      totalSpent += tx.amount;
      expenseCount += 1;
    }
    if (tx.category === 'referral') referralCount += 1;
    else if (tx.category === 'task') taskCount += 1;
    else otherCount += 1;
  }

  const filtered = all.filter((tx) => {
    switch (options.filter) {
      case 'income':
        return tx.txType === 'income';
      case 'expense':
        return tx.txType === 'expense';
      case 'referral':
        return tx.category === 'referral';
      case 'task':
        return tx.category === 'task';
      case 'other':
        return tx.category !== 'referral' && tx.category !== 'task';
      default:
        return true;
    }
  });

  const limit = Math.min(Math.max(1, options.limit), 50);
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(Math.max(1, options.page), totalPages);
  const offset = (page - 1) * limit;

  return {
    summary: {
      currentBalance: acc.balance,
      totalReceived,
      totalSpent,
      transactionCount: all.length,
      postResetReceived: totalReceived,
      postResetSpent: totalSpent,
      untrackedDelta: 0,
      globalBalanceResetAt: null,
      historicalNote:
        "Preview demo rejimi — barcha balans va amallar vaqtinchalik xotirada ishlaydi va PostgreSQL bazasiga yozilmaydi.",
    },
    filter: options.filter,
    counts: {
      all: all.length,
      income: incomeCount,
      expense: expenseCount,
      referral: referralCount,
      task: taskCount,
      other: otherCount,
    },
    items: filtered.slice(offset, offset + limit),
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

export function claimDemoTapMilestoneTask(
  demoSid: string,
  task: {
    id: string;
    title: string;
    verificationMethod: string;
    targetTaps: number | null;
    rewardAmount: number;
  },
  now: Date = new Date(),
) {
  const acc = getOrCreateDemoAccount(demoSid, now);

  if (acc.completedTasks.includes(task.id)) {
    return {
      ok: false as const,
      status: 409,
      error: 'Ushbu demo vazifa mukofoti allaqachon olingan',
      alreadyClaimed: true,
    };
  }

  if (task.verificationMethod !== 'tap_milestone') {
    return {
      ok: false as const,
      status: 400,
      error:
        "Ushbu vazifa tekshiruvi faqat rasmiy Telegram Mini App (@tapcoin_app_bot) da ishlaydi",
    };
  }

  const requiredTaps = Math.max(1, Number(task.targetTaps ?? 1));
  if (acc.totalTaps < requiredTaps) {
    return {
      ok: false as const,
      status: 400,
      error: `Vazifa uchun kamida ${requiredTaps} marta bosish kerak (hozir: ${acc.totalTaps})`,
    };
  }

  const rewardAmount = Math.max(0, Math.floor(Number(task.rewardAmount) || 0));
  acc.completedTasks.push(task.id);
  acc.balance += rewardAmount;
  acc.totalEarned += rewardAmount;

  const desc = `Vazifa: ${task.title} (Demo)`;
  recordDemoTransaction(acc, {
    txType: 'income',
    category: 'task',
    categoryLabel: 'Vazifa',
    amount: rewardAmount,
    balanceAfter: acc.balance,
    description: desc,
    reason: 'Demo vazifa mukofoti',
    now,
  });
  pushDemoActivity(acc, { title: desc, amount: rewardAmount, type: 'earn' });

  return {
    ok: true as const,
    pendingApproval: false as const,
    taskId: task.id,
    title: task.title,
    rewardAmount,
    balance: acc.balance,
    totalEarned: acc.totalEarned,
    demoMode: true,
  };
}

