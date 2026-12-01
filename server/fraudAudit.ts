import crypto from 'node:crypto';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { isAuthorizedAdminTelegramId } from '../src/db/repository.ts';
import {
  adminAuditLogs,
  referrals,
  rewardClaims,
  users,
  type AdminAuditLogRecord,
  type UserRecord,
} from '../src/db/schema.ts';

export interface FlagReason {
  code: string;
  labelUz: string;
  severity: 'medium' | 'high';
  points: number;
}

export interface AuditRunSummary {
  totalAudited: number;
  newlyFlagged: number;
  totalFlagged: number;
  legitimatePreserved: number;
  autoDeleted: 0; // Explicitly NEVER auto-deletes users
}

const VALID_TG_ID_REGEX = /^\d{5,15}$/;

export async function logAdminAction(
  adminActor: string,
  action: string,
  targetUserId: string | null,
  details: Record<string, unknown>,
): Promise<AdminAuditLogRecord> {
  try {
    const entry = {
      id: `aud_${crypto.randomBytes(6).toString('hex')}`,
      adminActor,
      action,
      targetUserId,
      details: JSON.stringify(details),
      createdAt: new Date(),
    };

    const inserted = await db.insert(adminAuditLogs).values(entry).returning();
    return inserted[0] ?? entry;
  } catch (error) {
    console.error('Database write failed (logAdminAction):', error);
    throw new Error('Audit jurnaliga yozishda xatolik yuz berdi', { cause: error });
  }
}

/**
 * Audits all existing non-removed user records in Cloud SQL PostgreSQL and flags suspicious
 * accounts for admin review.
 * - NEVER deletes any account automatically.
 * - NEVER flags accounts solely for inactivity or low tap activity.
 * - NEVER flags authorized admin Telegram accounts.
 */
