import crypto from 'node:crypto';
import { asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db, withDbRetry, withTransactionDeadlockRetry } from './index.ts';
import {
  getServerPlayerLevel,
  isRealVerifiedPlayerRecord,
  SEEDED_DEMO_USER_IDS,
  TEST_DEMO_USER_ID_PREFIXES,
} from './leaderboard.ts';
import {
  adminConfig,
  referrals,
  rewardClaims,
  users,
  type UserRecord,
} from './schema.ts';
import { recordCoinTransactionInTx } from './coinLedger.ts';
import {
  evaluateReferralFraudForReferrer,
  formatRestrictionErrorMessage,
  getActiveRewardRestriction,
} from '../../server/antiFraud.ts';
import { computeRegeneratedEnergy, syncUserEnergyOnly } from './gameEngine.ts';

export const REFERRAL_BOT_USERNAME = 'tapcoin_app_bot';
export const NEW_USER_STARTING_BALANCE = 2500;
export const STANDARD_REFERRAL_REWARD = 2500;
export const PREMIUM_REFERRAL_REWARD = 5000;
export const PRIMARY_ADMIN_TELEGRAM_ID = '1011130669';

const REFERRAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function getAuthorizedAdminTelegramIds(): Set<string> {
  // Strictly restrict administrator privileges exclusively to Telegram user ID 1011130669
  return new Set<string>([PRIMARY_ADMIN_TELEGRAM_ID]);
}

export function isAuthorizedAdminTelegramId(telegramId: string | null | undefined): boolean {
  if (!telegramId) return false;
  return telegramId.trim() === PRIMARY_ADMIN_TELEGRAM_ID;
}

export function buildReferralLink(code: string): string {
  return `https://t.me/${REFERRAL_BOT_USERNAME}?start=${encodeURIComponent(code)}`;
}

/**
 * Deterministically derives a unique, clean referral code from a verified Telegram user ID.
 * Ensures both the Telegram Bot and Mini App always generate the exact same permanent code
 * for any new verified Telegram user. Existing users keep their stored code permanently.
 */
export function deriveReferralCodeFromTelegramId(telegramId: string, salt = 0): string {
  const secret =
    process.env.REFERRAL_CODE_SECRET?.trim() || 'tapuz-tg-referral-v1-tapcoin_app_bot';
  const payload = salt === 0 ? `tg:${telegramId}` : `tg:${telegramId}:${salt}`;
  const digest = crypto.createHmac('sha256', secret).update(payload).digest();
  let body = '';
  for (let i = 0; i < 8; i++) {
    body += REFERRAL_ALPHABET[digest[i] % REFERRAL_ALPHABET.length];
  }
  return `TZ${body}`;
}

export function deriveReferralCodeFromUid(uid: string, salt = 0): string {
  const secret =
    process.env.REFERRAL_CODE_SECRET?.trim() || 'tapuz-tg-referral-v1-tapcoin_app_bot';
  const payload = salt === 0 ? `fb:${uid}` : `fb:${uid}:${salt}`;
  const digest = crypto.createHmac('sha256', secret).update(payload).digest();
  let body = '';
  for (let i = 0; i < 8; i++) {
    body += REFERRAL_ALPHABET[digest[i] % REFERRAL_ALPHABET.length];
  }
  return `TZ${body}`;
}

export async function getUserById(userId: string): Promise<UserRecord | undefined> {
  try {
    return await withDbRetry(async () => {
      const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      return rows[0];
    }, 'getUserById');
  } catch (error) {
    console.error('Database query failed (getUserById):', error);
    throw new Error("Foydalanuvchi ma'lumotlarini olishda xatolik yuz berdi", { cause: error });
  }
}

export async function getUserByTelegramId(telegramId: string): Promise<UserRecord | undefined> {
  try {
    return await withDbRetry(async () => {
      const rows = await db
        .select()
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .limit(1);
      return rows[0];
    }, 'getUserByTelegramId');
  } catch (error) {
    console.error('Database query failed (getUserByTelegramId):', error);
    throw new Error("Telegram hisobini olishda xatolik yuz berdi", { cause: error });
  }
}

