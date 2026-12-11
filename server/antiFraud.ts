import crypto from 'node:crypto';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { db, withDbRetry, withTransactionDeadlockRetry } from '../src/db/index.ts';
import { isAuthorizedAdminTelegramId } from '../src/db/repository.ts';
import {
  adminAuditLogs,
  fraudEvents,
  referrals,
  rewardClaims,
  tapRateWindows,
  users,
  type FraudEventRecord,
  type UserRecord,
} from '../src/db/schema.ts';

function safeErrorSummary(error: unknown): { code?: string; message: string } {
  if (!error || typeof error !== 'object') {
    return { message: typeof error === 'string' ? error.slice(0, 180) : 'Unknown database error' };
  }
  const err = error as { code?: unknown; message?: unknown };
  const rawMessage = typeof err.message === 'string' ? err.message : 'Database operation failed';
  // Redact any potential connection URI / password fragments before logging
  const sanitizedMessage = rawMessage
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+(@)/gi, '$1***$2')
    .replace(/(password\s*=\s*)\S+/gi, '$1***')
    .slice(0, 220);
  return {
    code: typeof err.code === 'string' ? err.code : undefined,
    message: sanitizedMessage,
  };
}

export type RiskLevel = 'low' | 'medium' | 'high';
export type FraudReviewStatus =
  | 'none'
  | 'pending'
  | 'reviewed'
  | 'dismissed'
  | 'restricted'
  | 'restored';
export type FraudCategory = 'tap' | 'referral' | 'reward_abuse' | 'identity' | 'device';

export interface ExplainableSignal {
  code: string;
  labelUz: string;
  severity: RiskLevel;
  points: number;
}

export interface RewardRestrictionInfo {
  active: boolean;
  reason: string;
  restrictedUntil: string;
}

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function getAntiFraudConfig() {
  return {
    riskThresholds: {
      lowMax: readEnvInt('ANTIFRAUD_LOW_MAX', 29, 5, 49),
      mediumMin: readEnvInt('ANTIFRAUD_MEDIUM_MIN', 30, 15, 60),
      highMin: readEnvInt('ANTIFRAUD_HIGH_MIN', 65, 50, 95),
    },
    tapLimits: {
      rateWindowMs: readEnvInt('ANTIFRAUD_TAP_WINDOW_MS', 10_000, 3_000, 60_000),
      maxRequestsPerWindow: readEnvInt('ANTIFRAUD_TAP_MAX_REQS_PER_WINDOW', 20, 6, 60),
      maxTapsPer60s: readEnvInt('ANTIFRAUD_TAP_MAX_PER_60S', 750, 150, 3_000),
      impossibleVelocityTapsPerSec: readEnvInt('ANTIFRAUD_TAP_IMPOSSIBLE_TPS', 26, 12, 100),
      impossibleVelocityMinTaps: readEnvInt('ANTIFRAUD_TAP_IMPOSSIBLE_MIN_TAPS', 85, 20, 300),
      impossibleVelocityMinBatches: readEnvInt('ANTIFRAUD_TAP_IMPOSSIBLE_MIN_BATCHES', 4, 2, 20),
      botTimingMinSamples: readEnvInt('ANTIFRAUD_BOT_TIMING_MIN_SAMPLES', 6, 4, 20),
      botTimingMaxStdDevMs: readEnvInt('ANTIFRAUD_BOT_TIMING_MAX_STDDEV_MS', 16, 2, 60),
      invalidBurstThreshold: readEnvInt('ANTIFRAUD_INVALID_TAP_BURST', 6, 3, 30),
    },
    referralLimits: {
      burstWindowShortMs: readEnvInt('ANTIFRAUD_REF_BURST_SHORT_MS', 10 * 60_000, 60_000, 3_600_000),
      burstShortCount: readEnvInt('ANTIFRAUD_REF_BURST_SHORT_COUNT', 3, 2, 20),
      burstWindowHourMs: readEnvInt('ANTIFRAUD_REF_BURST_HOUR_MS', 60 * 60_000, 600_000, 86_400_000),
      burstHourCount: readEnvInt('ANTIFRAUD_REF_BURST_HOUR_COUNT', 5, 3, 50),
      sharedDeviceInfoPoints: 8,
    },
  };
}

export function computeRiskLevel(riskScore: number): RiskLevel {
  const cfg = getAntiFraudConfig();
  if (riskScore >= cfg.riskThresholds.highMin) return 'high';
  if (riskScore >= cfg.riskThresholds.mediumMin) return 'medium';
  return 'low';
}

export function getActiveRewardRestriction(
  user: Pick<UserRecord, 'rewardRestrictedUntil' | 'rewardRestrictionReason'>,
  now: Date = new Date(),
): RewardRestrictionInfo | null {
  if (!user.rewardRestrictedUntil) return null;
  if (user.rewardRestrictedUntil.getTime() <= now.getTime()) return null;
  return {
    active: true,
    reason:
      user.rewardRestrictionReason && user.rewardRestrictionReason.trim().length > 0
        ? user.rewardRestrictionReason.trim()
        : "Shubhali faollik yuzasidan vaqtinchalik mukofot tekshiruvi o'tkazilmoqda",
    restrictedUntil: user.rewardRestrictedUntil.toISOString(),
  };
}

export function formatRestrictionErrorMessage(restriction: RewardRestrictionInfo): string {
  const untilLabel = new Date(restriction.restrictedUntil).toLocaleString('uz-UZ', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `Mukofot olish vaqtincha cheklangan (${untilLabel} gacha). Sabab: ${restriction.reason}. Qayta ko'rib chiqish uchun @tapcoin_app_bot qo'llab-quvvatlash bo'limiga murojaat qiling.`;
}

export type RateLimiterStoreMode = 'postgres' | 'memory';

export function getRateLimiterStoreMode(): RateLimiterStoreMode {
  return process.env.ANTIFRAUD_RATE_STORE?.trim().toLowerCase() === 'memory'
    ? 'memory'
    : 'postgres';
}

// --- IN-MEMORY SLIDING WINDOW (ROLLBACK / FALLBACK MODE WHEN ANTIFRAUD_RATE_STORE=memory) ---
interface TapObservation {
  ts: number;
  requestedTaps: number;
  acceptedTaps: number;
  batchId: string | null;
}

interface UserTapWindow {
  requests: number[]; // distinct non-duplicate tap timestamps
  acceptedBatches: TapObservation[]; // last 90s accepted non-duplicate batches
  rejectedTimestamps: number[]; // last 30s rejected/invalid tap hits
}

const tapWindowByUser = new Map<string, UserTapWindow>();

function getUserTapWindow(userId: string): UserTapWindow {
  let w = tapWindowByUser.get(userId);
  if (!w) {
    w = { requests: [], acceptedBatches: [], rejectedTimestamps: [] };
    tapWindowByUser.set(userId, w);
    if (tapWindowByUser.size > 10_000) {
      const oldestKey = tapWindowByUser.keys().next().value;
      if (oldestKey) tapWindowByUser.delete(oldestKey);
    }
  }
  return w;
}

export function clearTapDetectionMemoryForUser(userId: string) {
  tapWindowByUser.delete(userId);
}

export function checkTapRateLimit(
  userId: string,
  nowMs: number = Date.now(),
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const cfg = getAntiFraudConfig();
  const w = getUserTapWindow(userId);
  const cutoff = nowMs - cfg.tapLimits.rateWindowMs;
  w.requests = w.requests.filter((t) => t > cutoff);

  if (w.requests.length >= cfg.tapLimits.maxRequestsPerWindow) {
    const oldest = w.requests[0] ?? nowMs;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldest + cfg.tapLimits.rateWindowMs - nowMs) / 1000),
    );
    return { allowed: false, retryAfterSec };
  }

  w.requests.push(nowMs);
  return { allowed: true };
}

function computeStdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

export type DbExecutor = Pick<
  typeof db,
  'select' | 'insert' | 'update' | 'delete' | 'execute'
>;

export async function recomputeUserFraudRiskInTx(
  tx: DbExecutor,
  userId: string,
  now: Date = new Date(),
): Promise<{ riskScore: number; riskLevel: RiskLevel; flagged: boolean }> {
  const cfg = getAntiFraudConfig();

  const userRows = await tx
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .for('update')
    .limit(1);
  const user = userRows[0];
  if (!user || user.status === 'removed') {
    return { riskScore: 0, riskLevel: 'low', flagged: false };
  }
  if (isAuthorizedAdminTelegramId(user.telegramId)) {
    return { riskScore: 0, riskLevel: 'low', flagged: false };
  }

  // Preserve both active ('open') and admin-acknowledged ('reviewed') signals;
  // only 'dismissed' signals are excluded from active risk calculation.
  const activeEvents = await tx
    .select()
    .from(fraudEvents)
    .where(and(eq(fraudEvents.userId, userId), inArray(fraudEvents.status, ['open', 'reviewed'])))
    .orderBy(desc(fraudEvents.lastDetectedAt));

  // Deduplicate by signalCode so multiple time-bucket occurrences don't stack infinitely into a ban
  const highestByCode = new Map<string, FraudEventRecord>();
  let hasOpenSignals = false;
  for (const ev of activeEvents) {
    if (ev.status === 'open') hasOpenSignals = true;
    const existing = highestByCode.get(ev.signalCode);
    if (!existing || ev.points > existing.points) {
      highestByCode.set(ev.signalCode, ev);
    }
  }

  const explainableReasons: ExplainableSignal[] = Array.from(highestByCode.values()).map((ev) => ({
    code: ev.signalCode,
    labelUz: ev.description,
    severity: (ev.severity as RiskLevel) || 'low',
    points: ev.points,
  }));

  const riskScore = Math.min(
    100,
    explainableReasons.reduce((sum, r) => sum + r.points, 0),
  );
  const riskLevel = computeRiskLevel(riskScore);
  const shouldFlag = riskScore >= cfg.riskThresholds.mediumMin;

  // NEVER auto-suspend or auto-delete! Only mark 'flagged' for admin review when >= medium threshold
  const nextStatus =
    user.status === 'suspended'
      ? 'suspended'
      : shouldFlag
        ? 'flagged'
        : user.status === 'flagged' && riskScore < cfg.riskThresholds.mediumMin
          ? 'active'
          : user.status;

  const isRestricted = getActiveRewardRestriction(user, now) !== null;
  const nextReviewStatus: FraudReviewStatus = isRestricted
    ? 'restricted'
    : shouldFlag
      ? hasOpenSignals
        ? 'pending'
        : user.fraudReviewStatus === 'reviewed'
          ? 'reviewed'
          : 'pending'
      : user.fraudReviewStatus === 'dismissed' || user.fraudReviewStatus === 'restored'
        ? (user.fraudReviewStatus as FraudReviewStatus)
        : 'none';

  await tx
    .update(users)
    .set({
      riskScore,
      flagReasons: JSON.stringify(explainableReasons),
      status: nextStatus,
      fraudReviewStatus: nextReviewStatus,
      fraudDetectedAt: shouldFlag ? (user.fraudDetectedAt ?? now) : user.fraudDetectedAt,
    })
    .where(eq(users.id, userId));

  return { riskScore, riskLevel, flagged: shouldFlag };
}

export interface RecordFraudSignalParams {
  userId: string;
  signalCode: string;
  category: FraudCategory;
  severity: RiskLevel;
  points: number;
  description: string;
  evidence?: Record<string, unknown>;
  dedupeKey: string;
  now?: Date;
}

/**
 * Persists a fraud signal and recalculates user risk inside an existing transaction.
 * Caller MUST already hold a row lock (`FOR UPDATE`) on `users(id)` and follow the
 * global lock order: users -> tap_rate_windows -> coin_transactions -> fraud_events -> admin_audit_logs.
 */
export async function recordFraudSignalInTx(
  tx: DbExecutor,
  params: RecordFraudSignalParams,
): Promise<void> {
  const now = params.now ?? new Date();
  const id = `frd_${crypto.randomBytes(6).toString('hex')}`;
  const evidenceJson = JSON.stringify(params.evidence ?? {});

  // Upsert by (user_id, dedupe_key) and reopen to 'open' if the same signal recurs
  // after prior admin review/dismissal, preserving occurrenceCount & firstDetectedAt.
  await tx
    .insert(fraudEvents)
    .values({
      id,
      userId: params.userId,
      signalCode: params.signalCode,
      category: params.category,
      severity: params.severity,
      points: params.points,
      description: params.description,
      evidenceJson,
      dedupeKey: params.dedupeKey,
      occurrenceCount: 1,
      status: 'open',
      firstDetectedAt: now,
      lastDetectedAt: now,
    })
    .onConflictDoUpdate({
      target: [fraudEvents.userId, fraudEvents.dedupeKey],
      set: {
        status: 'open',
        severity: params.severity,
        points: params.points,
        description: params.description,
        evidenceJson,
        occurrenceCount: sql`${fraudEvents.occurrenceCount} + 1`,
        lastDetectedAt: now,
      },
    });

  await recomputeUserFraudRiskInTx(tx, params.userId, now);
}

export async function recordFraudSignal(params: RecordFraudSignalParams): Promise<void> {
  const now = params.now ?? new Date();

  try {
    await withDbRetry(async () => {
      await withTransactionDeadlockRetry(async () => {
        await db.transaction(async (tx) => {
          // Lock user row first to serialize concurrent fraud signals & admin review actions
          const locked = await tx
            .select({ id: users.id, status: users.status })
            .from(users)
            .where(eq(users.id, params.userId))
            .for('update')
            .limit(1);
          if (!locked[0] || locked[0].status === 'removed') {
            return;
          }

          await recordFraudSignalInTx(tx, { ...params, now });
        });
      }, `recordFraudSignal:${params.signalCode}`);
    }, `recordFraudSignal:${params.signalCode}`);
  } catch (err) {
    console.error('Anti-fraud signal persistence error:', {
      userId: params.userId,
      signalCode: params.signalCode,
      ...safeErrorSummary(err),
    });
    throw new Error('Anti-fraud signalini saqlashda xatolik yuz berdi', { cause: err });
  }
}

export async function recomputeUserFraudRisk(
  userId: string,
  now: Date = new Date(),
): Promise<{ riskScore: number; riskLevel: RiskLevel; flagged: boolean }> {
  try {
    return await withDbRetry(
      () => db.transaction((tx) => recomputeUserFraudRiskInTx(tx, userId, now)),
      'recomputeUserFraudRisk',
    );
  } catch (err) {
    console.error('Anti-fraud risk recalculation error:', {
      userId,
      ...safeErrorSummary(err),
    });
    throw new Error('Xavf darajasini qayta hisoblashda xatolik yuz berdi', { cause: err });
  }
}

