export type TabId = 'home' | 'tasks' | 'friends' | 'profile';

export type SheetId =
  | null
  | 'daily'
  | 'sponsors'
  | 'leaderboard'
  | 'boosts'
  | 'balance'
  | 'settings'
  | 'admin';

export interface LevelInfo {
  level: number;
  name: string;
  minCoins: number;
  nextCoins: number | null;
}

export interface TaskItem {
  id: string;
  title: string;
  subtitle: string;
  reward: number;
  category: 'ijtimoiy' | 'faollik' | 'maxsus';
  icon: 'telegram' | 'instagram' | 'youtube' | 'tap' | 'friends' | 'star';
  targetTaps?: number;
  url?: string;
}

export interface SponsorChannel {
  id: string;
  name: string;
  handle: string;
  members: string;
  reward: number;
  description: string;
}

export interface DailyRewardDay {
  day: number;
  reward: number;
}

export interface ReferralFriend {
  id: string;
  name: string;
  username: string;
  level: number;
  bonusEarned: number;
  joinedAgo: string;
  isPremium?: boolean;
}

export interface LeaderboardPlayer {
  id: string;
  name: string;
  username: string;
  level: number;
  monthlyCoins: number;
  totalCoins: number;
}

export interface ActivityEntry {
  id: string;
  title: string;
  amount: number;
  time: string;
  type: 'earn' | 'spend';
}

export interface AppSettings {
  sound: boolean;
  haptics: boolean;
  animations: boolean;
}

export interface GameState {
  balance: number;
  totalEarned: number;
  totalTaps: number;
  energy: number;
  maxEnergy: number;
  tapPower: number;
  rechargeRate: number; // energy per tick
  freeRefillsLeft: number;
  tapPowerLevel: number;
  energyLimitLevel: number;
  rechargeSpeedLevel: number;
  claimedDailyDays: number[];
  dailyStreak: number;
  longestDailyStreak: number;
  lastDailyClaimDate: string | null;
  completedTasks: string[];
  claimedSponsors: string[];
  referrals: ReferralFriend[];
  pendingReferralBonus: number;
  activities: ActivityEntry[];
  settings: AppSettings;
  userName: string;
}
