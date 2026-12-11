import crypto from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db, withDbRetry, withTransactionDeadlockRetry } from './index.ts';
import {
  adminAuditLogs,
  rewardClaims,
  sponsorChannelClaims,
  sponsorChannels,
  users,
  type SponsorChannelRecord,
} from './schema.ts';
import { verifyTelegramChannelMembership } from '../../server/telegramBot.ts';
import { recordCoinTransactionInTx } from './coinLedger.ts';
import {
  formatRestrictionErrorMessage,
  getActiveRewardRestriction,
} from '../../server/antiFraud.ts';

export interface SponsorChannelInput {
  title: string;
  description?: string;
  telegramUsername: string;
  inviteUrl?: string;
  rewardAmount: number;
  isActive?: boolean;
}

export interface NormalizedSponsorChannelInput {
  title: string;
  description: string;
  telegramUsername: string;
  inviteUrl: string;
  rewardAmount: number;
  isActive: boolean;
}

const PUBLIC_USERNAME_REGEX = /^@[A-Za-z][A-Za-z0-9_]{3,31}$/;
const NUMERIC_CHAT_ID_REGEX = /^-100\d{5,15}$/;

export function normalizeSponsorChannelInput(
  raw: Partial<SponsorChannelInput>,
): { ok: true; data: NormalizedSponsorChannelInput } | { ok: false; error: string } {
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (title.length < 2 || title.length > 80) {
    return { ok: false, error: "Kanal nomi 2 dan 80 tagacha belgidan iborat bo'lishi kerak" };
  }

  const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, 220) : '';

  let tgIdentifier = typeof raw.telegramUsername === 'string' ? raw.telegramUsername.trim() : '';
  // Allow admin to paste https://t.me/channelname and normalize to @channelname
  const tmeUsernameMatch = tgIdentifier.match(/^https?:\/\/(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{3,31})\/?$/i);
  if (tmeUsernameMatch) {
    tgIdentifier = `@${tmeUsernameMatch[1]}`;
  } else if (tgIdentifier && !tgIdentifier.startsWith('@') && !tgIdentifier.startsWith('-100')) {
    tgIdentifier = `@${tgIdentifier}`;
  }

  const isPublicHandle = PUBLIC_USERNAME_REGEX.test(tgIdentifier);
  const isPrivateChatId = NUMERIC_CHAT_ID_REGEX.test(tgIdentifier);
  if (!isPublicHandle && !isPrivateChatId) {
    return {
      ok: false,
      error: "Telegram username (@kanal_nomi) yoki maxfiy kanal ID (-100...) noto'g'ri formatda",
    };
  }

  let inviteUrl = typeof raw.inviteUrl === 'string' ? raw.inviteUrl.trim() : '';
  if (!inviteUrl && isPublicHandle) {
    inviteUrl = `https://t.me/${tgIdentifier.slice(1)}`;
  }

  // Strictly validate invite URL to Telegram HTTPS links only (prevents javascript:/data:/phishing)
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(inviteUrl);
  } catch {
    return {
      ok: false,
      error: "Taklif havolasi to'g'ri https://t.me/... formatida bo'lishi kerak",
    };
  }

  const allowedHosts = new Set(['t.me', 'telegram.me']);
  if (parsedUrl.protocol !== 'https:' || !allowedHosts.has(parsedUrl.hostname.toLowerCase())) {
    return {
      ok: false,
      error: "Faqat rasmiy https://t.me/... taklif havolalariga ruxsat beriladi",
    };
  }
  if (!parsedUrl.pathname || parsedUrl.pathname === '/') {
    return {
      ok: false,
      error: "Taklif havolasida kanal nomi yoki maxfiy taklif kodi bo'lishi shart",
    };
  }

  const rewardAmount = Number(raw.rewardAmount);
  if (!Number.isInteger(rewardAmount) || rewardAmount < 10 || rewardAmount > 1_000_000) {
    return {
      ok: false,
      error: "Mukofot miqdori 10 dan 1,000,000 gacha butun TapCoin bo'lishi kerak",
    };
  }

  const isActive = raw.isActive === undefined ? true : Boolean(raw.isActive);

  return {
    ok: true,
    data: {
      title,
      description,
      telegramUsername: tgIdentifier,
      inviteUrl: parsedUrl.toString(),
      rewardAmount,
      isActive,
    },
  };
}

