export interface AuthUserInfo {
  id: string;
  telegramId: string | null;
  username: string | null;
  firstName: string;
  isPremium: boolean;
  isTelegramVerified: boolean;
  isAdmin?: boolean;
  referralCode: string;
  referralLink: string;
  balance: number;
  totalEarned?: number;
  totalTaps?: number;
  referralEarnings: number;
  energy?: number;
  maxEnergy?: number;
  rechargeRate?: number;
  tapPower?: number;
  energyUpdatedAt?: string;
  serverTime?: string;
  status: string;
}

export interface AuthResponse {
  token: string;
  mode: 'telegram_verified' | 'preview_session' | 'google_linked';
  botTokenConfigured?: boolean;
  isNewUser?: boolean;
  referralAssigned?: { referrerName: string; rewardAmount: number } | null;
  user: AuthUserInfo;
}

export interface ServerReferralItem {
  id: string;
  name: string;
  username: string;
  isPremium: boolean;
  isTelegramVerified: boolean;
  rewardAmount: number;
  rewardStatus: 'pending' | 'credited' | 'revoked' | 'blocked';
  userStatus: 'active' | 'flagged' | 'suspended' | 'removed';
  createdAt: string;
}

export interface ReferralsMeResponse {
  referralCode: string;
  referralLink: string;
  isTelegramVerified: boolean;
  isAdmin?: boolean;
  referralEarnings: number;
  validReferralCount: number;
  totalReferralCount: number;
  referredBy: { name: string; username: string | null; code: string } | null;
  referrals: ServerReferralItem[];
}

export interface AdminFlagReason {
  code: string;
  labelUz: string;
  severity: string;
  points: number;
}

export interface AdminUserRecord {
  id: string;
  telegramId: string | null;
  username: string | null;
  firstName: string;
  isPremium: boolean;
  isTelegramVerified: boolean;
  referralCode: string;
  referrerName: string | null;
  balance: number;
  referralEarnings: number;
  totalTaps: number;
  status: 'active' | 'flagged' | 'suspended' | 'removed';
  riskScore: number;
  flagReasons: AdminFlagReason[];
  totalReferrals: number;
  creditedReferrals: number;
  revokedReferrals: number;
  createdAt: string;
  lastActiveAt: string;
}

export interface AdminAuditLogEntry {
  id: string;
  adminActor: string;
  action: string;
  targetUserId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface AdminOverviewResponse {
  counts: {
    total: number;
    active: number;
    flagged: number;
    suspended: number;
    removed: number;
    verifiedTelegram: number;
  };
  users: AdminUserRecord[];
  auditLogs: AdminAuditLogEntry[];
}

export interface AdminAuthStatus {
  configuredViaEnv: boolean;
  claimedInDb: boolean;
  requiresSetup: boolean;
  telegramBotConfigured?: boolean;
  adminTelegramId?: string;
}

export interface TelegramWebhookStatus {
  botConfigured: boolean;
  botUsername: string;
  expectedWebhookUrl: string;
  activeWebhookUrl: string | null;
  webhookSynced: boolean;
  pendingUpdateCount: number;
  lastErrorMessage: string | null;
  lastErrorDate?: string | null;
}

export class ApiHttpError extends Error {
  status: number;
  data: Record<string, unknown>;

  constructor(message: string, status: number, data: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.data = data;
  }
}

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new ApiHttpError(
      data.error || `Server xatosi (${res.status})`,
      res.status,
      data as Record<string, unknown>,
    );
  }
  return data;
}

