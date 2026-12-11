import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { db, withDbRetry, withTransactionDeadlockRetry } from './index.ts';
import { recordCoinTransactionInTx } from './coinLedger.ts';
import { isRealVerifiedPlayerRecord } from './leaderboard.ts';
import {
  adminAuditLogs,
  referrals,
  rewardClaims,
  tasks,
  taskSubmissions,
  users,
  type TaskRecord,
} from './schema.ts';
import { verifyTelegramChannelMembership } from '../../server/telegramBot.ts';
import {
  formatRestrictionErrorMessage,
  getActiveRewardRestriction,
} from '../../server/antiFraud.ts';

export type TaskType =
  | 'telegram_channel'
  | 'telegram_group'
  | 'telegram_discussion'
  | 'youtube_subscribe'
  | 'youtube_like'
  | 'youtube_watch'
  | 'youtube'
  | 'instagram_follow'
  | 'instagram_like'
  | 'instagram_visit'
  | 'instagram'
  | 'tiktok_follow'
  | 'tiktok_like'
  | 'tiktok_watch'
  | 'website_visit'
  | 'invite_friends'
  | 'tap_milestone'
  | 'custom';

export type TaskCategory = 'barchasi' | 'ijtimoiy' | 'faollik';

export type TaskVerificationMethod =
  | 'telegram_member'
  | 'tap_milestone'
  | 'referral_milestone'
  | 'manual_approval'
  | 'verification_code';

export type TaskSubmissionStatus = 'none' | 'pending' | 'approved' | 'rejected';

const ALLOWED_TASK_TYPES = new Set<TaskType>([
  'telegram_channel',
  'telegram_group',
  'telegram_discussion',
  'youtube_subscribe',
  'youtube_like',
  'youtube_watch',
  'youtube',
  'instagram_follow',
  'instagram_like',
  'instagram_visit',
  'instagram',
  'tiktok_follow',
  'tiktok_like',
  'tiktok_watch',
  'website_visit',
  'invite_friends',
  'tap_milestone',
  'custom',
]);

const TELEGRAM_TASK_TYPES = new Set<TaskType>([
  'telegram_channel',
  'telegram_group',
  'telegram_discussion',
]);

const URL_REQUIRED_TASK_TYPES = new Set<TaskType>([
  'youtube_subscribe',
  'youtube_like',
  'youtube_watch',
  'youtube',
  'instagram_follow',
  'instagram_like',
  'instagram_visit',
  'instagram',
  'tiktok_follow',
  'tiktok_like',
  'tiktok_watch',
  'website_visit',
]);

const ALLOWED_CATEGORIES = new Set<TaskCategory>(['barchasi', 'ijtimoiy', 'faollik']);

const PUBLIC_USERNAME_REGEX = /^@[A-Za-z][A-Za-z0-9_]{3,31}$/;
const NUMERIC_CHAT_ID_REGEX = /^-100\d{5,15}$/;

export interface TaskInput {
  title: string;
  description?: string;
  taskType: TaskType;
  category: TaskCategory;
  rewardAmount: number;
  targetUrl?: string | null;
  telegramTarget?: string | null;
  verificationMethod?: TaskVerificationMethod | 'link_visit';
  targetTaps?: number | null;
  targetReferrals?: number | null;
  verificationCode?: string | null;
  displayOrder?: number;
  isActive?: boolean;
}

export interface NormalizedTaskInput {
  title: string;
  description: string;
  taskType: TaskType;
  category: TaskCategory;
  rewardAmount: number;
  targetUrl: string | null;
  telegramTarget: string | null;
  verificationMethod: TaskVerificationMethod;
  targetTaps: number | null;
  targetReferrals: number | null;
  verificationCode: string | null;
  displayOrder: number;
  isActive: boolean;
}

/**
 * Exact 6 existing starter TAPUZ tasks preserved with their original IDs so all
 * existing reward_claims rows (`claim_key = 'task:<id>'`) stay 100% linked and
 * never double-awarded.
 */
export const DEFAULT_SEEDED_TASKS: ReadonlyArray<
  Omit<typeof tasks.$inferInsert, 'createdAt' | 'updatedAt'>
> = [
  {
    id: 'task_tg_official',
    title: "TapUz rasmiy kanaliga obuna bo'ling",
    description: "Yangiliklar va maxsus bonuslardan xabardor bo'ling",
    taskType: 'telegram_channel',
    category: 'ijtimoiy',
    rewardAmount: 1500,
    targetUrl: 'https://t.me/TapUzOfficial',
    telegramTarget: '@TapUzOfficial',
    verificationMethod: 'telegram_member',
    targetTaps: null,
    targetReferrals: null,
    verificationCode: null,
    displayOrder: 1,
    isActive: true,
    isArchived: false,
    createdByTelegramId: '1011130669',
  },
  {
    id: 'task_tap_50',
    title: '50 marta tanga bosing',
    description: "Asosiy ekranda faol o'ynang",
    taskType: 'tap_milestone',
    category: 'faollik',
    rewardAmount: 750,
    targetUrl: null,
    telegramTarget: null,
    verificationMethod: 'tap_milestone',
    targetTaps: 50,
    targetReferrals: null,
    verificationCode: null,
    displayOrder: 2,
    isActive: true,
    isArchived: false,
    createdByTelegramId: '1011130669',
  },
  {
    id: 'task_instagram',
    title: 'Instagram sahifamizni kuzating',
    description: "Haftalik sovrinli o'yinlarda qatnashing (admin tasdiqlaydi)",
    taskType: 'instagram_follow',
    category: 'ijtimoiy',
    rewardAmount: 1200,
    targetUrl: 'https://instagram.com',
    telegramTarget: null,
    verificationMethod: 'manual_approval',
    targetTaps: null,
    targetReferrals: null,
    verificationCode: null,
    displayOrder: 3,
    isActive: true,
    isArchived: false,
    createdByTelegramId: '1011130669',
  },
  {
    id: 'task_youtube',
    title: "YouTube kanalga a'zo bo'ling",
    description: "Video qo'llanmalar va maslahatlar (admin tasdiqlaydi)",
    taskType: 'youtube_subscribe',
    category: 'ijtimoiy',
    rewardAmount: 2000,
    targetUrl: 'https://youtube.com',
    telegramTarget: null,
    verificationMethod: 'manual_approval',
    targetTaps: null,
    targetReferrals: null,
    verificationCode: null,
    displayOrder: 4,
    isActive: true,
    isArchived: false,
    createdByTelegramId: '1011130669',
  },
  {
    id: 'task_chat',
    title: "TapUz muhokama guruhiga qo'shiling",
    description: "O'zbekistonlik o'yinchilar bilan suhbatlashing",
    taskType: 'telegram_discussion',
    category: 'ijtimoiy',
    rewardAmount: 1000,
    targetUrl: 'https://t.me/TapUzChat',
    telegramTarget: '@TapUzChat',
    verificationMethod: 'telegram_member',
    targetTaps: null,
    targetReferrals: null,
    verificationCode: null,
    displayOrder: 5,
    isActive: true,
    isArchived: false,
    createdByTelegramId: '1011130669',
  },
  {
    id: 'task_tap_250',
    title: '250 marta tanga bosing',
    description: "Tajribali o'yinchi mukofoti",
    taskType: 'tap_milestone',
    category: 'faollik',
    rewardAmount: 3000,
    targetUrl: null,
    telegramTarget: null,
    verificationMethod: 'tap_milestone',
    targetTaps: 250,
    targetReferrals: null,
    verificationCode: null,
    displayOrder: 6,
    isActive: true,
    isArchived: false,
    createdByTelegramId: '1011130669',
  },
];