export interface AcceptedTapBatchSample {
  ts: number;
  acceptedTaps: number;
}

const TAP_WINDOW_ACCEPTED_LOOKBACK_MS = 90_000;
const TAP_WINDOW_INVALID_LOOKBACK_MS = 30_000;
const TAP_WINDOW_MAX_ACCEPTED_ENTRIES = 80;
const TAP_WINDOW_MAX_INVALID_ENTRIES = 30;
const TAP_WINDOW_TTL_MS = 10 * 60_000;
const TAP_WINDOW_TTL_REFRESH_THRESHOLD_MS = 4 * 60_000;

export function evaluateAcceptedTapAnomalies(params: {
  userId: string;
  acceptedBatches: AcceptedTapBatchSample[];
  nowMs: number;
}): RecordFraudSignalParams[] {
  const cfg = getAntiFraudConfig();
  const nowMs = params.nowMs;
  const nowDate = new Date(nowMs);
  const hourBucket = Math.floor(nowMs / 3_600_000);
  const signals: RecordFraudSignalParams[] = [];

  if (params.acceptedBatches.length === 0) return signals;

  // 1. Check 60s cumulative accepted taps & short-window impossible tap velocity
  const last60s = params.acceptedBatches.filter((b) => b.ts >= nowMs - 60_000);
  const taps60s = last60s.reduce((acc, b) => acc + b.acceptedTaps, 0);
  if (taps60s > cfg.tapLimits.maxTapsPer60s) {
    signals.push({
      userId: params.userId,
      signalCode: 'IMPOSSIBLE_TAP_VELOCITY',
      category: 'tap',
      severity: 'high',
      points: 45,
      description: `1 daqiqada g'ayritabiiy bosish tezligi (${taps60s} ta tap / 60s)`,
      evidence: {
        taps60s,
        limit60s: cfg.tapLimits.maxTapsPer60s,
        batchCount60s: last60s.length,
      },
      dedupeKey: `IMPOSSIBLE_TAP_VELOCITY:${hourBucket}`,
      now: nowDate,
    });
  } else if (params.acceptedBatches.length >= cfg.tapLimits.impossibleVelocityMinBatches) {
    const recentSlice = params.acceptedBatches.slice(-cfg.tapLimits.impossibleVelocityMinBatches);
    const spanMs = Math.max(250, recentSlice[recentSlice.length - 1].ts - recentSlice[0].ts);
    const sumTaps = recentSlice.reduce((acc, b) => acc + b.acceptedTaps, 0);
    const effectiveTps = sumTaps / (spanMs / 1000);
    if (
      spanMs <= 2500 &&
      sumTaps >= cfg.tapLimits.impossibleVelocityMinTaps &&
      effectiveTps > cfg.tapLimits.impossibleVelocityTapsPerSec
    ) {
      signals.push({
        userId: params.userId,
        signalCode: 'IMPOSSIBLE_TAP_VELOCITY',
        category: 'tap',
        severity: 'high',
        points: 40,
        description: `Qisqa oraliqda imkonsiz bosish tezligi (${Math.round(effectiveTps)} tap/soniya, ${sumTaps} ta tap)`,
        evidence: {
          sumTaps,
          spanMs,
          effectiveTps: Number(effectiveTps.toFixed(1)),
          thresholdTps: cfg.tapLimits.impossibleVelocityTapsPerSec,
        },
        dedupeKey: `IMPOSSIBLE_TAP_VELOCITY:${hourBucket}`,
        now: nowDate,
      });
    }
  }

  // 2. Check robotically consistent inter-request timing (auto-clicker / script pattern)
  if (params.acceptedBatches.length >= cfg.tapLimits.botTimingMinSamples) {
    const sample = params.acceptedBatches.slice(-cfg.tapLimits.botTimingMinSamples);
    const gaps: number[] = [];
    for (let i = 1; i < sample.length; i++) {
      gaps.push(sample[i].ts - sample[i - 1].ts);
    }
    const meanGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const stdDev = computeStdDev(gaps);
    const totalSampleTaps = sample.reduce((a, b) => a + b.acceptedTaps, 0);
    const totalSpanSec = Math.max(0.5, (sample[sample.length - 1].ts - sample[0].ts) / 1000);
    const sampleRate = totalSampleTaps / totalSpanSec;
    const batchCounts = sample.map((s) => s.acceptedTaps);
    const identicalCounts5Plus = new Set(batchCounts).size === 1 && batchCounts[0] >= 5;
    const strictRoboticCadence =
      params.acceptedBatches.length >= Math.max(8, cfg.tapLimits.botTimingMinSamples + 2) &&
      meanGap <= 1000 &&
      stdDev <= Math.min(12, cfg.tapLimits.botTimingMaxStdDevMs) &&
      new Set(batchCounts).size === 1;

    if (
      meanGap >= 50 &&
      meanGap < 1500 &&
      stdDev <= cfg.tapLimits.botTimingMaxStdDevMs &&
      (identicalCounts5Plus || sampleRate >= 16 || strictRoboticCadence)
    ) {
      signals.push({
        userId: params.userId,
        signalCode: 'CONSISTENT_BOT_TIMING',
        category: 'tap',
        severity: 'medium',
        points: 35,
        description: `Avtoklikerga xos bir xil vaqt oralig'i aniqlandi (±${stdDev.toFixed(1)} ms, o'rtacha ${Math.round(meanGap)} ms)`,
        evidence: {
          samples: sample.length,
          meanGapMs: Math.round(meanGap),
          stdDevMs: Number(stdDev.toFixed(2)),
          identicalCounts: new Set(batchCounts).size === 1,
          sampleRateTps: Number(sampleRate.toFixed(1)),
        },
        dedupeKey: `CONSISTENT_BOT_TIMING:${hourBucket}`,
        now: nowDate,
      });
    }
  }

  return signals;
}

