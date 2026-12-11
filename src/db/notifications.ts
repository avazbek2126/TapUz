import crypto from 'node:crypto';
import { eq, like } from 'drizzle-orm';
import { db, withDbRetry } from './index.ts';
import {
  getServerPlayerLevel,
  isRealVerifiedPlayerRecord,
  UZBEKISTAN_OFFSET_MS,
  VALID_TELEGRAM_ID_REGEX,
} from './leaderboard.ts';
import { adminAuditLogs, adminConfig, users } from './schema.ts';
import {
  escapeHtml,
  sendTelegramNotificationMessage,
  type TelegramNotificationDeliveryOutcome,
} from '../../server/telegramBot.ts';

const DEDUPE_PREFIX = 'notif:dedupe:';
const BLOCKED_PREFIX = 'notif:blocked:';
const CAMPAIGN_PREFIX = 'notif:campaign:';
const CAMPAIGN_IDEM_PREFIX = 'notif:campaign_idem:';
const RANK_SNAPSHOT_KEY = 'notif:rank_snapshot_v1';

// Safe Telegram pacing: 55ms between messages (~18 msg/sec, safely below Telegram's 30 msg/sec cap)
const DEFAULT_SEND_INTERVAL_MS = 55;
const INLINE_BROADCAST_MAX_RECIPIENTS = 25;
const MAX_HISTORY_ITEMS = 30;
const DAILY_REMINDER_ACTIVE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const RANK_CHANGE_MIN_DELTA = 3;

export type NotificationTransport = (params: {
  telegramId: string;
  htmlText: string;
  includeOpenAppButton?: boolean;
}) => Promise<TelegramNotificationDeliveryOutcome>;

export interface EligibleNotificationRecipient {
  id: string;
  telegramId: string;
  firstName: string;
  username: string | null;
  balance: number;
  levelName: string;
  isBlocked: boolean;
}

export type AdminBroadcastStatus = 'sending' | 'completed' | 'failed';

export interface AdminNotificationCampaignDTO {
  id: string;
  idempotencyKey: string;
  adminTelegramId: string;
  audience: 'all' | 'selected';
  title: string | null;
  message: string;
  includeOpenAppButton: boolean;
  status: AdminBroadcastStatus;
  totalTargeted: number;
  processedCount: number;
  sentCount: number;
  failedCount: number;
  blockedCount: number;
  notStartedCount: number;
  skippedBlockedCount: number;
  createdAt: string;
  completedAt: string | null;
  errorSummary: string | null;
}

export interface AdminNotificationsOverviewDTO {
  botConfigured: boolean;
  eligibleUsersCount: number;
  blockedUsersCount: number;
  recentAutoNotificationsCount: number;
  history: AdminNotificationCampaignDTO[];
}

export interface AutoNotificationResult {
  sent: boolean;
  deduplicated?: boolean;
  reason?: string;
  outcome?: TelegramNotificationDeliveryOutcome;
}