let seedPromise: Promise<void> | null = null;

/**
 * Idempotently seeds the 6 starter TAPUZ tasks into PostgreSQL once per server
 * process using ON CONFLICT DO NOTHING, so admin edits/archives are never overwritten.
 */
export async function ensureDefaultTasksSeeded(): Promise<void> {
  if (!seedPromise) {
    seedPromise = (async () => {
      await withDbRetry(async () => {
        for (const item of DEFAULT_SEEDED_TASKS) {
          await db.insert(tasks).values(item).onConflictDoNothing({ target: tasks.id });
        }
      }, 'ensureDefaultTasksSeeded');
    })().catch((err) => {
      seedPromise = null;
      throw err;
    });
  }
  return seedPromise;
}

function validateHttpsUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Havola to'g'ri https://... formatida bo'lishi kerak" };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Faqat xavfsiz https:// havolalariga ruxsat beriladi' };
  }
  return { ok: true, url: parsed.toString() };
}

function resolveEffectiveVerificationMethod(
  taskType: TaskType,
  rawMethod?: string | null,
): TaskVerificationMethod {
  if (TELEGRAM_TASK_TYPES.has(taskType)) {
    return 'telegram_member';
  }
  if (taskType === 'tap_milestone') {
    return 'tap_milestone';
  }
  if (taskType === 'invite_friends') {
    return 'referral_milestone';
  }
  if (rawMethod === 'verification_code') {
    return 'verification_code';
  }
  // Never treat website/social link clicks as automatic proof of completion
  return 'manual_approval';
}