export async function listActiveSponsorChannelsPublic() {
  try {
    const activeChannels = await withDbRetry(
      () =>
        db
          .select()
          .from(sponsorChannels)
          .where(and(eq(sponsorChannels.isActive, true), eq(sponsorChannels.isArchived, false)))
          .orderBy(desc(sponsorChannels.createdAt)),
      'listActiveSponsorChannelsPublic.channels',
    );

    return activeChannels.map((ch) => ({
      id: ch.id,
      title: ch.title,
      description: ch.description,
      telegramUsername: ch.telegramUsername,
      inviteUrl: ch.inviteUrl,
      rewardAmount: ch.rewardAmount,
      isClaimed: false,
      claimedAt: null,
    }));
  } catch (error) {
    console.error('Database query failed (listActiveSponsorChannelsPublic):', error);
    throw new Error("Homiy kanallar ro'yxatini yuklashda xatolik yuz berdi", { cause: error });
  }
}

export async function listActiveSponsorChannelsForUser(userId: string) {
  try {
    const [activeChannels, userClaims] = await Promise.all([
      withDbRetry(
        () =>
          db
            .select()
            .from(sponsorChannels)
            .where(and(eq(sponsorChannels.isActive, true), eq(sponsorChannels.isArchived, false)))
            .orderBy(desc(sponsorChannels.createdAt)),
        'listActiveSponsorChannelsForUser.channels',
      ),
      withDbRetry(
        () =>
          db
            .select({
              channelId: sponsorChannelClaims.channelId,
              claimedAt: sponsorChannelClaims.claimedAt,
              rewardAmount: sponsorChannelClaims.rewardAmount,
              memberStatus: sponsorChannelClaims.memberStatus,
            })
            .from(sponsorChannelClaims)
            .where(eq(sponsorChannelClaims.userId, userId)),
        'listActiveSponsorChannelsForUser.claims',
      ),
    ]);

    const claimByChannelId = new Map(userClaims.map((c) => [c.channelId, c]));

    return activeChannels.map((ch) => {
      const claim = claimByChannelId.get(ch.id);
      return {
        id: ch.id,
        title: ch.title,
        description: ch.description,
        telegramUsername: ch.telegramUsername,
        inviteUrl: ch.inviteUrl,
        rewardAmount: ch.rewardAmount,
        isClaimed: Boolean(claim),
        claimedAt: claim ? claim.claimedAt.toISOString() : null,
      };
    });
  } catch (error) {
    console.error('Database query failed (listActiveSponsorChannelsForUser):', error);
    throw new Error("Homiy kanallar ro'yxatini yuklashda xatolik yuz berdi", { cause: error });
  }
}