function getUzbekistanDateKey(now: Date = new Date()): string {
  const uz = new Date(now.getTime() + UZBEKISTAN_OFFSET_MS);
  const y = uz.getUTCFullYear();
  const m = String(uz.getUTCMonth() + 1).padStart(2, '0');
  const d = String(uz.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatCoins(value: number): string {
  return Math.max(0, Math.floor(value)).toLocaleString('en-US');
}

function getServerBotToken(): string {
  return process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
}

function createDefaultTransport(botToken?: string): NotificationTransport {
  const token = (botToken ?? getServerBotToken()).trim();
  return (params) =>
    sendTelegramNotificationMessage(token, {
      telegramId: params.telegramId,
      htmlText: params.htmlText,
      includeOpenAppButton: params.includeOpenAppButton,
    });
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomically claims a notification idempotency key in PostgreSQL (admin_config primary key).
 * Guarantees zero duplicate sends across concurrent requests and server restarts without DB migrations.
 */
export async function claimNotificationKey(
  rawKey: string,
  meta: Record<string, unknown> = {},
): Promise<boolean> {
  const key = `${DEDUPE_PREFIX}${rawKey}`;
  const value = JSON.stringify({ ...meta, at: new Date().toISOString() });
  const inserted = await withDbRetry(
    () =>
      db
        .insert(adminConfig)
        .values({ key, value })
        .onConflictDoNothing({ target: adminConfig.key })
        .returning({ key: adminConfig.key }),
    'claimNotificationKey',
  );
  return inserted.length > 0;
}

export async function releaseNotificationKey(rawKey: string): Promise<void> {
  const key = `${DEDUPE_PREFIX}${rawKey}`;
  await withDbRetry(
    () => db.delete(adminConfig).where(eq(adminConfig.key, key)),
    'releaseNotificationKey',
  ).catch(() => {});
}

export async function markTelegramUserBlocked(
  telegramId: string,
  reason: 'blocked' | 'not_started',
): Promise<void> {
  const tgId = telegramId.trim();
  if (!VALID_TELEGRAM_ID_REGEX.test(tgId)) return;
  const key = `${BLOCKED_PREFIX}${tgId}`;
  const value = JSON.stringify({ reason, updatedAt: new Date().toISOString() });
  await withDbRetry(
    () =>
      db
        .insert(adminConfig)
        .values({ key, value })
        .onConflictDoUpdate({
          target: adminConfig.key,
          set: { value },
        }),
    'markTelegramUserBlocked',
  ).catch(() => {});
}

export async function clearTelegramUserBlocked(telegramId: string): Promise<void> {
  const tgId = telegramId.trim();
  if (!VALID_TELEGRAM_ID_REGEX.test(tgId)) return;
  const key = `${BLOCKED_PREFIX}${tgId}`;
  await withDbRetry(
    () => db.delete(adminConfig).where(eq(adminConfig.key, key)),
    'clearTelegramUserBlocked',
  ).catch(() => {});
}

export async function getBlockedTelegramIdMap(): Promise<Map<string, 'blocked' | 'not_started'>> {
  const rows = await withDbRetry(
    () => db.select().from(adminConfig).where(like(adminConfig.key, `${BLOCKED_PREFIX}%`)),
    'getBlockedTelegramIdMap',
  );
  const map = new Map<string, 'blocked' | 'not_started'>();
  for (const row of rows) {
    const tgId = row.key.slice(BLOCKED_PREFIX.length);
    if (!VALID_TELEGRAM_ID_REGEX.test(tgId)) continue;
    try {
      const parsed = JSON.parse(row.value) as { reason?: string };
      map.set(tgId, parsed.reason === 'not_started' ? 'not_started' : 'blocked');
    } catch {
      map.set(tgId, 'blocked');
    }
  }
  return map;
}

/**
 * Returns real, active, verified Telegram users eligible for notifications.
 * Strictly excludes seeded demo/fake/test users, suspended/removed accounts, and invalid Telegram IDs.
 */
export async function getEligibleNotificationRecipients(): Promise<
  EligibleNotificationRecipient[]
> {
  const [allUsers, blockedMap] = await Promise.all([
    withDbRetry(
      () =>
        db
          .select({
            id: users.id,
            telegramId: users.telegramId,
            firstName: users.firstName,
            username: users.username,
            balance: users.balance,
            status: users.status,
            isTelegramVerified: users.isTelegramVerified,
          })
          .from(users),
      'getEligibleNotificationRecipients',
    ),
    getBlockedTelegramIdMap(),
  ]);

  const seenTelegramIds = new Set<string>();
  const recipients: EligibleNotificationRecipient[] = [];

  for (const user of allUsers) {
    if (!isRealVerifiedPlayerRecord(user)) continue;
    const tgId = user.telegramId!.trim();
    if (seenTelegramIds.has(tgId)) continue;
    seenTelegramIds.add(tgId);

    recipients.push({
      id: user.id,
      telegramId: tgId,
      firstName: user.firstName,
      username: user.username,
      balance: user.balance,
      levelName: getServerPlayerLevel(user.balance).name,
      isBlocked: blockedMap.has(tgId),
    });
  }

  recipients.sort((a, b) => b.balance - a.balance);
  return recipients;
}

export async function searchEligibleNotificationRecipients(
  rawQuery = '',
  limit = 40,
): Promise<{
  recipients: EligibleNotificationRecipient[];
  totalEligible: number;
  blockedCount: number;
}> {
  const all = await getEligibleNotificationRecipients();
  const totalEligible = all.filter((r) => !r.isBlocked).length;
  const blockedCount = all.filter((r) => r.isBlocked).length;
  const q = rawQuery.trim().toLowerCase().replace(/^@/, '');

  const filtered = q
    ? all.filter(
        (r) =>
          r.firstName.toLowerCase().includes(q) ||
          (r.username && r.username.toLowerCase().includes(q)) ||
          r.telegramId.includes(q) ||
          r.id.toLowerCase().includes(q),
      )
    : all;

  return {
    recipients: filtered.slice(0, Math.min(Math.max(1, limit), 100)),
    totalEligible,
    blockedCount,
  };
}

async function sendSingleAutomaticNotification(params: {
  dedupeKey: string;
  user: {
    id: string;
    telegramId: string | null;
    status: string;
    isTelegramVerified: boolean;
  };
  htmlText: string;
  eventType: string;
  transport?: NotificationTransport;
  allowTestUser?: boolean;
}): Promise<AutoNotificationResult> {
  const tgId = params.user.telegramId?.trim() ?? '';
  if (!VALID_TELEGRAM_ID_REGEX.test(tgId)) {
    return { sent: false, reason: 'invalid_telegram_id' };
  }

  if (!params.allowTestUser && !isRealVerifiedPlayerRecord(params.user)) {
    return { sent: false, reason: 'user_not_eligible' };
  }

  if (!params.transport && !getServerBotToken()) {
    return { sent: false, reason: 'bot_not_configured' };
  }

  const blockedMap = await getBlockedTelegramIdMap();
  if (blockedMap.has(tgId)) {
    return { sent: false, reason: 'user_blocked_bot' };
  }

  const claimed = await claimNotificationKey(params.dedupeKey, {
    eventType: params.eventType,
    userId: params.user.id,
  });
  if (!claimed) {
    return { sent: false, deduplicated: true, reason: 'duplicate_prevented' };
  }

  const sendFn = params.transport ?? createDefaultTransport();
  const outcome = await sendFn({
    telegramId: tgId,
    htmlText: params.htmlText,
    includeOpenAppButton: true,
  });

  if (outcome.status === 'blocked' || outcome.status === 'not_started') {
    await markTelegramUserBlocked(tgId, outcome.status);
    return { sent: false, reason: outcome.status, outcome };
  }

  if (outcome.status === 'failed') {
    // Release dedupe key on transient network failure so a genuine retry can succeed
    await releaseNotificationKey(params.dedupeKey);
    return { sent: false, reason: 'delivery_failed', outcome };
  }

  return { sent: true, outcome };
}

// ============================================================================
// 1. AUTOMATIC NOTIFICATIONS
// ============================================================================

/**
 * Automatic Notification #1: Achievement / Tier Badge Earned
 * Fires when a user crosses into a new TAPUZ tier badge (Kumush, Oltin, Platina, Olmos, Usta, Afsona).
 * Deduplicated permanently per (userId, level).
 */
export async function notifyAchievementBadgeEarned(params: {
  user: {
    id: string;
    telegramId: string | null;
    firstName: string;
    status: string;
    isTelegramVerified: boolean;
  };
  previousBalance: number;
  newBalance: number;
  transport?: NotificationTransport;
  allowTestUser?: boolean;
}): Promise<AutoNotificationResult> {
  const prevLevel = getServerPlayerLevel(params.previousBalance);
  const nextLevel = getServerPlayerLevel(params.newBalance);

  if (nextLevel.level <= prevLevel.level || nextLevel.level < 2) {
    return { sent: false, reason: 'no_new_badge' };
  }

  const htmlText = [
    '🏅 <b>Yangi yutuq nishoni ochildi!</b>',
    '',
    `Tabriklaymiz, <b>${escapeHtml(params.user.firstName)}</b>!`,
    `Siz <b>${escapeHtml(nextLevel.name)}</b> (Daraja ${nextLevel.level}) nishoniga erishdingiz!`,
    `💰 Joriy balans: <b>${formatCoins(params.newBalance)} TapCoin</b>`,
    '',
    'Faollikni davom ettiring va keyingi darajaga chiqing! 🔥',
  ].join('\n');

  return sendSingleAutomaticNotification({
    dedupeKey: `badge:${params.user.id}:lvl_${nextLevel.level}`,
    user: params.user,
    htmlText,
    eventType: 'achievement_badge',
    transport: params.transport,
    allowTestUser: params.allowTestUser,
  });
}

/**
 * Automatic Notification #2: Daily Reward Eligibility
 * Notifies eligible active real users once per Uzbekistan (UTC+5) day when their daily reward is ready.
 * Never sends repeated messages on the same day.
 */
export async function dispatchDailyRewardEligibilityNotifications(options?: {
  now?: Date;
  transport?: NotificationTransport;
  sendIntervalMs?: number;
  candidateUsers?: Array<{
    id: string;
    telegramId: string | null;
    firstName: string;
    status: string;
    isTelegramVerified: boolean;
    lastDailyClaimDate: string | null;
    dailyStreak: number;
    lastActiveAt: Date;
  }>;
  allowTestUsers?: boolean;
}): Promise<{
  checked: number;
  sent: number;
  deduplicated: number;
  skipped: number;
  blocked: number;
  failed: number;
}> {
  const now = options?.now ?? new Date();
  const todayKey = getUzbekistanDateKey(now);
  const activeCutoffMs = now.getTime() - DAILY_REMINDER_ACTIVE_WINDOW_MS;
  const intervalMs = options?.sendIntervalMs ?? DEFAULT_SEND_INTERVAL_MS;

  if (!options?.transport && !getServerBotToken()) {
    return { checked: 0, sent: 0, deduplicated: 0, skipped: 0, blocked: 0, failed: 0 };
  }

  const rows =
    options?.candidateUsers ??
    (await withDbRetry(
      () =>
        db
          .select({
            id: users.id,
            telegramId: users.telegramId,
            firstName: users.firstName,
            status: users.status,
            isTelegramVerified: users.isTelegramVerified,
            lastDailyClaimDate: users.lastDailyClaimDate,
            dailyStreak: users.dailyStreak,
            lastActiveAt: users.lastActiveAt,
          })
          .from(users),
      'dispatchDailyRewardEligibilityNotifications',
    ));

  let checked = 0;
  let sent = 0;
  let deduplicated = 0;
  let skipped = 0;
  let blocked = 0;
  let failed = 0;

  for (const user of rows) {
    if (!options?.allowTestUsers && !isRealVerifiedPlayerRecord(user)) continue;
    // Only remind users who haven't claimed today and have been active recently
    if (user.lastDailyClaimDate === todayKey) {
      skipped += 1;
      continue;
    }
    const lastActiveMs = user.lastActiveAt instanceof Date ? user.lastActiveAt.getTime() : 0;
    if (lastActiveMs < activeCutoffMs) {
      skipped += 1;
      continue;
    }

    checked += 1;
    const streakNote =
      user.dailyStreak > 0
        ? `\n🔥 Joriy seriyangiz: <b>${user.dailyStreak} kun</b> — seriyani yo'qotmang!`
        : '';

    const htmlText = [
      '🎁 <b>Kunlik mukofotingiz tayyor!</b>',
      '',
      `Salom, <b>${escapeHtml(user.firstName)}</b>! Bugungi kunlik TapCoin bonusingizni olishingiz mumkin.${streakNote}`,
      '',
      'TapUz ilovasini ochib mukofotingizni qabul qiling! ⚡️',
    ].join('\n');

    const res = await sendSingleAutomaticNotification({
      dedupeKey: `daily:${user.id}:${todayKey}`,
      user,
      htmlText,
      eventType: 'daily_reward_eligible',
      transport: options?.transport,
      allowTestUser: options?.allowTestUsers,
    });

    if (res.sent) {
      sent += 1;
      await sleep(intervalMs);
    } else if (res.deduplicated) {
      deduplicated += 1;
    } else if (res.reason === 'blocked' || res.reason === 'not_started' || res.reason === 'user_blocked_bot') {
      blocked += 1;
    } else {
      failed += 1;
    }
  }

  return { checked, sent, deduplicated, skipped, blocked, failed };
}

/**
 * Automatic Notification #3: Referral Reward Received
 * Shared across Bot /start <CODE>, Mini App startParam, and manual referral code apply.
 * Deduplicated strictly per (referrerUserId, referredUserId).
 */
export async function notifyReferralRewardReceived(params: {
  referrerUser: {
    id: string;
    telegramId: string | null;
    firstName: string;
    status: string;
    isTelegramVerified: boolean;
  };
  referredUserId: string;
  referredFirstName: string;
  rewardAmount: number;
  transport?: NotificationTransport;
  allowTestUser?: boolean;
}): Promise<AutoNotificationResult> {
  const htmlText = [
    '🎉 <b>Yangi referal mukofoti!</b>',
    '',
    `Tasdiqlangan do'stingiz <b>${escapeHtml(params.referredFirstName)}</b> havolangiz orqali TapUz'ga qo'shildi!`,
    `💰 Sizga <b>+${formatCoins(params.rewardAmount)} TapCoin</b> qo'shildi.`,
    '',
    "Ko'proq do'stlaringizni taklif qiling va bonuslarni ko'paytiring! 🚀",
  ].join('\n');

  return sendSingleAutomaticNotification({
    dedupeKey: `referral:${params.referrerUser.id}:${params.referredUserId}`,
    user: params.referrerUser,
    htmlText,
    eventType: 'referral_reward',
    transport: params.transport,
    allowTestUser: params.allowTestUser,
  });
}

/**
 * Automatic Notification #4: New Task Available
 * Fires once per task ID when Admin creates an active task or activates a task for the first time.
 * Deduplicated per task AND per user so toggling a task never spams users.
 */
export async function notifyNewTaskAvailable(params: {
  task: {
    id: string;
    title: string;
    rewardAmount: number;
    isActive: boolean;
    isArchived?: boolean;
  };
  transport?: NotificationTransport;
  sendIntervalMs?: number;
  recipientsOverride?: EligibleNotificationRecipient[];
  allowTestUsers?: boolean;
}): Promise<{
  dispatched: boolean;
  deduplicated?: boolean;
  sent: number;
  blocked: number;
  failed: number;
}> {
  if (!params.task.isActive || params.task.isArchived) {
    return { dispatched: false, sent: 0, blocked: 0, failed: 0 };
  }
  if (!params.transport && !getServerBotToken()) {
    return { dispatched: false, sent: 0, blocked: 0, failed: 0 };
  }

  const campaignClaimed = await claimNotificationKey(`task_campaign:${params.task.id}`, {
    eventType: 'new_task_campaign',
    taskId: params.task.id,
  });
  if (!campaignClaimed) {
    return { dispatched: false, deduplicated: true, sent: 0, blocked: 0, failed: 0 };
  }

  const recipients =
    params.recipientsOverride ?? (await getEligibleNotificationRecipients());
  const intervalMs = params.sendIntervalMs ?? DEFAULT_SEND_INTERVAL_MS;

  const htmlText = [
    '📋 <b>Yangi vazifa qo‘shildi!</b>',
    '',
    `✨ <b>${escapeHtml(params.task.title)}</b>`,
    `🪙 Mukofot: <b>+${formatCoins(params.task.rewardAmount)} TapCoin</b>`,
    '',
    'TapUz ilovasida Vazifalar bo‘limini ochib mukofotni qo‘lga kiriting! ⚡️',
  ].join('\n');

  let sent = 0;
  let blocked = 0;
  let failed = 0;

  for (const r of recipients) {
    if (r.isBlocked) {
      blocked += 1;
      continue;
    }

    const res = await sendSingleAutomaticNotification({
      dedupeKey: `task:${params.task.id}:${r.id}`,
      user: {
        id: r.id,
        telegramId: r.telegramId,
        status: 'active',
        isTelegramVerified: true,
      },
      htmlText,
      eventType: 'new_task_available',
      transport: params.transport,
      allowTestUser: params.allowTestUsers,
    });

    if (res.sent) {
      sent += 1;
      await sleep(intervalMs);
    } else if (res.reason === 'blocked' || res.reason === 'not_started' || res.reason === 'user_blocked_bot') {
      blocked += 1;
    } else if (!res.deduplicated) {
      failed += 1;
    }
  }

  return { dispatched: true, sent, blocked, failed };
}

interface RankSnapshotEntry {
  rank: number;
  updatedAt: string;
}

async function readRankSnapshot(): Promise<Record<string, RankSnapshotEntry>> {
  const rows = await withDbRetry(
    () => db.select().from(adminConfig).where(eq(adminConfig.key, RANK_SNAPSHOT_KEY)).limit(1),
    'readRankSnapshot',
  );
  if (!rows[0]) return {};
  try {
    const parsed = JSON.parse(rows[0].value);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, RankSnapshotEntry>) : {};
  } catch {
    return {};
  }
}

async function writeRankSnapshot(snapshot: Record<string, RankSnapshotEntry>): Promise<void> {
  const value = JSON.stringify(snapshot);
  await withDbRetry(
    () =>
      db
        .insert(adminConfig)
        .values({ key: RANK_SNAPSHOT_KEY, value })
        .onConflictDoUpdate({
          target: adminConfig.key,
          set: { value },
        }),
    'writeRankSnapshot',
  );
}

/**
 * Automatic Notification #5: Significant Leaderboard Position Change
 * Compares current real-player ranks (by total balance) against the last persisted snapshot.
 * Triggers ONLY on significant changes: entering Top 3 / Top 10, or shifting by >= 3 places.
 * Deduplicated per (userId, uzDateKey, direction, newRank) to avoid spam.
 */
export async function checkAndNotifyLeaderboardRankChanges(options?: {
  now?: Date;
  transport?: NotificationTransport;
  sendIntervalMs?: number;
  playersOverride?: Array<{
    id: string;
    telegramId: string;
    firstName: string;
    balance: number;
  }>;
  previousSnapshotOverride?: Record<string, RankSnapshotEntry>;
  skipSnapshotPersist?: boolean;
  allowTestUsers?: boolean;
}): Promise<{
  evaluated: number;
  notified: number;
  deduplicated: number;
}> {
  const now = options?.now ?? new Date();
  const todayKey = getUzbekistanDateKey(now);
  const intervalMs = options?.sendIntervalMs ?? DEFAULT_SEND_INTERVAL_MS;

  const rankedPlayers = options?.playersOverride
    ? [...options.playersOverride].sort((a, b) => b.balance - a.balance)
    : (await getEligibleNotificationRecipients()).map((r) => ({
        id: r.id,
        telegramId: r.telegramId,
        firstName: r.firstName,
        balance: r.balance,
      }));

  const prevSnapshot = options?.previousSnapshotOverride ?? (await readRankSnapshot());
  const nextSnapshot: Record<string, RankSnapshotEntry> = {};

  let notified = 0;
  let deduplicated = 0;
  const hasPreviousBaseline = Object.keys(prevSnapshot).length > 0;

  for (let i = 0; i < rankedPlayers.length; i++) {
    const player = rankedPlayers[i];
    const newRank = i + 1;
    nextSnapshot[player.id] = { rank: newRank, updatedAt: now.toISOString() };

    if (!hasPreviousBaseline) continue;
    const prev = prevSnapshot[player.id];
    if (!prev) continue;

    const delta = prev.rank - newRank; // positive = moved UP, negative = moved DOWN
    const enteredTop3 = prev.rank > 3 && newRank <= 3;
    const enteredTop10 = prev.rank > 10 && newRank <= 10;
    const movedSignificantly = Math.abs(delta) >= RANK_CHANGE_MIN_DELTA;

    if (!enteredTop3 && !enteredTop10 && !movedSignificantly) {
      continue;
    }

    const direction = delta > 0 ? 'up' : 'down';
    const headline =
      enteredTop3
        ? `🏆 <b>Siz Top-3 reytingga kirdingiz! (#${newRank})</b>`
        : enteredTop10
          ? `🔥 <b>Siz Top-10 reytingga kirdingiz! (#${newRank})</b>`
          : delta > 0
            ? `📈 <b>Reytingda yuqoriga ko‘tarildingiz!</b>`
            : `📉 <b>Reytingdagi o‘rningiz o‘zgardi</b>`;

    const detailLine =
      delta > 0
        ? `Siz <b>#${prev.rank}</b>-o‘rindan <b>#${newRank}</b>-o‘ringa ko‘tarildingiz (+${delta} pog‘ona)!`
        : `Siz <b>#${prev.rank}</b>-o‘rindan <b>#${newRank}</b>-o‘ringa tushdingiz. O‘rningizni qaytarib olish uchun faol bo‘ling!`;

    const htmlText = [
      headline,
      '',
      `Salom, <b>${escapeHtml(player.firstName)}</b>!`,
      detailLine,
      `💰 Joriy balans: <b>${formatCoins(player.balance)} TapCoin</b>`,
    ].join('\n');

    const res = await sendSingleAutomaticNotification({
      dedupeKey: `rank:${player.id}:${todayKey}:${direction}:r${newRank}`,
      user: {
        id: player.id,
        telegramId: player.telegramId,
        status: 'active',
        isTelegramVerified: true,
      },
      htmlText,
      eventType: 'leaderboard_rank_change',
      transport: options?.transport,
      allowTestUser: options?.allowTestUsers,
    });

    if (res.sent) {
      notified += 1;
      await sleep(intervalMs);
    } else if (res.deduplicated) {
      deduplicated += 1;
    }
  }

  if (!options?.skipSnapshotPersist) {
    await writeRankSnapshot(nextSnapshot);
  }

  return {
    evaluated: rankedPlayers.length,
    notified,
    deduplicated,
  };
}

// ============================================================================
// 2. ADMIN-CONTROLLED NOTIFICATIONS (BROADCASTS & TARGETED MESSAGES)
// ============================================================================

async function saveCampaign(campaign: AdminNotificationCampaignDTO): Promise<void> {
  const key = `${CAMPAIGN_PREFIX}${campaign.id}`;
  const value = JSON.stringify(campaign);
  await withDbRetry(
    () =>
      db
        .insert(adminConfig)
        .values({ key, value })
        .onConflictDoUpdate({
          target: adminConfig.key,
          set: { value },
        }),
    'saveCampaign',
  );
}

export async function getAdminNotificationCampaign(
  campaignId: string,
): Promise<AdminNotificationCampaignDTO | null> {
  const id = campaignId.trim();
  if (!id || id.length > 80) return null;
  const rows = await withDbRetry(
    () =>
      db
        .select()
        .from(adminConfig)
        .where(eq(adminConfig.key, `${CAMPAIGN_PREFIX}${id}`))
        .limit(1),
    'getAdminNotificationCampaign',
  );
  if (!rows[0]) return null;
  try {
    return JSON.parse(rows[0].value) as AdminNotificationCampaignDTO;
  } catch {
    return null;
  }
}

export async function listAdminNotificationCampaigns(
  limit = MAX_HISTORY_ITEMS,
): Promise<AdminNotificationCampaignDTO[]> {
  const rows = await withDbRetry(
    () => db.select().from(adminConfig).where(like(adminConfig.key, `${CAMPAIGN_PREFIX}%`)),
    'listAdminNotificationCampaigns',
  );

  const campaigns: AdminNotificationCampaignDTO[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value) as AdminNotificationCampaignDTO;
      if (parsed && parsed.id && parsed.createdAt) {
        campaigns.push(parsed);
      }
    } catch {
      // ignore malformed entries
    }
  }

  campaigns.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return campaigns.slice(0, limit);
}