export async function getOrCreateVerifiedTelegramUser(params: {
  telegramId: string;
  username: string | null;
  firstName: string;
  isPremium: boolean;
  deviceFingerprint?: string | null;
  syncEnergyOnLogin?: boolean;
}): Promise<{ user: UserRecord; isNew: boolean; energyRegenerated: number }> {
  try {
    return await withDbRetry(async () => {
      const now = new Date();
      const lockedExisting = await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(users)
          .where(eq(users.telegramId, params.telegramId))
          .for('update')
          .limit(1);
        const existing = rows[0];
        if (!existing) return null;

        const energyCalc = params.syncEnergyOnLogin
          ? computeRegeneratedEnergy({
              energy: existing.energy,
              maxEnergy: existing.maxEnergy,
              rechargeRate: existing.rechargeRate,
              energyUpdatedAt: existing.energyUpdatedAt,
              now,
            })
          : null;

        // Single atomic UPDATE combining profile/activity sync and offline energy regen
        // Preserves referralCode, balance, referralEarnings, referredByUserId untouched!
        const updated = await tx
          .update(users)
          .set({
            username: params.username ?? existing.username,
            firstName: params.firstName,
            isPremium: params.isPremium,
            isTelegramVerified: true,
            lastActiveAt: now,
            ...(energyCalc?.changed
              ? {
                  energy: energyCalc.energy,
                  energyUpdatedAt: energyCalc.nextEnergyUpdatedAt,
                }
              : {}),
          })
          .where(eq(users.id, existing.id))
          .returning();

        return {
          user: updated[0] ?? existing,
          isNew: false as const,
          energyRegenerated: energyCalc?.regenerated ?? 0,
        };
      });

      if (lockedExisting) {
        return lockedExisting;
      }

      // Pick a collision-free deterministic code derived from verified telegramId
      let referralCode = deriveReferralCodeFromTelegramId(params.telegramId, 0);
      for (let salt = 1; salt <= 10; salt++) {
        const collision = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.referralCode, referralCode))
          .limit(1);
        if (collision.length === 0) break;
        referralCode = deriveReferralCodeFromTelegramId(params.telegramId, salt);
      }

      const newId = `usr_tg_${params.telegramId}`;
      const created = await db.transaction(async (tx) => {
        const inserted = await tx
          .insert(users)
          .values({
            id: newId,
            telegramId: params.telegramId,
            username: params.username,
            firstName: params.firstName,
            isPremium: params.isPremium,
            isTelegramVerified: true,
            referralCode,
            referredByUserId: null,
            balance: NEW_USER_STARTING_BALANCE,
            totalEarned: NEW_USER_STARTING_BALANCE,
            referralEarnings: 0,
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
            status: 'active',
            flagReasons: '[]',
            riskScore: 0,
            deviceFingerprint: params.deviceFingerprint ?? null,
            createdAt: now,
            lastActiveAt: now,
          })
          .onConflictDoNothing({ target: users.telegramId })
          .returning();

        if (inserted.length > 0) {
          const claimId = `clm_${crypto.randomBytes(6).toString('hex')}`;
          // Record one-time starting bonus in reward_claims (unique index guarantees single grant)
          await tx
            .insert(rewardClaims)
            .values({
              id: claimId,
              userId: inserted[0].id,
              claimType: 'starting_bonus',
              claimKey: 'welcome_2500',
              amount: NEW_USER_STARTING_BALANCE,
              status: 'credited',
              createdAt: now,
            })
            .onConflictDoNothing();
          await recordCoinTransactionInTx(tx, {
            userId: inserted[0].id,
            txType: 'income',
            category: 'adjustment',
            amount: NEW_USER_STARTING_BALANCE,
            balanceAfter: NEW_USER_STARTING_BALANCE,
            description: "Yangi o'yinchi boshlang'ich bonusi",
            reason: "Ro'yxatdan o'tish bonusi",
            sourceTable: 'reward_claims',
            sourceId: claimId,
            idempotencyKey: 'starting_bonus:welcome_2500',
            createdAt: now,
          });
          return inserted[0];
        }
        return null;
      });

      if (created) {
        return { user: created, isNew: true, energyRegenerated: 0 };
      }

      // Concurrent creation race resolved: fetch persisted record without re-granting starting bonus
      const raced = await getUserByTelegramId(params.telegramId);
      if (!raced) {
        throw new Error("Foydalanuvchi yozuvini yaratib bo'lmadi");
      }
      if (params.syncEnergyOnLogin) {
        const synced = await syncUserEnergyOnly(raced.id, now);
        if (synced) {
          return { user: synced.user, isNew: false, energyRegenerated: synced.regenerated };
        }
      }
      return { user: raced, isNew: false, energyRegenerated: 0 };
    }, 'getOrCreateVerifiedTelegramUser');
  } catch (error) {
    console.error('Database query failed (getOrCreateVerifiedTelegramUser):', error);
    throw new Error("Telegram foydalanuvchisini saqlashda xatolik yuz berdi", { cause: error });
  }
}