export function getTelegramWebAppInitData(): string {
  const tg = (
    window as unknown as {
      Telegram?: {
        WebApp?: {
          initData?: string;
          ready?: () => void;
          expand?: () => void;
        };
      };
    }
  ).Telegram?.WebApp;

  if (tg?.ready) {
    try {
      tg.ready();
      tg.expand?.();
    } catch {
      // ignore
    }
  }

  if (typeof tg?.initData === 'string' && tg.initData.trim().length > 0) {
    return tg.initData.trim();
  }

  // Fallback 1: Telegram injects signed tgWebAppData into location.hash on launch
  try {
    const hash = window.location.hash.replace(/^#/, '');
    if (hash.includes('tgWebAppData=')) {
      const params = new URLSearchParams(hash);
      const raw = params.get('tgWebAppData');
      if (raw && raw.trim().length > 0) {
        return raw.trim();
      }
    }
  } catch {
    // ignore
  }

  // Fallback 2: Check location.search for tgWebAppData
  try {
    const search = window.location.search.replace(/^\?/, '');
    if (search.includes('tgWebAppData=')) {
      const params = new URLSearchParams(search);
      const raw = params.get('tgWebAppData');
      if (raw && raw.trim().length > 0) {
        return raw.trim();
      }
    }
  } catch {
    // ignore
  }

  // Fallback 3: Telegram WebApp JS SDK caches launch params in sessionStorage
  try {
    const cached = window.sessionStorage.getItem('__telegram__initParams');
    if (cached) {
      const parsed = JSON.parse(cached) as { tgWebAppData?: string };
      if (typeof parsed.tgWebAppData === 'string' && parsed.tgWebAppData.trim().length > 0) {
        return parsed.tgWebAppData.trim();
      }
    }
  } catch {
    // ignore
  }

  return '';
}

export async function authenticateTelegramUser(): Promise<AuthResponse> {
  const initData = getTelegramWebAppInitData();
  const res = await fetch('/api/auth/telegram', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initData }),
  });
  return parseJsonOrThrow<AuthResponse>(res);
}

export async function fetchMyReferrals(userToken: string): Promise<ReferralsMeResponse> {
  const res = await fetch('/api/referrals/me', {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  return parseJsonOrThrow<ReferralsMeResponse>(res);
}

export async function applyReferralCode(
  userToken: string,
  referralCode: string,
): Promise<{ ok: true; referrerName: string; rewardAmount: number }> {
  const res = await fetch('/api/referrals/apply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${userToken}`,
    },
    body: JSON.stringify({ referralCode }),
  });
  return parseJsonOrThrow(res);
}

export async function fetchAdminStatus(): Promise<AdminAuthStatus> {
  const res = await fetch('/api/admin/status');
  return parseJsonOrThrow<AdminAuthStatus>(res);
}

export async function bootstrapAdmin(passcode: string): Promise<{ token: string }> {
  const res = await fetch('/api/admin/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode }),
  });
  return parseJsonOrThrow<{ token: string }>(res);
}

export async function loginAdmin(passcode: string): Promise<{ token: string }> {
  const res = await fetch('/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode }),
  });
  return parseJsonOrThrow<{ token: string }>(res);
}

export async function fetchAdminOverview(adminToken: string): Promise<AdminOverviewResponse> {
  const res = await fetch('/api/admin/overview', {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<AdminOverviewResponse>(res);
}

export async function runServerAudit(adminToken: string): Promise<{
  ok: true;
  summary: {
    totalAudited: number;
    newlyFlagged: number;
    totalFlagged: number;
    legitimatePreserved: number;
    autoDeleted: 0;
  };
}> {
  const res = await fetch('/api/admin/audit', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow(res);
}

export async function dismissFlaggedUser(adminToken: string, userId: string): Promise<{ ok: true }> {
  const res = await fetch(`/api/admin/users/${encodeURIComponent(userId)}/dismiss`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow(res);
}

export async function suspendUser(
  adminToken: string,
  userId: string,
  note: string,
): Promise<{ ok: true; recalc: { affectedReferrers: number; revokedReferrals: number; totalRevokedAmount: number } }> {
  const res = await fetch(`/api/admin/users/${encodeURIComponent(userId)}/suspend`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ confirmed: true, note }),
  });
  return parseJsonOrThrow(res);
}

export async function restoreUser(adminToken: string, userId: string): Promise<{ ok: true }> {
  const res = await fetch(`/api/admin/users/${encodeURIComponent(userId)}/restore`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow(res);
}

export async function removeConfirmedFakeUser(
  adminToken: string,
  userId: string,
  note: string,
): Promise<{ ok: true; recalc: { affectedReferrers: number; revokedReferrals: number; totalRevokedAmount: number } }> {
  const res = await fetch(`/api/admin/users/${encodeURIComponent(userId)}/remove`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ confirmed: true, note }),
  });
  return parseJsonOrThrow(res);
}

