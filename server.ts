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
  getOrCreateVerifiedTelegramUser,
  getUserById,
  getUserReferralSummary,
  isAuthorizedAdminTelegramId,
  PRIMARY_ADMIN_TELEGRAM_ID,
} from './src/db/repository.ts';
import {
  buildAuthoritativeGameStateFromUser,
  claimServerDailyReward,
  getAuthoritativeGameState,
  processAuthoritativeTaps,
  purchaseServerUpgrade,
  useServerFreeEnergyRefill,
  type UpgradeType,
} from './src/db/gameEngine.ts';
import {
  getRealLeaderboard,
  getServerPlayerLevel,
  type LeaderboardMode,
} from './src/db/leaderboard.ts';
import { getUserReferralStatistics } from './src/db/referralStats.ts';
import {
  getUserCoinTransactionHistory,
  normalizeCoinHistoryFilter,
} from './src/db/coinHistory.ts';
import { getAdminStatistics } from './src/db/adminStats.ts';
import {
  checkAndNotifyLeaderboardRankChanges,
  createAndRunAdminBroadcast,
  dispatchDailyRewardEligibilityNotifications,
  getAdminNotificationCampaign,
  getAdminNotificationsOverview,
  notifyAchievementBadgeEarned,
  notifyNewTaskAvailable,
  notifyReferralRewardReceived,
  searchEligibleNotificationRecipients,
} from './src/db/notifications.ts';
import {
  approveTaskSubmission,
  archiveAdminTask,
  claimDynamicTaskReward,
  createAdminTask,
  getAdminTasksOverview,
  listActiveTasksForPreviewDemo,
  listActiveTasksForUser,
  listTaskClaimsForAdmin,
  listTaskSubmissionsForAdmin,
  normalizeTaskInput,
  rejectTaskSubmission,
  reorderAdminTasks,
  restoreAdminTask,
  toggleAdminTaskActive,
  updateAdminTask,
  type TaskCategory,
  type TaskType,
  type TaskVerificationMethod,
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
  listActiveSponsorChannelsPublic,
  normalizeSponsorChannelInput,
  restoreSponsorChannel,
  updateSponsorChannel,
  verifyAndClaimSponsorChannel,
} from './src/db/sponsors.ts';
import {
  logAdminAction,
  recalculateReferralStatsAndRewards,
  runFakeUserAudit,
} from './server/fraudAudit.ts';
import {
  applyTemporaryRewardRestriction,
  cleanupExpiredTapRateWindows,
  computeRiskLevel,
  dismissFraudCase,
  getActiveRewardRestriction,
  getAdminFraudCasesOverview,
  markFraudCaseReviewed,
  restoreFraudRestrictedAccess,
} from './server/antiFraud.ts';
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

import {
  PREVIEW_DEMO_USER_ID,
  claimDemoDailyReward,
  claimDemoTapMilestoneTask,
  createPreviewDemoSid,
  getDemoCoinHistory,
  getDemoGameState,
  initPreviewDemoSession,
  isIsolatedPreviewDemoSession,
  processDemoTaps,
  purchaseDemoUpgrade,
  useDemoFreeEnergyRefill,
  type DemoUpgradeType,
} from './server/previewDemo.ts';

interface AuthedRequest extends Request {
  session?: SessionPayload;
}

/**
 * Resolves the client IP safely behind reverse proxies (Cloud Run / GFE).
 * With `trust proxy` = 1, `req.ip` uses the rightmost proxy-appended hop rather
 * than client-spoofable leading `X-Forwarded-For` values.
 */
function extractClientIp(req: Request): string {
  const raw = req.ip || req.socket.remoteAddress || 'local';
  const normalized = String(raw).replace(/^::ffff:/, '').trim();
  return normalized.slice(0, 64) || 'local';
}

interface IpRateBucket {
  count: number;
  resetAt: number;
}

function createIpRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  maxEntries?: number;
}) {
  const buckets = new Map<string, IpRateBucket>();
  const maxEntries = options.maxEntries ?? 5000;

  const pruneIfNeeded = (now: number) => {
    if (buckets.size < maxEntries) return;
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) {
        buckets.delete(key);
      }
    }
    if (buckets.size >= maxEntries) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) buckets.delete(oldestKey);
    }
  };

  return {
    consume(ip: string): { allowed: true } | { allowed: false; retryAfterSec: number } {
      const now = Date.now();
      const existing = buckets.get(ip);
      if (!existing || existing.resetAt <= now) {
        pruneIfNeeded(now);
        buckets.set(ip, { count: 1, resetAt: now + options.windowMs });
        return { allowed: true };
      }
      if (existing.count >= options.maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
        return { allowed: false, retryAfterSec };
      }
      existing.count += 1;
      return { allowed: true };
    },
    isBlocked(ip: string): { blocked: false } | { blocked: true; retryAfterSec: number } {
      const now = Date.now();
      const existing = buckets.get(ip);
      if (!existing || existing.resetAt <= now) {
        if (existing) buckets.delete(ip);
        return { blocked: false };
      }
      if (existing.count >= options.maxRequests) {
        return {
          blocked: true,
          retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        };
      }
      return { blocked: false };
    },
  };
}