function toNumberArray(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const item of raw) {
    const n = Number(item);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

function resolveCoarseWindowExpiry(
  existingExpiresAt: Date | string | null | undefined,
  nowMs: number,
): Date {
  if (existingExpiresAt) {
    const parsed =
      existingExpiresAt instanceof Date ? existingExpiresAt : new Date(existingExpiresAt);
    if (
      Number.isFinite(parsed.getTime()) &&
      parsed.getTime() >= nowMs + TAP_WINDOW_TTL_REFRESH_THRESHOLD_MS
    ) {
      return parsed;
    }
  }
  return new Date(nowMs + TAP_WINDOW_TTL_MS);
}

export type SharedTapWindowOutcome =
  | {
      allowed: true;
      reqCount: number;
      acceptedBatches: AcceptedTapBatchSample[];
    }
  | {
      allowed: false;
      retryAfterSec: number;
      observedRequests: number;
    };

export interface RawTapWindowRow {
  reqTs: unknown;
  acceptedTs: unknown;
  acceptedCounts: unknown;
  invalidTs: unknown;
  expiresAt: Date | string | null | undefined;
}

export interface ComputedTapWindowState {
  allowed: boolean;
  retryAfterSec: number;
  observedRequests: number;
  shouldWrite: boolean;
  reqTs: number[];
  acceptedTs: number[];
  acceptedCounts: number[];
  invalidTs: number[];
  expiresAt: Date;
  acceptedBatches: AcceptedTapBatchSample[];
}

export function computeTapWindowEvaluation(
  existing: RawTapWindowRow | null | undefined,
  params: {
    nowMs: number;
    acceptedTaps: number;
  },
): ComputedTapWindowState {
  const cfg = getAntiFraudConfig();
  const nowMs = params.nowMs;
  const reqCutoff = nowMs - cfg.tapLimits.rateWindowMs;
  const acceptedCutoff = nowMs - TAP_WINDOW_ACCEPTED_LOOKBACK_MS;
  const invalidCutoff = nowMs - TAP_WINDOW_INVALID_LOOKBACK_MS;

  const reqTs = toNumberArray(existing?.reqTs).filter((t) => t > reqCutoff);
  const rawAcceptedTs = toNumberArray(existing?.acceptedTs);
  const rawAcceptedCounts = toNumberArray(existing?.acceptedCounts);
  const pairLen = Math.min(rawAcceptedTs.length, rawAcceptedCounts.length);
  const acceptedBatches: AcceptedTapBatchSample[] = [];
  for (let i = 0; i < pairLen; i++) {
    if (rawAcceptedTs[i] > acceptedCutoff && rawAcceptedCounts[i] > 0) {
      acceptedBatches.push({ ts: rawAcceptedTs[i], acceptedTaps: rawAcceptedCounts[i] });
    }
  }
  const invalidTs = toNumberArray(existing?.invalidTs)
    .filter((t) => t > invalidCutoff)
    .slice(-TAP_WINDOW_MAX_INVALID_ENTRIES);

  const nextExpiresAt = resolveCoarseWindowExpiry(existing?.expiresAt, nowMs);

  if (reqTs.length >= cfg.tapLimits.maxRequestsPerWindow) {
    const oldest = reqTs[0] ?? nowMs;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldest + cfg.tapLimits.rateWindowMs - nowMs) / 1000),
    );
    const boundedReqTs = reqTs.slice(-cfg.tapLimits.maxRequestsPerWindow);
    const boundedAccepted = acceptedBatches.slice(-TAP_WINDOW_MAX_ACCEPTED_ENTRIES);

    return {
      allowed: false,
      retryAfterSec,
      observedRequests: boundedReqTs.length,
      shouldWrite: Boolean(existing),
      reqTs: boundedReqTs,
      acceptedTs: boundedAccepted.map((b) => b.ts),
      acceptedCounts: boundedAccepted.map((b) => b.acceptedTaps),
      invalidTs,
      expiresAt: nextExpiresAt,
      acceptedBatches: boundedAccepted,
    };
  }

  reqTs.push(nowMs);
  const boundedReqTs = reqTs.slice(-cfg.tapLimits.maxRequestsPerWindow);

  if (params.acceptedTaps > 0) {
    acceptedBatches.push({ ts: nowMs, acceptedTaps: params.acceptedTaps });
  }
  const boundedAccepted = acceptedBatches.slice(-TAP_WINDOW_MAX_ACCEPTED_ENTRIES);

  return {
    allowed: true,
    retryAfterSec: 0,
    observedRequests: boundedReqTs.length,
    shouldWrite: true,
    reqTs: boundedReqTs,
    acceptedTs: boundedAccepted.map((b) => b.ts),
    acceptedCounts: boundedAccepted.map((b) => b.acceptedTaps),
    invalidTs,
    expiresAt: nextExpiresAt,
    acceptedBatches: boundedAccepted,
  };
}

/**
 * Evaluates and updates the shared PostgreSQL sliding window in `tap_rate_windows`
 * inside an active transaction that ALREADY holds `users(id) FOR UPDATE`.
 * Lock order preserved: users -> tap_rate_windows -> (caller: coin_transactions) -> fraud_events.
 */
export async function evaluateAndUpdateTapWindowInTx(
  tx: DbExecutor,
  params: {
    userId: string;
    nowMs: number;
    acceptedTaps: number;
  },
): Promise<SharedTapWindowOutcome> {
  const existingRows = await tx
    .select()
    .from(tapRateWindows)
    .where(eq(tapRateWindows.userId, params.userId))
    .for('update')
    .limit(1);
  const existing = existingRows[0];

  const evaluated = computeTapWindowEvaluation(existing, params);

  if (!evaluated.allowed) {
    if (evaluated.shouldWrite) {
      await tx
        .update(tapRateWindows)
        .set({
          reqTs: evaluated.reqTs,
          acceptedTs: evaluated.acceptedTs,
          acceptedCounts: evaluated.acceptedCounts,
          invalidTs: evaluated.invalidTs,
          expiresAt: evaluated.expiresAt,
        })
        .where(eq(tapRateWindows.userId, params.userId));
    }

    return {
      allowed: false,
      retryAfterSec: evaluated.retryAfterSec,
      observedRequests: evaluated.observedRequests,
    };
  }

  await tx
    .insert(tapRateWindows)
    .values({
      userId: params.userId,
      reqTs: evaluated.reqTs,
      acceptedTs: evaluated.acceptedTs,
      acceptedCounts: evaluated.acceptedCounts,
      invalidTs: evaluated.invalidTs,
      expiresAt: evaluated.expiresAt,
    })
    .onConflictDoUpdate({
      target: tapRateWindows.userId,
      set: {
        reqTs: evaluated.reqTs,
        acceptedTs: evaluated.acceptedTs,
        acceptedCounts: evaluated.acceptedCounts,
        invalidTs: evaluated.invalidTs,
        expiresAt: evaluated.expiresAt,
      },
    });

  return {
    allowed: true,
    reqCount: evaluated.reqTs.length,
    acceptedBatches: evaluated.acceptedBatches,
  };
}

/**
 * Records a malformed/forged tap payload attempt in `tap_rate_windows.invalid_ts`
 * inside a single transaction following strict lock order:
 * users (FOR UPDATE) -> tap_rate_windows -> fraud_events (if burst threshold reached).
 * Locking `users` first prevents FK `FOR KEY SHARE` deadlock against concurrent valid taps.
 */