export async function recalculateReferrals(
  adminToken: string,
): Promise<{ ok: true; recalc: { affectedReferrers: number; revokedReferrals: number; totalRevokedAmount: number } }> {
  const res = await fetch('/api/admin/recalculate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ confirmed: true }),
  });
  return parseJsonOrThrow(res);
}

export async function authenticateGoogleUser(firebaseIdToken: string): Promise<AuthResponse> {
  const res = await fetch('/api/auth/google', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${firebaseIdToken}`,
    },
  });
  return parseJsonOrThrow<AuthResponse>(res);
}

export async function loginAdminWithTelegram(
  userToken?: string | null,
): Promise<{ token: string; actor: string; telegramId: string }> {
  const initData = getTelegramWebAppInitData();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (userToken) {
    headers.Authorization = `Bearer ${userToken}`;
  }
  const res = await fetch('/api/admin/telegram-login', {
    method: 'POST',
    headers,
    body: JSON.stringify({ initData }),
  });
  return parseJsonOrThrow<{ token: string; actor: string; telegramId: string }>(res);
}

export async function fetchTelegramBotStatus(adminToken: string): Promise<TelegramWebhookStatus> {
  const res = await fetch('/api/admin/telegram/status', {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<TelegramWebhookStatus>(res);
}

export async function setupTelegramWebhook(
  adminToken: string,
): Promise<{ ok: true; webhookUrl: string; status: TelegramWebhookStatus }> {
  const res = await fetch('/api/admin/telegram/setup-webhook', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<{ ok: true; webhookUrl: string; status: TelegramWebhookStatus }>(res);
}

// --- SPONSOR CHANNELS API ---

export interface UserSponsorChannel {
  id: string;
  title: string;
  description: string;
  telegramUsername: string;
  inviteUrl: string;
  rewardAmount: number;
  isClaimed: boolean;
  claimedAt: string | null;
}

export interface UserSponsorsResponse {
  channels: UserSponsorChannel[];
  balance: number;
  totalEarned: number;
}

export interface VerifySponsorClaimResponse {
  ok: true;
  channelId: string;
  channelTitle: string;
  rewardAmount: number;
  memberStatus: 'member' | 'administrator' | 'creator';
  newBalance: number;
  newTotalEarned: number;
  claimedAt: string;
}

export interface AdminSponsorChannel {
  id: string;
  title: string;
  description: string;
  telegramUsername: string;
  inviteUrl: string;
  rewardAmount: number;
  isActive: boolean;
  isArchived: boolean;
  completedCount: number;
  totalDistributed: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminSponsorClaimEntry {
  id: string;
  channelId: string;
  channelTitle: string;
  channelUsername: string;
  userId: string;
  telegramId: string;
  firstName: string;
  username: string | null;
  rewardAmount: number;
  memberStatus: string;
  claimedAt: string;
}

export interface AdminSponsorsOverviewResponse {
  summary: {
    activeChannels: number;
    pausedChannels: number;
    archivedChannels: number;
    totalClaims: number;
    totalDistributed: number;
  };
  channels: AdminSponsorChannel[];
  claimsHistory: AdminSponsorClaimEntry[];
}

export interface AdminSponsorPayload {
  title: string;
  description: string;
  telegramUsername: string;
  inviteUrl: string;
  rewardAmount: number;
  isActive: boolean;
}

export function isSafeTelegramUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname.toLowerCase() === 't.me' || parsed.hostname.toLowerCase() === 'telegram.me')
    );
  } catch {
    return false;
  }
}

export function openTelegramChannelLink(inviteUrl: string): void {
  if (!isSafeTelegramUrl(inviteUrl)) return;
  const tg = (
    window as unknown as {
      Telegram?: {
        WebApp?: {
          openTelegramLink?: (url: string) => void;
        };
      };
    }
  ).Telegram?.WebApp;

  if (typeof tg?.openTelegramLink === 'function') {
    try {
      tg.openTelegramLink(inviteUrl);
      return;
    } catch {
      // Fall through to anchor navigation
    }
  }

  const link = document.createElement('a');
  link.href = inviteUrl;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export async function fetchSponsorChannels(userToken: string): Promise<UserSponsorsResponse> {
  const res = await fetch('/api/sponsors', {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  return parseJsonOrThrow<UserSponsorsResponse>(res);
}

export async function verifySponsorChannelSubscription(
  userToken: string,
  channelId: string,
): Promise<VerifySponsorClaimResponse> {
  const res = await fetch(`/api/sponsors/${encodeURIComponent(channelId)}/verify`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}` },
  });
  return parseJsonOrThrow<VerifySponsorClaimResponse>(res);
}