export async function getAdminSponsorsOverview() {
  try {
    const allChannels = await db
      .select()
      .from(sponsorChannels)
      .orderBy(desc(sponsorChannels.createdAt));

    const allClaims = await db
      .select({
        id: sponsorChannelClaims.id,
        channelId: sponsorChannelClaims.channelId,
        userId: sponsorChannelClaims.userId,
        telegramId: sponsorChannelClaims.telegramId,
        rewardAmount: sponsorChannelClaims.rewardAmount,
        memberStatus: sponsorChannelClaims.memberStatus,
        claimedAt: sponsorChannelClaims.claimedAt,
        userFirstName: users.firstName,
        userUsername: users.username,
        channelTitle: sponsorChannels.title,
        channelUsername: sponsorChannels.telegramUsername,
      })
      .from(sponsorChannelClaims)
      .innerJoin(users, eq(users.id, sponsorChannelClaims.userId))
      .innerJoin(sponsorChannels, eq(sponsorChannels.id, sponsorChannelClaims.channelId))
      .orderBy(desc(sponsorChannelClaims.claimedAt));

    const statsByChannel = new Map<string, { completedCount: number; totalDistributed: number }>();
    let totalDistributed = 0;
    for (const c of allClaims) {
      const prev = statsByChannel.get(c.channelId) ?? { completedCount: 0, totalDistributed: 0 };
      prev.completedCount += 1;
      prev.totalDistributed += c.rewardAmount;
      statsByChannel.set(c.channelId, prev);
      totalDistributed += c.rewardAmount;
    }

    const channels = allChannels.map((ch) => {
      const st = statsByChannel.get(ch.id) ?? { completedCount: 0, totalDistributed: 0 };
      return {
        id: ch.id,
        title: ch.title,
        description: ch.description,
        telegramUsername: ch.telegramUsername,
        inviteUrl: ch.inviteUrl,
        rewardAmount: ch.rewardAmount,
        isActive: ch.isActive,
        isArchived: ch.isArchived,
        completedCount: st.completedCount,
        totalDistributed: st.totalDistributed,
        createdAt: ch.createdAt.toISOString(),
        updatedAt: ch.updatedAt.toISOString(),
      };
    });

    return {
      summary: {
        activeChannels: allChannels.filter((c) => c.isActive && !c.isArchived).length,
        pausedChannels: allChannels.filter((c) => !c.isActive && !c.isArchived).length,
        archivedChannels: allChannels.filter((c) => c.isArchived).length,
        totalClaims: allClaims.length,
        totalDistributed,
      },
      channels,
      claimsHistory: allClaims.slice(0, 100).map((c) => ({
        id: c.id,
        channelId: c.channelId,
        channelTitle: c.channelTitle,
        channelUsername: c.channelUsername,
        userId: c.userId,
        telegramId: c.telegramId,
        firstName: c.userFirstName,
        username: c.userUsername,
        rewardAmount: c.rewardAmount,
        memberStatus: c.memberStatus,
        claimedAt: c.claimedAt.toISOString(),
      })),
    };
  } catch (error) {
    console.error('Database query failed (getAdminSponsorsOverview):', error);
    throw new Error("Admin homiy kanallar ma'lumotlarini yuklashda xatolik yuz berdi", {
      cause: error,
    });
  }
}

export async function createSponsorChannel(
  input: NormalizedSponsorChannelInput,
  adminTelegramId: string,
  adminActor: string,
): Promise<SponsorChannelRecord> {
  try {
    const now = new Date();
    const id = `sp_${crypto.randomBytes(6).toString('hex')}`;

    return await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(sponsorChannels)
        .values({
          id,
          title: input.title,
          description: input.description,
          telegramUsername: input.telegramUsername,
          inviteUrl: input.inviteUrl,
          rewardAmount: input.rewardAmount,
          isActive: input.isActive,
          isArchived: false,
          createdByTelegramId: adminTelegramId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const channel = inserted[0];

      await tx.insert(adminAuditLogs).values({
        id: `aud_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'SPONSOR_CHANNEL_CREATED',
        targetUserId: null,
        details: JSON.stringify({
          channelId: channel.id,
          title: channel.title,
          telegramUsername: channel.telegramUsername,
          rewardAmount: channel.rewardAmount,
          isActive: channel.isActive,
        }),
        createdAt: now,
      });

      return channel;
    });
  } catch (error) {
    console.error('Database write failed (createSponsorChannel):', error);
    throw new Error("Homiy kanalni qo'shishda xatolik yuz berdi", { cause: error });
  }
}

export async function updateSponsorChannel(
  channelId: string,
  patch: Partial<SponsorChannelInput>,
  adminActor: string,
): Promise<{ ok: true; channel: SponsorChannelRecord } | { ok: false; status: number; error: string }> {
  try {
    const existingRows = await db
      .select()
      .from(sponsorChannels)
      .where(eq(sponsorChannels.id, channelId))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return { ok: false, status: 404, error: 'Homiy kanal topilmadi' };
    }

    const merged = normalizeSponsorChannelInput({
      title: patch.title ?? existing.title,
      description: patch.description ?? existing.description,
      telegramUsername: patch.telegramUsername ?? existing.telegramUsername,
      inviteUrl: patch.inviteUrl ?? existing.inviteUrl,
      rewardAmount: patch.rewardAmount ?? existing.rewardAmount,
      isActive: patch.isActive ?? existing.isActive,
    });
    if (!merged.ok) {
      return { ok: false, status: 400, error: merged.error };
    }

    const now = new Date();
    const updated = await db.transaction(async (tx) => {
      const rows = await tx
        .update(sponsorChannels)
        .set({
          title: merged.data.title,
          description: merged.data.description,
          telegramUsername: merged.data.telegramUsername,
          inviteUrl: merged.data.inviteUrl,
          rewardAmount: merged.data.rewardAmount,
          isActive: existing.isArchived ? false : merged.data.isActive,
          updatedAt: now,
        })
        .where(eq(sponsorChannels.id, channelId))
        .returning();

      const action =
        patch.isActive !== undefined &&
        patch.title === undefined &&
        patch.telegramUsername === undefined &&
        patch.rewardAmount === undefined
          ? 'SPONSOR_CHANNEL_TOGGLED'
          : 'SPONSOR_CHANNEL_UPDATED';

      await tx.insert(adminAuditLogs).values({
        id: `aud_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action,
        targetUserId: null,
        details: JSON.stringify({
          channelId,
          title: merged.data.title,
          telegramUsername: merged.data.telegramUsername,
          rewardAmount: merged.data.rewardAmount,
          isActive: existing.isArchived ? false : merged.data.isActive,
        }),
        createdAt: now,
      });

      return rows[0];
    });

    return { ok: true, channel: updated };
  } catch (error) {
    console.error('Database write failed (updateSponsorChannel):', error);
    throw new Error('Homiy kanalni yangilashda xatolik yuz berdi', { cause: error });
  }
}