export async function recordTapInvalidAttempt(params: {
  userId: string;
  requestedTaps: number;
  nowMs?: number;
}): Promise<void> {
  const nowMs = params.nowMs ?? Date.now();
  if (getRateLimiterStoreMode() === 'memory') {
    await recordTapBehaviorObservation({
      userId: params.userId,
      requestedTaps: params.requestedTaps,
      acceptedTaps: 0,
      rejectedReason: 'invalid_payload',
      nowMs,
    });
    return;
  }

  const cfg = getAntiFraudConfig();
  const reqCutoff = nowMs - cfg.tapLimits.rateWindowMs;
  const acceptedCutoff = nowMs - TAP_WINDOW_ACCEPTED_LOOKBACK_MS;
  const invalidCutoff = nowMs - TAP_WINDOW_INVALID_LOOKBACK_MS;
  const hourBucket = Math.floor(nowMs / 3_600_000);

  try {
    await withDbRetry(async () => {
      await withTransactionDeadlockRetry(async () => {
        await db.transaction(async (tx) => {
          // Lock 1: users (FOR UPDATE) MUST precede tap_rate_windows due to FK users(id)
          const userRows = await tx
            .select({ id: users.id, status: users.status })
            .from(users)
            .where(eq(users.id, params.userId))
            .for('update')
            .limit(1);
          if (!userRows[0] || userRows[0].status === 'removed') {
            return;
          }

          // Lock 2: tap_rate_windows
          const existingRows = await tx
            .select()
            .from(tapRateWindows)
            .where(eq(tapRateWindows.userId, params.userId))
            .for('update')
            .limit(1);
          const existing = existingRows[0];

          const reqTs = toNumberArray(existing?.reqTs)
            .filter((t) => t > reqCutoff)
            .slice(-cfg.tapLimits.maxRequestsPerWindow);

          const rawAcceptedTs = toNumberArray(existing?.acceptedTs);
          const rawAcceptedCounts = toNumberArray(existing?.acceptedCounts);
          const pairLen = Math.min(rawAcceptedTs.length, rawAcceptedCounts.length);
          const acceptedBatches: AcceptedTapBatchSample[] = [];
          for (let i = 0; i < pairLen; i++) {
            if (rawAcceptedTs[i] > acceptedCutoff && rawAcceptedCounts[i] > 0) {
              acceptedBatches.push({ ts: rawAcceptedTs[i], acceptedTaps: rawAcceptedCounts[i] });
            }
          }
          const boundedAccepted = acceptedBatches.slice(-TAP_WINDOW_MAX_ACCEPTED_ENTRIES);

          const invalidTs = toNumberArray(existing?.invalidTs).filter((t) => t > invalidCutoff);
          invalidTs.push(nowMs);
          const boundedInvalidTs = invalidTs.slice(-TAP_WINDOW_MAX_INVALID_ENTRIES);
          const nextExpiresAt = resolveCoarseWindowExpiry(existing?.expiresAt, nowMs);

          await tx
            .insert(tapRateWindows)
            .values({
              userId: params.userId,
              reqTs,
              acceptedTs: boundedAccepted.map((b) => b.ts),
              acceptedCounts: boundedAccepted.map((b) => b.acceptedTaps),
              invalidTs: boundedInvalidTs,
              expiresAt: nextExpiresAt,
            })
            .onConflictDoUpdate({
              target: tapRateWindows.userId,
              set: {
                reqTs,
                acceptedTs: boundedAccepted.map((b) => b.ts),
                acceptedCounts: boundedAccepted.map((b) => b.acceptedTaps),
                invalidTs: boundedInvalidTs,
                expiresAt: nextExpiresAt,
              },
            });

          // Lock 4: fraud_events (conditional)
          if (boundedInvalidTs.length >= cfg.tapLimits.invalidBurstThreshold) {
            await recordFraudSignalInTx(tx, {
              userId: params.userId,
              signalCode: 'INVALID_TAP_SPAM_BURST',
              category: 'tap',
              severity: 'medium',
              points: 30,
              description: `Noto'g'ri yoki soxta tap so'rovlarining ketma-ket oqimi (${boundedInvalidTs.length} marta / 30s)`,
              evidence: {
                rejectedCount30s: boundedInvalidTs.length,
                lastReason: 'invalid_payload',
                requestedTaps: params.requestedTaps,
              },
              dedupeKey: `INVALID_TAP_SPAM_BURST:${hourBucket}`,
              now: new Date(nowMs),
            });
          }
        });
      }, 'recordTapInvalidAttempt');
    }, 'recordTapInvalidAttempt');
  } catch (err) {
    console.error('recordTapInvalidAttempt error:', {
      userId: params.userId,
      ...safeErrorSummary(err),
    });
    throw new Error('Anti-fraud signalini saqlashda xatolik yuz berdi', { cause: err });
  }
}

export async function cleanupExpiredTapRateWindows(batchLimit = 500): Promise<number> {
  if (getRateLimiterStoreMode() !== 'postgres') return 0;
  const safeLimit = Math.min(Math.max(1, Math.floor(batchLimit)), 2000);
  const res = await db.execute(sql`
    DELETE FROM tap_rate_windows
    WHERE user_id IN (
      SELECT user_id
      FROM tap_rate_windows
      WHERE expires_at < NOW()
      ORDER BY expires_at ASC
      LIMIT ${safeLimit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING user_id
  `);
  return res.rows.length;
}

/**
 * Analyzes real-time tap requests in memory rollback mode (or direct observation helper):
 * - Legitimate fast 2-finger human tapping within energy bounds
 * - Network delays & idempotent batchId retries (ignored here)
 * - Normal energy_depleted responses (NEVER treated as malformed payloads)
 */
export async function recordTapBehaviorObservation(params: {
  userId: string;
  requestedTaps: number;
  acceptedTaps: number;
  isDuplicate?: boolean;
  rejectedReason?: 'rate_limit' | 'invalid_payload' | 'energy_depleted';
  batchId?: string | null;
  nowMs?: number;
}): Promise<void> {
  if (params.isDuplicate) return;

  const nowMs = params.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const hourBucket = Math.floor(nowMs / 3_600_000);
  const cfg = getAntiFraudConfig();
  const w = getUserTapWindow(params.userId);

  if (params.rejectedReason === 'rate_limit') {
    await recordFraudSignal({
      userId: params.userId,
      signalCode: 'SUSPICIOUS_TAP_BURST',
      category: 'tap',
      severity: 'medium',
      points: 30,
      description: `Qisqa vaqtda haddan tashqari ko'p tap so'rovlari (${cfg.tapLimits.maxRequestsPerWindow}+ / 10s)`,
      evidence: {
        windowMs: cfg.tapLimits.rateWindowMs,
        limit: cfg.tapLimits.maxRequestsPerWindow,
        observedRequests: w.requests.length,
      },
      dedupeKey: `SUSPICIOUS_TAP_BURST:${hourBucket}`,
      now: nowDate,
    });
    return;
  }

  // Normal energy exhaustion is legitimate player behavior and MUST NEVER trigger fraud flags
  if (params.rejectedReason === 'energy_depleted') {
    return;
  }

  // Track ONLY genuinely malformed or forged payloads (out-of-range counts, invalid batchId, etc.)
  if (params.rejectedReason === 'invalid_payload') {
    w.rejectedTimestamps = w.rejectedTimestamps.filter((t) => t > nowMs - 30_000);
    w.rejectedTimestamps.push(nowMs);
    if (w.rejectedTimestamps.length >= cfg.tapLimits.invalidBurstThreshold) {
      await recordFraudSignal({
        userId: params.userId,
        signalCode: 'INVALID_TAP_SPAM_BURST',
        category: 'tap',
        severity: 'medium',
        points: 30,
        description: `Noto'g'ri yoki soxta tap so'rovlarining ketma-ket oqimi (${w.rejectedTimestamps.length} marta / 30s)`,
        evidence: {
          rejectedCount30s: w.rejectedTimestamps.length,
          lastReason: params.rejectedReason,
          requestedTaps: params.requestedTaps,
        },
        dedupeKey: `INVALID_TAP_SPAM_BURST:${hourBucket}`,
        now: nowDate,
      });
    }
    return;
  }

  if (params.acceptedTaps <= 0) return;

  w.acceptedBatches = w.acceptedBatches.filter((b) => b.ts > nowMs - 90_000);
  w.acceptedBatches.push({
    ts: nowMs,
    requestedTaps: params.requestedTaps,
    acceptedTaps: params.acceptedTaps,
    batchId: params.batchId ?? null,
  });

  const signals = evaluateAcceptedTapAnomalies({
    userId: params.userId,
    acceptedBatches: w.acceptedBatches,
    nowMs,
  });
  for (const sig of signals) {
    await recordFraudSignal(sig);
  }
}