export async function runFakeUserAudit(adminActor = 'admin'): Promise<AuditRunSummary> {
  try {
    const activeAndPendingUsers = await db
      .select()
      .from(users)
      .where(ne(users.status, 'removed'));

    const deviceGroups = new Map<string, UserRecord[]>();
    const usernameGroups = new Map<string, UserRecord[]>();

    for (const u of activeAndPendingUsers) {
      if (u.deviceFingerprint) {
        const list = deviceGroups.get(u.deviceFingerprint) ?? [];
        list.push(u);
        deviceGroups.set(u.deviceFingerprint, list);
      }
      if (u.username && u.username.trim().length > 0) {
        const normalized = u.username.trim().toLowerCase();
        const list = usernameGroups.get(normalized) ?? [];
        list.push(u);
        usernameGroups.set(normalized, list);
      }
    }

    const allReferrals = await db.select().from(referrals);
    const referralsByReferrer = new Map<string, typeof allReferrals>();
    const userById = new Map<string, UserRecord>();
    for (const u of activeAndPendingUsers) userById.set(u.id, u);
    for (const r of allReferrals) {
      const arr = referralsByReferrer.get(r.referrerUserId) ?? [];
      arr.push(r);
      referralsByReferrer.set(r.referrerUserId, arr);
    }

    const creditedClaims = await db
      .select()
      .from(rewardClaims)
      .where(
        and(eq(rewardClaims.claimType, 'referral_bonus'), eq(rewardClaims.status, 'credited')),
      );

    const claimTotalsByUser = new Map<string, number>();
    for (const c of creditedClaims) {
      claimTotalsByUser.set(c.userId, (claimTotalsByUser.get(c.userId) ?? 0) + c.amount);
    }

    let newlyFlagged = 0;
    let totalFlagged = 0;
    let legitimatePreserved = 0;

    await db.transaction(async (tx) => {
      for (const user of activeAndPendingUsers) {
        // Never flag authorized Telegram admin accounts
        if (isAuthorizedAdminTelegramId(user.telegramId)) {
          legitimatePreserved++;
          continue;
        }

        const reasons: FlagReason[] = [];

        // 1. Invalid or missing Telegram ID (skip Google-only linked browser users unless unverified non-firebase)
        if (
          !user.firebaseUid &&
          (!user.telegramId || !VALID_TG_ID_REGEX.test(user.telegramId))
        ) {
          reasons.push({
            code: 'INVALID_TELEGRAM_ID',
            labelUz: "Telegram ID mavjud emas yoki noto'g'ri formatda",
            severity: 'high',
            points: 45,
          });
        }

        // 2. Unverified Telegram WebApp signature
        if (!user.firebaseUid && !user.isTelegramVerified) {
          reasons.push({
            code: 'UNVERIFIED_TELEGRAM',
            labelUz: 'Telegram WebApp imzosi tasdiqlanmagan',
            severity: 'high',
            points: 40,
          });
        }

        // 3. Duplicate username across distinct accounts
        if (user.username) {
          const dupes = usernameGroups.get(user.username.trim().toLowerCase()) ?? [];
          if (dupes.length > 1) {
            reasons.push({
              code: 'DUPLICATE_USERNAME',
              labelUz: `Takroriy username aniqlangan (${dupes.length} ta hisob)`,
              severity: 'high',
              points: 35,
            });
          }
        }

        // 4. Repeated registrations from the same device fingerprint (3+ accounts)
        if (user.deviceFingerprint) {
          const sameDevice = deviceGroups.get(user.deviceFingerprint) ?? [];
          if (sameDevice.length >= 3) {
            reasons.push({
              code: 'REPEATED_REGISTRATIONS',
              labelUz: `Bir qurilmadan takroriy ro'yxatdan o'tishlar (${sameDevice.length} ta hisob)`,
              severity: 'high',
              points: 35,
            });
          }
        }

        // 5. Abnormal referral activity (burst of unverified referrals within 15 minutes)
        const userRefs = referralsByReferrer.get(user.id) ?? [];
        if (userRefs.length >= 2) {
          const unverifiedRefs = userRefs.filter((r) => {
            const refUser = userById.get(r.referredUserId);
            return !refUser || !refUser.isTelegramVerified;
          });

          const timestamps = userRefs.map((r) => r.createdAt.getTime()).sort((a, b) => a - b);
          let burstCount = 1;
          for (let i = 1; i < timestamps.length; i++) {
            if (timestamps[i] - timestamps[i - 1] <= 15 * 60_000) {
              burstCount++;
            }
          }

          if (unverifiedRefs.length >= 2 && burstCount >= 3) {
            reasons.push({
              code: 'ABNORMAL_REFERRAL_BURST',
              labelUz: `Anomal referal oqimi: qisqa vaqtda ${unverifiedRefs.length} ta tasdiqlanmagan referal`,
              severity: 'high',
              points: 45,
            });
          }
        }

        // 6. Fraudulent reward claims (credited referral claims exceeding legitimate referral sum)
        const claimedSum = claimTotalsByUser.get(user.id) ?? 0;
        const creditedRefSum = userRefs
          .filter((r) => r.rewardStatus === 'credited')
          .reduce((acc, r) => acc + r.rewardAmount, 0);

        if (claimedSum > creditedRefSum) {
          reasons.push({
            code: 'FRAUDULENT_REWARD_CLAIM',
            labelUz: `Soxta mukofot da'vosi (+${(claimedSum - creditedRefSum).toLocaleString('en-US')} ortiqcha TapCoin)`,
            severity: 'high',
            points: 50,
          });
        }

        const riskScore = Math.min(
          100,
          reasons.reduce((sum, r) => sum + r.points, 0),
        );

        if (reasons.length > 0) {
          const nextStatus = user.status === 'suspended' ? 'suspended' : 'flagged';
          if (user.status === 'active') {
            newlyFlagged++;
          }
          if (nextStatus === 'flagged') {
            totalFlagged++;
          }
          await tx
            .update(users)
            .set({
              status: nextStatus,
              flagReasons: JSON.stringify(reasons),
              riskScore,
            })
            .where(eq(users.id, user.id));
        } else {
          legitimatePreserved++;
          if (user.status === 'active') {
            await tx
              .update(users)
              .set({ status: 'active', flagReasons: '[]', riskScore: 0 })
              .where(eq(users.id, user.id));
          }
        }
      }
    });

    const summary: AuditRunSummary = {
      totalAudited: activeAndPendingUsers.length,
      newlyFlagged,
      totalFlagged,
      legitimatePreserved,
      autoDeleted: 0,
    };

    await logAdminAction(
      adminActor,
      'AUDIT_RUN',
      null,
      summary as unknown as Record<string, unknown>,
    );
    return summary;
  } catch (error) {
    console.error('Database operation failed (runFakeUserAudit):', error);
    throw new Error("Foydalanuvchilar auditini o'tkazishda xatolik yuz berdi", { cause: error });
  }
}

/**
 * Recalculates referral statistics and rewards across all referrers in Cloud SQL PostgreSQL
 * after fake accounts are suspended or removed. Preserves all legitimate non-referral balances.
 */