export async function getOrCreateFirebaseUser(params: {
  uid: string;
  email: string | null;
  displayName: string | null;
}): Promise<UserRecord> {
  try {
    return await withDbRetry(async () => {
      const now = new Date();
      const firstName =
        params.displayName?.trim().slice(0, 64) ||
        params.email?.split('@')[0]?.slice(0, 64) ||
        'Foydalanuvchi';

      const existingRows = await db
        .select()
        .from(users)
        .where(eq(users.firebaseUid, params.uid))
        .limit(1);
      if (existingRows[0]) {
        const updated = await db
          .update(users)
          .set({ firstName, lastActiveAt: now })
          .where(eq(users.id, existingRows[0].id))
          .returning();
        return updated[0] ?? existingRows[0];
      }

      const referralCode = deriveReferralCodeFromUid(params.uid, 0);
      const id = `usr_fb_${params.uid.slice(0, 24)}`;

      const created = await db.transaction(async (tx) => {
        const inserted = await tx
          .insert(users)
          .values({
            id,
            firebaseUid: params.uid,
            telegramId: null,
            username: params.email ? params.email.split('@')[0].slice(0, 48) : null,
            firstName,
            isPremium: false,
            isTelegramVerified: false,
            referralCode,
            referredByUserId: null,
            balance: NEW_USER_STARTING_BALANCE,
            totalEarned: NEW_USER_STARTING_BALANCE,
            referralEarnings: 0,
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
            status: 'active',
            flagReasons: '[]',
            riskScore: 0,
            deviceFingerprint: null,
            createdAt: now,
            lastActiveAt: now,
          })
          .onConflictDoNothing({ target: users.firebaseUid })
          .returning();

        if (inserted.length > 0) {
          const claimId = `clm_${crypto.randomBytes(6).toString('hex')}`;
          await tx
            .insert(rewardClaims)
            .values({
              id: claimId,
              userId: inserted[0].id,
              claimType: 'starting_bonus',
              claimKey: 'welcome_2500',
              amount: NEW_USER_STARTING_BALANCE,
              status: 'credited',
              createdAt: now,
            })
            .onConflictDoNothing();
          await recordCoinTransactionInTx(tx, {
            userId: inserted[0].id,
            txType: 'income',
            category: 'adjustment',
            amount: NEW_USER_STARTING_BALANCE,
            balanceAfter: NEW_USER_STARTING_BALANCE,
            description: "Yangi o'yinchi boshlang'ich bonusi",
            reason: "Ro'yxatdan o'tish bonusi",
            sourceTable: 'reward_claims',
            sourceId: claimId,
            idempotencyKey: 'starting_bonus:welcome_2500',
            createdAt: now,
          });
          return inserted[0];
        }
        return null;
      });

      if (created) return created;

      const racedRows = await db
        .select()
        .from(users)
        .where(eq(users.firebaseUid, params.uid))
        .limit(1);
      if (!racedRows[0]) {
        throw new Error("Google hisobini bazaga bog'lab bo'lmadi");
      }
      return racedRows[0];
    }, 'getOrCreateFirebaseUser');
  } catch (error) {
    console.error('Database query failed (getOrCreateFirebaseUser):', error);
    throw new Error("Google hisobini bazaga bog'lashda xatolik yuz berdi", { cause: error });
  }
}