function timingSafeCodeMatch(provided: string, expected: string): boolean {
  const normProvided = provided.trim().toUpperCase();
  const normExpected = expected.trim().toUpperCase();
  if (!normProvided || !normExpected) return false;
  const hashA = crypto.createHash('sha256').update(normProvided, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(normExpected, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function normalizeTaskInput(
  raw: Partial<TaskInput>,
): { ok: true; data: NormalizedTaskInput } | { ok: false; error: string } {
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (title.length < 2 || title.length > 100) {
    return { ok: false, error: "Vazifa nomi 2 dan 100 tagacha belgidan iborat bo'lishi kerak" };
  }

  const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, 320) : '';

  const taskType = String(raw.taskType ?? '').trim() as TaskType;
  if (!ALLOWED_TASK_TYPES.has(taskType)) {
    return { ok: false, error: "Noto'g'ri vazifa turi tanlandi" };
  }

  const category = String(raw.category ?? 'ijtimoiy').trim() as TaskCategory;
  if (!ALLOWED_CATEGORIES.has(category)) {
    return { ok: false, error: "Kategoriya faqat Barchasi, Ijtimoiy yoki Faollik bo'lishi mumkin" };
  }

  const rewardAmount = Number(raw.rewardAmount);
  if (!Number.isInteger(rewardAmount) || rewardAmount < 1 || rewardAmount > 1_000_000) {
    return {
      ok: false,
      error: "Mukofot miqdori 1 dan 1,000,000 gacha butun TapCoin bo'lishi kerak",
    };
  }

  const displayOrder = raw.displayOrder === undefined ? 0 : Number(raw.displayOrder);
  if (!Number.isInteger(displayOrder) || displayOrder < 0 || displayOrder > 9999) {
    return { ok: false, error: "Tartib raqami 0 dan 9999 gacha butun son bo'lishi kerak" };
  }

  const isActive = raw.isActive === undefined ? true : Boolean(raw.isActive);

  // 1. Telegram tasks (Channel / Group / Discussion) — strict getChatMember verification
  if (TELEGRAM_TASK_TYPES.has(taskType)) {
    let tgTarget = typeof raw.telegramTarget === 'string' ? raw.telegramTarget.trim() : '';
    const tmeMatch = tgTarget.match(
      /^https?:\/\/(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{3,31})\/?$/i,
    );
    if (tmeMatch) {
      tgTarget = `@${tmeMatch[1]}`;
    } else if (tgTarget && !tgTarget.startsWith('@') && !tgTarget.startsWith('-100')) {
      tgTarget = `@${tgTarget}`;
    }

    const isPublicHandle = PUBLIC_USERNAME_REGEX.test(tgTarget);
    const isPrivateChatId = NUMERIC_CHAT_ID_REGEX.test(tgTarget);
    if (!isPublicHandle && !isPrivateChatId) {
      return {
        ok: false,
        error:
          "Telegram kanal/guruh identifikatori @username yoki -100... chat ID formatida bo'lishi shart",
      };
    }

    let url = typeof raw.targetUrl === 'string' ? raw.targetUrl.trim() : '';
    if (!url && isPublicHandle) {
      url = `https://t.me/${tgTarget.slice(1)}`;
    }
    const urlCheck = validateHttpsUrl(url);
    if (!urlCheck.ok) {
      return { ok: false, error: "Telegram havolasi https://t.me/... formatida bo'lishi shart" };
    }
    const parsedTg = new URL(urlCheck.url);
    const host = parsedTg.hostname.toLowerCase();
    if (host !== 't.me' && host !== 'telegram.me') {
      return {
        ok: false,
        error: 'Telegram vazifasi uchun faqat rasmiy https://t.me/... havolasiga ruxsat beriladi',
      };
    }
    if (!parsedTg.pathname || parsedTg.pathname === '/') {
      return { ok: false, error: "Telegram havolasida kanal yoki guruh nomi bo'lishi shart" };
    }

    return {
      ok: true,
      data: {
        title,
        description,
        taskType,
        category,
        rewardAmount,
        targetUrl: urlCheck.url,
        telegramTarget: tgTarget,
        verificationMethod: 'telegram_member',
        targetTaps: null,
        targetReferrals: null,
        verificationCode: null,
        displayOrder,
        isActive,
      },
    };
  }

  // 2. Tap milestone tasks — authoritative server users.total_taps verification
  if (taskType === 'tap_milestone') {
    const targetTaps = Number(raw.targetTaps);
    if (!Number.isInteger(targetTaps) || targetTaps < 1 || targetTaps > 10_000_000) {
      return {
        ok: false,
        error: "Tap maqsadi 1 dan 10,000,000 gacha butun son bo'lishi kerak",
      };
    }

    return {
      ok: true,
      data: {
        title,
        description,
        taskType,
        category,
        rewardAmount,
        targetUrl: null,
        telegramTarget: null,
        verificationMethod: 'tap_milestone',
        targetTaps,
        targetReferrals: null,
        verificationCode: null,
        displayOrder,
        isActive,
      },
    };
  }

  // 3. Invite friends tasks — authoritative PostgreSQL credited referrals verification
  if (taskType === 'invite_friends') {
    const targetReferrals = Number(raw.targetReferrals);
    if (!Number.isInteger(targetReferrals) || targetReferrals < 1 || targetReferrals > 100_000) {
      return {
        ok: false,
        error: "Taklif qilinadigan do'stlar soni 1 dan 100,000 gacha butun son bo'lishi kerak",
      };
    }

    return {
      ok: true,
      data: {
        title,
        description,
        taskType,
        category,
        rewardAmount,
        targetUrl: null,
        telegramTarget: null,
        verificationMethod: 'referral_milestone',
        targetTaps: null,
        targetReferrals,
        verificationCode: null,
        displayOrder,
        isActive,
      },
    };
  }

  // 4. YouTube, Instagram, TikTok, Website visits, and Custom tasks
  // Must use manual_approval (default) or verification_code — NEVER auto-credit on link click.
  const rawUrl = typeof raw.targetUrl === 'string' ? raw.targetUrl.trim() : '';
  let validatedUrl: string | null = null;
  if (rawUrl.length > 0) {
    const urlCheck = validateHttpsUrl(rawUrl);
    if (!urlCheck.ok) return urlCheck;
    validatedUrl = urlCheck.url;
  } else if (URL_REQUIRED_TASK_TYPES.has(taskType)) {
    return {
      ok: false,
      error: "Ushbu vazifa turi uchun xavfsiz https://... havolasini kiriting",
    };
  }

  const verificationMethod = resolveEffectiveVerificationMethod(taskType, raw.verificationMethod);
  let cleanCode: string | null = null;
  if (verificationMethod === 'verification_code') {
    const candidate = typeof raw.verificationCode === 'string' ? raw.verificationCode.trim() : '';
    if (candidate.length < 3 || candidate.length > 64) {
      return {
        ok: false,
        error: "Tasdiqlash kodi 3 dan 64 tagacha belgidan iborat bo'lishi shart",
      };
    }
    cleanCode = candidate;
  }

  return {
    ok: true,
    data: {
      title,
      description,
      taskType,
      category,
      rewardAmount,
      targetUrl: validatedUrl,
      telegramTarget: null,
      verificationMethod,
      targetTaps: null,
      targetReferrals: null,
      verificationCode: cleanCode,
      displayOrder,
      isActive,
    },
  };
}

export interface UserTaskDTO {
  id: string;
  title: string;
  description: string;
  taskType: TaskType;
  category: TaskCategory;
  rewardAmount: number;
  targetUrl: string | null;
  telegramTarget: string | null;
  verificationMethod: TaskVerificationMethod;
  targetTaps: number | null;
  targetReferrals: number | null;
  requiresVerificationCode: boolean;
  displayOrder: number;
  isCompleted: boolean;
  claimedAt: string | null;
  submissionStatus: TaskSubmissionStatus;
  submissionAdminNote: string | null;
  submissionUpdatedAt: string | null;
}

export async function listActiveTasksForPreviewDemo(): Promise<{
  tasks: UserTaskDTO[];
  validReferralCount: number;
}> {
  await ensureDefaultTasksSeeded();

  const activeRows = await withDbRetry(
    () =>
      db
        .select()
        .from(tasks)
        .where(and(eq(tasks.isActive, true), eq(tasks.isArchived, false)))
        .orderBy(asc(tasks.displayOrder), asc(tasks.createdAt)),
    'listActiveTasksForPreviewDemo.tasks',
  );

  const list: UserTaskDTO[] = activeRows.map((t) => {
    const effectiveMethod = resolveEffectiveVerificationMethod(
      t.taskType as TaskType,
      t.verificationMethod,
    );
    return {
      id: t.id,
      title: t.title,
      description: t.description,
      taskType: t.taskType as TaskType,
      category: t.category as TaskCategory,
      rewardAmount: t.rewardAmount,
      targetUrl: t.targetUrl,
      telegramTarget: t.telegramTarget,
      verificationMethod: effectiveMethod,
      targetTaps: t.targetTaps,
      targetReferrals: t.targetReferrals,
      requiresVerificationCode: effectiveMethod === 'verification_code',
      displayOrder: t.displayOrder,
      isCompleted: false,
      claimedAt: null,
      submissionStatus: 'none',
      submissionAdminNote: null,
      submissionUpdatedAt: null,
    };
  });

  return { tasks: list, validReferralCount: 0 };
}

export async function listActiveTasksForUser(userId: string): Promise<{
  tasks: UserTaskDTO[];
  validReferralCount: number;
}> {
  await ensureDefaultTasksSeeded();

  const [activeRows, userClaims, userSubmissions, validRefRows] = await Promise.all([
    withDbRetry(
      () =>
        db
          .select()
          .from(tasks)
          .where(and(eq(tasks.isActive, true), eq(tasks.isArchived, false)))
          .orderBy(asc(tasks.displayOrder), asc(tasks.createdAt)),
      'listActiveTasksForUser.tasks',
    ),
    withDbRetry(
      () =>
        db
          .select({
            claimKey: rewardClaims.claimKey,
            createdAt: rewardClaims.createdAt,
          })
          .from(rewardClaims)
          .where(
            and(
              eq(rewardClaims.userId, userId),
              eq(rewardClaims.claimType, 'task'),
              eq(rewardClaims.status, 'credited'),
            ),
          ),
      'listActiveTasksForUser.claims',
    ),
    withDbRetry(
      () =>
        db
          .select()
          .from(taskSubmissions)
          .where(eq(taskSubmissions.userId, userId)),
      'listActiveTasksForUser.submissions',
    ),
    withDbRetry(
      () =>
        db
          .select({
            referredUserId: referrals.referredUserId,
            telegramId: users.telegramId,
            status: users.status,
            isTelegramVerified: users.isTelegramVerified,
          })
          .from(referrals)
          .innerJoin(users, eq(users.id, referrals.referredUserId))
          .where(
            and(
              eq(referrals.referrerUserId, userId),
              eq(referrals.rewardStatus, 'credited'),
              ne(referrals.referredUserId, userId),
            ),
          ),
      'listActiveTasksForUser.referrals',
    ),
  ]);

  const claimByTaskId = new Map<string, Date>();
  for (const c of userClaims) {
    if (c.claimKey.startsWith('task:')) {
      claimByTaskId.set(c.claimKey.slice('task:'.length), c.createdAt);
    }
  }

  const submissionByTaskId = new Map<string, (typeof userSubmissions)[number]>();
  for (const s of userSubmissions) {
    submissionByTaskId.set(s.taskId, s);
  }

  const verifiedReferredIds = new Set<string>();
  for (const row of validRefRows) {
    if (
      isRealVerifiedPlayerRecord({
        id: row.referredUserId,
        status: row.status,
        isTelegramVerified: row.isTelegramVerified,
        telegramId: row.telegramId,
      })
    ) {
      verifiedReferredIds.add(row.referredUserId);
    }
  }
  const validReferralCount = verifiedReferredIds.size;

  const list: UserTaskDTO[] = activeRows.map((t) => {
    const claimedAt = claimByTaskId.get(t.id);
    const sub = submissionByTaskId.get(t.id);
    const effectiveMethod = resolveEffectiveVerificationMethod(
      t.taskType as TaskType,
      t.verificationMethod,
    );
    const submissionStatus: TaskSubmissionStatus = claimedAt
      ? 'approved'
      : sub
        ? (sub.status as TaskSubmissionStatus)
        : 'none';

    return {
      id: t.id,
      title: t.title,
      description: t.description,
      taskType: t.taskType as TaskType,
      category: t.category as TaskCategory,
      rewardAmount: t.rewardAmount,
      targetUrl: t.targetUrl,
      telegramTarget: t.telegramTarget,
      verificationMethod: effectiveMethod,
      targetTaps: t.targetTaps,
      targetReferrals: t.targetReferrals,
      // SECURITY: Never send raw verificationCode to user endpoints
      requiresVerificationCode: effectiveMethod === 'verification_code',
      displayOrder: t.displayOrder,
      isCompleted: Boolean(claimedAt),
      claimedAt: claimedAt ? claimedAt.toISOString() : null,
      submissionStatus,
      submissionAdminNote: sub?.adminNote ?? null,
      submissionUpdatedAt: sub?.updatedAt ? sub.updatedAt.toISOString() : null,
    };
  });

  return { tasks: list, validReferralCount };
}

export async function getTaskTitleMap(): Promise<Map<string, string>> {
  await ensureDefaultTasksSeeded();
  const rows = await withDbRetry(
    () => db.select({ id: tasks.id, title: tasks.title }).from(tasks),
    'getTaskTitleMap',
  );
  return new Map(rows.map((r) => [r.id, r.title]));
}

export interface AdminTaskDTO {
  id: string;
  title: string;
  description: string;
  taskType: TaskType;
  category: TaskCategory;
  rewardAmount: number;
  targetUrl: string | null;
  telegramTarget: string | null;
  verificationMethod: TaskVerificationMethod;
  targetTaps: number | null;
  targetReferrals: number | null;
  verificationCode: string | null;
  displayOrder: number;
  isActive: boolean;
  isArchived: boolean;
  completedCount: number;
  pendingCount: number;
  totalDistributed: number;
  createdAt: string;
  updatedAt: string;
}

export async function getAdminTasksOverview() {
  await ensureDefaultTasksSeeded();

  const [allTasks, allTaskClaims, allPendingSubs] = await Promise.all([
    withDbRetry(
      () =>
        db
          .select()
          .from(tasks)
          .orderBy(asc(tasks.isArchived), asc(tasks.displayOrder), asc(tasks.createdAt)),
      'getAdminTasksOverview.tasks',
    ),
    withDbRetry(
      () =>
        db
          .select({
            claimKey: rewardClaims.claimKey,
            amount: rewardClaims.amount,
          })
          .from(rewardClaims)
          .where(and(eq(rewardClaims.claimType, 'task'), eq(rewardClaims.status, 'credited'))),
      'getAdminTasksOverview.claims',
    ),
    withDbRetry(
      () =>
        db
          .select({
            taskId: taskSubmissions.taskId,
          })
          .from(taskSubmissions)
          .where(eq(taskSubmissions.status, 'pending')),
      'getAdminTasksOverview.pendingSubs',
    ),
  ]);

  const statsByTaskId = new Map<string, { completedCount: number; totalDistributed: number }>();
  let totalCompletions = 0;
  let totalDistributed = 0;
  for (const c of allTaskClaims) {
    const taskId = c.claimKey.startsWith('task:') ? c.claimKey.slice('task:'.length) : c.claimKey;
    const prev = statsByTaskId.get(taskId) ?? { completedCount: 0, totalDistributed: 0 };
    prev.completedCount += 1;
    prev.totalDistributed += c.amount;
    statsByTaskId.set(taskId, prev);
    totalCompletions += 1;
    totalDistributed += c.amount;
  }

  const pendingByTaskId = new Map<string, number>();
  for (const s of allPendingSubs) {
    pendingByTaskId.set(s.taskId, (pendingByTaskId.get(s.taskId) ?? 0) + 1);
  }

  const list: AdminTaskDTO[] = allTasks.map((t) => {
    const st = statsByTaskId.get(t.id) ?? { completedCount: 0, totalDistributed: 0 };
    const effectiveMethod = resolveEffectiveVerificationMethod(
      t.taskType as TaskType,
      t.verificationMethod,
    );
    return {
      id: t.id,
      title: t.title,
      description: t.description,
      taskType: t.taskType as TaskType,
      category: t.category as TaskCategory,
      rewardAmount: t.rewardAmount,
      targetUrl: t.targetUrl,
      telegramTarget: t.telegramTarget,
      verificationMethod: effectiveMethod,
      targetTaps: t.targetTaps,
      targetReferrals: t.targetReferrals,
      verificationCode: t.verificationCode,
      displayOrder: t.displayOrder,
      isActive: t.isActive,
      isArchived: t.isArchived,
      completedCount: st.completedCount,
      pendingCount: pendingByTaskId.get(t.id) ?? 0,
      totalDistributed: st.totalDistributed,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
    };
  });

  return {
    summary: {
      totalTasks: allTasks.length,
      activeTasks: allTasks.filter((t) => t.isActive && !t.isArchived).length,
      inactiveTasks: allTasks.filter((t) => !t.isActive && !t.isArchived).length,
      archivedTasks: allTasks.filter((t) => t.isArchived).length,
      pendingSubmissions: allPendingSubs.length,
      totalCompletions,
      totalDistributed,
    },
    tasks: list,
  };
}

export interface AdminTaskClaimEntry {
  id: string;
  taskId: string;
  taskTitle: string;
  userId: string;
  telegramId: string | null;
  firstName: string;
  username: string | null;
  amount: number;
  claimedAt: string;
}

export async function listTaskClaimsForAdmin(
  taskIdFilter?: string,
  limit = 150,
): Promise<AdminTaskClaimEntry[]> {
  await ensureDefaultTasksSeeded();
  const safeLimit = Math.min(Math.max(1, limit), 300);

  const [titleMap, rows] = await Promise.all([
    getTaskTitleMap(),
    withDbRetry(async () => {
      const conditions = [
        eq(rewardClaims.claimType, 'task'),
        eq(rewardClaims.status, 'credited'),
      ];
      if (taskIdFilter && taskIdFilter.trim().length > 0) {
        conditions.push(eq(rewardClaims.claimKey, `task:${taskIdFilter.trim()}`));
      }

      return db
        .select({
          id: rewardClaims.id,
          claimKey: rewardClaims.claimKey,
          userId: rewardClaims.userId,
          amount: rewardClaims.amount,
          createdAt: rewardClaims.createdAt,
          telegramId: users.telegramId,
          firstName: users.firstName,
          username: users.username,
        })
        .from(rewardClaims)
        .leftJoin(users, eq(rewardClaims.userId, users.id))
        .where(and(...conditions))
        .orderBy(desc(rewardClaims.createdAt))
        .limit(safeLimit);
    }, 'listTaskClaimsForAdmin'),
  ]);

  return rows.map((r) => {
    const taskId = r.claimKey.startsWith('task:') ? r.claimKey.slice('task:'.length) : r.claimKey;
    return {
      id: r.id,
      taskId,
      taskTitle: titleMap.get(taskId) ?? taskId,
      userId: r.userId,
      telegramId: r.telegramId ?? null,
      firstName: r.firstName ?? "Noma'lum o'yinchi",
      username: r.username ?? null,
      amount: r.amount,
      claimedAt: r.createdAt.toISOString(),
    };
  });
}

export interface AdminTaskSubmissionEntry {
  id: string;
  taskId: string;
  taskTitle: string;
  taskType: TaskType;
  rewardAmount: number;
  userId: string;
  telegramId: string | null;
  firstName: string;
  username: string | null;
  status: 'pending' | 'approved' | 'rejected';
  proofNote: string;
  adminNote: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function listTaskSubmissionsForAdmin(
  statusFilter: 'all' | 'pending' | 'approved' | 'rejected' = 'pending',
  limit = 150,
): Promise<AdminTaskSubmissionEntry[]> {
  await ensureDefaultTasksSeeded();
  const safeLimit = Math.min(Math.max(1, limit), 300);

  const rows = await withDbRetry(async () => {
    const baseQuery = db
      .select({
        id: taskSubmissions.id,
        taskId: taskSubmissions.taskId,
        userId: taskSubmissions.userId,
        status: taskSubmissions.status,
        proofNote: taskSubmissions.proofNote,
        adminNote: taskSubmissions.adminNote,
        reviewedBy: taskSubmissions.reviewedBy,
        reviewedAt: taskSubmissions.reviewedAt,
        createdAt: taskSubmissions.createdAt,
        updatedAt: taskSubmissions.updatedAt,
        taskTitle: tasks.title,
        taskType: tasks.taskType,
        rewardAmount: tasks.rewardAmount,
        telegramId: users.telegramId,
        firstName: users.firstName,
        username: users.username,
      })
      .from(taskSubmissions)
      .innerJoin(tasks, eq(taskSubmissions.taskId, tasks.id))
      .leftJoin(users, eq(taskSubmissions.userId, users.id));

    if (statusFilter !== 'all') {
      return baseQuery
        .where(eq(taskSubmissions.status, statusFilter))
        .orderBy(desc(taskSubmissions.updatedAt))
        .limit(safeLimit);
    }

    return baseQuery.orderBy(desc(taskSubmissions.updatedAt)).limit(safeLimit);
  }, 'listTaskSubmissionsForAdmin');

  return rows.map((r) => ({
    id: r.id,
    taskId: r.taskId,
    taskTitle: r.taskTitle,
    taskType: r.taskType as TaskType,
    rewardAmount: r.rewardAmount,
    userId: r.userId,
    telegramId: r.telegramId ?? null,
    firstName: r.firstName ?? "Noma'lum o'yinchi",
    username: r.username ?? null,
    status: r.status as 'pending' | 'approved' | 'rejected',
    proofNote: r.proofNote,
    adminNote: r.adminNote ?? null,
    reviewedBy: r.reviewedBy ?? null,
    reviewedAt: r.reviewedAt ? r.reviewedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

export async function approveTaskSubmission(
  submissionId: string,
  adminActor: string,
  adminNote?: string,
): Promise<
  | {
      ok: true;
      submissionId: string;
      taskId: string;
      taskTitle: string;
      userId: string;
      rewardAmount: number;
      newBalance: number;
      newTotalEarned: number;
    }
  | { ok: false; status: number; error: string; alreadyClaimed?: boolean }
> {
  await ensureDefaultTasksSeeded();
  const now = new Date();
  const cleanNote = typeof adminNote === 'string' ? adminNote.trim().slice(0, 240) : null;

  return withDbRetry(async () => {
    return await withTransactionDeadlockRetry(async () => {
      return await db.transaction(async (tx) => {
      const subRows = await tx
        .select()
        .from(taskSubmissions)
        .where(eq(taskSubmissions.id, submissionId))
        .for('update')
        .limit(1);
      const sub = subRows[0];
      if (!sub) {
        return { ok: false as const, status: 404, error: "Tasdiqlash so'rovi topilmadi" };
      }
      if (sub.status !== 'pending') {
        return {
          ok: false as const,
          status: 409,
          error:
            sub.status === 'approved'
              ? "Ushbu so'rov allaqachon tasdiqlangan"
              : "Ushbu so'rov allaqachon rad etilgan",
        };
      }

      const taskRows = await tx.select().from(tasks).where(eq(tasks.id, sub.taskId)).limit(1);
      const task = taskRows[0];
      if (!task) {
        return { ok: false as const, status: 404, error: 'Vazifa topilmadi' };
      }

      const userRows = await tx
        .select()
        .from(users)
        .where(eq(users.id, sub.userId))
        .for('update')
        .limit(1);
      const user = userRows[0];
      if (!user || (user.status !== 'active' && user.status !== 'flagged')) {
        return { ok: false as const, status: 400, error: 'Foydalanuvchi hisobi faol emas' };
      }
      const restriction = getActiveRewardRestriction(user, now);
      if (restriction) {
        return { ok: false as const, status: 403, error: formatRestrictionErrorMessage(restriction) };
      }

      const claimId = `clm_${crypto.randomBytes(6).toString('hex')}`;
      const claimInsert = await tx
        .insert(rewardClaims)
        .values({
          id: claimId,
          userId: user.id,
          claimType: 'task',
          claimKey: `task:${task.id}`,
          amount: task.rewardAmount,
          status: 'credited',
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning();

      if (claimInsert.length === 0) {
        await tx
          .update(taskSubmissions)
          .set({
            status: 'approved',
            adminNote: cleanNote || 'Mukofot avval berilgan',
            reviewedBy: adminActor,
            reviewedAt: now,
            updatedAt: now,
          })
          .where(eq(taskSubmissions.id, sub.id));

        return {
          ok: false as const,
          status: 409,
          error: 'Ushbu foydalanuvchi vazifa mukofotini allaqachon olgan',
          alreadyClaimed: true,
        };
      }

      const updatedUser = await tx
        .update(users)
        .set({
          balance: sql`${users.balance} + ${task.rewardAmount}`,
          totalEarned: sql`${users.totalEarned} + ${task.rewardAmount}`,
          lastActiveAt: now,
        })
        .where(eq(users.id, user.id))
        .returning({ balance: users.balance, totalEarned: users.totalEarned });

      await recordCoinTransactionInTx(tx, {
        userId: user.id,
        txType: 'income',
        category: 'task',
        amount: task.rewardAmount,
        balanceAfter: updatedUser[0].balance,
        description: `Vazifa: ${task.title}`,
        reason: cleanNote
          ? `Admin tasdiqladi: ${cleanNote}`
          : 'Admin tomonidan tasdiqlangan vazifa mukofoti',
        sourceTable: 'reward_claims',
        sourceId: claimId,
        idempotencyKey: `task:${task.id}`,
        createdAt: now,
      });

      await tx
        .update(taskSubmissions)
        .set({
          status: 'approved',
          adminNote: cleanNote || null,
          reviewedBy: adminActor,
          reviewedAt: now,
          updatedAt: now,
        })
        .where(eq(taskSubmissions.id, sub.id));

      await tx.insert(adminAuditLogs).values({
        id: `log_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'TASK_SUBMISSION_APPROVED',
        targetUserId: user.id,
        details: JSON.stringify({
          submissionId: sub.id,
          taskId: task.id,
          taskTitle: task.title,
          rewardAmount: task.rewardAmount,
          adminNote: cleanNote || undefined,
        }),
        createdAt: now,
      });

        return {
          ok: true as const,
          submissionId: sub.id,
          taskId: task.id,
          taskTitle: task.title,
          userId: user.id,
          rewardAmount: task.rewardAmount,
          newBalance: updatedUser[0].balance,
          newTotalEarned: updatedUser[0].totalEarned,
        };
      });
    }, 'approveTaskSubmission');
  }, 'approveTaskSubmission');
}

export async function rejectTaskSubmission(
  submissionId: string,
  adminActor: string,
  adminNote?: string,
): Promise<
  | { ok: true; submissionId: string; taskId: string; userId: string }
  | { ok: false; status: number; error: string }
> {
  await ensureDefaultTasksSeeded();
  const now = new Date();
  const cleanNote = typeof adminNote === 'string' ? adminNote.trim().slice(0, 240) : '';

  return withDbRetry(async () => {
    return await db.transaction(async (tx) => {
      const subRows = await tx
        .select()
        .from(taskSubmissions)
        .where(eq(taskSubmissions.id, submissionId))
        .for('update')
        .limit(1);
      const sub = subRows[0];
      if (!sub) {
        return { ok: false as const, status: 404, error: "Tasdiqlash so'rovi topilmadi" };
      }
      if (sub.status !== 'pending') {
        return {
          ok: false as const,
          status: 409,
          error: "Faqat kutilayotgan so'rovlarni rad etish mumkin",
        };
      }

      await tx
        .update(taskSubmissions)
        .set({
          status: 'rejected',
          adminNote: cleanNote || "Vazifa shartlari to'liq bajarilmagan",
          reviewedBy: adminActor,
          reviewedAt: now,
          updatedAt: now,
        })
        .where(eq(taskSubmissions.id, sub.id));

      await tx.insert(adminAuditLogs).values({
        id: `log_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'TASK_SUBMISSION_REJECTED',
        targetUserId: sub.userId,
        details: JSON.stringify({
          submissionId: sub.id,
          taskId: sub.taskId,
          adminNote: cleanNote || undefined,
        }),
        createdAt: now,
      });

      return {
        ok: true as const,
        submissionId: sub.id,
        taskId: sub.taskId,
        userId: sub.userId,
      };
    });
  }, 'rejectTaskSubmission');
}

export async function createAdminTask(
  input: NormalizedTaskInput,
  adminTelegramId: string,
  adminActor: string,
): Promise<TaskRecord> {
  await ensureDefaultTasksSeeded();
  const now = new Date();
  const id = `tsk_${crypto.randomBytes(6).toString('hex')}`;

  return withDbRetry(async () => {
    return await db.transaction(async (tx) => {
      let resolvedOrder = input.displayOrder;
      if (resolvedOrder === 0) {
        const maxRows = await tx
          .select({ maxOrder: sql<number>`coalesce(max(${tasks.displayOrder}), 0)::int` })
          .from(tasks)
          .where(eq(tasks.isArchived, false));
        resolvedOrder = (maxRows[0]?.maxOrder ?? 0) + 1;
      }

      const inserted = await tx
        .insert(tasks)
        .values({
          id,
          title: input.title,
          description: input.description,
          taskType: input.taskType,
          category: input.category,
          rewardAmount: input.rewardAmount,
          targetUrl: input.targetUrl,
          telegramTarget: input.telegramTarget,
          verificationMethod: input.verificationMethod,
          targetTaps: input.targetTaps,
          targetReferrals: input.targetReferrals,
          verificationCode: input.verificationCode,
          displayOrder: resolvedOrder,
          isActive: input.isActive,
          isArchived: false,
          createdByTelegramId: adminTelegramId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await tx.insert(adminAuditLogs).values({
        id: `log_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'TASK_CREATED',
        targetUserId: null,
        details: JSON.stringify({
          taskId: id,
          title: input.title,
          taskType: input.taskType,
          category: input.category,
          rewardAmount: input.rewardAmount,
          verificationMethod: input.verificationMethod,
          displayOrder: resolvedOrder,
          isActive: input.isActive,
        }),
        createdAt: now,
      });

      return inserted[0];
    });
  }, 'createAdminTask');
}

export async function updateAdminTask(
  taskId: string,
  partial: Partial<TaskInput>,
  adminActor: string,
): Promise<{ ok: true; task: TaskRecord } | { ok: false; status: number; error: string }> {
  await ensureDefaultTasksSeeded();

  return withDbRetry(async () => {
    const existingRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return { ok: false as const, status: 404, error: 'Vazifa topilmadi' };
    }

    const merged: Partial<TaskInput> = {
      title: partial.title !== undefined ? partial.title : existing.title,
      description: partial.description !== undefined ? partial.description : existing.description,
      taskType: (partial.taskType !== undefined ? partial.taskType : existing.taskType) as TaskType,
      category: (partial.category !== undefined ? partial.category : existing.category) as TaskCategory,
      rewardAmount:
        partial.rewardAmount !== undefined ? partial.rewardAmount : existing.rewardAmount,
      targetUrl: partial.targetUrl !== undefined ? partial.targetUrl : existing.targetUrl,
      telegramTarget:
        partial.telegramTarget !== undefined ? partial.telegramTarget : existing.telegramTarget,
      verificationMethod:
        partial.verificationMethod !== undefined
          ? partial.verificationMethod
          : (existing.verificationMethod as TaskVerificationMethod),
      targetTaps: partial.targetTaps !== undefined ? partial.targetTaps : existing.targetTaps,
      targetReferrals:
        partial.targetReferrals !== undefined ? partial.targetReferrals : existing.targetReferrals,
      verificationCode:
        partial.verificationCode !== undefined
          ? partial.verificationCode
          : existing.verificationCode,
      displayOrder:
        partial.displayOrder !== undefined ? partial.displayOrder : existing.displayOrder,
      isActive: partial.isActive !== undefined ? partial.isActive : existing.isActive,
    };

    const normalized = normalizeTaskInput(merged);
    if (!normalized.ok) {
      return { ok: false as const, status: 400, error: normalized.error };
    }

    const now = new Date();
    const updated = await db.transaction(async (tx) => {
      // Never modify reward_claims or user balances: changing rewardAmount applies ONLY to future claims
      const rows = await tx
        .update(tasks)
        .set({
          title: normalized.data.title,
          description: normalized.data.description,
          taskType: normalized.data.taskType,
          category: normalized.data.category,
          rewardAmount: normalized.data.rewardAmount,
          targetUrl: normalized.data.targetUrl,
          telegramTarget: normalized.data.telegramTarget,
          verificationMethod: normalized.data.verificationMethod,
          targetTaps: normalized.data.targetTaps,
          targetReferrals: normalized.data.targetReferrals,
          verificationCode: normalized.data.verificationCode,
          displayOrder: normalized.data.displayOrder,
          isActive: existing.isArchived ? false : normalized.data.isActive,
          updatedAt: now,
        })
        .where(eq(tasks.id, taskId))
        .returning();

      await tx.insert(adminAuditLogs).values({
        id: `log_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'TASK_UPDATED',
        targetUserId: null,
        details: JSON.stringify({
          taskId,
          title: normalized.data.title,
          previousReward: existing.rewardAmount,
          newReward: normalized.data.rewardAmount,
          taskType: normalized.data.taskType,
          category: normalized.data.category,
          verificationMethod: normalized.data.verificationMethod,
          displayOrder: normalized.data.displayOrder,
          isActive: existing.isArchived ? false : normalized.data.isActive,
        }),
        createdAt: now,
      });

      return rows[0];
    });

    return { ok: true as const, task: updated };
  }, 'updateAdminTask');
}

export async function toggleAdminTaskActive(
  taskId: string,
  nextActive: boolean,
  adminActor: string,
): Promise<{ ok: true; task: TaskRecord } | { ok: false; status: number; error: string }> {
  await ensureDefaultTasksSeeded();

  return withDbRetry(async () => {
    const existingRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return { ok: false as const, status: 404, error: 'Vazifa topilmadi' };
    }
    if (existing.isArchived) {
      return {
        ok: false as const,
        status: 400,
        error: 'Arxivlangan vazifani faollashtirish uchun avval uni tiklang',
      };
    }

    const now = new Date();
    const updated = await db.transaction(async (tx) => {
      const rows = await tx
        .update(tasks)
        .set({ isActive: nextActive, updatedAt: now })
        .where(eq(tasks.id, taskId))
        .returning();

      await tx.insert(adminAuditLogs).values({
        id: `log_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'TASK_TOGGLED',
        targetUserId: null,
        details: JSON.stringify({
          taskId,
          title: existing.title,
          isActive: nextActive,
        }),
        createdAt: now,
      });

      return rows[0];
    });

    return { ok: true as const, task: updated };
  }, 'toggleAdminTaskActive');
}

export async function archiveAdminTask(
  taskId: string,
  adminActor: string,
): Promise<{ ok: true; task: TaskRecord } | { ok: false; status: number; error: string }> {
  await ensureDefaultTasksSeeded();

  return withDbRetry(async () => {
    const existingRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return { ok: false as const, status: 404, error: 'Vazifa topilmadi' };
    }

    const now = new Date();
    const updated = await db.transaction(async (tx) => {
      // Soft archive ONLY: never deletes task row or reward_claims history
      const rows = await tx
        .update(tasks)
        .set({ isArchived: true, isActive: false, updatedAt: now })
        .where(eq(tasks.id, taskId))
        .returning();

      await tx.insert(adminAuditLogs).values({
        id: `log_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'TASK_ARCHIVED',
        targetUserId: null,
        details: JSON.stringify({
          taskId,
          title: existing.title,
          historyPreserved: true,
        }),
        createdAt: now,
      });

      return rows[0];
    });

    return { ok: true as const, task: updated };
  }, 'archiveAdminTask');
}

export async function restoreAdminTask(
  taskId: string,
  adminActor: string,
): Promise<{ ok: true; task: TaskRecord } | { ok: false; status: number; error: string }> {
  await ensureDefaultTasksSeeded();

  return withDbRetry(async () => {
    const existingRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return { ok: false as const, status: 404, error: 'Vazifa topilmadi' };
    }

    const now = new Date();
    const updated = await db.transaction(async (tx) => {
      const rows = await tx
        .update(tasks)
        .set({ isArchived: false, isActive: true, updatedAt: now })
        .where(eq(tasks.id, taskId))
        .returning();

      await tx.insert(adminAuditLogs).values({
        id: `log_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'TASK_RESTORED',
        targetUserId: null,
        details: JSON.stringify({
          taskId,
          title: existing.title,
        }),
        createdAt: now,
      });

      return rows[0];
    });

    return { ok: true as const, task: updated };
  }, 'restoreAdminTask');
}

export async function reorderAdminTasks(
  orderedIds: string[],
  adminActor: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  await ensureDefaultTasksSeeded();

  const cleanIds = Array.from(
    new Set(orderedIds.map((id) => String(id ?? '').trim()).filter((id) => id.length > 0)),
  );
  if (cleanIds.length === 0) {
    return { ok: false, status: 400, error: "Tartiblash uchun vazifalar ro'yxati bo'sh" };
  }

  return withDbRetry(async () => {
    const existing = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, cleanIds));
    if (existing.length === 0) {
      return { ok: false as const, status: 404, error: 'Vazifalar topilmadi' };
    }
    const existingSet = new Set(existing.map((e) => e.id));
    const validIds = cleanIds.filter((id) => existingSet.has(id));

    const now = new Date();
    await db.transaction(async (tx) => {
      for (let i = 0; i < validIds.length; i++) {
        await tx
          .update(tasks)
          .set({ displayOrder: i + 1, updatedAt: now })
          .where(eq(tasks.id, validIds[i]));
      }

      await tx.insert(adminAuditLogs).values({
        id: `log_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'TASK_REORDERED',
        targetUserId: null,
        details: JSON.stringify({
          orderedIds: validIds,
        }),
        createdAt: now,
      });
    });

    return { ok: true as const };
  }, 'reorderAdminTasks');
}

export type ClaimTaskResult =
  | {
      ok: true;
      pendingApproval?: false;
      taskId: string;
      title: string;
      rewardAmount: number;
      balance: number;
      totalEarned: number;
    }
  | {
      ok: true;
      pendingApproval: true;
      submissionId: string;
      taskId: string;
      title: string;
      status: 'pending';
      message: string;
    }
  | { ok: false; status: number; error: string; alreadyClaimed?: boolean; pendingApproval?: boolean };

export async function claimDynamicTaskReward(params: {
  userId: string;
  sessionVerified: boolean;
  taskId: string;
  botToken: string;
  proofNote?: string;
  verificationCode?: string;
  now?: Date;
}): Promise<ClaimTaskResult> {
  await ensureDefaultTasksSeeded();
  const now = params.now ?? new Date();

  const taskRows = await withDbRetry(
    () => db.select().from(tasks).where(eq(tasks.id, params.taskId)).limit(1),
    'claimDynamicTaskReward.task',
  );
  const task = taskRows[0];
  if (!task) {
    return { ok: false, status: 404, error: 'Vazifa topilmadi' };
  }
  if (task.isArchived || !task.isActive) {
    return { ok: false, status: 400, error: 'Ushbu vazifa hozirda faol emas' };
  }

  // Fast pre-check before any external Telegram Bot API call
  const [userPreRows, existingClaimRows] = await Promise.all([
    withDbRetry(
      () => db.select().from(users).where(eq(users.id, params.userId)).limit(1),
      'claimDynamicTaskReward.userPre',
    ),
    withDbRetry(
      () =>
        db
          .select({ id: rewardClaims.id })
          .from(rewardClaims)
          .where(
            and(
              eq(rewardClaims.userId, params.userId),
              eq(rewardClaims.claimType, 'task'),
              eq(rewardClaims.claimKey, `task:${task.id}`),
            ),
          )
          .limit(1),
      'claimDynamicTaskReward.claimPre',
    ),
  ]);

  const userPre = userPreRows[0];
  if (!userPre || (userPre.status !== 'active' && userPre.status !== 'flagged')) {
    return { ok: false, status: 403, error: 'Hisobingiz faol emas' };
  }
  const preRestriction = getActiveRewardRestriction(userPre, now);
  if (preRestriction) {
    return { ok: false, status: 403, error: formatRestrictionErrorMessage(preRestriction) };
  }
  if (existingClaimRows.length > 0) {
    return {
      ok: false,
      status: 409,
      error: 'Ushbu vazifa mukofoti allaqachon olingan',
      alreadyClaimed: true,
    };
  }

  const effectiveMethod = resolveEffectiveVerificationMethod(
    task.taskType as TaskType,
    task.verificationMethod,
  );

  // 1. Telegram membership verification via official Bot API getChatMember
  if (effectiveMethod === 'telegram_member') {
    if (!params.sessionVerified || !userPre.telegramId || !/^\d+$/.test(userPre.telegramId)) {
      return {
        ok: false,
        status: 403,
        error:
          "Telegram kanal/guruh obunasini tekshirish uchun ilovani rasmiy Telegram bot orqali oching",
      };
    }
    if (!params.botToken) {
      return {
        ok: false,
        status: 503,
        error: "Telegram bot tokeni sozlanmagan, obunani tekshirib bo'lmadi",
      };
    }
    if (!task.telegramTarget) {
      return {
        ok: false,
        status: 400,
        error: 'Vazifa uchun Telegram kanal yoki guruh identifikatori belgilanmagan',
      };
    }

    const membership = await verifyTelegramChannelMembership(
      params.botToken,
      task.telegramTarget,
      userPre.telegramId,
    );
    if (!membership.ok) {
      const httpStatus =
        membership.reason === 'not_member'
          ? 400
          : membership.reason === 'bot_not_configured'
            ? 503
            : 422;
      return { ok: false, status: httpStatus, error: membership.error };
    }
  }

  // 2. Manual Admin Approval workflow (YouTube, Instagram, TikTok, Website visits, Custom)
  // NEVER awards TapCoins immediately — queues verified submission for Admin (1011130669)
  if (effectiveMethod === 'manual_approval') {
    const cleanProof = typeof params.proofNote === 'string' ? params.proofNote.trim().slice(0, 240) : '';
    return withDbRetry(async () => {
      return await withTransactionDeadlockRetry(async () => {
        return await db.transaction(async (tx) => {
        const existingSubRows = await tx
          .select()
          .from(taskSubmissions)
          .where(and(eq(taskSubmissions.userId, userPre.id), eq(taskSubmissions.taskId, task.id)))
          .for('update')
          .limit(1);
        const existingSub = existingSubRows[0];

        if (existingSub && existingSub.status === 'pending') {
          return {
            ok: false as const,
            status: 409,
            error: "So'rovingiz allaqachon yuborilgan — admin tasdiqlashi kutilmoqda",
            pendingApproval: true,
          };
        }

        if (existingSub && existingSub.status === 'approved') {
          return {
            ok: false as const,
            status: 409,
            error: 'Ushbu vazifa mukofoti allaqachon olingan',
            alreadyClaimed: true,
          };
        }

        let submissionId: string;
        if (existingSub) {
          // Resubmit after rejection
          submissionId = existingSub.id;
          await tx
            .update(taskSubmissions)
            .set({
              status: 'pending',
              proofNote: cleanProof,
              adminNote: null,
              reviewedBy: null,
              reviewedAt: null,
              updatedAt: now,
            })
            .where(eq(taskSubmissions.id, existingSub.id));
        } else {
          submissionId = `sub_${crypto.randomBytes(6).toString('hex')}`;
          await tx.insert(taskSubmissions).values({
            id: submissionId,
            taskId: task.id,
            userId: userPre.id,
            status: 'pending',
            proofNote: cleanProof,
            adminNote: null,
            reviewedBy: null,
            reviewedAt: null,
            createdAt: now,
            updatedAt: now,
          });
        }

          return {
            ok: true as const,
            pendingApproval: true as const,
            submissionId,
            taskId: task.id,
            title: task.title,
            status: 'pending' as const,
            message:
              "Vazifa tekshiruvga yuborildi. Admin tasdiqlaganidan so'ng TapCoin hisobingizga qo'shiladi.",
          };
        });
      }, 'claimDynamicTaskReward.manualSubmission');
    }, 'claimDynamicTaskReward.manualSubmission');
  }

  // 3. Verification code check (server-side timing-safe compare; never exposes code)
  if (effectiveMethod === 'verification_code') {
    if (!task.verificationCode) {
      return {
        ok: false,
        status: 400,
        error: 'Ushbu vazifa uchun tasdiqlash kodi sozlanmagan',
      };
    }
    const providedCode = typeof params.verificationCode === 'string' ? params.verificationCode.trim() : '';
    if (!providedCode) {
      return {
        ok: false,
        status: 400,
        error: 'Vazifani tasdiqlash uchun maxfiy kodni kiriting',
      };
    }
    if (!timingSafeCodeMatch(providedCode, task.verificationCode)) {
      return {
        ok: false,
        status: 400,
        error: "Tasdiqlash kodi noto'g'ri. Qayta tekshirib ko'ring.",
      };
    }
  }

  // 4. Authoritative atomic PostgreSQL payout with row lock & unique claim protection
  return withDbRetry(async () => {
    return await withTransactionDeadlockRetry(async () => {
      return await db.transaction(async (tx) => {
      const freshTaskRows = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, params.taskId))
        .limit(1);
      const freshTask = freshTaskRows[0];
      if (!freshTask || freshTask.isArchived || !freshTask.isActive) {
        return { ok: false as const, status: 400, error: 'Ushbu vazifa hozirda faol emas' };
      }

      const rows = await tx
        .select()
        .from(users)
        .where(eq(users.id, params.userId))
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

      const freshMethod = resolveEffectiveVerificationMethod(
        freshTask.taskType as TaskType,
        freshTask.verificationMethod,
      );

      // Authoritative tap milestone verification inside locked transaction
      if (freshMethod === 'tap_milestone') {
        const requiredTaps = freshTask.targetTaps ?? 0;
        if (requiredTaps > 0 && user.totalTaps < requiredTaps) {
          return {
            ok: false as const,
            status: 400,
            error: `Ushbu vazifa uchun kamida ${requiredTaps} marta tanga bosish kerak (hozir: ${user.totalTaps})`,
          };
        }
      }

      // Authoritative credited referrals milestone verification inside locked transaction
      if (freshMethod === 'referral_milestone') {
        const requiredRefs = freshTask.targetReferrals ?? 0;
        const refRows = await tx
          .select({
            referredUserId: referrals.referredUserId,
            telegramId: users.telegramId,
            status: users.status,
            isTelegramVerified: users.isTelegramVerified,
          })
          .from(referrals)
          .innerJoin(users, eq(users.id, referrals.referredUserId))
          .where(
            and(
              eq(referrals.referrerUserId, user.id),
              eq(referrals.rewardStatus, 'credited'),
              ne(referrals.referredUserId, user.id),
            ),
          );
        const verifiedIds = new Set<string>();
        for (const r of refRows) {
          if (
            isRealVerifiedPlayerRecord({
              id: r.referredUserId,
              status: r.status,
              isTelegramVerified: r.isTelegramVerified,
              telegramId: r.telegramId,
            })
          ) {
            verifiedIds.add(r.referredUserId);
          }
        }
        const validCount = verifiedIds.size;
        if (requiredRefs > 0 && validCount < requiredRefs) {
          return {
            ok: false as const,
            status: 400,
            error: `Ushbu vazifa uchun kamida ${requiredRefs} ta tasdiqlangan do'st taklif qilish kerak (hozir: ${validCount})`,
          };
        }
      }

      const claimId = `clm_${crypto.randomBytes(6).toString('hex')}`;
      const claimInsert = await tx
        .insert(rewardClaims)
        .values({
          id: claimId,
          userId: user.id,
          claimType: 'task',
          claimKey: `task:${freshTask.id}`,
          amount: freshTask.rewardAmount,
          status: 'credited',
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning();

      if (claimInsert.length === 0) {
        return {
          ok: false as const,
          status: 409,
          error: 'Ushbu vazifa mukofoti allaqachon olingan',
          alreadyClaimed: true,
        };
      }

      const updatedRows = await tx
        .update(users)
        .set({
          balance: sql`${users.balance} + ${freshTask.rewardAmount}`,
          totalEarned: sql`${users.totalEarned} + ${freshTask.rewardAmount}`,
          lastActiveAt: now,
        })
        .where(eq(users.id, user.id))
        .returning({ balance: users.balance, totalEarned: users.totalEarned });

      const taskReason =
        freshMethod === 'tap_milestone'
          ? 'Bosish maqsadi bajarildi'
          : freshMethod === 'referral_milestone'
            ? "Referal maqsadi bajarildi"
            : freshMethod === 'telegram_member'
              ? 'Telegram obuna tasdiqlandi'
              : freshMethod === 'verification_code'
                ? 'Maxfiy kod tasdiqlandi'
                : 'Vazifa tasdiqlandi';

      await recordCoinTransactionInTx(tx, {
        userId: user.id,
        txType: 'income',
        category: 'task',
        amount: freshTask.rewardAmount,
        balanceAfter: updatedRows[0].balance,
        description: `Vazifa: ${freshTask.title}`,
        reason: taskReason,
        sourceTable: 'reward_claims',
        sourceId: claimId,
        idempotencyKey: `task:${freshTask.id}`,
        createdAt: now,
      });

        return {
          ok: true as const,
          pendingApproval: false as const,
          taskId: freshTask.id,
          title: freshTask.title,
          rewardAmount: freshTask.rewardAmount,
          balance: updatedRows[0].balance,
          totalEarned: updatedRows[0].totalEarned,
        };
      });
    }, 'claimDynamicTaskReward');
  }, 'claimDynamicTaskReward');
}