export async function getAdminNotificationsOverview(): Promise<AdminNotificationsOverviewDTO> {
  const [recipients, history, autoRows] = await Promise.all([
    getEligibleNotificationRecipients(),
    listAdminNotificationCampaigns(MAX_HISTORY_ITEMS),
    withDbRetry(
      () =>
        db
          .select({ key: adminConfig.key })
          .from(adminConfig)
          .where(like(adminConfig.key, `${DEDUPE_PREFIX}%`)),
      'countAutoNotifications',
    ),
  ]);

  const eligibleUsersCount = recipients.filter((r) => !r.isBlocked).length;
  const blockedUsersCount = recipients.filter((r) => r.isBlocked).length;

  return {
    botConfigured: getServerBotToken().length > 0,
    eligibleUsersCount,
    blockedUsersCount,
    recentAutoNotificationsCount: autoRows.length,
    history,
  };
}

export function formatAdminBroadcastHtml(title: string | null, message: string): string {
  const safeBody = escapeHtml(message.trim());
  const cleanTitle = title?.trim() ?? '';
  if (cleanTitle) {
    return `📣 <b>${escapeHtml(cleanTitle)}</b>\n\n${safeBody}`;
  }
  return `📣 <b>TapUz e'loni</b>\n\n${safeBody}`;
}

