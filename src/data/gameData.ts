import type { DailyRewardDay, GameState, LevelInfo, TaskItem } from '../types';

export const ENERGY_REGEN_INTERVAL_MS = 1500;

export const LEVELS: LevelInfo[] = [
  { level: 1, name: 'Bronza', minCoins: 0, nextCoins: 13000 },
  { level: 2, name: 'Kumush', minCoins: 13000, nextCoins: 25000 },
  { level: 3, name: 'Oltin', minCoins: 25000, nextCoins: 50000 },
  { level: 4, name: 'Platina', minCoins: 50000, nextCoins: 100000 },
  { level: 5, name: 'Olmos', minCoins: 100000, nextCoins: 250000 },
  { level: 6, name: 'Usta', minCoins: 250000, nextCoins: 500000 },
  { level: 7, name: 'Afsona', minCoins: 500000, nextCoins: null },
];

export const DAILY_REWARDS: DailyRewardDay[] = [
  { day: 1, reward: 500 },
  { day: 2, reward: 1000 },
  { day: 3, reward: 2000 },
  { day: 4, reward: 3500 },
  { day: 5, reward: 5000 },
  { day: 6, reward: 7500 },
  { day: 7, reward: 15000 },
];

export const TASKS: TaskItem[] = [
  {
    id: 'task_tg_official',
    title: "TapUz rasmiy kanaliga obuna bo'ling",
    subtitle: "Yangiliklar va maxsus bonuslardan xabardor bo'ling",
    reward: 1500,
    category: 'ijtimoiy',
    icon: 'telegram',
    url: 'https://t.me/TapUzOfficial',
  },
  {
    id: 'task_tap_50',
    title: '50 marta tanga bosing',
    subtitle: "Asosiy ekranda faol o'ynang",
    reward: 750,
    category: 'faollik',
    icon: 'tap',
    targetTaps: 50,
  },
  {
    id: 'task_instagram',
    title: 'Instagram sahifamizni kuzating',
    subtitle: "Haftalik sovrinli o'yinlarda qatnashing",
    reward: 1200,
    category: 'ijtimoiy',
    icon: 'instagram',
    url: 'https://instagram.com',
  },
  {
    id: 'task_youtube',
    title: "YouTube kanalga a'zo bo'ling",
    subtitle: "Video qo'llanmalar va maslahatlar",
    reward: 2000,
    category: 'ijtimoiy',
    icon: 'youtube',
    url: 'https://youtube.com',
  },
  {
    id: 'task_chat',
    title: "TapUz muhokama guruhiga qo'shiling",
    subtitle: "O'zbekistonlik o'yinchilar bilan suhbatlashing",
    reward: 1000,
    category: 'ijtimoiy',
    icon: 'telegram',
    url: 'https://t.me/TapUzChat',
  },
  {
    id: 'task_tap_250',
    title: '250 marta tanga bosing',
    subtitle: "Tajribali o'yinchi mukofoti",
    reward: 3000,
    category: 'faollik',
    icon: 'tap',
    targetTaps: 250,
  },
];

export const INITIAL_GAME_STATE: GameState = {
  balance: 0,
  totalEarned: 0,
  totalTaps: 0,
  energy: 100,
  maxEnergy: 100,
  tapPower: 1,
  rechargeRate: 1,
  freeRefillsLeft: 3,
  tapPowerLevel: 1,
  energyLimitLevel: 1,
  rechargeSpeedLevel: 1,
  claimedDailyDays: [],
  dailyStreak: 0,
  longestDailyStreak: 0,
  lastDailyClaimDate: null,
  completedTasks: [],
  claimedSponsors: [],
  referrals: [],
  pendingReferralBonus: 0,
  activities: [],
  settings: {
    sound: true,
    haptics: true,
    animations: true,
  },
  userName: "O'yinchi",
};

export function getLevelInfo(balance: number): LevelInfo {
  const safeBalance = typeof balance === 'number' && Number.isFinite(balance) ? balance : 0;
  let current = LEVELS[0];
  for (const lvl of LEVELS) {
    if (safeBalance >= lvl.minCoins) {
      current = lvl;
    }
  }
  return current;
}

export function formatUzNumber(value: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '0';
  }
  const rounded = Math.round(value);
  const sign = rounded < 0 ? '-' : '';
  const digits = Math.abs(rounded).toString();
  return `${sign}${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}`;
}

export function formatMultiplier(multiplier: number): string {
  const safe = typeof multiplier === 'number' && Number.isFinite(multiplier) ? multiplier : 1;
  const rounded = Number(safe.toFixed(2));
  return `${Number.isInteger(rounded) ? rounded.toFixed(1) : rounded}x`;
}

export function getStreakMultiplier(consecutiveDay: number): number {
  const day = Math.max(1, Math.floor(Number.isFinite(consecutiveDay) ? consecutiveDay : 1));
  if (day <= 6) {
    return Number((1 + (day - 1) * 0.2).toFixed(2));
  }
  if (day === 7) return 2.5;
  return Math.min(5.0, Number((2.5 + (day - 7) * 0.25).toFixed(2)));
}

export function getEffectiveDailyReward(baseReward: number, consecutiveDay: number): number {
  const safeBase = typeof baseReward === 'number' && Number.isFinite(baseReward) ? baseReward : 0;
  return Math.round(safeBase * getStreakMultiplier(consecutiveDay));
}

export function getLocalDateKey(now: Date = new Date()): string {
  // Matches server Uzbekistan standard time (fixed UTC+5, no DST)
  const uzMs = now.getTime() + 5 * 60 * 60 * 1000;
  const uz = new Date(uzMs);
  const y = uz.getUTCFullYear();
  const m = String(uz.getUTCMonth() + 1).padStart(2, '0');
  const d = String(uz.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getDayDiff(fromDateKey: string, toDateKey: string): number {
  const [fy, fm, fd] = fromDateKey.split('-').map(Number);
  const [ty, tm, td] = toDateKey.split('-').map(Number);
  const fromUtc = Date.UTC(fy, fm - 1, fd);
  const toUtc = Date.UTC(ty, tm - 1, td);
  return Math.round((toUtc - fromUtc) / 86_400_000);
}
