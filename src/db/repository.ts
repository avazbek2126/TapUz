import crypto from 'node:crypto';
import { desc, eq, sql } from 'drizzle-orm';
import { db, withDbRetry } from './index.ts';
import {
  adminConfig,
  referrals,
  rewardClaims,
  users,
  type UserRecord,
} from './schema.ts';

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
}): Promise<{ user: UserRecord; isNew: boolean }> {
  try {
    return await withDbRetry(async () => {
      const now = new Date();
      const existing = await getUserByTelegramId(params.telegramId);
      if (existing) {
        // Preserve referralCode, balance, referralEarnings, referredByUserId untouched!
        const updated = await db
          .update(users)
          .set({
            username: params.username ?? existing.username,
            firstName: params.firstName,
            isPremium: params.isPremium,
            isTelegramVerified: true,
            lastActiveAt: now,
          })
          .where(eq(users.id, existing.id))
          .returning();
        return { user: updated[0] ?? existing, isNew: false };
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
          // Record one-time starting bonus in reward_claims (unique index guarantees single grant)
          await tx
            .insert(rewardClaims)
            .values({
              id: `clm_${crypto.randomBytes(6).toString('hex')}`,
              userId: inserted[0].id,
              claimType: 'starting_bonus',
              claimKey: 'welcome_2500',
              amount: NEW_USER_STARTING_BALANCE,
              status: 'credited',
              createdAt: now,
            })
            .onConflictDoNothing();
          return inserted[0];
        }
        return null;
      });

      if (created) {
        return { user: created, isNew: true };
      }

      // Concurrent creation race resolved: fetch persisted record without re-granting starting bonus
      const raced = await getUserByTelegramId(params.telegramId);
      if (!raced) {
        throw new Error("Foydalanuvchi yozuvini yaratib bo'lmadi");
      }
      return { user: raced, isNew: false };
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
          await tx
            .insert(rewardClaims)
            .values({
              id: `clm_${crypto.randomBytes(6).toString('hex')}`,
              userId: inserted[0].id,
              claimType: 'starting_bonus',
              claimKey: 'welcome_2500',
              amount: NEW_USER_STARTING_BALANCE,
              status: 'credited',
              createdAt: now,
            })
            .onConflictDoNothing();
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
export async function assignReferralAtomically(
  referredUserId: string,
  rawCode: string,
): Promise<{ ok: true; referrerName: string; referrerTelegramId: string | null; rewardAmount: number } | { ok: false; error: string }> {
  const code = rawCode.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{4,32}$/.test(code)) {
    return { ok: false, error: "Referal kodi formati noto'g'ri" };
  }

  try {
    return await db.transaction(async (tx) => {
      const userRows = await tx
        .select()
        .from(users)
        .where(eq(users.id, referredUserId))
        .limit(1);
      const user = userRows[0];

      if (!user || user.status !== 'active') {
        return { ok: false as const, error: 'Hisob faol emas' };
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

      const referrerRows = await tx
        .select()
        .from(users)
        .where(sql`UPPER(${users.referralCode}) = ${code}`)
        .limit(1);
      const referrer = referrerRows[0];

      if (!referrer) {
        return { ok: false as const, error: 'Bunday referal kodi topilmadi' };
      }
      if (referrer.status !== 'active' || !referrer.isTelegramVerified) {
        return { ok: false as const, error: 'Referal egasi faol yoki tasdiqlangan emas' };
      }

      // Strict self-referral prevention
      if (
        referrer.id === user.id ||
        (referrer.telegramId && user.telegramId && referrer.telegramId === user.telegramId)
      ) {
        return {
          ok: false as const,
          error: "O'zingizning referal kodingizdan foydalanish mumkin emas",
        };
      }

      const rewardAmount = user.isPremium ? PREMIUM_REFERRAL_REWARD : STANDARD_REFERRAL_REWARD;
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

      await tx
        .update(users)
        .set({
          balance: sql`${users.balance} + ${rewardAmount}`,
          totalEarned: sql`${users.totalEarned} + ${rewardAmount}`,
          referralEarnings: sql`${users.referralEarnings} + ${rewardAmount}`,
        })
        .where(eq(users.id, referrer.id));

      return {
        ok: true as const,
        referrerName: referrer.firstName,
        referrerTelegramId: referrer.telegramId,
        rewardAmount,
      };
    });
  } catch (error) {
    console.error('Database transaction failed (assignReferralAtomically):', error);
    return { ok: false, error: "Referal bog'lashda takroriy urinish bloklandi" };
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
            rewardAmount: referrals.rewardAmount,
            rewardStatus: referrals.rewardStatus,
            createdAt: referrals.createdAt,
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

    const validReferrals = rows.filter(
      (r) => r.rewardStatus === 'credited' && r.userStatus === 'active',
    );

    return {
      user,
      referralCode: user.referralCode,
      referralLink: buildReferralLink(user.referralCode),
      isTelegramVerified: user.isTelegramVerified,
      isAdmin: isAuthorizedAdminTelegramId(user.telegramId),
      referralEarnings: user.referralEarnings,
      validReferralCount: validReferrals.length,
      totalReferralCount: rows.length,
      referredBy: referrer
        ? {
            name: referrer.firstName,
            username: referrer.username,
            code: referrer.referralCode,
          }
        : null,
      referrals: rows.map((r) => ({
        id: r.id,
        name: r.firstName,
        username: r.username ? `@${r.username}` : 'Foydalanuvchi',
        isPremium: r.isPremium,
        isTelegramVerified: r.isTelegramVerified,
        rewardAmount: r.rewardAmount,
        rewardStatus: r.rewardStatus as 'pending' | 'credited' | 'revoked' | 'blocked',
        userStatus: r.userStatus as 'active' | 'flagged' | 'suspended' | 'removed',
        createdAt: r.createdAt.toISOString(),
      })),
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
