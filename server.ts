import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { desc, eq } from 'drizzle-orm';
import express, { type NextFunction, type Request, type Response } from 'express';
import { closePool, db, isTransientDbError, withDbRetry } from './src/db/index.ts';
import {
  assignReferralAtomically,
  buildReferralLink,
  getOrCreateFirebaseUser,
  getOrCreateVerifiedTelegramUser,
  getUserById,
  getUserReferralSummary,
  isAuthorizedAdminTelegramId,
  PRIMARY_ADMIN_TELEGRAM_ID,
} from './src/db/repository.ts';
import {
  claimServerDailyReward,
  getAuthoritativeGameState,
  processAuthoritativeTaps,
  purchaseServerUpgrade,
  syncUserEnergyOnly,
  useServerFreeEnergyRefill,
  type UpgradeType,
} from './src/db/gameEngine.ts';
import {
  archiveAdminTask,
  claimDynamicTaskReward,
  createAdminTask,
  getAdminTasksOverview,
  listActiveTasksForUser,
  normalizeTaskInput,
  reorderAdminTasks,
  restoreAdminTask,
  toggleAdminTaskActive,
  updateAdminTask,
  type TaskCategory,
  type TaskType,
} from './src/db/tasks.ts';
import { adminAuditLogs, referrals, users } from './src/db/schema.ts';
import {
  issueAdminUserReward,
  listAdminUserRewards,
  retryAdminRewardAnnouncement,
  searchUsersForAdminReward,
} from './src/db/adminRewards.ts';
import {
  archiveSponsorChannel,
  createSponsorChannel,
  getAdminSponsorsOverview,
  listActiveSponsorChannelsForUser,
  normalizeSponsorChannelInput,
  restoreSponsorChannel,
  updateSponsorChannel,
  verifyAndClaimSponsorChannel,
} from './src/db/sponsors.ts';
import { type FirebaseAuthRequest, requireFirebaseAuth } from './src/middleware/auth.ts';
import {
  logAdminAction,
  recalculateReferralStatsAndRewards,
  runFakeUserAudit,
} from './server/fraudAudit.ts';
import {
  type SessionPayload,
  signSessionToken,
  verifySessionToken,
  verifyTelegramInitData,
  verifyTelegramWebhookSecret,
} from './server/telegramAuth.ts';
import {
  CANONICAL_PUBLIC_APP_URL,
  checkBotChannelPostingPermission,
  ensureTelegramWebhookSynced,
  getTelegramWebhookStatus,
  handleTelegramUpdate,
  registerTelegramWebhook,
  resolvePublicBaseUrl,
  REWARD_ANNOUNCEMENT_CHANNEL,
  type TelegramUpdate,
} from './server/telegramBot.ts';

interface AuthedRequest extends Request {
  session?: SessionPayload;
}

function hashDeviceFingerprint(req: Request): string {
  const ua = String(req.headers['user-agent'] ?? 'unknown').slice(0, 200);
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? 'local')
    .split(',')[0]
    .trim();
  return crypto.createHash('sha256').update(`${ip}|${ua}`).digest('hex').slice(0, 24);
}

function extractBearer(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.slice(7).trim();
}

function requireUser(req: AuthedRequest, res: Response, next: NextFunction) {
  const payload = verifySessionToken(extractBearer(req));
  if (!payload || payload.role !== 'user') {
    res.status(401).json({ error: 'Avtorizatsiya talab qilinadi' });
    return;
  }
  req.session = payload;
  next();
}

/**
 * Strictly verifies server-side admin authorization on EVERY admin API endpoint.
 * ONLY cryptographically verified Telegram user ID 1011130669 is permitted.
 */
function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
  const payload = verifySessionToken(extractBearer(req));
  if (
    !payload ||
    payload.role !== 'admin' ||
    payload.verified !== true ||
    !isAuthorizedAdminTelegramId(payload.telegramId)
  ) {
    res.status(403).json({ error: 'Faqat ruxsat etilgan Telegram administratori kira oladi' });
    return;
  }
  req.session = payload;
  next();
}