/**
 * Atomically attributes a verified Telegram user to a referrer by referral code.
 * Shared by BOTH the Telegram Bot (/start <CODE>) AND the Mini App (/api/auth/telegram & /api/referrals/apply).
 * Enforces: no self-referral, no duplicate rewards, verified accounts only, server-only reward calculation.
 */
const MAX_REFERRAL_CHAIN_DEPTH = 500;

export async function assignReferralAtomically(
  referredUserId: string,
  rawCode: string,
): Promise<
  | {
      ok: true;
      referrerUserId: string;
      referrerName: string;
      referrerTelegramId: string | null;
      rewardAmount: number;
    }
  | { ok: false; error: string }
> {
  const code = rawCode.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{4,32}$/.test(code)) {
    return { ok: false, error: "Referal kodi formati noto'g'ri" };
  }

  const isPgUniqueViolation = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const obj = err as { code?: unknown; cause?: unknown };
    if (obj.code === '23505') return true;
    return obj.cause ? isPgUniqueViolation(obj.cause) : false;
  };

  try {
    const txResult = await withDbRetry(
      () =>
        withTransactionDeadlockRetry(async () => {
          return await db.transaction(async (tx) => {
            // 1. Lightweight indexed lookup (`code` is uppercase-normalized & all stored codes are uppercase)
            const referrerLookup = await tx
              .select({ id: users.id })
              .from(users)
              .where(eq(users.referralCode, code))
              .limit(1);
            const referrerId = referrerLookup[0]?.id;

            if (!referrerId) {
              return { ok: false as const, error: 'Bunday referal kodi topilmadi' };
            }
            if (referrerId === referredUserId) {
              return {
                ok: false as const,
                error: "O'zingizning referal kodingizdan foydalanish mumkin emas",
              };
            }

            // 2. Discover referrer's entire existing ancestor chain (bounded & cycle-safe)
            const chainRes = await tx.execute(sql`
              WITH RECURSIVE chain AS (
                SELECT
                  u.id,
                  COALESCE(u.referred_by_user_id, r.referrer_user_id) AS parent_id,
                  0 AS depth,
                  ARRAY[u.id]::text[] AS path
                FROM users u
                LEFT JOIN referrals r ON r.referred_user_id = u.id
                WHERE u.id = ${referrerId}
                UNION ALL
                SELECT
                  u.id,
                  COALESCE(u.referred_by_user_id, r.referrer_user_id) AS parent_id,
                  c.depth + 1,
                  c.path || u.id
                FROM users u
                LEFT JOIN referrals r ON r.referred_user_id = u.id
                INNER JOIN chain c ON u.id = c.parent_id
                WHERE c.parent_id IS NOT NULL
                  AND NOT (u.id = ANY(c.path))
                  AND c.depth < ${MAX_REFERRAL_CHAIN_DEPTH}
              )
              SELECT id FROM chain ORDER BY depth ASC
            `);

            const chainIds = chainRes.rows
              .map((row) => String((row as { id?: unknown }).id ?? ''))
              .filter(Boolean);
            const initialLockIds = Array.from(new Set([referredUserId, referrerId, ...chainIds]));

            // 3. Lock all discovered rows in a single deterministic ORDER BY id ASC query to prevent deadlocks and race cycles
            const lockedRows = await tx
              .select()
              .from(users)
              .where(inArray(users.id, initialLockIds))
              .orderBy(asc(users.id))
              .for('update');

            const lockedMap = new Map<string, UserRecord>();
            for (const row of lockedRows) {
              lockedMap.set(row.id, row);
            }

            const user = lockedMap.get(referredUserId);
            const referrer = lockedMap.get(referrerId);

            if (!user || (user.status !== 'active' && user.status !== 'flagged')) {
              return { ok: false as const, error: 'Hisob faol emas' };
            }
            const userRestriction = getActiveRewardRestriction(user);
            if (userRestriction) {
              return { ok: false as const, error: formatRestrictionErrorMessage(userRestriction) };
            }
            if (!user.isTelegramVerified) {
              return {
                ok: false as const,
                error: "Faqat tasdiqlangan Telegram foydalanuvchilari referal bog'lay oladi",
              };
            }
            if (user.referredByUserId) {
              return { ok: false as const, error: 'Siz allaqachon referal orqali biriktirilgansiz' };
            }

            const existingRef = await tx
              .select({ id: referrals.id })
              .from(referrals)
              .where(eq(referrals.referredUserId, user.id))
              .limit(1);
            if (existingRef.length > 0) {
              return { ok: false as const, error: 'Takroriy referal mukofoti taqiqlangan' };
            }

            if (
              !referrer ||
              (referrer.status !== 'active' && referrer.status !== 'flagged') ||
              !referrer.isTelegramVerified
            ) {
              return { ok: false as const, error: 'Referal egasi faol yoki tasdiqlangan emas' };
            }
            const referrerRestriction = getActiveRewardRestriction(referrer);
            if (referrerRestriction) {
              return {
                ok: false as const,
                error:
                  "Taklif qiluvchi hisobida mukofot olish vaqtincha cheklangan. Keyinroq qayta urinib ko'ring.",
              };
            }

            // Strict self-referral prevention (same Telegram ID across records)
            if (referrer.telegramId && user.telegramId && referrer.telegramId === user.telegramId) {
              return {
                ok: false as const,
                error: "O'zingizning referal kodingizdan foydalanish mumkin emas",
              };
            }

            // 4. Authoritative post-lock cycle verification along referrer -> ancestor chain
            // Also catches chains that grew concurrently above the initial root while waiting for locks.
            const visitedAncestors = new Set<string>();
            let cursorId: string | null = referrer.id;
            let hops = 0;

            while (cursorId) {
              if (cursorId === user.id) {
                return {
                  ok: false as const,
                  error: "Referal zanjirida aylanma bog'lanish (cycle) yaratish taqiqlangan",
                };
              }
              if (visitedAncestors.has(cursorId)) {
                return {
                  ok: false as const,
                  error: "Referal zanjirida aylanma bog'lanish aniqlandi",
                };
              }
              if (hops >= MAX_REFERRAL_CHAIN_DEPTH) {
                return {
                  ok: false as const,
                  error: "Referal zanjiri maksimal chuqurlikdan oshib ketdi",
                };
              }
              visitedAncestors.add(cursorId);

              let node = lockedMap.get(cursorId);
              if (!node) {
                const extraRows = await tx
                  .select()
                  .from(users)
                  .where(eq(users.id, cursorId))
                  .for('update')
                  .limit(1);
                node = extraRows[0];
                if (node) {
                  lockedMap.set(node.id, node);
                }
              }
              if (!node) break;

              let parentId: string | null = node.referredByUserId ?? null;
              if (!parentId) {
                const refFallback = await tx
                  .select({ referrerUserId: referrals.referrerUserId })
                  .from(referrals)
                  .where(eq(referrals.referredUserId, node.id))
                  .limit(1);
                parentId = refFallback[0]?.referrerUserId ?? null;
              }

              cursorId = parentId;
              hops += 1;
            }

            const rewardAmount = user.isPremium
              ? PREMIUM_REFERRAL_REWARD
              : STANDARD_REFERRAL_REWARD;
            const now = new Date();
            const refId = `ref_${crypto.randomBytes(6).toString('hex')}`;
            const claimId = `clm_${crypto.randomBytes(6).toString('hex')}`;

            await tx.insert(referrals).values({
              id: refId,
              referrerUserId: referrer.id,
              referredUserId: user.id,
              referralCodeUsed: referrer.referralCode,
              rewardAmount,
              rewardStatus: 'credited',
              createdAt: now,
              creditedAt: now,
              revokedAt: null,
            });

            await tx.insert(rewardClaims).values({
              id: claimId,
              userId: referrer.id,
              claimType: 'referral_bonus',
              claimKey: `referral:${user.id}`,
              amount: rewardAmount,
              status: 'credited',
              createdAt: now,
            });

            await tx
              .update(users)
              .set({ referredByUserId: referrer.id })
              .where(eq(users.id, user.id));

            const updatedReferrerRows = await tx
              .update(users)
              .set({
                balance: sql`${users.balance} + ${rewardAmount}`,
                totalEarned: sql`${users.totalEarned} + ${rewardAmount}`,
                referralEarnings: sql`${users.referralEarnings} + ${rewardAmount}`,
              })
              .where(eq(users.id, referrer.id))
              .returning({ balance: users.balance });

            const newReferrerBalance =
              updatedReferrerRows[0]?.balance ?? referrer.balance + rewardAmount;

            await recordCoinTransactionInTx(tx, {
              userId: referrer.id,
              txType: 'income',
              category: 'referral',
              amount: rewardAmount,
              balanceAfter: newReferrerBalance,
              description: "Do'st taklif mukofoti",
              reason: `${user.firstName} (${user.isPremium ? 'Telegram Premium' : "Tasdiqlangan do'st"})`,
              sourceTable: 'reward_claims',
              sourceId: claimId,
              idempotencyKey: `referral:${user.id}`,
              createdAt: now,
            });

            return {
              ok: true as const,
              referrerUserId: referrer.id,
              referrerName: referrer.firstName,
              referrerTelegramId: referrer.telegramId,
              rewardAmount,
            };
          });
        }, 'assignReferralAtomically'),
      'assignReferralAtomically',
    );

    if (txResult.ok) {
      await evaluateReferralFraudForReferrer(txResult.referrerUserId);
    }

    return txResult;
  } catch (error) {
    console.error('Database transaction failed (assignReferralAtomically):', error);
    if (isPgUniqueViolation(error)) {
      return { ok: false, error: "Referal bog'lashda takroriy urinish bloklandi" };
    }
    return {
      ok: false,
      error: "Referal bog'lashda vaqtinchalik server xatoligi yuz berdi. Qayta urinib ko'ring.",
    };
  }
}