export interface SendAdminBroadcastInput {
  adminTelegramId: string;
  adminActor: string;
  audience: 'all' | 'selected';
  recipientUserIds?: string[];
  title?: string | null;
  message: string;
  includeOpenAppButton?: boolean;
  idempotencyKey: string;
  transport?: NotificationTransport;
  sendIntervalMs?: number;
  recipientsOverride?: EligibleNotificationRecipient[];
}

export type SendAdminBroadcastResult =
  | {
      ok: true;
      duplicate: boolean;
      campaign: AdminNotificationCampaignDTO;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export async function createAndRunAdminBroadcast(
  input: SendAdminBroadcastInput,
): Promise<SendAdminBroadcastResult> {
  const message = input.message.trim();
  const title = input.title ? input.title.trim().slice(0, 120) : null;
  const audience = input.audience === 'selected' ? 'selected' : 'all';
  const idempotencyKey = input.idempotencyKey.trim();

  if (!message || message.length > 3500) {
    return {
      ok: false,
      status: 400,
      error: 'Xabar matni 1 dan 3500 belgigacha bo‘lishi kerak',
    };
  }

  if (!/^[A-Za-z0-9_-]{8,80}$/.test(idempotencyKey)) {
    return {
      ok: false,
      status: 400,
      error: "Yaroqsiz idempotencyKey formati",
    };
  }

  if (!input.transport && !getServerBotToken()) {
    return {
      ok: false,
      status: 400,
      error: "TELEGRAM_BOT_TOKEN serverda sozlanmagan",
    };
  }

  const idemDbKey = `${CAMPAIGN_IDEM_PREFIX}${idempotencyKey}`;
  const campaignId = `ntf_${crypto.randomBytes(6).toString('hex')}`;

  // Atomic idempotency reservation: prevents duplicate broadcasts on retries/double-clicks
  const reserved = await withDbRetry(
    () =>
      db
        .insert(adminConfig)
        .values({ key: idemDbKey, value: campaignId })
        .onConflictDoNothing({ target: adminConfig.key })
        .returning({ key: adminConfig.key }),
    'reserveBroadcastIdempotency',
  );

  if (reserved.length === 0) {
    const existingRow = await withDbRetry(
      () => db.select().from(adminConfig).where(eq(adminConfig.key, idemDbKey)).limit(1),
      'fetchExistingBroadcastIdempotency',
    );
    const existingId = existingRow[0]?.value;
    const existingCampaign = existingId ? await getAdminNotificationCampaign(existingId) : null;
    if (existingCampaign) {
      return { ok: true, duplicate: true, campaign: existingCampaign };
    }
    return {
      ok: false,
      status: 409,
      error: 'Bu xabar allaqachon yuborilgan (takroriy urinish bloklandi)',
    };
  }

  const allRecipients = input.recipientsOverride ?? (await getEligibleNotificationRecipients());
  let targetRecipients: EligibleNotificationRecipient[] = allRecipients;

  if (audience === 'selected') {
    const selectedSet = new Set(
      (input.recipientUserIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    if (selectedSet.size === 0) {
      await db.delete(adminConfig).where(eq(adminConfig.key, idemDbKey)).catch(() => {});
      return {
        ok: false,
        status: 400,
        error: 'Kamida bitta mos foydalanuvchini tanlang',
      };
    }
    targetRecipients = allRecipients.filter((r) => selectedSet.has(r.id));
  }

  if (targetRecipients.length === 0) {
    await db.delete(adminConfig).where(eq(adminConfig.key, idemDbKey)).catch(() => {});
    return {
      ok: false,
      status: 400,
      error: 'Xabar yuborish uchun mos tasdiqlangan foydalanuvchilar topilmadi',
    };
  }

  const now = new Date();
  const campaign: AdminNotificationCampaignDTO = {
    id: campaignId,
    idempotencyKey,
    adminTelegramId: input.adminTelegramId,
    audience,
    title: title || null,
    message,
    includeOpenAppButton: input.includeOpenAppButton !== false,
    status: 'sending',
    totalTargeted: targetRecipients.length,
    processedCount: 0,
    sentCount: 0,
    failedCount: 0,
    blockedCount: 0,
    notStartedCount: 0,
    skippedBlockedCount: 0,
    createdAt: now.toISOString(),
    completedAt: null,
    errorSummary: null,
  };

  await saveCampaign(campaign);

  const htmlText = formatAdminBroadcastHtml(campaign.title, campaign.message);
  const sendFn = input.transport ?? createDefaultTransport();
  const intervalMs = input.sendIntervalMs ?? DEFAULT_SEND_INTERVAL_MS;

  const runDelivery = async () => {
    try {
      let lastError: string | null = null;

      for (const recipient of targetRecipients) {
        if (recipient.isBlocked) {
          campaign.skippedBlockedCount += 1;
          campaign.blockedCount += 1;
          campaign.processedCount += 1;
          continue;
        }

        const outcome = await sendFn({
          telegramId: recipient.telegramId,
          htmlText,
          includeOpenAppButton: campaign.includeOpenAppButton,
        });

        campaign.processedCount += 1;

        if (outcome.status === 'sent') {
          campaign.sentCount += 1;
        } else if (outcome.status === 'blocked') {
          campaign.blockedCount += 1;
          await markTelegramUserBlocked(recipient.telegramId, 'blocked');
        } else if (outcome.status === 'not_started') {
          campaign.notStartedCount += 1;
          campaign.blockedCount += 1;
          await markTelegramUserBlocked(recipient.telegramId, 'not_started');
        } else {
          campaign.failedCount += 1;
          lastError = outcome.error;
        }

        // Persist incremental progress every 10 recipients so admin UI can poll smoothly
        if (campaign.processedCount % 10 === 0) {
          await saveCampaign(campaign);
        }

        await sleep(intervalMs);
      }

      campaign.status = 'completed';
      campaign.completedAt = new Date().toISOString();
      campaign.errorSummary = lastError;
      await saveCampaign(campaign);

      await db
        .insert(adminAuditLogs)
        .values({
          id: `log_${crypto.randomBytes(6).toString('hex')}`,
          adminActor: input.adminActor,
          action: 'ADMIN_NOTIFICATION_SENT',
          targetUserId: audience === 'selected' && targetRecipients.length === 1 ? targetRecipients[0].id : null,
          details: JSON.stringify({
            campaignId: campaign.id,
            audience,
            totalTargeted: campaign.totalTargeted,
            sentCount: campaign.sentCount,
            failedCount: campaign.failedCount,
            blockedCount: campaign.blockedCount,
            notStartedCount: campaign.notStartedCount,
          }),
          createdAt: new Date(),
        })
        .catch(() => {});
    } catch (err) {
      campaign.status = 'failed';
      campaign.completedAt = new Date().toISOString();
      campaign.errorSummary =
        err instanceof Error ? err.message.slice(0, 200) : 'Xabar yuborishda kutilmagan xatolik';
      await saveCampaign(campaign).catch(() => {});
    }
  };

  if (targetRecipients.length <= INLINE_BROADCAST_MAX_RECIPIENTS) {
    await runDelivery();
  } else {
    void runDelivery();
  }

  return { ok: true, duplicate: false, campaign };
}