export function createApiApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '128kb' }));

  // Return clean 400 JSON for malformed JSON payloads instead of crashing or leaking stack traces
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ ok: false, error: 'Invalid JSON payload' });
      return;
    }
    next(err);
  });

  // --- HEALTH CHECK (Non-sensitive backend, PostgreSQL & webhook readiness verification) ---
  app.get('/api/health', async (_req: Request, res: Response) => {
    const telegramBotConfigured = (process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '').length > 0;
    try {
      const rows = await withDbRetry(
        () => db.select({ id: users.id }).from(users),
        'health_check',
        2,
      );
      res.json({
        ok: true,
        database: 'postgresql',
        usersCount: rows.length,
        telegramBotConfigured,
        webhookReady: telegramBotConfigured,
      });
    } catch (error) {
      console.error('Health check database failure:', error instanceof Error ? error.message : 'unknown');
      res.status(503).json({
        ok: false,
        database: 'error',
        telegramBotConfigured,
        webhookReady: false,
      });
    }
  });

  // Bounded in-memory deduplication for already-processed Telegram update_ids (only recorded AFTER safe storage)
  const processedWebhookUpdates = new Map<number, number>();
  const WEBHOOK_DEDUPE_TTL_MS = 15 * 60 * 1000;
  const WEBHOOK_DEDUPE_MAX = 1000;

  const isRecentlyProcessedUpdate = (updateId: number): boolean => {
    const recordedAt = processedWebhookUpdates.get(updateId);
    if (!recordedAt) return false;
    if (Date.now() - recordedAt > WEBHOOK_DEDUPE_TTL_MS) {
      processedWebhookUpdates.delete(updateId);
      return false;
    }
    return true;
  };

  const markUpdateProcessed = (updateId: number) => {
    const now = Date.now();
    processedWebhookUpdates.set(updateId, now);
    if (processedWebhookUpdates.size > WEBHOOK_DEDUPE_MAX) {
      const oldestKey = processedWebhookUpdates.keys().next().value;
      if (oldestKey !== undefined) {
        processedWebhookUpdates.delete(oldestKey);
      }
    }
  };

  // --- TELEGRAM BOT WEBHOOK (Built-in shared backend using Cloud SQL PostgreSQL) ---
  app.post('/api/telegram/webhook', async (req: Request, res: Response) => {
    const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
    if (!botToken) {
      res.status(503).json({ ok: false, error: 'Bot token not configured' });
      return;
    }

    const secretHeader = req.header('x-telegram-bot-api-secret-token');
    if (!verifyTelegramWebhookSecret(secretHeader, botToken)) {
      res.status(403).json({ ok: false, error: 'Forbidden' });
      return;
    }

    const update = req.body as TelegramUpdate;
    if (!update || typeof update !== 'object' || typeof update.update_id !== 'number') {
      res.status(400).json({ ok: false, error: 'Invalid update payload' });
      return;
    }

    if (isRecentlyProcessedUpdate(update.update_id)) {
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }

    const baseUrl = resolvePublicBaseUrl(req);
    try {
      await handleTelegramUpdate(update, { botToken, baseUrl });
      markUpdateProcessed(update.update_id);
      res.status(200).json({ ok: true });
    } catch (error) {
      const isTransient = isTransientDbError(error);
      console.error(
        `Telegram webhook processing failed (update_id=${update.update_id}, transient=${isTransient}):`,
        error instanceof Error ? error.message : 'unknown error',
      );
      // Never return HTTP 200 if the update was not safely processed and stored
      res.status(isTransient ? 503 : 500).json({
        ok: false,
        error: isTransient ? 'Temporary database error, please retry' : 'Webhook processing failed',
      });
    }
  });

  // --- AUTH: Server-side Telegram WebApp initData verification ---
  app.post('/api/auth/telegram', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { initData?: unknown };
      const initData = typeof body.initData === 'string' ? body.initData.trim() : '';
      const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';

      // Case 1: Real Telegram WebApp initData supplied -> ALWAYS verify cryptographically on server
      if (initData.length > 0) {
        const verified = verifyTelegramInitData(initData, botToken);
        if (!verified.ok) {
          res.status(401).json({ error: verified.error });
          return;
        }

        const tg = verified.data;
        const fp = hashDeviceFingerprint(req);

        const { user: initialUser, isNew } = await getOrCreateVerifiedTelegramUser({
          telegramId: tg.telegramId,
          username: tg.username,
          firstName: tg.firstName,
          isPremium: tg.isPremium,
          deviceFingerprint: fp,
        });

        let user = initialUser;

        if (user.status === 'suspended' || user.status === 'removed') {
          res.status(403).json({ error: 'Ushbu hisob administrator tomonidan cheklangan' });
          return;
        }

        let referralAssigned: { referrerName: string; rewardAmount: number } | null = null;
        if (tg.startParam && (isNew || !user.referredByUserId)) {
          const assign = await assignReferralAtomically(user.id, tg.startParam);
          if (assign.ok) {
            referralAssigned = {
              referrerName: assign.referrerName,
              rewardAmount: assign.rewardAmount,
            };
            const refreshed = await getUserById(user.id);
            if (refreshed) user = refreshed;
          }
        }

        const syncedEnergy = await syncUserEnergyOnly(user.id);
        if (syncedEnergy?.user) {
          user = syncedEnergy.user;
        }

        const isAdmin = isAuthorizedAdminTelegramId(user.telegramId);
        const token = signSessionToken({
          sub: user.id,
          role: 'user',
          telegramId: user.telegramId ?? undefined,
          verified: true,
        });

        res.json({
          token,
          mode: 'telegram_verified',
          botTokenConfigured: botToken.length > 0,
          isNewUser: isNew,
          referralAssigned,
          user: {
            id: user.id,
            telegramId: user.telegramId,
            username: user.username,
            firstName: user.firstName,
            isPremium: user.isPremium,
            isTelegramVerified: user.isTelegramVerified,
            isAdmin,
            referralCode: user.referralCode,
            referralLink: buildReferralLink(user.referralCode),
            balance: user.balance,
            totalEarned: user.totalEarned,
            totalTaps: user.totalTaps,
            referralEarnings: user.referralEarnings,
            energy: user.energy,
            maxEnergy: user.maxEnergy,
            rechargeRate: user.rechargeRate,
            tapPower: user.tapPower,
            energyUpdatedAt: user.energyUpdatedAt.toISOString(),
            serverTime: new Date().toISOString(),
            status: user.status,
          },
        });
        return;
      }

      // Case 2: No initData supplied
      if (botToken.length > 0 && process.env.NODE_ENV === 'production') {
        res.status(401).json({
          error: 'Ilovani faqat Telegram Mini App (@tapcoin_app_bot) orqali oching',
        });
        return;
      }

      // Non-production browser preview fallback: read-only demo player usr_primary (NEVER admin)
      let previewUser = await getUserById('usr_primary');
      if (!previewUser || previewUser.status === 'removed') {
        res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
        return;
      }

      const syncedPreview = await syncUserEnergyOnly(previewUser.id);
      if (syncedPreview?.user) {
        previewUser = syncedPreview.user;
      }

      const token = signSessionToken({
        sub: previewUser.id,
        role: 'user',
        telegramId: previewUser.telegramId ?? undefined,
        verified: false,
      });

      res.json({
        token,
        mode: 'preview_session',
        botTokenConfigured: botToken.length > 0,
        isNewUser: false,
        user: {
          id: previewUser.id,
          telegramId: previewUser.telegramId,
          username: previewUser.username,
          firstName: previewUser.firstName,
          isPremium: previewUser.isPremium,
          isTelegramVerified: previewUser.isTelegramVerified,
          isAdmin: false,
          referralCode: previewUser.referralCode,
          referralLink: buildReferralLink(previewUser.referralCode),
          balance: previewUser.balance,
          totalEarned: previewUser.totalEarned,
          totalTaps: previewUser.totalTaps,
          referralEarnings: previewUser.referralEarnings,
          energy: previewUser.energy,
          maxEnergy: previewUser.maxEnergy,
          rechargeRate: previewUser.rechargeRate,
          tapPower: previewUser.tapPower,
          energyUpdatedAt: previewUser.energyUpdatedAt.toISOString(),
          serverTime: new Date().toISOString(),
          status: previewUser.status,
        },
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Avtorizatsiya xatosi';
      res.status(500).json({ error: msg });
    }
  });

  // --- AUTH: Firebase Google Sign-In verification (linked to Cloud SQL PostgreSQL) ---
  app.post(
    '/api/auth/google',
    requireFirebaseAuth,
    async (req: FirebaseAuthRequest, res: Response) => {
      try {
        const fbUser = req.firebaseUser!;
        let user = await getOrCreateFirebaseUser({
          uid: fbUser.uid,
          email: fbUser.email ?? null,
          displayName: fbUser.name ?? null,
        });

        const synced = await syncUserEnergyOnly(user.id);
        if (synced?.user) {
          user = synced.user;
        }

        const token = signSessionToken({
          sub: user.id,
          role: 'user',
          verified: false,
        });

        res.json({
          token,
          mode: 'google_linked',
          user: {
            id: user.id,
            telegramId: user.telegramId,
            username: user.username,
            firstName: user.firstName,
            isPremium: user.isPremium,
            isTelegramVerified: user.isTelegramVerified,
            isAdmin: false,
            referralCode: user.referralCode,
            referralLink: buildReferralLink(user.referralCode),
            balance: user.balance,
            totalEarned: user.totalEarned,
            totalTaps: user.totalTaps,
            referralEarnings: user.referralEarnings,
            energy: user.energy,
            maxEnergy: user.maxEnergy,
            rechargeRate: user.rechargeRate,
            energyUpdatedAt: user.energyUpdatedAt.toISOString(),
            status: user.status,
          },
        });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Google avtorizatsiyasi xatosi';
        res.status(500).json({ error: msg });
      }
    },
  );

  // --- GAME STATE & SERVER-AUTHORITATIVE ENERGY / BALANCE ENDPOINTS ---
  // Offline energy regeneration is computed strictly from server timestamps in PostgreSQL
  // and NEVER alters coin balances, total_earned, referrals, or reward records.
  app.get('/api/game/state', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const state = await getAuthoritativeGameState(req.session!.sub);
      if (!state) {
        res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
        return;
      }
      res.json(state);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "O'yin holatini yuklashda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/game/tap', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as { count?: unknown; batchId?: unknown };
      const count = body.count === undefined ? 1 : Number(body.count);
      const batchId = typeof body.batchId === 'string' ? body.batchId : undefined;
      const result = await processAuthoritativeTaps(req.session!.sub, count, batchId);
      if (!result.ok) {
        res.status(result.status).json(result);
        return;
      }
      res.json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Bosishni saqlashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/game/refill', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const result = await useServerFreeEnergyRefill(req.session!.sub);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Energiyani to'ldirishda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/game/upgrade', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as { upgradeType?: unknown };
      const upgradeType = String(body.upgradeType ?? '') as UpgradeType;
      if (
        upgradeType !== 'tap_power' &&
        upgradeType !== 'energy_limit' &&
        upgradeType !== 'recharge_speed'
      ) {
        res.status(400).json({ error: "Noto'g'ri kuchaytirgich turi" });
        return;
      }
      const result = await purchaseServerUpgrade(req.session!.sub, upgradeType);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Kuchaytirishda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/game/daily/claim', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const result = await claimServerDailyReward(req.session!.sub);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Kunlik mukofotni olishda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/game/tasks', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const taskList = await listActiveTasksForUser(req.session!.sub);
      res.json({ tasks: taskList });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Vazifalarni yuklashda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/game/tasks/:taskId/claim', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const taskId = String(req.params.taskId ?? '').trim();
      if (!taskId) {
        res.status(400).json({ error: 'Vazifa identifikatori topilmadi' });
        return;
      }
      const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
      const result = await claimDynamicTaskReward({
        userId: req.session!.sub,
        sessionVerified: req.session!.verified === true,
        taskId,
        botToken,
      });
      if (!result.ok) {
        res.status(result.status).json({
          error: result.error,
          alreadyClaimed: result.alreadyClaimed ?? false,
        });
        return;
      }
      res.json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Vazifa mukofotini olishda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  // --- REFERRALS: Authenticated user referral details & verified code attribution ---
  app.get('/api/referrals/me', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const summary = await getUserReferralSummary(req.session!.sub);
      if (!summary) {
        res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
        return;
      }

      const isAdmin =
        req.session!.verified === true && isAuthorizedAdminTelegramId(summary.user.telegramId);

      res.json({
        referralCode: summary.referralCode,
        referralLink: summary.referralLink,
        isTelegramVerified: summary.isTelegramVerified,
        isAdmin,
        referralEarnings: summary.referralEarnings,
        validReferralCount: summary.validReferralCount,
        totalReferralCount: summary.totalReferralCount,
        referredBy: summary.referredBy,
        referrals: summary.referrals,
      });
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Referal ma'lumotlarini olishda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/referrals/apply', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as { referralCode?: unknown };
      const code = typeof body.referralCode === 'string' ? body.referralCode.trim() : '';
      if (!code) {
        res.status(400).json({ error: 'Referal kodini kiriting' });
        return;
      }

      const result = await assignReferralAtomically(req.session!.sub, code);
      if (!result.ok) {
        res.status(400).json({ error: result.error });
        return;
      }

      res.json({
        ok: true,
        referrerName: result.referrerName,
        rewardAmount: result.rewardAmount,
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Referal kodini tasdiqlashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  // --- SPONSOR CHANNELS: Active campaigns & real Telegram getChatMember verification ---
  app.get('/api/sponsors', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const channels = await listActiveSponsorChannelsForUser(req.session!.sub);
      const user = await getUserById(req.session!.sub);
      res.json({
        channels,
        balance: user?.balance ?? 0,
        totalEarned: user?.totalEarned ?? 0,
      });
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Homiy kanallarni yuklashda xatolik yuz berdi";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/sponsors/:id/verify', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      const channelId = String(req.params.id ?? '').trim();
      if (!channelId) {
        res.status(400).json({ error: 'Kanal identifikatori topilmadi' });
        return;
      }

      const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
      const result = await verifyAndClaimSponsorChannel({
        userId: req.session!.sub,
        sessionVerified: req.session!.verified === true,
        channelId,
        botToken,
      });

      if (!result.ok) {
        res.status(result.status).json({
          error: result.error,
          alreadyClaimed: result.alreadyClaimed ?? false,
        });
        return;
      }

      res.json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Obunani tekshirishda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  // --- ADMIN AUTH: STRICTLY Telegram User ID 1011130669 ONLY ---
  const adminAuthAttempts = new Map<string, { count: number; resetAt: number }>();
  const checkAdminRateLimit = (req: Request, res: Response): boolean => {
    const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? 'local')
      .split(',')[0]
      .trim();
    const now = Date.now();
    const record = adminAuthAttempts.get(ip);
    if (!record || record.resetAt <= now) {
      adminAuthAttempts.set(ip, { count: 1, resetAt: now + 15 * 60_000 });
      return true;
    }
    if (record.count >= 15) {
      res.status(429).json({
        error: "Juda ko'p urinish. 15 daqiqadan so'ng qayta urinib ko'ring",
      });
      return false;
    }
    record.count += 1;
    return true;
  };

  app.get('/api/admin/status', (_req: Request, res: Response) => {
    const telegramBotConfigured = (process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '').length > 0;
    res.json({
      telegramAdminOnly: true,
      telegramBotConfigured,
    });
  });

  // Passcode-based non-Telegram admin bypasses are disabled: ONLY Telegram ID 1011130669 is admin
  app.post('/api/admin/bootstrap', (_req: Request, res: Response) => {
    res.status(403).json({
      error: 'Admin paneli faqat tasdiqlangan Telegram administratori uchun ochiq',
    });
  });

  app.post('/api/admin/login', (_req: Request, res: Response) => {
    res.status(403).json({
      error: 'Admin paneli faqat tasdiqlangan Telegram administratori uchun ochiq',
    });
  });

  // Secure Telegram Admin authentication strictly restricted to verified Telegram ID 1011130669
  app.post('/api/admin/telegram-login', async (req: Request, res: Response) => {
    if (!checkAdminRateLimit(req, res)) return;
    try {
      const body = (req.body ?? {}) as { initData?: unknown };
      const initData = typeof body.initData === 'string' ? body.initData.trim() : '';
      const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';

      let verifiedTelegramId: string | null = null;

      if (initData.length > 0) {
        const verified = verifyTelegramInitData(initData, botToken);
        if (!verified.ok) {
          res.status(401).json({ error: verified.error });
          return;
        }
        verifiedTelegramId = verified.data.telegramId;
      } else {
        const bearerPayload = verifySessionToken(extractBearer(req));
        if (
          bearerPayload &&
          bearerPayload.role === 'user' &&
          bearerPayload.verified === true &&
          bearerPayload.telegramId
        ) {
          verifiedTelegramId = bearerPayload.telegramId;
        }
      }

      if (!verifiedTelegramId || !isAuthorizedAdminTelegramId(verifiedTelegramId)) {
        res.status(403).json({
          error: 'Faqat ruxsat etilgan Telegram administratori kira oladi',
        });
        return;
      }

      const actor = `tg_admin:${verifiedTelegramId}`;
      const token = signSessionToken({
        sub: actor,
        role: 'admin',
        telegramId: verifiedTelegramId,
        verified: true,
      });

      await logAdminAction(actor, 'ADMIN_TELEGRAM_LOGIN', null, {
        telegramId: verifiedTelegramId,
      });

      res.json({ token, actor, telegramId: verifiedTelegramId });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Telegram admin kirishida xatolik';
      res.status(500).json({ error: msg });
    }
  });

  // --- ADMIN: Telegram Bot Webhook Status & Registration ---
  app.get(
    '/api/admin/telegram/status',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
        const baseUrl = resolvePublicBaseUrl(req);
        const status = await getTelegramWebhookStatus(botToken, baseUrl);
        res.json(status);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Bot holatini tekshirishda xatolik';
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post(
    '/api/admin/telegram/setup-webhook',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
        if (!botToken) {
          res.status(400).json({
            error: "TELEGRAM_BOT_TOKEN Settings → Secrets bo'limida sozlanmagan",
          });
          return;
        }
        const baseUrl = resolvePublicBaseUrl(req);
        const result = await registerTelegramWebhook(botToken, baseUrl);
        if (!result.ok) {
          res.status(400).json({ error: result.error });
          return;
        }

        await logAdminAction(req.session!.sub, 'TELEGRAM_WEBHOOK_SET', null, {
          webhookUrl: result.webhookUrl,
        });

        const status = await getTelegramWebhookStatus(botToken, baseUrl);
        res.json({ ok: true, webhookUrl: result.webhookUrl, status });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Webhookni ulashda xatolik';
        res.status(500).json({ error: msg });
      }
    },
  );

  // --- ADMIN: Fake-User Audit, Review, Suspension, Confirmed Removal & Audit Logs ---
  app.get('/api/admin/overview', requireAdmin, async (_req: AuthedRequest, res: Response) => {
    try {
      const allUsers = await db.select().from(users);
      const allReferrals = await db.select().from(referrals);
      const logs = await db
        .select()
        .from(adminAuditLogs)
        .orderBy(desc(adminAuditLogs.createdAt))
        .limit(60);

      const userNameById = new Map(allUsers.map((u) => [u.id, u.firstName]));
      const refStats = new Map<string, { total: number; credited: number; revoked: number }>();
      for (const r of allReferrals) {
        const cur = refStats.get(r.referrerUserId) ?? { total: 0, credited: 0, revoked: 0 };
        cur.total += 1;
        if (r.rewardStatus === 'credited') cur.credited += 1;
        if (r.rewardStatus === 'revoked') cur.revoked += 1;
        refStats.set(r.referrerUserId, cur);
      }

      const statusRank: Record<string, number> = {
        flagged: 0,
        suspended: 1,
        active: 2,
        removed: 3,
      };

      const sortedUsers = [...allUsers].sort((a, b) => {
        const rankDiff = (statusRank[a.status] ?? 4) - (statusRank[b.status] ?? 4);
        if (rankDiff !== 0) return rankDiff;
        if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
        return b.createdAt.getTime() - a.createdAt.getTime();
      });

      const counts = {
        total: sortedUsers.length,
        active: sortedUsers.filter((u) => u.status === 'active').length,
        flagged: sortedUsers.filter((u) => u.status === 'flagged').length,
        suspended: sortedUsers.filter((u) => u.status === 'suspended').length,
        removed: sortedUsers.filter((u) => u.status === 'removed').length,
        verifiedTelegram: sortedUsers.filter(
          (u) => u.isTelegramVerified && u.status !== 'removed',
        ).length,
      };

      res.json({
        counts,
        users: sortedUsers.map((u) => {
          let parsedReasons: Array<{
            code: string;
            labelUz: string;
            severity: string;
            points: number;
          }> = [];
          try {
            parsedReasons = JSON.parse(u.flagReasons || '[]');
          } catch {
            parsedReasons = [];
          }
          const stats = refStats.get(u.id) ?? { total: 0, credited: 0, revoked: 0 };
          return {
            id: u.id,
            telegramId: u.telegramId,
            username: u.username,
            firstName: u.firstName,
            isPremium: u.isPremium,
            isTelegramVerified: u.isTelegramVerified,
            referralCode: u.referralCode,
            referrerName: u.referredByUserId
              ? (userNameById.get(u.referredByUserId) ?? null)
              : null,
            balance: u.balance,
            referralEarnings: u.referralEarnings,
            totalTaps: u.totalTaps,
            status: u.status,
            riskScore: u.riskScore,
            flagReasons: parsedReasons,
            totalReferrals: stats.total,
            creditedReferrals: stats.credited,
            revokedReferrals: stats.revoked,
            createdAt: u.createdAt.toISOString(),
            lastActiveAt: u.lastActiveAt.toISOString(),
          };
        }),
        auditLogs: logs.map((l) => {
          let details: Record<string, unknown> = {};
          try {
            details = JSON.parse(l.details || '{}');
          } catch {
            details = {};
          }
          return {
            id: l.id,
            adminActor: l.adminActor,
            action: l.action,
            targetUserId: l.targetUserId,
            details,
            createdAt: l.createdAt.toISOString(),
          };
        }),
      });
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Admin ma'lumotlarini yuklashda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/admin/audit', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const summary = await runFakeUserAudit(req.session!.sub);
      res.json({ ok: true, summary });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Audit xatosi';
      res.status(500).json({ error: msg });
    }
  });

  app.post(
    '/api/admin/users/:id/dismiss',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const userId = String(req.params.id ?? '');
        const user = await getUserById(userId);
        if (!user || user.status === 'removed') {
          res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
          return;
        }

        await db
          .update(users)
          .set({ status: 'active', flagReasons: '[]', riskScore: 0 })
          .where(eq(users.id, user.id));

        await logAdminAction(req.session!.sub, 'USER_DISMISSED', user.id, {
          firstName: user.firstName,
          previousStatus: user.status,
          preservedBalance: user.balance,
        });

        res.json({ ok: true });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Amalda xatolik';
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post(
    '/api/admin/users/:id/suspend',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const body = (req.body ?? {}) as { confirmed?: boolean; note?: string };
        if (body.confirmed !== true) {
          res.status(400).json({ error: 'Ushbu amal uchun tasdiqlash talab qilinadi' });
          return;
        }

        const userId = String(req.params.id ?? '');
        const user = await getUserById(userId);
        if (!user || user.status === 'removed') {
          res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
          return;
        }
        if (user.id === 'usr_primary' || isAuthorizedAdminTelegramId(user.telegramId)) {
          res.status(400).json({ error: "Asosiy yoki admin hisobini to'xtatish taqiqlangan" });
          return;
        }

        await db.update(users).set({ status: 'suspended' }).where(eq(users.id, user.id));
        const recalc = await recalculateReferralStatsAndRewards(req.session!.sub);

        await logAdminAction(req.session!.sub, 'USER_SUSPENDED', user.id, {
          firstName: user.firstName,
          previousStatus: user.status,
          note: typeof body.note === 'string' ? body.note.slice(0, 200) : '',
          recalc,
        });

        res.json({ ok: true, recalc });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : "Hisobni to'xtatishda xatolik";
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post(
    '/api/admin/users/:id/restore',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const userId = String(req.params.id ?? '');
        const user = await getUserById(userId);
        if (!user || user.status !== 'suspended') {
          res.status(404).json({ error: "To'xtatilgan foydalanuvchi topilmadi" });
          return;
        }

        await db.update(users).set({ status: 'active' }).where(eq(users.id, user.id));
        await logAdminAction(req.session!.sub, 'USER_RESTORED', user.id, {
          firstName: user.firstName,
          preservedBalance: user.balance,
        });

        res.json({ ok: true });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Hisobni tiklashda xatolik';
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post(
    '/api/admin/users/:id/remove',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const body = (req.body ?? {}) as { confirmed?: boolean; note?: string };
        if (body.confirmed !== true) {
          res.status(400).json({ error: "Soxta hisobni o'chirish uchun aniq tasdiq talab qilinadi" });
          return;
        }

        const userId = String(req.params.id ?? '');
        const user = await getUserById(userId);
        if (!user || user.status === 'removed') {
          res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
          return;
        }

        if (
          isAuthorizedAdminTelegramId(user.telegramId) ||
          (user.status === 'active' && user.riskScore === 0 && user.isTelegramVerified)
        ) {
          res.status(400).json({
            error: "Halol va tasdiqlangan foydalanuvchini o'chirish mumkin emas",
          });
          return;
        }

        await db.update(users).set({ status: 'removed' }).where(eq(users.id, user.id));
        const recalc = await recalculateReferralStatsAndRewards(req.session!.sub);

        await logAdminAction(req.session!.sub, 'USER_REMOVED', user.id, {
          firstName: user.firstName,
          telegramId: user.telegramId,
          riskScore: user.riskScore,
          note: typeof body.note === 'string' ? body.note.slice(0, 200) : '',
          recalc,
        });

        res.json({ ok: true, recalc });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : "Soxta hisobni o'chirishda xatolik";
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post('/api/admin/recalculate', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as { confirmed?: boolean };
      if (body.confirmed !== true) {
        res.status(400).json({ error: 'Qayta hisoblash uchun tasdiqlash talab qilinadi' });
        return;
      }

      const recalc = await recalculateReferralStatsAndRewards(req.session!.sub);
      res.json({ ok: true, recalc });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Qayta hisoblashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  // --- ADMIN: Sponsor Channels Management (STRICTLY Telegram User ID 1011130669 ONLY) ---
  app.get('/api/admin/sponsors', requireAdmin, async (_req: AuthedRequest, res: Response) => {
    try {
      const data = await getAdminSponsorsOverview();
      res.json(data);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Homiy kanallarni yuklashda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/admin/sponsors', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const normalized = normalizeSponsorChannelInput((req.body ?? {}) as Record<string, unknown>);
      if (!normalized.ok) {
        res.status(400).json({ error: normalized.error });
        return;
      }

      const channel = await createSponsorChannel(
        normalized.data,
        req.session!.telegramId!,
        req.session!.sub,
      );
      res.status(201).json({ ok: true, channel });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Homiy kanalni qo'shishda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.patch('/api/admin/sponsors/:id', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const channelId = String(req.params.id ?? '').trim();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await updateSponsorChannel(
        channelId,
        {
          title: typeof body.title === 'string' ? body.title : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          telegramUsername:
            typeof body.telegramUsername === 'string' ? body.telegramUsername : undefined,
          inviteUrl: typeof body.inviteUrl === 'string' ? body.inviteUrl : undefined,
          rewardAmount: body.rewardAmount !== undefined ? Number(body.rewardAmount) : undefined,
          isActive: body.isActive !== undefined ? Boolean(body.isActive) : undefined,
        },
        req.session!.sub,
      );

      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      res.json({ ok: true, channel: result.channel });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Homiy kanalni yangilashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.delete('/api/admin/sponsors/:id', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const channelId = String(req.params.id ?? '').trim();
      const result = await archiveSponsorChannel(channelId, req.session!.sub);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json({ ok: true, archived: true, channel: result.channel });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Homiy kanalni arxivlashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.post(
    '/api/admin/sponsors/:id/restore',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const channelId = String(req.params.id ?? '').trim();
        const result = await restoreSponsorChannel(channelId, req.session!.sub);
        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        res.json({ ok: true, channel: result.channel });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Homiy kanalni tiklashda xatolik';
        res.status(500).json({ error: msg });
      }
    },
  );

  // --- ADMIN USER REWARDING ("Foydalanuvchini mukofotlash" — Admin 1011130669 ONLY) ---

  app.get('/api/admin/users/search', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const usersList = await searchUsersForAdminReward(q);
      res.json({ users: usersList });
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : 'Foydalanuvchilarni qidirishda xatolik yuz berdi';
      res.status(500).json({ error: msg });
    }
  });

  app.get(
    '/api/admin/rewards/channel-status',
    requireAdmin,
    async (_req: AuthedRequest, res: Response) => {
      try {
        const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
        const status = await checkBotChannelPostingPermission(botToken, REWARD_ANNOUNCEMENT_CHANNEL);
        res.json(status);
      } catch {
        res.status(500).json({ error: 'Kanal ruxsatini tekshirishda xatolik yuz berdi' });
      }
    },
  );

  app.get('/api/admin/rewards', requireAdmin, async (_req: AuthedRequest, res: Response) => {
    try {
      const overview = await listAdminUserRewards(80);
      res.json(overview);
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Mukofotlar tarixini yuklashda xatolik yuz berdi";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/admin/rewards', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        recipientUserId?: unknown;
        amount?: unknown;
        reason?: unknown;
        transactionRef?: unknown;
      };
      const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
      const result = await issueAdminUserReward({
        adminTelegramId: req.session!.telegramId || PRIMARY_ADMIN_TELEGRAM_ID,
        adminActor: req.session!.sub,
        recipientUserId: typeof body.recipientUserId === 'string' ? body.recipientUserId : '',
        amount: body.amount,
        reason: body.reason,
        transactionRef: body.transactionRef,
        botToken,
      });

      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Mukofot berishda xatolik yuz berdi';
      res.status(500).json({ error: msg });
    }
  });

  app.post(
    '/api/admin/rewards/:id/retry-announcement',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const rewardId = String(req.params.id ?? '').trim();
        const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
        const result = await retryAdminRewardAnnouncement({
          rewardId,
          adminActor: req.session!.sub,
          botToken,
        });

        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }

        res.json({ ok: true, reward: result.reward });
      } catch (error: unknown) {
        const msg =
          error instanceof Error ? error.message : "E'lonni qayta yuborishda xatolik yuz berdi";
        res.status(500).json({ error: msg });
      }
    },
  );

  // --- ADMIN TASK MANAGEMENT ("Vazifalar" — Admin 1011130669 ONLY) ---

  app.get('/api/admin/tasks', requireAdmin, async (_req: AuthedRequest, res: Response) => {
    try {
      const overview = await getAdminTasksOverview();
      res.json(overview);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Vazifalarni yuklashda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/admin/tasks', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const normalized = normalizeTaskInput({
        title: typeof body.title === 'string' ? body.title : '',
        description: typeof body.description === 'string' ? body.description : '',
        taskType: String(body.taskType ?? '') as TaskType,
        category: String(body.category ?? 'ijtimoiy') as TaskCategory,
        rewardAmount: Number(body.rewardAmount),
        targetUrl: typeof body.targetUrl === 'string' ? body.targetUrl : null,
        telegramTarget: typeof body.telegramTarget === 'string' ? body.telegramTarget : null,
        targetTaps:
          body.targetTaps !== undefined && body.targetTaps !== null && body.targetTaps !== ''
            ? Number(body.targetTaps)
            : null,
        displayOrder:
          body.displayOrder !== undefined && body.displayOrder !== ''
            ? Number(body.displayOrder)
            : 0,
        isActive: body.isActive === undefined ? true : Boolean(body.isActive),
      });
      if (!normalized.ok) {
        res.status(400).json({ error: normalized.error });
        return;
      }

      const task = await createAdminTask(
        normalized.data,
        req.session!.telegramId || PRIMARY_ADMIN_TELEGRAM_ID,
        req.session!.sub,
      );
      res.status(201).json({ ok: true, task });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Vazifa qo'shishda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/admin/tasks/reorder', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as { orderedIds?: unknown };
      const orderedIds = Array.isArray(body.orderedIds)
        ? body.orderedIds.map((v) => String(v))
        : [];
      const result = await reorderAdminTasks(orderedIds, req.session!.sub);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json({ ok: true });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Tartibni saqlashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.patch('/api/admin/tasks/:id', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const taskId = String(req.params.id ?? '').trim();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await updateAdminTask(
        taskId,
        {
          title: typeof body.title === 'string' ? body.title : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          taskType: typeof body.taskType === 'string' ? (body.taskType as TaskType) : undefined,
          category:
            typeof body.category === 'string' ? (body.category as TaskCategory) : undefined,
          rewardAmount: body.rewardAmount !== undefined ? Number(body.rewardAmount) : undefined,
          targetUrl:
            body.targetUrl === null
              ? null
              : typeof body.targetUrl === 'string'
                ? body.targetUrl
                : undefined,
          telegramTarget:
            body.telegramTarget === null
              ? null
              : typeof body.telegramTarget === 'string'
                ? body.telegramTarget
                : undefined,
          targetTaps:
            body.targetTaps === null || body.targetTaps === ''
              ? null
              : body.targetTaps !== undefined
                ? Number(body.targetTaps)
                : undefined,
          displayOrder:
            body.displayOrder !== undefined && body.displayOrder !== ''
              ? Number(body.displayOrder)
              : undefined,
          isActive: body.isActive !== undefined ? Boolean(body.isActive) : undefined,
        },
        req.session!.sub,
      );
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json({ ok: true, task: result.task });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Vazifani yangilashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.post(
    '/api/admin/tasks/:id/toggle',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const taskId = String(req.params.id ?? '').trim();
        const body = (req.body ?? {}) as { isActive?: unknown };
        if (typeof body.isActive !== 'boolean') {
          res.status(400).json({ error: 'isActive qiymati boolean bo\'lishi kerak' });
          return;
        }
        const result = await toggleAdminTaskActive(taskId, body.isActive, req.session!.sub);
        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        res.json({ ok: true, task: result.task });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Vazifa holatini o\'zgartirishda xatolik';
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post(
    '/api/admin/tasks/:id/archive',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const taskId = String(req.params.id ?? '').trim();
        const result = await archiveAdminTask(taskId, req.session!.sub);
        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        res.json({ ok: true, archived: true, task: result.task });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Vazifani arxivlashda xatolik';
        res.status(500).json({ error: msg });
      }
    },
  );

  app.delete('/api/admin/tasks/:id', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const taskId = String(req.params.id ?? '').trim();
      const result = await archiveAdminTask(taskId, req.session!.sub);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json({ ok: true, archived: true, task: result.task });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Vazifani arxivlashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.post(
    '/api/admin/tasks/:id/restore',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const taskId = String(req.params.id ?? '').trim();
        const result = await restoreAdminTask(taskId, req.session!.sub);
        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        res.json({ ok: true, task: result.task });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Vazifani tiklashda xatolik';
        res.status(500).json({ error: msg });
      }
    },
  );

  // Never let unknown /api/* routes fall through to SPA index.html
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API manzili topilmadi' });
  });

  return app;
}

