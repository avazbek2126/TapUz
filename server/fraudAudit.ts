import crypto from 'node:crypto';
import { and, asc, desc, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import { db, withDbRetry, withTransactionDeadlockRetry } from '../src/db/index.ts';
import { isAuthorizedAdminTelegramId } from '../src/db/repository.ts';
import {
  adminAuditLogs,
  coinTransactions,
  fraudEvents,
  referrals,
  rewardClaims,
  users,
  type AdminAuditLogRecord,
  type UserRecord,
} from '../src/db/schema.ts';
import { recordCoinTransactionInTx } from '../src/db/coinLedger.ts';
import {
  getAntiFraudConfig,
  recomputeUserFraudRiskInTx,
  type RiskLevel,
} from './antiFraud.ts';

export interface FlagReason {
  code: string;
  labelUz: string;
  severity: RiskLevel;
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
 * Audits all existing non-removed user records in Cloud SQL PostgreSQL using explainable
 * risk scoring and flags suspicious accounts (riskScore >= medium threshold) for admin review.
 * - NEVER deletes or auto-bans any account automatically.
 * - NEVER flags or restricts legitimate users solely because of shared network/device.
 * - NEVER flags authorized admin Telegram accounts.
 */
export async function runFakeUserAudit(adminActor = 'admin'): Promise<AuditRunSummary> {
  try {
    const cfg = getAntiFraudConfig();
    const now = new Date();
    const hourBucket = Math.floor(now.getTime() / 3_600_000);

    let totalAuditedCount = 0;
    let newlyFlagged = 0;
    let totalFlagged = 0;
    let legitimatePreserved = 0;

    await withDbRetry(async () => {
      await withTransactionDeadlockRetry(async () => {
        await db.transaction(async (tx) => {
          totalAuditedCount = 0;
          newlyFlagged = 0;
          totalFlagged = 0;
          legitimatePreserved = 0;

          // Lock non-removed user rows in deterministic ID order to serialize cleanly with live signals & admin reviews
          const activeAndPendingUsers = await tx
            .select()
            .from(users)
            .where(ne(users.status, 'removed'))
            .orderBy(asc(users.id))
            .for('update');
        totalAuditedCount = activeAndPendingUsers.length;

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

        const [allReferrals, creditedClaims, existingActiveEvents] = await Promise.all([
          tx.select().from(referrals),
          tx
            .select()
            .from(rewardClaims)
            .where(
              and(eq(rewardClaims.claimType, 'referral_bonus'), eq(rewardClaims.status, 'credited')),
            ),
          tx
            .select()
            .from(fraudEvents)
            .where(inArray(fraudEvents.status, ['open', 'reviewed'])),
        ]);

        const referralsByReferrer = new Map<string, typeof allReferrals>();
        const userById = new Map<string, UserRecord>();
        for (const u of activeAndPendingUsers) userById.set(u.id, u);
        for (const r of allReferrals) {
          const arr = referralsByReferrer.get(r.referrerUserId) ?? [];
          arr.push(r);
          referralsByReferrer.set(r.referrerUserId, arr);
        }

        const claimTotalsByUser = new Map<string, number>();
        for (const c of creditedClaims) {
          claimTotalsByUser.set(c.userId, (claimTotalsByUser.get(c.userId) ?? 0) + c.amount);
        }

        const activeEventsByUser = new Map<string, typeof existingActiveEvents>();
        for (const ev of existingActiveEvents) {
          const arr = activeEventsByUser.get(ev.userId) ?? [];
          arr.push(ev);
          activeEventsByUser.set(ev.userId, arr);
        }

        for (const user of activeAndPendingUsers) {
          if (isAuthorizedAdminTelegramId(user.telegramId)) {
            legitimatePreserved++;
            continue;
          }

        const detectedSignals: Array<{
          code: string;
          category: 'tap' | 'referral' | 'reward_abuse' | 'identity' | 'device';
          labelUz: string;
          severity: RiskLevel;
          points: number;
          evidence: Record<string, unknown>;
        }> = [];

        // 1. Invalid or missing Telegram ID (excluding preview/Firebase-linked accounts unless non-numeric TG ID)
        if (
          !user.firebaseUid &&
          user.id !== 'usr_primary' &&
          (!user.telegramId || !VALID_TG_ID_REGEX.test(user.telegramId))
        ) {
          detectedSignals.push({
            code: 'INVALID_TELEGRAM_ID',
            category: 'identity',
            labelUz: "Telegram ID mavjud emas yoki noto'g'ri formatda",
            severity: 'high',
            points: 45,
            evidence: { telegramId: user.telegramId ?? null },
          });
        }

        // 2. Unverified Telegram WebApp signature (excluding preview user usr_primary & Firebase-linked)
        if (!user.firebaseUid && user.id !== 'usr_primary' && !user.isTelegramVerified) {
          detectedSignals.push({
            code: 'UNVERIFIED_TELEGRAM',
            category: 'identity',
            labelUz: 'Telegram WebApp imzosi tasdiqlanmagan',
            severity: 'medium',
            points: 35,
            evidence: { isTelegramVerified: false },
          });
        }

        // 3. Duplicate username across distinct accounts
        if (user.username) {
          const dupes = usernameGroups.get(user.username.trim().toLowerCase()) ?? [];
          if (dupes.length > 1) {
            detectedSignals.push({
              code: 'DUPLICATE_USERNAME',
              category: 'identity',
              labelUz: `Takroriy username aniqlangan (${dupes.length} ta hisob)`,
              severity: 'medium',
              points: 35,
              evidence: { duplicateCount: dupes.length, username: user.username },
            });
          }
        }

        // 4. Shared network/device context: strictly LOW informational weight ONLY (never flags alone!)
        if (user.deviceFingerprint) {
          const sameDevice = deviceGroups.get(user.deviceFingerprint) ?? [];
          if (sameDevice.length >= 3) {
            detectedSignals.push({
              code: 'SHARED_DEVICE_CONTEXT',
              category: 'device',
              labelUz: `Umumiy qurilma/tarmoq konteksti (${sameDevice.length} ta hisob — yolg'iz o'zi qoidabuzarlik emas)`,
              severity: 'low',
              points: cfg.referralLimits.sharedDeviceInfoPoints,
              evidence: { sharedAccountsCount: sameDevice.length },
            });
          }
        }

        // 5. Abnormal referral burst or corroborated suspicious referral ring
        const userRefs = referralsByReferrer.get(user.id) ?? [];
        if (userRefs.length >= 2) {
          const timestamps = userRefs.map((r) => r.createdAt.getTime()).sort((a, b) => a - b);
          let shortBurst = 1;
          for (let i = 1; i < timestamps.length; i++) {
            if (timestamps[i] - timestamps[i - 1] <= cfg.referralLimits.burstWindowShortMs) {
              shortBurst++;
            }
          }
          const unverifiedRefs = userRefs.filter((r) => {
            const refUser = userById.get(r.referredUserId);
            return !refUser || !refUser.isTelegramVerified;
          });

          if (shortBurst >= cfg.referralLimits.burstShortCount) {
            detectedSignals.push({
              code: 'REFERRAL_BURST',
              category: 'referral',
              labelUz: `Qisqa vaqtda referal oqimi (${shortBurst} ta taklif)`,
              severity: unverifiedRefs.length >= 2 ? 'high' : 'medium',
              points: unverifiedRefs.length >= 2 ? 45 : 35,
              evidence: { shortBurst, unverifiedCount: unverifiedRefs.length },
            });
          }

          if (user.deviceFingerprint) {
            const sameFpLowActivity = userRefs.filter((r) => {
              const refUser = userById.get(r.referredUserId);
              return (
                refUser &&
                refUser.deviceFingerprint === user.deviceFingerprint &&
                (!refUser.isTelegramVerified || refUser.totalTaps === 0)
              );
            });
            if (sameFpLowActivity.length >= 2) {
              detectedSignals.push({
                code: 'SUSPICIOUS_REFERRAL_PATTERN',
                category: 'referral',
                labelUz: `Bir xil tarmoq va faolliksiz/tasdiqlanmagan takliflar kombinatsiyasi (${sameFpLowActivity.length} ta)`,
                severity: 'medium',
                points: 35,
                evidence: { matchedCount: sameFpLowActivity.length },
              });
            }
          }
        }

        // 6. Reward claim discrepancy (credited referral claims exceeding legitimate referral sum)
        const claimedSum = claimTotalsByUser.get(user.id) ?? 0;
        const creditedRefSum = userRefs
          .filter((r) => r.rewardStatus === 'credited')
          .reduce((acc, r) => acc + r.rewardAmount, 0);

        if (claimedSum > creditedRefSum) {
          detectedSignals.push({
            code: 'REWARD_CLAIM_DISCREPANCY',
            category: 'reward_abuse',
            labelUz: `Mukofot hisobi nomuvofiqligi (+${(claimedSum - creditedRefSum).toLocaleString('en-US')} ortiqcha TapCoin)`,
            severity: 'high',
            points: 50,
            evidence: { claimedSum, creditedRefSum },
          });
        }

        // Upsert detected audit signals into fraud_events while preserving already-reviewed AUDIT rows
        const userActiveEvents = activeEventsByUser.get(user.id) ?? [];
        for (const sig of detectedSignals) {
          const existingReviewedAudit = userActiveEvents.find(
            (ev) =>
              ev.signalCode === sig.code &&
              ev.dedupeKey.startsWith('AUDIT:') &&
              ev.status === 'reviewed',
          );
          if (existingReviewedAudit) {
            await tx
              .update(fraudEvents)
              .set({
                severity: sig.severity,
                points: sig.points,
                description: sig.labelUz,
                evidenceJson: JSON.stringify(sig.evidence),
                lastDetectedAt: now,
              })
              .where(eq(fraudEvents.id, existingReviewedAudit.id));
            continue;
          }

          const dedupeKey = `AUDIT:${sig.code}:${hourBucket}`;
          await tx
            .insert(fraudEvents)
            .values({
              id: `frd_${crypto.randomBytes(6).toString('hex')}`,
              userId: user.id,
              signalCode: sig.code,
              category: sig.category,
              severity: sig.severity,
              points: sig.points,
              description: sig.labelUz,
              evidenceJson: JSON.stringify(sig.evidence),
              dedupeKey,
              occurrenceCount: 1,
              status: 'open',
              firstDetectedAt: now,
              lastDetectedAt: now,
            })
            .onConflictDoUpdate({
              target: [fraudEvents.userId, fraudEvents.dedupeKey],
              set: {
                severity: sig.severity,
                points: sig.points,
                description: sig.labelUz,
                evidenceJson: JSON.stringify(sig.evidence),
                lastDetectedAt: now,
              },
            });
        }

        // Single-source-of-truth locked recalculation including both 'open' and 'reviewed' events
        const recomputed = await recomputeUserFraudRiskInTx(tx, user.id, now);
        if (recomputed.flagged) {
          if (user.status === 'active') {
            newlyFlagged++;
          }
          if (user.status !== 'suspended') {
            totalFlagged++;
          }
        } else {
          legitimatePreserved++;
        }
        }
        });
      }, 'runFakeUserAudit');
    }, 'runFakeUserAudit');

    const summary: AuditRunSummary = {
      totalAudited: totalAuditedCount,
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
export async function recalculateReferralStatsAndRewards(
  adminActor: string,
  options?: { onlyUserIds?: string[]; skipAuditLog?: boolean },
): Promise<{
  affectedReferrers: number;
  revokedReferrals: number;
  totalRevokedAmount: number;
}> {
  const scopedIds = options?.onlyUserIds
    ? Array.from(new Set(options.onlyUserIds.map((id) => id.trim()).filter(Boolean)))
    : null;
  if (scopedIds && scopedIds.length === 0) {
    return { affectedReferrers: 0, revokedReferrals: 0, totalRevokedAmount: 0 };
  }

  const now = new Date();
  const recalcRunId = crypto.randomBytes(6).toString('hex');

  try {
    const txSummary = await withDbRetry(
      () =>
        withTransactionDeadlockRetry(async () => {
          let affectedReferrers = 0;
          let revokedReferrals = 0;
          let totalRevokedAmount = 0;

          await db.transaction(async (tx) => {
            // 0. Acquire deterministic FOR UPDATE locks on target users FIRST to prevent lost updates & deadlocks
            const userScopeFilter = scopedIds
              ? and(ne(users.status, 'removed'), inArray(users.id, scopedIds))
              : ne(users.status, 'removed');

            const allUsers = await tx
              .select()
              .from(users)
              .where(userScopeFilter)
              .orderBy(asc(users.id))
              .for('update');

            // 0b. Check latest global balance reset timestamp so pre-reset claims/referrals never deduct post-reset balances or re-mint
            const resetRows = await tx
              .select({ createdAt: adminAuditLogs.createdAt })
              .from(adminAuditLogs)
              .where(eq(adminAuditLogs.action, 'GLOBAL_BALANCE_RESET'))
              .orderBy(desc(adminAuditLogs.createdAt))
              .limit(1);
            const latestResetDate: Date | null = resetRows[0]?.createdAt ?? null;

            const newlyRevokedPostResetByReferrer = new Map<string, number>();

            // 1. Revoke referrals where the referred user is removed or suspended
            const badRefConditions = [
              eq(referrals.rewardStatus, 'credited'),
              inArray(users.status, ['removed', 'suspended']),
            ];
            if (scopedIds) {
              badRefConditions.push(inArray(referrals.referrerUserId, scopedIds));
            }

            const badReferrals = await tx
              .select({
                id: referrals.id,
                referrerUserId: referrals.referrerUserId,
                referredUserId: referrals.referredUserId,
                rewardAmount: referrals.rewardAmount,
                createdAt: referrals.createdAt,
              })
              .from(referrals)
              .innerJoin(users, eq(users.id, referrals.referredUserId))
              .where(and(...badRefConditions));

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
              if (!latestResetDate || ref.createdAt >= latestResetDate) {
                newlyRevokedPostResetByReferrer.set(
                  ref.referrerUserId,
                  (newlyRevokedPostResetByReferrer.get(ref.referrerUserId) ?? 0) + ref.rewardAmount,
                );
              }
            }

            // 2. Revoke phantom referral claims not backed by an active credited referral
            const activeCreditedReferrals = await tx
              .select({
                referrerUserId: referrals.referrerUserId,
                referredUserId: referrals.referredUserId,
              })
              .from(referrals)
              .where(
                scopedIds
                  ? and(
                      eq(referrals.rewardStatus, 'credited'),
                      inArray(referrals.referrerUserId, scopedIds),
                    )
                  : eq(referrals.rewardStatus, 'credited'),
              );

            const validClaimPairs = new Set(
              activeCreditedReferrals.map(
                (r) => `${r.referrerUserId}::referral:${r.referredUserId}`,
              ),
            );

            const claimConditions = [
              eq(rewardClaims.claimType, 'referral_bonus'),
              eq(rewardClaims.status, 'credited'),
            ];
            if (scopedIds) {
              claimConditions.push(inArray(rewardClaims.userId, scopedIds));
            }

            const creditedReferralClaims = await tx
              .select()
              .from(rewardClaims)
              .where(and(...claimConditions));

            for (const claim of creditedReferralClaims) {
              if (!validClaimPairs.has(`${claim.userId}::${claim.claimKey}`)) {
                await tx
                  .update(rewardClaims)
                  .set({ status: 'revoked' })
                  .where(eq(rewardClaims.id, claim.id));
                totalRevokedAmount += claim.amount;
                if (!latestResetDate || claim.createdAt >= latestResetDate) {
                  newlyRevokedPostResetByReferrer.set(
                    claim.userId,
                    (newlyRevokedPostResetByReferrer.get(claim.userId) ?? 0) + claim.amount,
                  );
                }
              }
            }

            // 3. Recompute each scoped user's valid referral earnings while preserving ledger-backed non-referral balances
            const validRefConditions = [
              eq(referrals.rewardStatus, 'credited'),
              eq(users.status, 'active'),
              eq(users.isTelegramVerified, true),
            ];
            if (scopedIds) {
              validRefConditions.push(inArray(referrals.referrerUserId, scopedIds));
            }

            const validRefs = await tx
              .select({
                referrerUserId: referrals.referrerUserId,
                rewardAmount: referrals.rewardAmount,
              })
              .from(referrals)
              .innerJoin(users, eq(users.id, referrals.referredUserId))
              .where(and(...validRefConditions));

            const validSumByReferrer = new Map<string, number>();
            for (const vr of validRefs) {
              validSumByReferrer.set(
                vr.referrerUserId,
                (validSumByReferrer.get(vr.referrerUserId) ?? 0) + vr.rewardAmount,
              );
            }

            // Aggregate post-reset ledger-backed non-referral net earnings per user
            const txConditions = [];
            if (scopedIds) {
              txConditions.push(inArray(coinTransactions.userId, scopedIds));
            }
            if (latestResetDate) {
              txConditions.push(gte(coinTransactions.createdAt, latestResetDate));
            }

            const ledgerAggRows = await tx
              .select({
                userId: coinTransactions.userId,
                nonRefIncome: sql<number>`COALESCE(SUM(CASE WHEN ${coinTransactions.txType} = 'income' AND ${coinTransactions.category} <> 'referral' THEN ${coinTransactions.amount} ELSE 0 END), 0)::bigint`,
                totalExpense: sql<number>`COALESCE(SUM(CASE WHEN ${coinTransactions.txType} = 'expense' THEN ${coinTransactions.amount} ELSE 0 END), 0)::bigint`,
              })
              .from(coinTransactions)
              .where(txConditions.length > 0 ? and(...txConditions) : undefined)
              .groupBy(coinTransactions.userId);

            const nonRefFloorByUser = new Map<string, number>();
            for (const row of ledgerAggRows) {
              const net = Math.max(
                0,
                Number(row.nonRefIncome ?? 0) - Number(row.totalExpense ?? 0),
              );
              nonRefFloorByUser.set(row.userId, net);
            }

            for (const u of allUsers) {
              const validReferralSum = validSumByReferrer.get(u.id) ?? 0;

              if (u.referralEarnings > validReferralSum) {
                const newlyRevokedPostReset = newlyRevokedPostResetByReferrer.get(u.id) ?? 0;
                const postResetNonRefFloor = nonRefFloorByUser.get(u.id) ?? 0;
                const maxDeductible = Math.max(0, u.balance - postResetNonRefFloor);
                const deductAmount = Math.min(u.balance, newlyRevokedPostReset, maxDeductible);

                const [updatedUser] = await tx
                  .update(users)
                  .set({
                    balance: sql`GREATEST(0, ${users.balance} - ${deductAmount})`,
                    totalEarned: sql`GREATEST(GREATEST(0, ${users.balance} - ${deductAmount}), ${users.totalEarned} - ${deductAmount})`,
                    referralEarnings: validReferralSum,
                  })
                  .where(eq(users.id, u.id))
                  .returning({ balance: users.balance });

                const finalBalance = updatedUser?.balance ?? Math.max(0, u.balance - deductAmount);

                if (deductAmount > 0) {
                  await recordCoinTransactionInTx(tx, {
                    userId: u.id,
                    txType: 'expense',
                    category: 'adjustment',
                    amount: deductAmount,
                    balanceAfter: finalBalance,
                    description: 'Referal mukofoti qaytarib olindi',
                    reason: "Soxta yoki to'xtatilgan referal qayta hisobi",
                    sourceTable: 'admin_audit_logs',
                    sourceId: null,
                    idempotencyKey: `recalc_deduct:${recalcRunId}:${u.id}`,
                    createdAt: now,
                  });
                }
                affectedReferrers++;
              } else if (u.referralEarnings < validReferralSum) {
                // Only synchronize referralEarnings metadata safely; never auto-mint balance for already-credited/pre-reset claims
                await tx
                  .update(users)
                  .set({ referralEarnings: validReferralSum })
                  .where(eq(users.id, u.id));
                affectedReferrers++;
              }
            }
          });

          return { affectedReferrers, revokedReferrals, totalRevokedAmount };
        }, 'recalculateReferralStatsAndRewards'),
      'recalculateReferralStatsAndRewards',
    );

    if (!options?.skipAuditLog) {
      await logAdminAction(adminActor, 'REFERRALS_RECALCULATED', null, txSummary);
    }
    return txSummary;
  } catch (error) {
    console.error('Database transaction failed (recalculateReferralStatsAndRewards):', error);
    throw new Error('Referal statistikasini qayta hisoblashda xatolik yuz berdi', { cause: error });
  }
}