export async function recalculateReferralStatsAndRewards(adminActor: string): Promise<{
  affectedReferrers: number;
  revokedReferrals: number;
  totalRevokedAmount: number;
}> {
  let affectedReferrers = 0;
  let revokedReferrals = 0;
  let totalRevokedAmount = 0;
  const now = new Date();

  try {
    await db.transaction(async (tx) => {
      // 1. Revoke referrals where the referred user is removed or suspended
      const badReferrals = await tx
        .select({
          id: referrals.id,
          referrerUserId: referrals.referrerUserId,
          referredUserId: referrals.referredUserId,
          rewardAmount: referrals.rewardAmount,
        })
        .from(referrals)
        .innerJoin(users, eq(users.id, referrals.referredUserId))
        .where(
          and(
            eq(referrals.rewardStatus, 'credited'),
            inArray(users.status, ['removed', 'suspended']),
          ),
        );

      for (const ref of badReferrals) {
        await tx
          .update(referrals)
          .set({ rewardStatus: 'revoked', revokedAt: now })
          .where(eq(referrals.id, ref.id));

        await tx
          .update(rewardClaims)
          .set({ status: 'revoked' })
          .where(
            and(
              eq(rewardClaims.userId, ref.referrerUserId),
              eq(rewardClaims.claimType, 'referral_bonus'),
              eq(rewardClaims.claimKey, `referral:${ref.referredUserId}`),
            ),
          );

        revokedReferrals++;
        totalRevokedAmount += ref.rewardAmount;
      }

      // 2. Revoke phantom referral claims not backed by an active credited referral
      const activeCreditedReferrals = await tx
        .select({
          referrerUserId: referrals.referrerUserId,
          referredUserId: referrals.referredUserId,
        })
        .from(referrals)
        .where(eq(referrals.rewardStatus, 'credited'));

      const validClaimPairs = new Set(
        activeCreditedReferrals.map((r) => `${r.referrerUserId}::referral:${r.referredUserId}`),
      );

      const creditedReferralClaims = await tx
        .select()
        .from(rewardClaims)
        .where(
          and(eq(rewardClaims.claimType, 'referral_bonus'), eq(rewardClaims.status, 'credited')),
        );

      for (const claim of creditedReferralClaims) {
        if (!validClaimPairs.has(`${claim.userId}::${claim.claimKey}`)) {
          await tx
            .update(rewardClaims)
            .set({ status: 'revoked' })
            .where(eq(rewardClaims.id, claim.id));
          totalRevokedAmount += claim.amount;
        }
      }

      // 3. Recompute each non-removed user's valid referral earnings while preserving legitimate balances
      const allUsers = await tx.select().from(users).where(ne(users.status, 'removed'));

      const validRefs = await tx
        .select({
          referrerUserId: referrals.referrerUserId,
          rewardAmount: referrals.rewardAmount,
        })
        .from(referrals)
        .innerJoin(users, eq(users.id, referrals.referredUserId))
        .where(
          and(
            eq(referrals.rewardStatus, 'credited'),
            eq(users.status, 'active'),
            eq(users.isTelegramVerified, true),
          ),
        );

      const validSumByReferrer = new Map<string, number>();
      for (const vr of validRefs) {
        validSumByReferrer.set(
          vr.referrerUserId,
          (validSumByReferrer.get(vr.referrerUserId) ?? 0) + vr.rewardAmount,
        );
      }

      for (const u of allUsers) {
        const validReferralSum = validSumByReferrer.get(u.id) ?? 0;

        if (u.referralEarnings > validReferralSum) {
          const excess = u.referralEarnings - validReferralSum;
          const legitimateNonRefFloor = Math.max(0, u.balance - u.referralEarnings);
          const newBalance = Math.max(legitimateNonRefFloor, u.balance - excess);
          const newTotalEarned = Math.max(newBalance, u.totalEarned - excess);

          await tx
            .update(users)
            .set({
              balance: newBalance,
              totalEarned: newTotalEarned,
              referralEarnings: validReferralSum,
            })
            .where(eq(users.id, u.id));
          affectedReferrers++;
        } else if (u.referralEarnings < validReferralSum) {
          const diff = validReferralSum - u.referralEarnings;
          await tx
            .update(users)
            .set({
              balance: u.balance + diff,
              totalEarned: u.totalEarned + diff,
              referralEarnings: validReferralSum,
            })
            .where(eq(users.id, u.id));
          affectedReferrers++;
        }
      }
    });

    const result = { affectedReferrers, revokedReferrals, totalRevokedAmount };
    await logAdminAction(adminActor, 'REFERRALS_RECALCULATED', null, result);
    return result;
  } catch (error) {
    console.error('Database transaction failed (recalculateReferralStatsAndRewards):', error);
    throw new Error('Referal statistikasini qayta hisoblashda xatolik yuz berdi', { cause: error });
  }
}