function hashDeviceFingerprint(req: Request): string {
  const ua = String(req.headers['user-agent'] ?? 'unknown').slice(0, 200);
  const ip = extractClientIp(req);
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
  if (payload.verified !== true && !isIsolatedPreviewDemoSession(payload)) {
    res.status(403).json({
      error:
        'Tasdiqlanmagan sessiya taqiqlangan. Ilovani Telegram Mini App (@tapcoin_app_bot) orqali oching',
    });
    return;
  }
  req.session = payload;
  next();
}

/**
 * Enforces verified Telegram user rules on an already-verified per-request session payload.
 * Never caches tokens across requests.
 */
function enforceVerifiedUserPayload(
  payload: SessionPayload | null,
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
) {
  if (!payload || payload.role !== 'user') {
    res.status(401).json({ error: 'Avtorizatsiya talab qilinadi' });
    return;
  }
  if (payload.verified !== true || payload.sub === PREVIEW_DEMO_USER_ID) {
    res.status(403).json({
      error:
        "Preview/demo sessiyasida balans va ma'lumotlarni o'zgartirish taqiqlangan. Ilovani Telegram Mini App (@tapcoin_app_bot) orqali oching",
    });
    return;
  }
  req.session = payload;
  next();
}

/**
 * Strictly requires a cryptographically verified Telegram user session for all
 * state-mutating operations (taps, upgrades, claims, referrals, sponsor verification).
 * Unverified preview/demo sessions (verified=false) are always rejected with 403.
 */
function requireVerifiedUser(req: AuthedRequest, res: Response, next: NextFunction) {
  const payload = verifySessionToken(extractBearer(req));
  enforceVerifiedUserPayload(payload, req, res, next);
}

/**
 * Allows ONLY isolated non-production Preview Demo sessions (handled strictly in memory)
 * or cryptographically verified Telegram sessions. Never grants write access to real DB users
 * for any unverified session.
 */