async function startServer() {
  const app = createApiApp();
  const httpServer = http.createServer(app);

  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndex = path.resolve(distDir, 'index.html');
  const isProduction =
    process.env.NODE_ENV === 'production' ||
    (process.env.NODE_ENV !== 'development' && fs.existsSync(distIndex));

  // --- VITE / STATIC FRONTEND SERVING ---
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const hmrEnabled = process.env.DISABLE_HMR !== 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: hmrEnabled ? { server: httpServer } : false,
        watch: hmrEnabled ? {} : null,
      },
      appType: 'spa',
    });

    if (!hmrEnabled) {
      app.get('/@vite/client', (_req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url) {
  return url;
}
export class ErrorOverlay extends HTMLElement {}
`);
      });
    }

    app.use(vite.middlewares);
  } else {
    app.use(
      express.static(distDir, {
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      }),
    );

    // Express 4 & 5 compatible SPA fallback serving GET/HEAD / and all client routes with 200 OK
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      if (fs.existsSync(distIndex)) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.sendFile(distIndex);
      } else {
        res.status(404).send('Build output not found');
      }
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `TapUz server listening on http://0.0.0.0:${PORT} (mode: ${isProduction ? 'production' : 'development'}, Admin Telegram ID: ${PRIMARY_ADMIN_TELEGRAM_ID})`,
    );

    // Non-blocking webhook verification on production startup (only registers if URL differs)
    if (isProduction) {
      const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
      if (botToken) {
        ensureTelegramWebhookSynced(botToken, CANONICAL_PUBLIC_APP_URL)
          .then((res) => {
            if (res.ok) {
              console.log(
                res.changed
                  ? `Telegram bot webhook synced: ${res.webhookUrl}`
                  : `Telegram bot webhook verified active: ${res.webhookUrl}`,
              );
            } else {
              console.warn(`Telegram webhook verification notice: ${res.error}`);
            }
          })
          .catch(() => {
            console.warn('Telegram webhook startup check skipped due to network error');
          });
      }
    }
  });

  const shutdown = () => {
    httpServer.close(() => {
      closePool().finally(() => process.exit(0));
    });
    setTimeout(() => {
      closePool().finally(() => process.exit(0));
    }, 8000).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  process.on('unhandledRejection', (reason) => {
    console.error(
      'Unhandled promise rejection:',
      reason instanceof Error ? reason.message : 'unknown error',
    );
  });
}

if (process.env.TAPUZ_SKIP_LISTEN !== 'true') {
  startServer().catch((err) => {
    console.error('Failed to start TapUz server:', err);
    process.exit(1);
  });
}