/**
 * Evaluates referral fraud signals for a specific referrer after a referral registration.
 * Strictly NEVER flags a user solely because of a shared IP/device fingerprint.
 */
export async function evaluateReferralFraudForReferrer(
  referrerUserId: string,
  now: Date = new Date(),
): Promise<void> {
  try {
    const cfg = getAntiFraudConfig();
    const hourBucket = Math.floor(now.getTime() / 3_600_000);

    const referrerRows = await db
      .select()
      .from(users)
      .where(eq(users.id, referrerUserId))
      .limit(1);
    const referrer = referrerRows[0];
    if (!referrer || isAuthorizedAdminTelegramId(referrer.telegramId)) return;

    const refRows = await db
      .select({
        id: referrals.id,
        referredUserId: referrals.referredUserId,
        rewardAmount: referrals.rewardAmount,
        rewardStatus: referrals.rewardStatus,
        createdAt: referrals.createdAt,
        isTelegramVerified: users.isTelegramVerified,
        deviceFingerprint: users.deviceFingerprint,
        totalTaps: users.totalTaps,
        status: users.status,
      })
      .from(referrals)
      .innerJoin(users, eq(users.id, referrals.referredUserId))
      .where(eq(referrals.referrerUserId, referrerUserId));

    if (refRows.length === 0) return;

    const nowMs = now.getTime();
    const shortRefs = refRows.filter(
      (r) => nowMs - r.createdAt.getTime() <= cfg.referralLimits.burstWindowShortMs,
    );
    const hourRefs = refRows.filter(
      (r) => nowMs - r.createdAt.getTime() <= cfg.referralLimits.burstWindowHourMs,
    );

    if (
      shortRefs.length >= cfg.referralLimits.burstShortCount ||
      hourRefs.length >= cfg.referralLimits.burstHourCount
    ) {
      const relevant =
        shortRefs.length >= cfg.referralLimits.burstShortCount ? shortRefs : hourRefs;
      const unverifiedInBurst = relevant.filter((r) => !r.isTelegramVerified).length;
      const severity: RiskLevel = unverifiedInBurst >= 2 ? 'high' : 'medium';
      const points = unverifiedInBurst >= 2 ? 45 : 35;

      await recordFraudSignal({
        userId: referrerUserId,
        signalCode: 'REFERRAL_BURST',
        category: 'referral',
        severity,
        points,
        description:
          shortRefs.length >= cfg.referralLimits.burstShortCount
            ? `10 daqiqa ichida keskin referal oqimi (${shortRefs.length} ta taklif)`
            : `1 soat ichida yuqori referal oqimi (${hourRefs.length} ta taklif)`,
        evidence: {
          shortWindowCount: shortRefs.length,
          hourWindowCount: hourRefs.length,
          unverifiedInBurst,
        },
        dedupeKey: `REFERRAL_BURST:${hourBucket}`,
        now,
      });
    }

    // Corroborated suspicious registration pattern:
    // ONLY triggers when multiple referred accounts share referrer's fingerprint AND are unverified or zero-tap clones
    if (referrer.deviceFingerprint) {
      const sameFpLowActivity = refRows.filter(
        (r) =>
          r.deviceFingerprint === referrer.deviceFingerprint &&
          (!r.isTelegramVerified || r.totalTaps === 0),
      );
      if (sameFpLowActivity.length >= 2) {
        await recordFraudSignal({
          userId: referrerUserId,
          signalCode: 'SUSPICIOUS_REFERRAL_PATTERN',
          category: 'referral',
          severity: 'medium',
          points: 35,
          description: `Bir xil tarmoq va faolliksiz/tasdiqlanmagan takliflar kombinatsiyasi (${sameFpLowActivity.length} ta referal)`,
          evidence: {
            matchedCount: sameFpLowActivity.length,
            note: 'Shared fingerprint alone does not flag without zero-activity/unverified corroboration',
          },
          dedupeKey: `SUSPICIOUS_REFERRAL_PATTERN:${hourBucket}`,
          now,
        });
      }
    }
  } catch (err) {
    console.error('evaluateReferralFraudForReferrer warning:', {
      referrerUserId,
      ...safeErrorSummary(err),
    });
  }
}

export interface AdminFraudSignalItem {
  id: string;
  signalCode: string;
  category: string;
  severity: RiskLevel;
  points: number;
  description: string;
  occurrenceCount: number;
  status: 'open' | 'reviewed' | 'dismissed';
  firstDetectedAt: string;
  lastDetectedAt: string;
  evidence: Record<string, unknown>;
}

export interface AdminFraudCaseRecord {
  userId: string;
  displayName: string;
  username: string | null;
  telegramId: string | null;
  isTelegramVerified: boolean;
  status: 'active' | 'flagged' | 'suspended' | 'removed';
  riskScore: number;
  riskLevel: RiskLevel;
  reviewStatus: FraudReviewStatus;
  detectedAt: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  rewardRestriction: RewardRestrictionInfo | null;
  flagReasons: ExplainableSignal[];
  signals: AdminFraudSignalItem[];
  activitySummary: {
    balance: number;
    totalEarned: number;
    totalTaps: number;
    dailyStreak: number;
    totalReferrals: number;
    creditedReferrals: number;
    totalClaimsCount: number;
    createdAt: string;
    lastActiveAt: string;
  };
}

export interface AdminFraudOverviewResponse {
  thresholds: ReturnType<typeof getAntiFraudConfig>['riskThresholds'];
  tapLimits: ReturnType<typeof getAntiFraudConfig>['tapLimits'];
  referralLimits: ReturnType<typeof getAntiFraudConfig>['referralLimits'];
  counts: {
    totalCases: number;
    pending: number;
    reviewed: number;
    dismissed: number;
    restricted: number;
    restored: number;
    highRisk: number;
    mediumRisk: number;
    lowRisk: number;
  };
  cases: AdminFraudCaseRecord[];
}