function requireVerifiedUserOrPreviewDemo(req: AuthedRequest, res: Response, next: NextFunction) {
  const payload = verifySessionToken(extractBearer(req));
  if (!payload || payload.role !== 'user') {
    res.status(401).json({ error: 'Avtorizatsiya talab qilinadi' });
    return;
  }
  if (isIsolatedPreviewDemoSession(payload)) {
    req.session = payload;
    next();
    return;
  }
  enforceVerifiedUserPayload(payload, req, res, next);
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
  app.set('etag', false);
  app.set('trust proxy', 1);

  const isProdCsp = process.env.NODE_ENV === 'production';
  const contentSecurityPolicy = [
    "default-src 'self'",
    `script-src 'self' https://telegram.org${isProdCsp ? '' : " 'unsafe-inline'"}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https://telegram.org https://*.telegram.org",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');

  // HTTP Security Headers compatible with Telegram Mini App WebView & embedded preview
  // (explicitly omits X-Frame-Options / restrictive frame-ancestors)
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', contentSecurityPolicy);
    next();
  });

  app.use(express.json({ limit: '128kb' }));

  let lastRankNotificationCheckMs = 0;
  const triggerThrottledRankCheck = () => {
    if (process.env.NODE_ENV !== 'production') return;
    if (!(process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '')) return;
    const nowMs = Date.now();
    if (nowMs - lastRankNotificationCheckMs < 10 * 60 * 1000) return;
    lastRankNotificationCheckMs = nowMs;
    void checkAndNotifyLeaderboardRankChanges().catch(() => {});
  };

  const triggerBadgeCheckIfCrossed = (
    userId: string,
    previousBalance: number,
    newBalance: number,
  ) => {
    if (newBalance <= previousBalance) return;
    const prevLevel = getServerPlayerLevel(previousBalance);
    const nextLevel = getServerPlayerLevel(newBalance);
    if (nextLevel.level <= prevLevel.level || nextLevel.level < 2) return;
    void getUserById(userId)
      .then((user) => {
        if (!user) return;
        return notifyAchievementBadgeEarned({
          user,
          previousBalance,
          newBalance,
        });
      })
      .catch(() => {});
    triggerThrottledRankCheck();
  };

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
  // Safe per-IP rate limits calibrated for shared mobile carrier NAT / Telegram WebView:
  // - 30 auth requests / 60s per IP prevents flood abuse without blocking legitimate CGNAT users
  // - 15 invalid initData failures / 15m per IP stops signature fuzzing without affecting valid users
  const telegramAuthRateLimiter = createIpRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
  });
  const telegramAuthFailureLimiter = createIpRateLimiter({
    windowMs: 15 * 60_000,
    maxRequests: 15,
  });

  app.post('/api/auth/telegram', async (req: Request, res: Response) => {
    const clientIp = extractClientIp(req);
    const generalLimit = telegramAuthRateLimiter.consume(clientIp);
    if (!generalLimit.allowed) {
      res.setHeader('Retry-After', String(generalLimit.retryAfterSec));
      res.status(429).json({
        error: "Juda ko'p kirish so'rovlari yuborildi. Birozdan so'ng qayta urinib ko'ring",
      });
      return;
    }

    const failureBlock = telegramAuthFailureLimiter.isBlocked(clientIp);
    if (failureBlock.blocked) {
      res.setHeader('Retry-After', String(failureBlock.retryAfterSec));
      res.status(429).json({
        error: "Juda ko'p noto'g'ri avtorizatsiya urinishi. 15 daqiqadan so'ng qayta urinib ko'ring",
      });
      return;
    }

    try {
      const body = (req.body ?? {}) as { initData?: unknown };
      const initData = typeof body.initData === 'string' ? body.initData.trim() : '';
      const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';

      // Case 1: Real Telegram WebApp initData supplied -> ALWAYS verify cryptographically on server
      if (initData.length > 0) {
        const verified = verifyTelegramInitData(initData, botToken);
        if (!verified.ok) {
          const failureStatus = telegramAuthFailureLimiter.consume(clientIp);
          if (!failureStatus.allowed) {
            res.setHeader('Retry-After', String(failureStatus.retryAfterSec));
            res.status(429).json({
              error:
                "Juda ko'p noto'g'ri avtorizatsiya urinishi. 15 daqiqadan so'ng qayta urinib ko'ring",
            });
            return;
          }
          res.status(401).json({ error: verified.error });
          return;
        }

        const tg = verified.data;
        const fp = hashDeviceFingerprint(req);

        const { user: initialUser, isNew, energyRegenerated } =
          await getOrCreateVerifiedTelegramUser({
            telegramId: tg.telegramId,
            username: tg.username,
            firstName: tg.firstName,
            isPremium: tg.isPremium,
            deviceFingerprint: fp,
            syncEnergyOnLogin: true,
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
            void getUserById(assign.referrerUserId)
              .then((referrer) => {
                if (!referrer) return;
                void notifyReferralRewardReceived({
                  referrerUser: referrer,
                  referredUserId: user.id,
                  referredFirstName: user.firstName,
                  rewardAmount: assign.rewardAmount,
                }).catch(() => {});
                triggerBadgeCheckIfCrossed(
                  referrer.id,
                  referrer.balance - assign.rewardAmount,
                  referrer.balance,
                );
              })
              .catch(() => {});
          }
        }

        const loginNow = new Date();
        const gameState = await buildAuthoritativeGameStateFromUser(
          user,
          energyRegenerated,
          loginNow,
        );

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
            serverTime: loginNow.toISOString(),
            status: user.status,
            rewardRestriction: gameState.rewardRestriction ?? null,
          },
          gameState,
        });
        return;
      }

      // Case 2: No initData supplied
      if (process.env.NODE_ENV === 'production') {
        res.status(401).json({
          error: 'Ilovani faqat Telegram Mini App (@tapcoin_app_bot) orqali oching',
        });
        return;
      }

      // Non-production browser preview fallback: strictly isolated in-memory demo profile
      // (verified=false + demoSid, NEVER uses usr_primary or any real DB account, NEVER writes to PostgreSQL)
      const demoSid = createPreviewDemoSid();
      const demoNow = new Date();
      initPreviewDemoSession(demoSid, demoNow);
      const demoGameState = getDemoGameState(demoSid, demoNow);
      const token = signSessionToken({
        sub: PREVIEW_DEMO_USER_ID,
        role: 'user',
        verified: false,
        demoSid,
      });

      res.json({
        token,
        mode: 'preview_session',
        demoMode: true,
        botTokenConfigured: botToken.length > 0,
        isNewUser: false,
        user: {
          id: PREVIEW_DEMO_USER_ID,
          telegramId: null,
          username: 'demo_preview',
          firstName: 'Demo Preview',
          isPremium: false,
          isTelegramVerified: false,
          isAdmin: false,
          referralCode: 'DEMO0000',
          referralLink: 'https://t.me/tapcoin_app_bot',
          balance: demoGameState.balance,
          totalEarned: demoGameState.totalEarned,
          totalTaps: demoGameState.totalTaps,
          referralEarnings: 0,
          energy: demoGameState.energy,
          maxEnergy: demoGameState.maxEnergy,
          rechargeRate: demoGameState.rechargeRate,
          tapPower: demoGameState.tapPower,
          energyUpdatedAt: demoGameState.energyUpdatedAt,
          serverTime: demoGameState.serverTime,
          status: 'active',
          rewardRestriction: null,
        },
        gameState: demoGameState,
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Avtorizatsiya xatosi';
      res.status(500).json({ error: msg });
    }
  });

  // --- GAME STATE & SERVER-AUTHORITATIVE ENERGY / BALANCE ENDPOINTS ---
  // Offline energy regeneration is computed strictly from server timestamps in PostgreSQL
  // and NEVER alters coin balances, total_earned, referrals, or reward records.
  app.get('/api/game/state', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      if (isIsolatedPreviewDemoSession(req.session)) {
        res.json(getDemoGameState(req.session!.demoSid!));
        return;
      }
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

  app.post('/api/game/tap', requireVerifiedUserOrPreviewDemo, async (req: AuthedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as { count?: unknown; batchId?: unknown };
      const count = body.count === undefined ? 1 : Number(body.count);
      const batchId = typeof body.batchId === 'string' ? body.batchId : undefined;

      if (isIsolatedPreviewDemoSession(req.session)) {
        const demoResult = processDemoTaps(req.session!.demoSid!, count, batchId);
        if (!demoResult.ok) {
          res.status(demoResult.status).json(demoResult);
          return;
        }
        res.json(demoResult);
        return;
      }

      const result = await processAuthoritativeTaps(req.session!.sub, count, batchId);
      if (!result.ok) {
        res.status(result.status).json(result);
        return;
      }
      if (!result.deduplicated && result.coinsEarned > 0) {
        triggerBadgeCheckIfCrossed(
          req.session!.sub,
          result.balance - result.coinsEarned,
          result.balance,
        );
      }
      res.json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Bosishni saqlashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/game/refill', requireVerifiedUserOrPreviewDemo, async (req: AuthedRequest, res: Response) => {
    try {
      if (isIsolatedPreviewDemoSession(req.session)) {
        const demoResult = useDemoFreeEnergyRefill(req.session!.demoSid!);
        if (!demoResult.ok) {
          res.status(demoResult.status).json({ error: demoResult.error });
          return;
        }
        res.json(demoResult);
        return;
      }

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

  app.post('/api/game/upgrade', requireVerifiedUserOrPreviewDemo, async (req: AuthedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        upgradeType?: unknown;
        expectedLevel?: unknown;
        idempotencyKey?: unknown;
      };
      const upgradeType = String(body.upgradeType ?? '') as UpgradeType;
      if (
        upgradeType !== 'tap_power' &&
        upgradeType !== 'energy_limit' &&
        upgradeType !== 'recharge_speed'
      ) {
        res.status(400).json({ error: "Noto'g'ri kuchaytirgich turi" });
        return;
      }

      if (isIsolatedPreviewDemoSession(req.session)) {
        const demoResult = purchaseDemoUpgrade(
          req.session!.demoSid!,
          upgradeType as DemoUpgradeType,
        );
        if (!demoResult.ok) {
          res.status(demoResult.status).json({ error: demoResult.error });
          return;
        }
        res.json(demoResult);
        return;
      }

      const expectedLevel =
        typeof body.expectedLevel === 'number' && Number.isInteger(body.expectedLevel)
          ? body.expectedLevel
          : undefined;
      const idempotencyKey =
        typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
          ? body.idempotencyKey.trim()
          : undefined;

      const result = await purchaseServerUpgrade(req.session!.sub, upgradeType, new Date(), {
        expectedLevel,
        idempotencyKey,
      });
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

  app.post('/api/game/daily/claim', requireVerifiedUserOrPreviewDemo, async (req: AuthedRequest, res: Response) => {
    try {
      if (isIsolatedPreviewDemoSession(req.session)) {
        const demoResult = claimDemoDailyReward(req.session!.demoSid!);
        if (!demoResult.ok) {
          res.status(demoResult.status).json({ error: demoResult.error });
          return;
        }
        res.json(demoResult);
        return;
      }

      const result = await claimServerDailyReward(req.session!.sub);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      if (result.rewardAmount > 0) {
        triggerBadgeCheckIfCrossed(
          req.session!.sub,
          result.balance - result.rewardAmount,
          result.balance,
        );
      }
      res.json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Kunlik mukofotni olishda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/game/tasks', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      if (isIsolatedPreviewDemoSession(req.session)) {
        const payload = await listActiveTasksForPreviewDemo();
        const demoCompleted = new Set(getDemoGameState(req.session!.demoSid!).completedTasks);
        res.json({
          tasks: payload.tasks.map((t) =>
            demoCompleted.has(t.id)
              ? { ...t, isCompleted: true, submissionStatus: 'approved' as const }
              : { ...t, isCompleted: false, submissionStatus: 'none' as const },
          ),
          validReferralCount: 0,
        });
        return;
      }
      const payload = await listActiveTasksForUser(req.session!.sub);
      res.json(payload);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Vazifalarni yuklashda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/game/tasks/:taskId/claim', requireVerifiedUserOrPreviewDemo, async (req: AuthedRequest, res: Response) => {
    try {
      const taskId = String(req.params.taskId ?? '').trim();
      if (!taskId) {
        res.status(400).json({ error: 'Vazifa identifikatori topilmadi' });
        return;
      }

      if (isIsolatedPreviewDemoSession(req.session)) {
        const activePayload = await listActiveTasksForPreviewDemo();
        const task = activePayload.tasks.find((t) => t.id === taskId);
        if (!task) {
          res.status(404).json({ error: 'Vazifa topilmadi' });
          return;
        }
        const demoResult = claimDemoTapMilestoneTask(req.session!.demoSid!, task);
        if (!demoResult.ok) {
          res.status(demoResult.status).json({
            error: demoResult.error,
            alreadyClaimed: demoResult.alreadyClaimed ?? false,
            pendingApproval: false,
          });
          return;
        }
        res.json(demoResult);
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const proofNote = typeof body.proofNote === 'string' ? body.proofNote : undefined;
      const verificationCode =
        typeof body.verificationCode === 'string' ? body.verificationCode : undefined;
      const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
      const result = await claimDynamicTaskReward({
        userId: req.session!.sub,
        sessionVerified: req.session!.verified === true,
        taskId,
        botToken,
        proofNote,
        verificationCode,
      });
      if (!result.ok) {
        res.status(result.status).json({
          error: result.error,
          alreadyClaimed: result.alreadyClaimed ?? false,
          pendingApproval: result.pendingApproval ?? false,
        });
        return;
      }
      if (!result.pendingApproval && result.rewardAmount > 0) {
        triggerBadgeCheckIfCrossed(
          req.session!.sub,
          result.balance - result.rewardAmount,
          result.balance,
        );
      }
      res.json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Vazifa mukofotini olishda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  // --- COIN TRANSACTION HISTORY: Authenticated user ledger + deduplicated legacy claims ---
  app.get('/api/transactions/history', requireUser, async (req: AuthedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');

    try {
      const requestedUserId =
        typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
      if (requestedUserId && requestedUserId !== req.session!.sub) {
        res.status(403).json({
          error: "Faqat o'z TapCoin tranzaksiyalar tarixingizni ko'rishingiz mumkin",
        });
        return;
      }

      const parsePositiveInt = (val: unknown, fallback: number) => {
        const n = Number(val);
        return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
      };

      const filter = normalizeCoinHistoryFilter(req.query.filter);
      const page = parsePositiveInt(req.query.page, 1);
      const limit = parsePositiveInt(req.query.limit, 15);

      if (isIsolatedPreviewDemoSession(req.session)) {
        res.json(getDemoCoinHistory(req.session!.demoSid!, { filter, page, limit }));
        return;
      }

      const history = await getUserCoinTransactionHistory(req.session!.sub, {
        filter,
        page,
        limit,
      });

      if (!history) {
        res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
        return;
      }

      res.json(history);
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : 'Coin tarixini yuklashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  // --- LEADERBOARD: Authoritative real verified PostgreSQL players only ---
  app.get('/api/leaderboard', requireUser, async (req: AuthedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    try {
      const rawMode = String(req.query.mode ?? 'monthly').trim().toLowerCase();
      const mode: LeaderboardMode = rawMode === 'all' ? 'all' : 'monthly';
      const rawLimit = Number(req.query.limit ?? 100);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.floor(rawLimit)), 200) : 100;
      const data = await getRealLeaderboard(req.session!.sub, mode, limit);
      res.json(data);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Reyting jadvalini yuklashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  // --- REFERRALS: Authenticated user referral details & verified code attribution ---
  app.get('/api/referrals/me', requireUser, async (req: AuthedRequest, res: Response) => {
    try {
      if (isIsolatedPreviewDemoSession(req.session)) {
        res.json({
          referralCode: 'DEMO0000',
          referralLink: 'https://t.me/tapcoin_app_bot',
          isTelegramVerified: false,
          isAdmin: false,
          referralEarnings: 0,
          validReferralCount: 0,
          totalReferralCount: 0,
          referredBy: null,
          referrals: [],
        });
        return;
      }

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

  app.get('/api/referrals/stats', requireUser, async (req: AuthedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    try {
      const requestedUserId =
        typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
      if (requestedUserId && requestedUserId !== req.session!.sub) {
        res.status(403).json({ error: "Faqat o'z referal statistikangizni ko'rishingiz mumkin" });
        return;
      }

      const parsePositiveInt = (val: unknown, fallback: number) => {
        const n = Number(val);
        return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
      };

      const rawOrder = String(req.query.invitationsOrder ?? 'asc').trim().toLowerCase();
      const invitationsOrder: 'asc' | 'desc' = rawOrder === 'desc' ? 'desc' : 'asc';

      if (isIsolatedPreviewDemoSession(req.session)) {
        res.json({
          overview: {
            totalInvited: 0,
            registeredReferrals: 0,
            qualifiedReferrals: 0,
            totalRewardsEarned: 0,
            pendingRewardsCount: 0,
            pendingRewardsAmount: 0,
            pendingSupported: false,
            trackingNote: "Demo preview rejimida shaxsiy referal statistikasi bo'sh ko'rsatiladi.",
          },
          whoInvitedMe: null,
          invitedFriends: { items: [], pagination: { page: 1, limit: 10, total: 0, totalPages: 1 } },
          rewardHistory: {
            totalEarned: 0,
            items: [],
            pagination: { page: 1, limit: 10, total: 0, totalPages: 1 },
          },
          invitationHistory: {
            order: invitationsOrder,
            items: [],
            pagination: { page: 1, limit: 10, total: 0, totalPages: 1 },
          },
        });
        return;
      }

      const stats = await getUserReferralStatistics(req.session!.sub, {
        friendsPage: parsePositiveInt(req.query.friendsPage, 1),
        friendsLimit: parsePositiveInt(req.query.friendsLimit, 10),
        rewardsPage: parsePositiveInt(req.query.rewardsPage, 1),
        rewardsLimit: parsePositiveInt(req.query.rewardsLimit, 10),
        invitationsPage: parsePositiveInt(req.query.invitationsPage, 1),
        invitationsLimit: parsePositiveInt(req.query.invitationsLimit, 10),
        invitationsOrder,
      });

      if (!stats) {
        res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
        return;
      }

      res.json(stats);
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : 'Referal statistikasini yuklashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/referrals/apply', requireVerifiedUser, async (req: AuthedRequest, res: Response) => {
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

      void Promise.all([
        getUserById(result.referrerUserId),
        getUserById(req.session!.sub),
      ])
        .then(([referrer, referred]) => {
          if (!referrer || !referred) return;
          void notifyReferralRewardReceived({
            referrerUser: referrer,
            referredUserId: referred.id,
            referredFirstName: referred.firstName,
            rewardAmount: result.rewardAmount,
          }).catch(() => {});
          triggerBadgeCheckIfCrossed(
            referrer.id,
            referrer.balance - result.rewardAmount,
            referrer.balance,
          );
        })
        .catch(() => {});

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
      if (isIsolatedPreviewDemoSession(req.session)) {
        const channels = await listActiveSponsorChannelsPublic();
        const demoState = getDemoGameState(req.session!.demoSid!);
        res.json({
          channels,
          balance: demoState.balance,
          totalEarned: demoState.totalEarned,
        });
        return;
      }
      const [channels, user] = await Promise.all([
        listActiveSponsorChannelsForUser(req.session!.sub),
        getUserById(req.session!.sub),
      ]);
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

  app.post('/api/sponsors/:id/verify', requireVerifiedUser, async (req: AuthedRequest, res: Response) => {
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

      if (result.rewardAmount > 0) {
        triggerBadgeCheckIfCrossed(
          req.session!.sub,
          result.newBalance - result.rewardAmount,
          result.newBalance,
        );
      }
      res.json(result);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Obunani tekshirishda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  // --- ADMIN AUTH: STRICTLY Telegram User ID 1011130669 ONLY ---
  const adminAuthRateLimiter = createIpRateLimiter({
    windowMs: 15 * 60_000,
    maxRequests: 15,
  });
  const checkAdminRateLimit = (req: Request, res: Response): boolean => {
    const ip = extractClientIp(req);
    const result = adminAuthRateLimiter.consume(ip);
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      res.status(429).json({
        error: "Juda ko'p urinish. 15 daqiqadan so'ng qayta urinib ko'ring",
      });
      return false;
    }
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

  // --- ADMIN: Simple Statistics (Telegram Admin ID 1011130669 ONLY) ---
  app.get('/api/admin/statistics', requireAdmin, async (_req: AuthedRequest, res: Response) => {
    try {
      const statistics = await getAdminStatistics();
      res.json(statistics);
    } catch (error: unknown) {
      console.error(
        'Admin statistics endpoint failed:',
        error instanceof Error ? error.message : 'unknown',
      );
      res.status(500).json({ error: "Statistika ma'lumotlarini yuklashda xatolik yuz berdi" });
    }
  });

  // --- ADMIN: Notifications Management (Telegram Admin ID 1011130669 ONLY) ---
  app.get(
    '/api/admin/notifications/overview',
    requireAdmin,
    async (_req: AuthedRequest, res: Response) => {
      try {
        const overview = await getAdminNotificationsOverview();
        res.json(overview);
      } catch (error: unknown) {
        console.error(
          'Admin notifications overview failed:',
          error instanceof Error ? error.message : 'unknown',
        );
        res.status(500).json({ error: "Bildirishnomalar ma'lumotlarini yuklashda xatolik" });
      }
    },
  );

  app.get(
    '/api/admin/notifications/recipients',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        const rawLimit = Number(req.query.limit ?? 40);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.floor(rawLimit)), 100) : 40;
        const result = await searchEligibleNotificationRecipients(q, limit);
        res.json(result);
      } catch (error: unknown) {
        console.error(
          'Admin notifications recipients search failed:',
          error instanceof Error ? error.message : 'unknown',
        );
        res.status(500).json({ error: "Foydalanuvchilarni qidirishda xatolik" });
      }
    },
  );

  app.get(
    '/api/admin/notifications/:id',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const campaignId = String(req.params.id ?? '').trim();
        const campaign = await getAdminNotificationCampaign(campaignId);
        if (!campaign) {
          res.status(404).json({ error: 'Bildirishnoma kampaniyasi topilmadi' });
          return;
        }
        res.json({ campaign });
      } catch (error: unknown) {
        console.error(
          'Admin notification campaign fetch failed:',
          error instanceof Error ? error.message : 'unknown',
        );
        res.status(500).json({ error: "Yuborish holatini olishda xatolik" });
      }
    },
  );

  app.post(
    '/api/admin/notifications/send',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const body = (req.body ?? {}) as {
          audience?: unknown;
          recipientUserIds?: unknown;
          title?: unknown;
          message?: unknown;
          includeOpenAppButton?: unknown;
          idempotencyKey?: unknown;
        };

        const audience = body.audience === 'selected' ? 'selected' : 'all';
        const recipientUserIds = Array.isArray(body.recipientUserIds)
          ? body.recipientUserIds.map((id) => String(id).trim()).filter(Boolean)
          : undefined;
        const title = typeof body.title === 'string' ? body.title : null;
        const message = typeof body.message === 'string' ? body.message : '';
        const includeOpenAppButton = body.includeOpenAppButton !== false;
        const idempotencyKey =
          typeof body.idempotencyKey === 'string' ? body.idempotencyKey : '';

        const result = await createAndRunAdminBroadcast({
          adminTelegramId: req.session!.telegramId || PRIMARY_ADMIN_TELEGRAM_ID,
          adminActor: req.session!.sub,
          audience,
          recipientUserIds,
          title,
          message,
          includeOpenAppButton,
          idempotencyKey,
        });

        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }

        res.status(result.duplicate ? 200 : 201).json(result);
      } catch (error: unknown) {
        console.error(
          'Admin notification send failed:',
          error instanceof Error ? error.message : 'unknown',
        );
        res.status(500).json({ error: 'Bildirishnoma yuborishda xatolik yuz berdi' });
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
            riskLevel: computeRiskLevel(u.riskScore),
            reviewStatus: u.fraudReviewStatus,
            detectedAt: u.fraudDetectedAt ? u.fraudDetectedAt.toISOString() : null,
            rewardRestriction: getActiveRewardRestriction(u),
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
        const userId = String(req.params.id ?? '').trim();
        const result = await dismissFraudCase(userId, req.session!.sub);
        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }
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

  // --- ADMIN ANTI-FRAUD & SUSPICIOUS ACTIVITY PANEL (Telegram ID 1011130669 ONLY) ---
  app.get('/api/admin/fraud/cases', requireAdmin, async (_req: AuthedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    try {
      const overview = await getAdminFraudCasesOverview();
      res.json(overview);
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Anti-fraud holatlarini yuklashda xatolik";
      res.status(500).json({ error: msg });
    }
  });

  app.post(
    '/api/admin/fraud/cases/:userId/review',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const userId = String(req.params.userId ?? '').trim();
        const body = (req.body ?? {}) as { note?: unknown };
        const note = typeof body.note === 'string' ? body.note : undefined;
        const result = await markFraudCaseReviewed(userId, req.session!.sub, note);
        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        res.json({ ok: true });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : "Ko'rib chiqishni saqlashda xatolik";
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post(
    '/api/admin/fraud/cases/:userId/dismiss',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const userId = String(req.params.userId ?? '').trim();
        const body = (req.body ?? {}) as { note?: unknown };
        const note = typeof body.note === 'string' ? body.note : undefined;
        const result = await dismissFraudCase(userId, req.session!.sub, note);
        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        res.json({ ok: true });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Soxta signalni bekor qilishda xatolik';
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post(
    '/api/admin/fraud/cases/:userId/restrict',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const userId = String(req.params.userId ?? '').trim();
        const body = (req.body ?? {}) as {
          confirmed?: unknown;
          reason?: unknown;
          durationHours?: unknown;
        };
        if (body.confirmed !== true) {
          res.status(400).json({
            error: "Vaqtincha mukofot cheklovini qo'llash uchun aniq tasdiqlash talab qilinadi",
          });
          return;
        }
        const reason = typeof body.reason === 'string' ? body.reason : '';
        const durationHours = Number(body.durationHours ?? 24);
        const result = await applyTemporaryRewardRestriction({
          userId,
          adminActor: req.session!.sub,
          reason,
          durationHours,
        });
        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        res.json({ ok: true, restrictedUntil: result.restrictedUntil });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : "Cheklov qo'llashda xatolik";
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post(
    '/api/admin/fraud/cases/:userId/restore',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const userId = String(req.params.userId ?? '').trim();
        const body = (req.body ?? {}) as { confirmed?: unknown; note?: unknown };
        if (body.confirmed !== true) {
          res.status(400).json({
            error: 'Ruxsatni tiklash uchun tasdiqlash talab qilinadi',
          });
          return;
        }
        const note = typeof body.note === 'string' ? body.note : undefined;
        const result = await restoreFraudRestrictedAccess(userId, req.session!.sub, note);
        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        res.json({ ok: true });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Ruxsatni tiklashda xatolik';
        res.status(500).json({ error: msg });
      }
    },
  );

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
        verificationMethod:
          typeof body.verificationMethod === 'string'
            ? (body.verificationMethod as TaskVerificationMethod)
            : undefined,
        targetTaps:
          body.targetTaps !== undefined && body.targetTaps !== null && body.targetTaps !== ''
            ? Number(body.targetTaps)
            : null,
        targetReferrals:
          body.targetReferrals !== undefined &&
          body.targetReferrals !== null &&
          body.targetReferrals !== ''
            ? Number(body.targetReferrals)
            : null,
        verificationCode:
          typeof body.verificationCode === 'string' ? body.verificationCode : null,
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
      if (task.isActive && !task.isArchived) {
        void notifyNewTaskAvailable({ task }).catch(() => {});
      }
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

  app.get('/api/admin/tasks/claims', requireAdmin, async (req: AuthedRequest, res: Response) => {
    try {
      const taskId = typeof req.query.taskId === 'string' ? req.query.taskId.trim() : undefined;
      const claims = await listTaskClaimsForAdmin(taskId);
      res.json({ claims });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Vazifa mukofotlari tarixini yuklashda xatolik';
      res.status(500).json({ error: msg });
    }
  });

  app.get(
    '/api/admin/tasks/submissions',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : 'pending';
        const statusFilter =
          rawStatus === 'all' ||
          rawStatus === 'pending' ||
          rawStatus === 'approved' ||
          rawStatus === 'rejected'
            ? rawStatus
            : 'pending';
        const submissions = await listTaskSubmissionsForAdmin(statusFilter);
        res.json({ submissions });
      } catch (error: unknown) {
        const msg =
          error instanceof Error ? error.message : "Tasdiqlash so'rovlarini yuklashda xatolik";
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post(
    '/api/admin/tasks/submissions/:id/approve',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const submissionId = String(req.params.id ?? '').trim();
        const body = (req.body ?? {}) as { adminNote?: unknown };
        const adminNote = typeof body.adminNote === 'string' ? body.adminNote : undefined;
        const result = await approveTaskSubmission(submissionId, req.session!.sub, adminNote);
        if (!result.ok) {
          res.status(result.status).json({
            error: result.error,
            alreadyClaimed: result.alreadyClaimed ?? false,
          });
          return;
        }
        res.json(result);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : "So'rovni tasdiqlashda xatolik";
        res.status(500).json({ error: msg });
      }
    },
  );

  app.post(
    '/api/admin/tasks/submissions/:id/reject',
    requireAdmin,
    async (req: AuthedRequest, res: Response) => {
      try {
        const submissionId = String(req.params.id ?? '').trim();
        const body = (req.body ?? {}) as { adminNote?: unknown };
        const adminNote = typeof body.adminNote === 'string' ? body.adminNote : undefined;
        const result = await rejectTaskSubmission(submissionId, req.session!.sub, adminNote);
        if (!result.ok) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        res.json(result);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : "So'rovni rad etishda xatolik";
        res.status(500).json({ error: msg });
      }
    },
  );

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
          verificationMethod:
            typeof body.verificationMethod === 'string'
              ? (body.verificationMethod as TaskVerificationMethod)
              : undefined,
          targetTaps:
            body.targetTaps === null || body.targetTaps === ''
              ? null
              : body.targetTaps !== undefined
                ? Number(body.targetTaps)
                : undefined,
          targetReferrals:
            body.targetReferrals === null || body.targetReferrals === ''
              ? null
              : body.targetReferrals !== undefined
                ? Number(body.targetReferrals)
                : undefined,
          verificationCode:
            body.verificationCode === null
              ? null
              : typeof body.verificationCode === 'string'
                ? body.verificationCode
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
        if (body.isActive && result.task.isActive && !result.task.isArchived) {
          void notifyNewTaskAvailable({ task: result.task }).catch(() => {});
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

    // Periodic SKIP LOCKED cleanup of expired PostgreSQL tap_rate_windows rows (non-blocking)
    const tapWindowCleanupTimer = setInterval(() => {
      void cleanupExpiredTapRateWindows(500).catch(() => {});
    }, 5 * 60 * 1000);
    tapWindowCleanupTimer.unref();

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

          // Periodic automatic notifications in production ONLY (daily reward readiness & rank shifts)
          // Never sends unsolicited messages in development/preview environments.
          const runPeriodicAutoNotifications = () => {
            void dispatchDailyRewardEligibilityNotifications().catch(() => {});
            void checkAndNotifyLeaderboardRankChanges().catch(() => {});
          };
          const autoNotifTimer = setInterval(runPeriodicAutoNotifications, 30 * 60 * 1000);
          autoNotifTimer.unref();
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