/**
 * Safely archives and deactivates a sponsor channel instead of destructive deletion
 * so all historical sponsor_channel_claims, reward_claims, and user balances stay intact.
 */
export async function archiveSponsorChannel(
  channelId: string,
  adminActor: string,
): Promise<{ ok: true; channel: SponsorChannelRecord } | { ok: false; status: number; error: string }> {
  try {
    const existingRows = await db
      .select()
      .from(sponsorChannels)
      .where(eq(sponsorChannels.id, channelId))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return { ok: false, status: 404, error: 'Homiy kanal topilmadi' };
    }

    const now = new Date();
    const archived = await db.transaction(async (tx) => {
      const rows = await tx
        .update(sponsorChannels)
        .set({
          isActive: false,
          isArchived: true,
          updatedAt: now,
        })
        .where(eq(sponsorChannels.id, channelId))
        .returning();

      await tx.insert(adminAuditLogs).values({
        id: `aud_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'SPONSOR_CHANNEL_ARCHIVED',
        targetUserId: null,
        details: JSON.stringify({
          channelId,
          title: existing.title,
          telegramUsername: existing.telegramUsername,
          historicalClaimsPreserved: true,
        }),
        createdAt: now,
      });

      return rows[0];
    });

    return { ok: true, channel: archived };
  } catch (error) {
    console.error('Database write failed (archiveSponsorChannel):', error);
    throw new Error('Homiy kanalni arxivlashda xatolik yuz berdi', { cause: error });
  }
}

export async function restoreSponsorChannel(
  channelId: string,
  adminActor: string,
): Promise<{ ok: true; channel: SponsorChannelRecord } | { ok: false; status: number; error: string }> {
  try {
    const existingRows = await db
      .select()
      .from(sponsorChannels)
      .where(eq(sponsorChannels.id, channelId))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return { ok: false, status: 404, error: 'Homiy kanal topilmadi' };
    }

    const now = new Date();
    const restored = await db.transaction(async (tx) => {
      const rows = await tx
        .update(sponsorChannels)
        .set({
          isArchived: false,
          isActive: true,
          updatedAt: now,
        })
        .where(eq(sponsorChannels.id, channelId))
        .returning();

      await tx.insert(adminAuditLogs).values({
        id: `aud_${crypto.randomBytes(6).toString('hex')}`,
        adminActor,
        action: 'SPONSOR_CHANNEL_RESTORED',
        targetUserId: null,
        details: JSON.stringify({
          channelId,
          title: existing.title,
          telegramUsername: existing.telegramUsername,
        }),
        createdAt: now,
      });

      return rows[0];
    });

    return { ok: true, channel: restored };
  } catch (error) {
    console.error('Database write failed (restoreSponsorChannel):', error);
    throw new Error('Homiy kanalni tiklashda xatolik yuz berdi', { cause: error });
  }
}

export type VerifySponsorClaimResult =
  | {
      ok: true;
      channelId: string;
      channelTitle: string;
      rewardAmount: number;
      memberStatus: 'member' | 'administrator' | 'creator';
      newBalance: number;
      newTotalEarned: number;
      claimedAt: string;
    }
  | {
      ok: false;
      status: number;
      alreadyClaimed?: boolean;
      error: string;
    };

/**
 * Verifies real Telegram channel subscription on the server via getChatMember
 * and atomically awards the sponsor channel reward inside a PostgreSQL transaction.
 * Unique constraints (channel_id, user_id) and (channel_id, telegram_id) guarantee
 * strictly one reward per user per channel even under concurrent duplicate requests.
 */
export async function verifyAndClaimSponsorChannel(params: {
  userId: string;
  sessionVerified: boolean;
  channelId: string;
  botToken: string;
}): Promise<VerifySponsorClaimResult> {
  if (!params.sessionVerified) {
    return {
      ok: false,
      status: 403,
      error: 'Obunani tekshirish uchun ilovani tasdiqlangan Telegram Mini App orqali oching',
    };
  }

  try {
    const userRows = await db.select().from(users).where(eq(users.id, params.userId)).limit(1);
    const user = userRows[0];
    if (!user || (user.status !== 'active' && user.status !== 'flagged')) {
      return { ok: false, status: 403, error: 'Hisobingiz faol emas' };
    }
    const restriction = getActiveRewardRestriction(user);
    if (restriction) {
      return { ok: false, status: 403, error: formatRestrictionErrorMessage(restriction) };
    }
    if (!user.isTelegramVerified || !user.telegramId || !/^\d{5,15}$/.test(user.telegramId)) {
      return {
        ok: false,
        status: 403,
        error: 'Faqat tasdiqlangan Telegram hisoblari homiy kanal mukofotini ola oladi',
      };
    }

    const channelRows = await db
      .select()
      .from(sponsorChannels)
      .where(eq(sponsorChannels.id, params.channelId))
      .limit(1);
    const channel = channelRows[0];
    if (!channel || channel.isArchived || !channel.isActive) {
      return { ok: false, status: 404, error: 'Ushbu homiy kanal faol emas yoki topilmadi' };
    }

    // Fast-path duplicate check before calling Telegram API
    const existingClaim = await db
      .select({ id: sponsorChannelClaims.id })
      .from(sponsorChannelClaims)
      .where(
        and(
          eq(sponsorChannelClaims.channelId, channel.id),
          eq(sponsorChannelClaims.userId, user.id),
        ),
      )
      .limit(1);
    if (existingClaim.length > 0) {
      return {
        ok: false,
        status: 409,
        alreadyClaimed: true,
        error: 'Ushbu kanal mukofoti allaqachon olingan',
      };
    }

    // REAL server-side Telegram Bot API getChatMember verification
    const membership = await verifyTelegramChannelMembership(
      params.botToken,
      channel.telegramUsername,
      user.telegramId,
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

    const now = new Date();
    const claimId = `spc_${crypto.randomBytes(6).toString('hex')}`;
    const rewardClaimId = `clm_${crypto.randomBytes(6).toString('hex')}`;
    const auditId = `aud_${crypto.randomBytes(6).toString('hex')}`;

    const txResult = await withDbRetry(
      () =>
        withTransactionDeadlockRetry(
          () =>
            db.transaction(async (tx) => {
              // Lock user row first (global lock order) and re-verify active/unrestricted status
              const lockedUserRows = await tx
                .select()
                .from(users)
                .where(eq(users.id, user.id))
                .for('update')
                .limit(1);
              const lockedUser = lockedUserRows[0];
              if (
                !lockedUser ||
                (lockedUser.status !== 'active' && lockedUser.status !== 'flagged')
              ) {
                return { ok: false as const, status: 403, error: 'Hisobingiz faol emas' };
              }
              const txRestriction = getActiveRewardRestriction(lockedUser, now);
              if (txRestriction) {
                return {
                  ok: false as const,
                  status: 403,
                  error: formatRestrictionErrorMessage(txRestriction),
                };
              }

              // Re-verify active status inside transaction
              const freshChannelRows = await tx
                .select()
                .from(sponsorChannels)
                .where(
                  and(
                    eq(sponsorChannels.id, channel.id),
                    eq(sponsorChannels.isActive, true),
                    eq(sponsorChannels.isArchived, false),
                  ),
                )
                .limit(1);
              const freshChannel = freshChannelRows[0];
              if (!freshChannel) {
                return {
                  ok: false as const,
                  status: 404,
                  error: 'Ushbu homiy kanal endi faol emas',
                };
              }

              // Unique constraints uq_sponsor_claims_channel_user & uq_sponsor_claims_channel_tg
              // enforce strict single-claim semantics even under simultaneous concurrent requests.
              const insertedSponsorClaim = await tx
                .insert(sponsorChannelClaims)
                .values({
                  id: claimId,
                  channelId: freshChannel.id,
                  userId: lockedUser.id,
                  telegramId: lockedUser.telegramId!,
                  rewardAmount: freshChannel.rewardAmount,
                  memberStatus: membership.status,
                  claimedAt: now,
                })
                .onConflictDoNothing()
                .returning();

              if (insertedSponsorClaim.length === 0) {
                return {
                  ok: false as const,
                  status: 409,
                  alreadyClaimed: true,
                  error: 'Ushbu kanal mukofoti allaqachon olingan',
                };
              }

              const insertedRewardClaim = await tx
                .insert(rewardClaims)
                .values({
                  id: rewardClaimId,
                  userId: lockedUser.id,
                  claimType: 'sponsor_channel',
                  claimKey: `sponsor:${freshChannel.id}`,
                  amount: freshChannel.rewardAmount,
                  status: 'credited',
                  createdAt: now,
                })
                .onConflictDoNothing()
                .returning();

              if (insertedRewardClaim.length === 0) {
                throw new Error('DUPLICATE_REWARD_CLAIM');
              }

              const updatedUserRows = await tx
                .update(users)
                .set({
                  balance: sql`${users.balance} + ${freshChannel.rewardAmount}`,
                  totalEarned: sql`${users.totalEarned} + ${freshChannel.rewardAmount}`,
                  lastActiveAt: now,
                })
                .where(eq(users.id, lockedUser.id))
                .returning({ balance: users.balance, totalEarned: users.totalEarned });

              const newBalanceAfterSponsor =
                updatedUserRows[0]?.balance ?? lockedUser.balance + freshChannel.rewardAmount;

              await recordCoinTransactionInTx(tx, {
                userId: lockedUser.id,
                txType: 'income',
                category: 'task',
                amount: freshChannel.rewardAmount,
                balanceAfter: newBalanceAfterSponsor,
                description: `Homiy kanal: ${freshChannel.title}`,
                reason: `${freshChannel.telegramUsername} kanaliga obuna`,
                sourceTable: 'reward_claims',
                sourceId: rewardClaimId,
                idempotencyKey: `sponsor:${freshChannel.id}`,
                createdAt: now,
              });

              await tx.insert(adminAuditLogs).values({
                id: auditId,
                adminActor: `user_tg:${lockedUser.telegramId}`,
                action: 'SPONSOR_REWARD_CLAIMED',
                targetUserId: lockedUser.id,
                details: JSON.stringify({
                  channelId: freshChannel.id,
                  channelTitle: freshChannel.title,
                  telegramUsername: freshChannel.telegramUsername,
                  rewardAmount: freshChannel.rewardAmount,
                  memberStatus: membership.status,
                }),
                createdAt: now,
              });

              return {
                ok: true as const,
                channelId: freshChannel.id,
                channelTitle: freshChannel.title,
                rewardAmount: freshChannel.rewardAmount,
                memberStatus: membership.status,
                newBalance:
                  updatedUserRows[0]?.balance ?? lockedUser.balance + freshChannel.rewardAmount,
                newTotalEarned:
                  updatedUserRows[0]?.totalEarned ??
                  lockedUser.totalEarned + freshChannel.rewardAmount,
                claimedAt: now.toISOString(),
              };
            }),
          'verifyAndClaimSponsorChannel',
        ),
      'verifyAndClaimSponsorChannel',
    );

    return txResult;
  } catch (error) {
    if (error instanceof Error && error.message === 'DUPLICATE_REWARD_CLAIM') {
      return {
        ok: false,
        status: 409,
        alreadyClaimed: true,
        error: 'Ushbu kanal mukofoti allaqachon olingan',
      };
    }
    console.error('Database operation failed (verifyAndClaimSponsorChannel):', error);
    return {
      ok: false,
      status: 500,
      error: 'Mukofotni saqlashda xatolik yuz berdi',
    };
  }
}