export async function getAdminFraudCasesOverview(): Promise<AdminFraudOverviewResponse> {
  const now = new Date();
  const cfg = getAntiFraudConfig();

  const [allUsers, allEvents, allReferrals, claimCountsRows] = await Promise.all([
    db.select().from(users).where(ne(users.status, 'removed')),
    db.select().from(fraudEvents).orderBy(desc(fraudEvents.lastDetectedAt)),
    db.select().from(referrals),
    db
      .select({
        userId: rewardClaims.userId,
        cnt: sql<number>`count(*)::int`,
      })
      .from(rewardClaims)
      .groupBy(rewardClaims.userId),
  ]);

  const eventsByUser = new Map<string, FraudEventRecord[]>();
  for (const ev of allEvents) {
    const arr = eventsByUser.get(ev.userId) ?? [];
    arr.push(ev);
    eventsByUser.set(ev.userId, arr);
  }

  const refCountsByUser = new Map<string, { total: number; credited: number }>();
  for (const r of allReferrals) {
    const cur = refCountsByUser.get(r.referrerUserId) ?? { total: 0, credited: 0 };
    cur.total += 1;
    if (r.rewardStatus === 'credited') cur.credited += 1;
    refCountsByUser.set(r.referrerUserId, cur);
  }

  const claimCountByUser = new Map<string, number>();
  for (const row of claimCountsRows) {
    claimCountByUser.set(row.userId, Number(row.cnt));
  }

  const cases: AdminFraudCaseRecord[] = [];

  for (const u of allUsers) {
    if (isAuthorizedAdminTelegramId(u.telegramId)) continue;

    const userEvents = eventsByUser.get(u.id) ?? [];
    let parsedReasons: ExplainableSignal[] = [];
    try {
      parsedReasons = JSON.parse(u.flagReasons || '[]');
    } catch {
      parsedReasons = [];
    }

    const restriction = getActiveRewardRestriction(u, now);
    const hasCaseActivity =
      u.riskScore > 0 ||
      parsedReasons.length > 0 ||
      userEvents.length > 0 ||
      u.status === 'flagged' ||
      u.status === 'suspended' ||
      u.fraudReviewStatus !== 'none' ||
      restriction !== null;

    if (!hasCaseActivity) continue;

    const riskLevel = computeRiskLevel(u.riskScore);
    const effectiveReviewStatus: FraudReviewStatus = restriction
      ? 'restricted'
      : u.fraudReviewStatus !== 'none'
        ? (u.fraudReviewStatus as FraudReviewStatus)
        : u.status === 'flagged'
          ? 'pending'
          : 'none';

    const earliestSignalTime =
      userEvents.length > 0
        ? userEvents.reduce(
            (min, ev) => (ev.firstDetectedAt < min ? ev.firstDetectedAt : min),
            userEvents[0].firstDetectedAt,
          )
        : null;

    const refStats = refCountsByUser.get(u.id) ?? { total: 0, credited: 0 };

    cases.push({
      userId: u.id,
      displayName: u.firstName,
      username: u.username,
      telegramId: u.telegramId,
      isTelegramVerified: u.isTelegramVerified,
      status: u.status as 'active' | 'flagged' | 'suspended' | 'removed',
      riskScore: u.riskScore,
      riskLevel,
      reviewStatus: effectiveReviewStatus,
      detectedAt: (u.fraudDetectedAt ?? earliestSignalTime)?.toISOString() ?? null,
      reviewedAt: u.fraudReviewedAt ? u.fraudReviewedAt.toISOString() : null,
      reviewedBy: u.fraudReviewedBy ?? null,
      rewardRestriction: restriction,
      flagReasons: parsedReasons,
      signals: userEvents.slice(0, 25).map((ev) => {
        let evidence: Record<string, unknown> = {};
        try {
          evidence = JSON.parse(ev.evidenceJson || '{}');
        } catch {
          evidence = {};
        }
        return {
          id: ev.id,
          signalCode: ev.signalCode,
          category: ev.category,
          severity: (ev.severity as RiskLevel) || 'low',
          points: ev.points,
          description: ev.description,
          occurrenceCount: ev.occurrenceCount,
          status: ev.status as 'open' | 'reviewed' | 'dismissed',
          firstDetectedAt: ev.firstDetectedAt.toISOString(),
          lastDetectedAt: ev.lastDetectedAt.toISOString(),
          evidence,
        };
      }),
      activitySummary: {
        balance: u.balance,
        totalEarned: u.totalEarned,
        totalTaps: u.totalTaps,
        dailyStreak: u.dailyStreak,
        totalReferrals: refStats.total,
        creditedReferrals: refStats.credited,
        totalClaimsCount: claimCountByUser.get(u.id) ?? 0,
        createdAt: u.createdAt.toISOString(),
        lastActiveAt: u.lastActiveAt.toISOString(),
      },
    });
  }

  // Sort: restricted/pending first, then highest risk score, then newest detection
  const priorityRank: Record<FraudReviewStatus, number> = {
    pending: 0,
    restricted: 1,
    reviewed: 2,
    none: 3,
    restored: 4,
    dismissed: 5,
  };
  cases.sort((a, b) => {
    const pDiff = (priorityRank[a.reviewStatus] ?? 9) - (priorityRank[b.reviewStatus] ?? 9);
    if (pDiff !== 0) return pDiff;
    if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
    const bTime = b.detectedAt ? Date.parse(b.detectedAt) : 0;
    const aTime = a.detectedAt ? Date.parse(a.detectedAt) : 0;
    return bTime - aTime;
  });

  return {
    thresholds: cfg.riskThresholds,
    tapLimits: cfg.tapLimits,
    referralLimits: cfg.referralLimits,
    counts: {
      totalCases: cases.length,
      pending: cases.filter((c) => c.reviewStatus === 'pending').length,
      reviewed: cases.filter((c) => c.reviewStatus === 'reviewed').length,
      dismissed: cases.filter((c) => c.reviewStatus === 'dismissed').length,
      restricted: cases.filter((c) => c.rewardRestriction?.active).length,
      restored: cases.filter((c) => c.reviewStatus === 'restored').length,
      highRisk: cases.filter((c) => c.riskLevel === 'high').length,
      mediumRisk: cases.filter((c) => c.riskLevel === 'medium').length,
      lowRisk: cases.filter((c) => c.riskLevel === 'low').length,
    },
    cases,
  };
}

export async function markFraudCaseReviewed(
  userId: string,
  adminActor: string,
  note?: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const now = new Date();
  const cleanNote = typeof note === 'string' ? note.trim().slice(0, 240) : '';

  try {
    return await withDbRetry(async () => {
      return await withTransactionDeadlockRetry(async () => {
        return await db.transaction(async (tx) => {
          const rows = await tx
            .select()
            .from(users)
            .where(eq(users.id, userId))
            .for('update')
            .limit(1);
          const user = rows[0];
          if (!user || user.status === 'removed') {
            return { ok: false as const, status: 404, error: 'Foydalanuvchi topilmadi' };
          }

          await tx
            .update(fraudEvents)
            .set({ status: 'reviewed' })
            .where(and(eq(fraudEvents.userId, user.id), eq(fraudEvents.status, 'open')));

          await tx
            .update(users)
            .set({
              fraudReviewStatus: getActiveRewardRestriction(user, now) ? 'restricted' : 'reviewed',
              fraudReviewedAt: now,
              fraudReviewedBy: adminActor,
            })
            .where(eq(users.id, user.id));

          await recomputeUserFraudRiskInTx(tx, user.id, now);

          await tx.insert(adminAuditLogs).values({
            id: `aud_${crypto.randomBytes(6).toString('hex')}`,
            adminActor,
            action: 'FRAUD_CASE_REVIEWED',
            targetUserId: user.id,
            details: JSON.stringify({
              firstName: user.firstName,
              riskScore: user.riskScore,
              note: cleanNote,
              preservedBalance: user.balance,
            }),
            createdAt: now,
          });

          return { ok: true as const };
        });
      }, 'markFraudCaseReviewed');
    }, 'markFraudCaseReviewed');
  } catch (err) {
    console.error('markFraudCaseReviewed error:', { userId, ...safeErrorSummary(err) });
    throw new Error("Anti-fraud holatini ko'rib chiqilgan deb belgilashda xatolik", { cause: err });
  }
}