export async function getUserReferralSummary(userId: string) {
  try {
    const user = await getUserById(userId);
    if (!user) return null;

    const referrer = user.referredByUserId
      ? await getUserById(user.referredByUserId)
      : undefined;

    const rows = await withDbRetry(
      () =>
        db
          .select({
            id: referrals.id,
            referredUserId: referrals.referredUserId,
            rewardAmount: referrals.rewardAmount,
            rewardStatus: referrals.rewardStatus,
            createdAt: referrals.createdAt,
            telegramId: users.telegramId,
            firstName: users.firstName,
            username: users.username,
            isPremium: users.isPremium,
            isTelegramVerified: users.isTelegramVerified,
            userStatus: users.status,
            balance: users.balance,
          })
          .from(referrals)
          .innerJoin(users, eq(users.id, referrals.referredUserId))
          .where(eq(referrals.referrerUserId, user.id))
          .orderBy(desc(referrals.createdAt)),
      'getUserReferralSummary',
    );

    const seenReferredIds = new Set<string>();
    const seenTelegramIds = new Set<string>();
    const cleanRegisteredReferrals: typeof rows = [];

    for (const r of rows) {
      // Strictly ignore self-referrals
      if (
        r.referredUserId === user.id ||
        (user.telegramId && r.telegramId && r.telegramId.trim() === user.telegramId.trim())
      ) {
        continue;
      }
      // Strictly exclude seeded fake/diagnostic/test accounts
      if (
        SEEDED_DEMO_USER_IDS.has(r.referredUserId) ||
        TEST_DEMO_USER_ID_PREFIXES.some((prefix) => r.referredUserId.startsWith(prefix))
      ) {
        continue;
      }
      // Deduplicate by referred user ID and verified Telegram ID
      if (seenReferredIds.has(r.referredUserId)) continue;
      const cleanTgId = r.telegramId ? r.telegramId.trim() : null;
      if (cleanTgId && seenTelegramIds.has(cleanTgId)) continue;

      seenReferredIds.add(r.referredUserId);
      if (cleanTgId) seenTelegramIds.add(cleanTgId);
      cleanRegisteredReferrals.push(r);
    }

    const validReferrals = cleanRegisteredReferrals.filter(
      (r) =>
        r.rewardStatus === 'credited' &&
        isRealVerifiedPlayerRecord({
          id: r.referredUserId,
          status: r.userStatus,
          isTelegramVerified: r.isTelegramVerified,
          telegramId: r.telegramId,
        }),
    );

    return {
      user,
      referralCode: user.referralCode,
      referralLink: buildReferralLink(user.referralCode),
      isTelegramVerified: user.isTelegramVerified,
      isAdmin: isAuthorizedAdminTelegramId(user.telegramId),
      referralEarnings: user.referralEarnings,
      validReferralCount: validReferrals.length,
      totalReferralCount: cleanRegisteredReferrals.length,
      referredBy: referrer
        ? {
            name: referrer.firstName,
            username: referrer.username,
            code: referrer.referralCode,
          }
        : null,
      referrals: cleanRegisteredReferrals.map((r) => {
        const cleanUsername = r.username ? r.username.replace(/^@+/, '') : null;
        const levelInfo = getServerPlayerLevel(r.balance);
        const isVerifiedValid =
          r.rewardStatus === 'credited' &&
          isRealVerifiedPlayerRecord({
            id: r.referredUserId,
            status: r.userStatus,
            isTelegramVerified: r.isTelegramVerified,
            telegramId: r.telegramId,
          });
        return {
          id: r.id,
          name: r.firstName,
          username: cleanUsername ? `@${cleanUsername}` : 'Username yo\'q',
          level: levelInfo.level,
          balance: r.balance,
          isPremium: r.isPremium,
          isTelegramVerified: r.isTelegramVerified,
          isVerifiedValid,
          rewardAmount: r.rewardAmount,
          rewardStatus: r.rewardStatus as 'pending' | 'credited' | 'revoked' | 'blocked',
          userStatus: r.userStatus as 'active' | 'flagged' | 'suspended' | 'removed',
          createdAt: r.createdAt.toISOString(),
        };
      }),
    };
  } catch (error) {
    console.error('Database query failed (getUserReferralSummary):', error);
    throw new Error("Referal ma'lumotlarini yuklashda xatolik yuz berdi", { cause: error });
  }
}

export async function getAdminConfigValue(key: string): Promise<string | null> {
  try {
    const rows = await db
      .select()
      .from(adminConfig)
      .where(eq(adminConfig.key, key))
      .limit(1);
    return rows[0]?.value ?? null;
  } catch (error) {
    console.error('Database query failed (getAdminConfigValue):', error);
    throw new Error("Admin sozlamasini o'qib bo'lmadi", { cause: error });
  }
}

export async function setAdminConfigIfAbsent(key: string, value: string): Promise<boolean> {
  try {
    const inserted = await db
      .insert(adminConfig)
      .values({ key, value })
      .onConflictDoNothing({ target: adminConfig.key })
      .returning();
    return inserted.length > 0;
  } catch (error) {
    console.error('Database query failed (setAdminConfigIfAbsent):', error);
    throw new Error("Admin sozlamasini saqlab bo'lmadi", { cause: error });
  }
}