export async function fetchAdminSponsors(
  adminToken: string,
): Promise<AdminSponsorsOverviewResponse> {
  const res = await fetch('/api/admin/sponsors', {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<AdminSponsorsOverviewResponse>(res);
}

export async function createAdminSponsor(
  adminToken: string,
  payload: AdminSponsorPayload,
): Promise<{ ok: true }> {
  const res = await fetch('/api/admin/sponsors', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<{ ok: true }>(res);
}

export async function updateAdminSponsor(
  adminToken: string,
  channelId: string,
  payload: Partial<AdminSponsorPayload>,
): Promise<{ ok: true }> {
  const res = await fetch(`/api/admin/sponsors/${encodeURIComponent(channelId)}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<{ ok: true }>(res);
}

export async function archiveAdminSponsor(
  adminToken: string,
  channelId: string,
): Promise<{ ok: true; archived: true }> {
  const res = await fetch(`/api/admin/sponsors/${encodeURIComponent(channelId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<{ ok: true; archived: true }>(res);
}

export async function restoreAdminSponsor(
  adminToken: string,
  channelId: string,
): Promise<{ ok: true }> {
  const res = await fetch(`/api/admin/sponsors/${encodeURIComponent(channelId)}/restore`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<{ ok: true }>(res);
}

// --- SERVER-AUTHORITATIVE GAME STATE, OFFLINE ENERGY & BALANCE APIS ---

export interface ServerGameStateResponse {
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

export interface ServerTapResponse {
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

export interface ServerRefillResponse {
  ok: true;
  energy: number;
  maxEnergy: number;
  freeRefillsLeft: number;
  energyUpdatedAt: string;
  serverTime: string;
}

export interface ServerUpgradeResponse {
  ok: true;
  upgradeType: 'tap_power' | 'energy_limit' | 'recharge_speed';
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

export interface ServerDailyClaimResponse {
  ok: true;
  streak: number;
  longestStreak: number;
  multiplier: number;
  rewardAmount: number;
  lastDailyClaimDate: string;
  balance: number;
  totalEarned: number;
}

export interface ServerTaskClaimResponse {
  ok: true;
  taskId: string;
  title: string;
  rewardAmount: number;
  balance: number;
  totalEarned: number;
}

export async function fetchServerGameState(
  userToken: string,
): Promise<ServerGameStateResponse> {
  const res = await fetch('/api/game/state', {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  return parseJsonOrThrow<ServerGameStateResponse>(res);
}

export async function submitServerTaps(
  userToken: string,
  count: number,
  batchId?: string,
  options?: { keepalive?: boolean },
): Promise<ServerTapResponse> {
  const res = await fetch('/api/game/tap', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${userToken}`,
    },
    body: JSON.stringify(batchId ? { count, batchId } : { count }),
    keepalive: options?.keepalive === true,
  });
  return parseJsonOrThrow<ServerTapResponse>(res);
}

export async function requestServerFreeRefill(
  userToken: string,
): Promise<ServerRefillResponse> {
  const res = await fetch('/api/game/refill', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}` },
  });
  return parseJsonOrThrow<ServerRefillResponse>(res);
}

export async function purchaseServerUpgradeApi(
  userToken: string,
  upgradeType: 'tap_power' | 'energy_limit' | 'recharge_speed',
): Promise<ServerUpgradeResponse> {
  const res = await fetch('/api/game/upgrade', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${userToken}`,
    },
    body: JSON.stringify({ upgradeType }),
  });
  return parseJsonOrThrow<ServerUpgradeResponse>(res);
}

export async function claimServerDailyRewardApi(
  userToken: string,
): Promise<ServerDailyClaimResponse> {
  const res = await fetch('/api/game/daily/claim', {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}` },
  });
  return parseJsonOrThrow<ServerDailyClaimResponse>(res);
}

export async function claimServerTaskRewardApi(
  userToken: string,
  taskId: string,
): Promise<ServerTaskClaimResponse> {
  const res = await fetch(`/api/game/tasks/${encodeURIComponent(taskId)}/claim`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}` },
  });
  return parseJsonOrThrow<ServerTaskClaimResponse>(res);
}

// --- ADMIN MANUAL USER REWARDS ("Foydalanuvchini mukofotlash") API ---

export interface AdminRewardSearchUser {
  id: string;
  telegramId: string | null;
  username: string | null;
  firstName: string;
  balance: number;
  status: string;
  isTelegramVerified: boolean;
  createdAt: string;
}

export interface AdminRewardChannelStatus {
  botConfigured: boolean;
  botUsername: string;
  channel: string;
  canPost: boolean;
  status: string | null;
  error: string | null;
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

export interface AdminUserRewardsListResponse {
  summary: {
    totalCount: number;
    totalAmount: number;
    sentCount: number;
    failedCount: number;
    pendingCount: number;
  };
  rewards: AdminUserRewardEntry[];
}

export interface IssueAdminRewardResponse {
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

export async function searchAdminUsersForReward(
  adminToken: string,
  query: string,
): Promise<{ users: AdminRewardSearchUser[] }> {
  const params = new URLSearchParams();
  if (query.trim()) params.set('q', query.trim());
  const qs = params.toString();
  const res = await fetch(`/api/admin/users/search${qs ? `?${qs}` : ''}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<{ users: AdminRewardSearchUser[] }>(res);
}

export async function fetchAdminRewardChannelStatus(
  adminToken: string,
): Promise<AdminRewardChannelStatus> {
  const res = await fetch('/api/admin/rewards/channel-status', {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<AdminRewardChannelStatus>(res);
}

export async function fetchAdminUserRewards(
  adminToken: string,
): Promise<AdminUserRewardsListResponse> {
  const res = await fetch('/api/admin/rewards', {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<AdminUserRewardsListResponse>(res);
}

export async function issueAdminUserRewardApi(
  adminToken: string,
  payload: {
    recipientUserId: string;
    amount: number;
    reason: string;
    transactionRef: string;
  },
): Promise<IssueAdminRewardResponse> {
  const res = await fetch('/api/admin/rewards', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<IssueAdminRewardResponse>(res);
}

export async function retryAdminRewardAnnouncementApi(
  adminToken: string,
  rewardId: string,
): Promise<{ ok: true; reward: AdminUserRewardEntry }> {
  const res = await fetch(
    `/api/admin/rewards/${encodeURIComponent(rewardId)}/retry-announcement`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    },
  );
  return parseJsonOrThrow<{ ok: true; reward: AdminUserRewardEntry }>(res);
}

// --- TASK MANAGEMENT API (Dynamic PostgreSQL Tasks) ---

export type DynamicTaskType =
  | 'telegram_channel'
  | 'telegram_group'
  | 'instagram'
  | 'youtube'
  | 'tap_milestone'
  | 'custom';

export type DynamicTaskCategory = 'barchasi' | 'ijtimoiy' | 'faollik';

export type DynamicTaskVerificationMethod = 'telegram_member' | 'tap_milestone' | 'link_visit';

export interface UserDynamicTask {
  id: string;
  title: string;
  description: string;
  taskType: DynamicTaskType;
  category: DynamicTaskCategory;
  rewardAmount: number;
  targetUrl: string | null;
  telegramTarget: string | null;
  verificationMethod: DynamicTaskVerificationMethod;
  targetTaps: number | null;
  displayOrder: number;
  isCompleted: boolean;
  claimedAt: string | null;
}

export interface AdminDynamicTask {
  id: string;
  title: string;
  description: string;
  taskType: DynamicTaskType;
  category: DynamicTaskCategory;
  rewardAmount: number;
  targetUrl: string | null;
  telegramTarget: string | null;
  verificationMethod: DynamicTaskVerificationMethod;
  targetTaps: number | null;
  displayOrder: number;
  isActive: boolean;
  isArchived: boolean;
  completedCount: number;
  totalDistributed: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminTasksOverviewResponse {
  summary: {
    totalTasks: number;
    activeTasks: number;
    inactiveTasks: number;
    archivedTasks: number;
    totalCompletions: number;
    totalDistributed: number;
  };
  tasks: AdminDynamicTask[];
}

export interface AdminTaskPayload {
  title: string;
  description: string;
  taskType: DynamicTaskType;
  category: DynamicTaskCategory;
  rewardAmount: number;
  targetUrl?: string | null;
  telegramTarget?: string | null;
  targetTaps?: number | null;
  displayOrder?: number;
  isActive?: boolean;
}

export function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function openSafeTaskUrl(url: string): void {
  if (!isSafeHttpsUrl(url)) return;
  if (isSafeTelegramUrl(url)) {
    openTelegramChannelLink(url);
    return;
  }
  const tg = (
    window as unknown as {
      Telegram?: {
        WebApp?: {
          openLink?: (href: string) => void;
        };
      };
    }
  ).Telegram?.WebApp;

  if (typeof tg?.openLink === 'function') {
    try {
      tg.openLink(url);
      return;
    } catch {
      // Fall through to safe anchor navigation
    }
  }

  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export async function fetchUserDynamicTasks(
  userToken: string,
): Promise<{ tasks: UserDynamicTask[] }> {
  const res = await fetch('/api/game/tasks', {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  return parseJsonOrThrow<{ tasks: UserDynamicTask[] }>(res);
}

export async function fetchAdminTasks(adminToken: string): Promise<AdminTasksOverviewResponse> {
  const res = await fetch('/api/admin/tasks', {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<AdminTasksOverviewResponse>(res);
}

export async function createAdminTaskApi(
  adminToken: string,
  payload: AdminTaskPayload,
): Promise<{ ok: true; task: AdminDynamicTask }> {
  const res = await fetch('/api/admin/tasks', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<{ ok: true; task: AdminDynamicTask }>(res);
}

export async function updateAdminTaskApi(
  adminToken: string,
  taskId: string,
  payload: Partial<AdminTaskPayload>,
): Promise<{ ok: true; task: AdminDynamicTask }> {
  const res = await fetch(`/api/admin/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<{ ok: true; task: AdminDynamicTask }>(res);
}

export async function toggleAdminTaskApi(
  adminToken: string,
  taskId: string,
  isActive: boolean,
): Promise<{ ok: true; task: AdminDynamicTask }> {
  const res = await fetch(`/api/admin/tasks/${encodeURIComponent(taskId)}/toggle`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ isActive }),
  });
  return parseJsonOrThrow<{ ok: true; task: AdminDynamicTask }>(res);
}

export async function archiveAdminTaskApi(
  adminToken: string,
  taskId: string,
): Promise<{ ok: true; archived: true; task: AdminDynamicTask }> {
  const res = await fetch(`/api/admin/tasks/${encodeURIComponent(taskId)}/archive`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<{ ok: true; archived: true; task: AdminDynamicTask }>(res);
}

export async function restoreAdminTaskApi(
  adminToken: string,
  taskId: string,
): Promise<{ ok: true; task: AdminDynamicTask }> {
  const res = await fetch(`/api/admin/tasks/${encodeURIComponent(taskId)}/restore`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  return parseJsonOrThrow<{ ok: true; task: AdminDynamicTask }>(res);
}

export async function reorderAdminTasksApi(
  adminToken: string,
  orderedIds: string[],
): Promise<{ ok: true }> {
  const res = await fetch('/api/admin/tasks/reorder', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ orderedIds }),
  });
  return parseJsonOrThrow<{ ok: true }>(res);
}