export async function dismissFraudCase(
  userId: string,
  adminActor: string,
  note?: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const now = new Date();
  const cleanNote = typeof note === 'string' ? note.trim().slice(0, 240) : '';

  try {
    const res = await withDbRetry(async () => {
      return await withTransactionDeadlockRetry(async () => {
        return await db.transaction(async (tx) => {
          // Lock 1: users
          const rows = await tx
            .select()
            .from(users)
            .where(eq(users.id, userId))
            .for('update')
            .limit(1);
          const user = rows[0];
          if (!user || user.status === 'removed') {
            return { ok: false as const, status: 404, error: 'Foydalanuvchi topilmadi' };
          }

          // Lock 2: tap_rate_windows (strictly BEFORE fraud_events to preserve global lock order)
          if (getRateLimiterStoreMode() === 'postgres') {
            await tx.delete(tapRateWindows).where(eq(tapRateWindows.userId, user.id));
          }

          // Lock 4: fraud_events
          await tx
            .update(fraudEvents)
            .set({ status: 'dismissed' })
            .where(
              and(eq(fraudEvents.userId, user.id), inArray(fraudEvents.status, ['open', 'reviewed'])),
            );

          await tx
            .update(users)
            .set({
              status:
                user.status === 'flagged' || user.status === 'suspended' ? 'active' : user.status,
              riskScore: 0,
              flagReasons: '[]',
              rewardRestrictedUntil: null,
              rewardRestrictionReason: null,
              fraudReviewStatus: 'dismissed',
              fraudReviewedAt: now,
              fraudReviewedBy: adminActor,
            })
            .where(eq(users.id, user.id));

          // Lock 5: admin_audit_logs
          await tx.insert(adminAuditLogs).values({
            id: `aud_${crypto.randomBytes(6).toString('hex')}`,
            adminActor,
            action: 'FRAUD_FALSE_POSITIVE_DISMISSED',
            targetUserId: user.id,
            details: JSON.stringify({
              firstName: user.firstName,
              previousStatus: user.status,
              previousRiskScore: user.riskScore,
              note: cleanNote,
              preservedBalance: user.balance,
            }),
            createdAt: now,
          });

          return { ok: true as const };
        });
      }, 'dismissFraudCase');
    }, 'dismissFraudCase');

    if (res.ok) {
      clearTapDetectionMemoryForUser(userId);
    }
    return res;
  } catch (err) {
    console.error('dismissFraudCase error:', { userId, ...safeErrorSummary(err) });
    throw new Error('Soxta signalni bekor qilishda xatolik', { cause: err });
  }
}

export async function applyTemporaryRewardRestriction(params: {
  userId: string;
  adminActor: string;
  reason: string;
  durationHours: number;
}): Promise<{ ok: true; restrictedUntil: string } | { ok: false; status: number; error: string }> {
  const cleanReason = params.reason.trim().slice(0, 240);
  if (cleanReason.length < 3) {
    return {
      ok: false,
      status: 400,
      error: "Vaqtincha cheklash uchun aniq sabab yozing (kamida 3 ta belgi)",
    };
  }
  const hours = Math.floor(Number(params.durationHours));
  if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
    return {
      ok: false,
      status: 400,
      error: "Cheklov muddati 1 soatdan 720 soatgacha (30 kun) bo'lishi kerak",
    };
  }

  const now = new Date();
  const restrictedUntil = new Date(now.getTime() + hours * 3_600_000);

  try {
    return await withDbRetry(async () => {
      return await withTransactionDeadlockRetry(async () => {
        return await db.transaction(async (tx) => {
          const rows = await tx
            .select()
            .from(users)
            .where(eq(users.id, params.userId))
            .for('update')
            .limit(1);
          const user = rows[0];
          if (!user || user.status === 'removed') {
            return { ok: false as const, status: 404, error: 'Foydalanuvchi topilmadi' };
          }
          if (isAuthorizedAdminTelegramId(user.telegramId)) {
            return { ok: false as const, status: 400, error: 'Admin hisobini cheklash taqiqlangan' };
          }

          await tx
            .update(users)
            .set({
              rewardRestrictedUntil: restrictedUntil,
              rewardRestrictionReason: cleanReason,
              fraudReviewStatus: 'restricted',
              fraudReviewedAt: now,
              fraudReviewedBy: params.adminActor,
            })
            .where(eq(users.id, user.id));

          await tx.insert(adminAuditLogs).values({
            id: `aud_${crypto.randomBytes(6).toString('hex')}`,
            adminActor: params.adminActor,
            action: 'USER_REWARD_RESTRICTED',
            targetUserId: user.id,
            details: JSON.stringify({
              firstName: user.firstName,
              reason: cleanReason,
              durationHours: hours,
              restrictedUntil: restrictedUntil.toISOString(),
              preservedBalance: user.balance,
            }),
            createdAt: now,
          });

          return { ok: true as const, restrictedUntil: restrictedUntil.toISOString() };
        });
      }, 'applyTemporaryRewardRestriction');
    }, 'applyTemporaryRewardRestriction');
  } catch (err) {
    console.error('applyTemporaryRewardRestriction error:', {
      userId: params.userId,
      ...safeErrorSummary(err),
    });
    throw new Error("Vaqtinchalik cheklov qo'llashda xatolik", { cause: err });
  }
}

export async function restoreFraudRestrictedAccess(
  userId: string,
  adminActor: string,
  note?: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const now = new Date();
  const cleanNote = typeof note === 'string' ? note.trim().slice(0, 240) : '';

  try {
    const res = await withDbRetry(async () => {
      return await withTransactionDeadlockRetry(async () => {
        return await db.transaction(async (tx) => {
          // Lock 1: users
          const rows = await tx
            .select()
            .from(users)
            .where(eq(users.id, userId))
            .for('update')
            .limit(1);
          const user = rows[0];
          if (!user || user.status === 'removed') {
            return { ok: false as const, status: 404, error: 'Foydalanuvchi topilmadi' };
          }

          // Lock 2: tap_rate_windows (strictly BEFORE fraud_events to preserve global lock order)
          if (getRateLimiterStoreMode() === 'postgres') {
            await tx.delete(tapRateWindows).where(eq(tapRateWindows.userId, user.id));
          }

          // Lock 4: fraud_events
          // Preserve historical fraud_events records (timestamps & occurrence counts) while clearing
          // active score so a restored user remains active unless a new/repeated signal arrives.
          await tx
            .update(fraudEvents)
            .set({ status: 'dismissed' })
            .where(
              and(eq(fraudEvents.userId, user.id), inArray(fraudEvents.status, ['open', 'reviewed'])),
            );

          await tx
            .update(users)
            .set({
              status: 'active',
              riskScore: 0,
              flagReasons: '[]',
              rewardRestrictedUntil: null,
              rewardRestrictionReason: null,
              fraudReviewStatus: 'restored',
              fraudReviewedAt: now,
              fraudReviewedBy: adminActor,
            })
            .where(eq(users.id, user.id));

          // Lock 5: admin_audit_logs
          await tx.insert(adminAuditLogs).values({
            id: `aud_${crypto.randomBytes(6).toString('hex')}`,
            adminActor,
            action: 'USER_ACCESS_RESTORED',
            targetUserId: user.id,
            details: JSON.stringify({
              firstName: user.firstName,
              previousStatus: user.status,
              previousRestrictionReason: user.rewardRestrictionReason,
              note: cleanNote,
              preservedBalance: user.balance,
            }),
            createdAt: now,
          });

          return { ok: true as const };
        });
      }, 'restoreFraudRestrictedAccess');
    }, 'restoreFraudRestrictedAccess');

    if (res.ok) {
      clearTapDetectionMemoryForUser(userId);
    }
    return res;
  } catch (err) {
    console.error('restoreFraudRestrictedAccess error:', { userId, ...safeErrorSummary(err) });
    throw new Error('Foydalanuvchi ruxsatini tiklashda xatolik', { cause: err });
  }
}
