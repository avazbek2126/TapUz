import crypto from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db, withDbRetry } from './index.ts';
import {
  adminAuditLogs,
  rewardClaims,
  tasks,
  users,
  type TaskRecord,
} from './schema.ts';
import { verifyTelegramChannelMembership } from '../../server/telegramBot.ts';

export type TaskType =
  | 'telegram_channel'
  | 'telegram_group'
  | 'instagram'
  | 'youtube'
  | 'tap_milestone'
  | 'custom';

export type TaskCategory = 'barchasi' | 'ijtimoiy' | 'faollik';

export type TaskVerificationMethod = 'telegram_member' | 'tap_milestone' | 'link_visit';

const ALLOWED_TASK_TYPES = new Set<TaskType>([
  'telegram_channel',
  'telegram_group',
  'instagram',
  'youtube',
  'tap_milestone',
  'custom',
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
  verificationMethod?: TaskVerificationMethod;
  targetTaps?: number | null;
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
    displayOrder: 2,
    isActive: true,
    isArchived: false,
    createdByTelegramId: '1011130669',
  },
  {
    id: 'task_instagram',
    title: 'Instagram sahifamizni kuzating',
    description: "Haftalik sovrinli o'yinlarda qatnashing",
    taskType: 'instagram',
    category: 'ijtimoiy',
    rewardAmount: 1200,
    targetUrl: 'https://instagram.com',
    telegramTarget: null,
    verificationMethod: 'link_visit',
    targetTaps: null,
    displayOrder: 3,
    isActive: true,
    isArchived: false,
    createdByTelegramId: '1011130669',
  },
  {
    id: 'task_youtube',
    title: "YouTube kanalga a'zo bo'ling",
    description: "Video qo'llanmalar va maslahatlar",
    taskType: 'youtube',
    category: 'ijtimoiy',
    rewardAmount: 2000,
    targetUrl: 'https://youtube.com',
    telegramTarget: null,
    verificationMethod: 'link_visit',
    targetTaps: null,
    displayOrder: 4,
    isActive: true,
    isArchived: false,
    createdByTelegramId: '1011130669',
  },
  {
    id: 'task_chat',
    title: "TapUz muhokama guruhiga qo'shiling",
    description: "O'zbekistonlik o'yinchilar bilan suhbatlashing",
    taskType: 'telegram_group',
    category: 'ijtimoiy',
    rewardAmount: 1000,
    targetUrl: 'https://t.me/TapUzChat',
    telegramTarget: '@TapUzChat',
    verificationMethod: 'telegram_member',
    targetTaps: null,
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

export function normalizeTaskInput(
  raw: Partial<TaskInput>,
): { ok: true; data: NormalizedTaskInput } | { ok: false; error: string } {
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (title.length < 2 || title.length > 100) {
    return { ok: false, error: "Vazifa nomi 2 dan 100 tagacha belgidan iborat bo'lishi kerak" };
  }

  const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, 240) : '';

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

  // Task-type-specific fields & authoritative verification enforcement
  if (taskType === 'telegram_channel' || taskType === 'telegram_group') {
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
        // Always enforce real Telegram Bot getChatMember verification for Telegram tasks
        verificationMethod: 'telegram_member',
        targetTaps: null,
        displayOrder,
        isActive,
      },
    };
  }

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
        displayOrder,
        isActive,
      },
    };
  }

  // Instagram, YouTube, Custom tasks
  const rawUrl = typeof raw.targetUrl === 'string' ? raw.targetUrl.trim() : '';
  let validatedUrl: string | null = null;
  if (rawUrl.length > 0) {
    const urlCheck = validateHttpsUrl(rawUrl);
    if (!urlCheck.ok) return urlCheck;
    validatedUrl = urlCheck.url;
  } else if (taskType === 'instagram' || taskType === 'youtube') {
    return {
      ok: false,
      error: `${taskType === 'instagram' ? 'Instagram' : 'YouTube'} sahifa havolasini (https://...) kiriting`,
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
      targetUrl: validatedUrl,
      telegramTarget: null,
      verificationMethod: 'link_visit',
      targetTaps: null,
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
  displayOrder: number;
  isCompleted: boolean;
  claimedAt: string | null;
}

export async function listActiveTasksForUser(userId: string): Promise<UserTaskDTO[]> {
  await ensureDefaultTasksSeeded();

  const [activeRows, userClaims] = await Promise.all([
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
  ]);

  const claimByTaskId = new Map<string, Date>();
  for (const c of userClaims) {
    if (c.claimKey.startsWith('task:')) {
      claimByTaskId.set(c.claimKey.slice('task:'.length), c.createdAt);
    }
  }

  return activeRows.map((t) => {
    const claimedAt = claimByTaskId.get(t.id);
    return {
      id: t.id,
      title: t.title,
      description: t.description,
      taskType: t.taskType as TaskType,
      category: t.category as TaskCategory,
      rewardAmount: t.rewardAmount,
      targetUrl: t.targetUrl,
      telegramTarget: t.telegramTarget,
      verificationMethod: t.verificationMethod as TaskVerificationMethod,
      targetTaps: t.targetTaps,
      displayOrder: t.displayOrder,
      isCompleted: Boolean(claimedAt),
      claimedAt: claimedAt ? claimedAt.toISOString() : null,
    };
  });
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
  displayOrder: number;
  isActive: boolean;
  isArchived: boolean;
  completedCount: number;
  totalDistributed: number;
  createdAt: string;
  updatedAt: string;
}

export async function getAdminTasksOverview() {
  await ensureDefaultTasksSeeded();

  const [allTasks, allTaskClaims] = await Promise.all([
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

  const list: AdminTaskDTO[] = allTasks.map((t) => {
    const st = statsByTaskId.get(t.id) ?? { completedCount: 0, totalDistributed: 0 };
    return {
      id: t.id,
      title: t.title,
      description: t.description,
      taskType: t.taskType as TaskType,
      category: t.category as TaskCategory,
      rewardAmount: t.rewardAmount,
      targetUrl: t.targetUrl,
      telegramTarget: t.telegramTarget,
      verificationMethod: t.verificationMethod as TaskVerificationMethod,
      targetTaps: t.targetTaps,
      displayOrder: t.displayOrder,
      isActive: t.isActive,
      isArchived: t.isArchived,
      completedCount: st.completedCount,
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
      totalCompletions,
      totalDistributed,
    },
    tasks: list,
  };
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
      targetTaps: partial.targetTaps !== undefined ? partial.targetTaps : existing.targetTaps,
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

export async function claimDynamicTaskReward(params: {
  userId: string;
  sessionVerified: boolean;
  taskId: string;
  botToken: string;
  now?: Date;
}): Promise<
  | {
      ok: true;
      taskId: string;
      title: string;
      rewardAmount: number;
      balance: number;
      totalEarned: number;
    }
  | { ok: false; status: number; error: string; alreadyClaimed?: boolean }
> {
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
  if (!userPre || userPre.status !== 'active') {
    return { ok: false, status: 403, error: 'Hisobingiz faol emas' };
  }
  if (existingClaimRows.length > 0) {
    return {
      ok: false,
      status: 409,
      error: 'Ushbu vazifa mukofoti allaqachon olingan',
      alreadyClaimed: true,
    };
  }

  // Enforce mandatory real Telegram Bot getChatMember check for Telegram channel/group tasks
  if (
    task.verificationMethod === 'telegram_member' ||
    task.taskType === 'telegram_channel' ||
    task.taskType === 'telegram_group'
  ) {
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

  // Authoritative atomic PostgreSQL payout with row lock & unique claim protection
  return withDbRetry(async () => {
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
      if (!user || user.status !== 'active') {
        return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
      }

      if (freshTask.taskType === 'tap_milestone' || freshTask.verificationMethod === 'tap_milestone') {
        const requiredTaps = freshTask.targetTaps ?? 0;
        if (requiredTaps > 0 && user.totalTaps < requiredTaps) {
          return {
            ok: false as const,
            status: 400,
            error: `Ushbu vazifa uchun kamida ${requiredTaps} marta tanga bosish kerak`,
          };
        }
      }

      const claimInsert = await tx
        .insert(rewardClaims)
        .values({
          id: `clm_${crypto.randomBytes(6).toString('hex')}`,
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

      return {
        ok: true as const,
        taskId: freshTask.id,
        title: freshTask.title,
        rewardAmount: freshTask.rewardAmount,
        balance: updatedRows[0].balance,
        totalEarned: updatedRows[0].totalEarned,
      };
    });
  }, 'claimDynamicTaskReward');
}
