import { and, asc, desc, eq } from 'drizzle-orm';
import { db, withDbRetry } from './index.ts';
import {
  isRealVerifiedPlayerRecord,
  SEEDED_DEMO_USER_IDS,
  TEST_DEMO_USER_ID_PREFIXES,
} from './leaderboard.ts';
import { referrals, rewardClaims, users } from './schema.ts';

export type ReferralUiStatus = 'qualified' | 'pending' | 'rejected';
export type RewardUiStatus = 'pending' | 'completed' | 'rejected';
export type QualificationUiStatus = 'qualified' | 'pending' | 'not_qualified';

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface ReferralOverviewDTO {
  totalInvited: number;
  registeredReferrals: number;
  qualifiedReferrals: number;
  totalRewardsEarned: number;
  pendingRewardsCount: number;
  pendingRewardsAmount: number;
  pendingSupported: boolean;
  trackingNote: string;
}

export interface WhoInvitedMeDTO {
  displayName: string;
  referralStatus: RewardUiStatus;
  referrerStatus: 'active' | 'flagged' | 'suspended' | 'removed';
  joinedAt: string;
  invitedAt: string | null;
}

export interface InvitedFriendItemDTO {
  id: string;
  displayName: string;
  registeredAt: string;
  referralStatus: ReferralUiStatus;
  rewardStatus: RewardUiStatus;
  rewardAmount: number;
  isPremium: boolean;
}

export interface ReferralRewardHistoryItemDTO {
  id: string;
  friendDisplayName: string;
  amount: number;
  rewardDate: string;
  status: RewardUiStatus;
}

export interface ReferralInvitationHistoryItemDTO {
  id: string;
  displayName: string;
  registeredAt: string;
  invitedAt: string;
  qualificationStatus: QualificationUiStatus;
  rewardIssued: boolean;
  rewardAmount: number;
}

export interface UserReferralStatisticsResponse {
  overview: ReferralOverviewDTO;
  whoInvitedMe: WhoInvitedMeDTO | null;
  invitedFriends: {
    items: InvitedFriendItemDTO[];
    pagination: PaginationMeta;
  };
  rewardHistory: {
    totalEarned: number;
    items: ReferralRewardHistoryItemDTO[];
    pagination: PaginationMeta;
  };
  invitationHistory: {
    order: 'asc' | 'desc';
    items: ReferralInvitationHistoryItemDTO[];
    pagination: PaginationMeta;
  };
}

export interface ReferralStatsQueryOptions {
  friendsPage?: number;
  friendsLimit?: number;
  rewardsPage?: number;
  rewardsLimit?: number;
  invitationsPage?: number;
  invitationsLimit?: number;
  invitationsOrder?: 'asc' | 'desc';
}

function sanitizeDisplayName(name: string | null | undefined): string {
  const cleaned = typeof name === 'string' ? name.trim() : '';
  return cleaned.length > 0 ? cleaned : "O'yinchi";
}

function isExcludedDemoOrTestId(userId: string): boolean {
  if (!userId) return true;
  if (SEEDED_DEMO_USER_IDS.has(userId)) return true;
  return TEST_DEMO_USER_ID_PREFIXES.some((prefix) => userId.startsWith(prefix));
}

function mapRewardStatusToUi(
  rewardStatus: string,
): RewardUiStatus {
  if (rewardStatus === 'credited') return 'completed';
  if (rewardStatus === 'pending') return 'pending';
  return 'rejected';
}

function paginateItems<T>(
  items: T[],
  rawPage: number | undefined,
  rawLimit: number | undefined,
): { items: T[]; pagination: PaginationMeta } {
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(1, Math.floor(rawLimit!)), 50)
    : 10;
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const requestedPage = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage!)) : 1;
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * limit;
  return {
    items: items.slice(start, start + limit),
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

/**
 * Strictly read-only authoritative PostgreSQL referral statistics and history for the authenticated user.
 * - Never creates, updates, or grants referral rewards on view/refresh.
 * - Derives identity strictly from server-verified userId (req.session.sub).
 * - Never exposes Telegram IDs, phone numbers, emails, or device fingerprints.
 */
export async function getUserReferralStatistics(
  userId: string,
  options: ReferralStatsQueryOptions = {},
): Promise<UserReferralStatisticsResponse | null> {
  const userRows = await withDbRetry(
    () =>
      db
        .select({
          id: users.id,
          telegramId: users.telegramId,
          referredByUserId: users.referredByUserId,
          status: users.status,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1),
    'getUserReferralStatistics.user',
  );
  const currentUser = userRows[0];
  if (!currentUser) return null;

  const [myInboundReferralRows, outboundReferralRows, referralClaimRows] = await Promise.all([
    withDbRetry(
      () =>
        db
          .select({
            id: referrals.id,
            referrerUserId: referrals.referrerUserId,
            rewardStatus: referrals.rewardStatus,
            createdAt: referrals.createdAt,
          })
          .from(referrals)
          .where(eq(referrals.referredUserId, currentUser.id))
          .limit(1),
      'getUserReferralStatistics.inboundReferral',
    ),
    withDbRetry(
      () =>
        db
          .select({
            id: referrals.id,
            referredUserId: referrals.referredUserId,
            rewardAmount: referrals.rewardAmount,
            rewardStatus: referrals.rewardStatus,
            createdAt: referrals.createdAt,
            creditedAt: referrals.creditedAt,
            revokedAt: referrals.revokedAt,
            friendFirstName: users.firstName,
            friendTelegramId: users.telegramId,
            friendIsPremium: users.isPremium,
            friendIsVerified: users.isTelegramVerified,
            friendStatus: users.status,
            friendCreatedAt: users.createdAt,
          })
          .from(referrals)
          .innerJoin(users, eq(users.id, referrals.referredUserId))
          .where(eq(referrals.referrerUserId, currentUser.id))
          .orderBy(desc(referrals.createdAt), asc(referrals.id)),
      'getUserReferralStatistics.outboundReferrals',
    ),
    withDbRetry(
      () =>
        db
          .select({
            id: rewardClaims.id,
            claimKey: rewardClaims.claimKey,
            amount: rewardClaims.amount,
            status: rewardClaims.status,
            createdAt: rewardClaims.createdAt,
          })
          .from(rewardClaims)
          .where(
            and(
              eq(rewardClaims.userId, currentUser.id),
              eq(rewardClaims.claimType, 'referral_bonus'),
            ),
          )
          .orderBy(desc(rewardClaims.createdAt), asc(rewardClaims.id)),
      'getUserReferralStatistics.rewardClaims',
    ),
  ]);

  // 1. Resolve "Who Invited Me?" safely without exposing Telegram ID or private details
  let whoInvitedMe: WhoInvitedMeDTO | null = null;
  const inboundRef = myInboundReferralRows[0] ?? null;
  const referrerId = inboundRef?.referrerUserId ?? currentUser.referredByUserId ?? null;

  if (referrerId && referrerId !== currentUser.id) {
    const referrerRows = await withDbRetry(
      () =>
        db
          .select({
            id: users.id,
            firstName: users.firstName,
            status: users.status,
            createdAt: users.createdAt,
          })
          .from(users)
          .where(eq(users.id, referrerId))
          .limit(1),
      'getUserReferralStatistics.referrer',
    );
    const referrer = referrerRows[0];
    if (referrer) {
      whoInvitedMe = {
        displayName: sanitizeDisplayName(referrer.firstName),
        referralStatus: inboundRef ? mapRewardStatusToUi(inboundRef.rewardStatus) : 'completed',
        referrerStatus: (referrer.status as WhoInvitedMeDTO['referrerStatus']) || 'active',
        joinedAt: referrer.createdAt.toISOString(),
        invitedAt: inboundRef ? inboundRef.createdAt.toISOString() : null,
      };
    }
  }

  // 2. Deduplicate outbound referral records strictly (prevent self-referral / duplicate TG ID / demo seeds)
  const seenReferredUserIds = new Set<string>();
  const seenReferredTelegramIds = new Set<string>();
  const cleanReferrals: typeof outboundReferralRows = [];

  for (const row of outboundReferralRows) {
    const cleanTgId = row.friendTelegramId ? row.friendTelegramId.trim() : null;
    if (
      row.referredUserId === currentUser.id ||
      (currentUser.telegramId && cleanTgId && cleanTgId === currentUser.telegramId.trim())
    ) {
      continue;
    }
    if (isExcludedDemoOrTestId(row.referredUserId)) {
      continue;
    }
    if (seenReferredUserIds.has(row.referredUserId)) continue;
    if (cleanTgId && seenReferredTelegramIds.has(cleanTgId)) continue;

    seenReferredUserIds.add(row.referredUserId);
    if (cleanTgId) seenReferredTelegramIds.add(cleanTgId);
    cleanReferrals.push(row);
  }

  const friendNameByUserId = new Map<string, string>();
  const referralByReferredUserId = new Map<string, (typeof cleanReferrals)[number]>();
  for (const r of cleanReferrals) {
    friendNameByUserId.set(r.referredUserId, sanitizeDisplayName(r.friendFirstName));
    referralByReferredUserId.set(r.referredUserId, r);
  }

  // 3. Build authoritative Referral Reward History directly from reward_claims + non-credited referrals
  const claimMapByReferredId = new Map<string, (typeof referralClaimRows)[number]>();
  const seenClaimKeys = new Set<string>();
  const rewardHistoryItems: ReferralRewardHistoryItemDTO[] = [];
  let authoritativeTotalEarned = 0;

  for (const claim of referralClaimRows) {
    if (seenClaimKeys.has(claim.claimKey)) continue;
    seenClaimKeys.add(claim.claimKey);

    const referredId = claim.claimKey.startsWith('referral:')
      ? claim.claimKey.slice('referral:'.length)
      : '';
    if (referredId && isExcludedDemoOrTestId(referredId)) {
      continue;
    }
    if (referredId) {
      claimMapByReferredId.set(referredId, claim);
    }

    const linkedReferral = referredId ? referralByReferredUserId.get(referredId) : undefined;
    let status: RewardUiStatus =
      claim.status === 'credited' ? 'completed' : 'rejected';
    if (linkedReferral) {
      if (linkedReferral.rewardStatus === 'pending') {
        status = 'pending';
      } else if (
        linkedReferral.rewardStatus === 'revoked' ||
        linkedReferral.rewardStatus === 'blocked'
      ) {
        status = 'rejected';
      }
    }

    const safeAmount = Math.max(0, Number(claim.amount) || 0);
    if (claim.status === 'credited') {
      authoritativeTotalEarned += safeAmount;
    }

    rewardHistoryItems.push({
      id: claim.id,
      friendDisplayName:
        (referredId ? friendNameByUserId.get(referredId) : undefined) ??
        "Tasdiqlangan do'st",
      amount: safeAmount,
      rewardDate: claim.createdAt.toISOString(),
      status,
    });
  }

  // Include referrals with pending/revoked/blocked status that do not have a reward_claims row
  for (const ref of cleanReferrals) {
    if (claimMapByReferredId.has(ref.referredUserId)) continue;
    const status = mapRewardStatusToUi(ref.rewardStatus);
    if (status === 'pending' || status === 'rejected') {
      rewardHistoryItems.push({
        id: `ref_reward_${ref.id}`,
        friendDisplayName: sanitizeDisplayName(ref.friendFirstName),
        amount: Math.max(0, Number(ref.rewardAmount) || 0),
        rewardDate: (ref.revokedAt ?? ref.creditedAt ?? ref.createdAt).toISOString(),
        status,
      });
    }
  }

  rewardHistoryItems.sort(
    (a, b) => Date.parse(b.rewardDate) - Date.parse(a.rewardDate),
  );

  // 4. Overview Metrics
  const registeredReferralsCount = cleanReferrals.filter(
    (r) => r.friendStatus !== 'removed',
  ).length;
  const qualifiedReferralsCount = cleanReferrals.filter(
    (r) =>
      r.rewardStatus === 'credited' &&
      isRealVerifiedPlayerRecord({
        id: r.referredUserId,
        status: r.friendStatus,
        isTelegramVerified: r.friendIsVerified,
        telegramId: r.friendTelegramId,
      }),
  ).length;
  const pendingReferrals = cleanReferrals.filter((r) => r.rewardStatus === 'pending');
  const pendingRewardsAmount = pendingReferrals.reduce(
    (sum, r) => sum + Math.max(0, Number(r.rewardAmount) || 0),
    0,
  );

  // 5. My Invited Friends list (privacy-safe: NO Telegram ID, NO phone number)
  const invitedFriendsAll: InvitedFriendItemDTO[] = cleanReferrals.map((r) => {
    const isQualified =
      r.rewardStatus === 'credited' &&
      isRealVerifiedPlayerRecord({
        id: r.referredUserId,
        status: r.friendStatus,
        isTelegramVerified: r.friendIsVerified,
        telegramId: r.friendTelegramId,
      });
    const rewardStatus = mapRewardStatusToUi(r.rewardStatus);
    const referralStatus: ReferralUiStatus =
      rewardStatus === 'pending'
        ? 'pending'
        : isQualified
          ? 'qualified'
          : 'rejected';

    return {
      id: r.id,
      displayName: sanitizeDisplayName(r.friendFirstName),
      registeredAt: r.friendCreatedAt.toISOString(),
      referralStatus,
      rewardStatus,
      rewardAmount: Math.max(0, Number(r.rewardAmount) || 0),
      isPremium: Boolean(r.friendIsPremium),
    };
  });

  // 6. Chronological Referral Invitation History
  const invitationsOrder: 'asc' | 'desc' =
    options.invitationsOrder === 'desc' ? 'desc' : 'asc';
  const invitationHistoryAll: ReferralInvitationHistoryItemDTO[] = [...cleanReferrals]
    .sort((a, b) =>
      invitationsOrder === 'asc'
        ? a.createdAt.getTime() - b.createdAt.getTime()
        : b.createdAt.getTime() - a.createdAt.getTime(),
    )
    .map((r) => {
      const claim = claimMapByReferredId.get(r.referredUserId);
      const isQualified =
        r.rewardStatus === 'credited' &&
        isRealVerifiedPlayerRecord({
          id: r.referredUserId,
          status: r.friendStatus,
          isTelegramVerified: r.friendIsVerified,
          telegramId: r.friendTelegramId,
        });
      const qualificationStatus: QualificationUiStatus =
        r.rewardStatus === 'pending'
          ? 'pending'
          : isQualified
            ? 'qualified'
            : 'not_qualified';
      const rewardIssued =
        Boolean(claim && claim.status === 'credited') || r.rewardStatus === 'credited';

      return {
        id: r.id,
        displayName: sanitizeDisplayName(r.friendFirstName),
        registeredAt: r.friendCreatedAt.toISOString(),
        invitedAt: r.createdAt.toISOString(),
        qualificationStatus,
        rewardIssued,
        rewardAmount: Math.max(0, Number(claim?.amount ?? r.rewardAmount) || 0),
      };
    });

  return {
    overview: {
      totalInvited: cleanReferrals.length,
      registeredReferrals: registeredReferralsCount,
      qualifiedReferrals: qualifiedReferralsCount,
      totalRewardsEarned: authoritativeTotalEarned,
      pendingRewardsCount: pendingReferrals.length,
      pendingRewardsAmount,
      pendingSupported: true,
      trackingNote:
        "Baza ro'yxatdan o'tgan va tasdiqlangan referallarni hisoblaydi; hali ilovaga kirmagan havola bosishlari saqlanmaydi.",
    },
    whoInvitedMe,
    invitedFriends: paginateItems(
      invitedFriendsAll,
      options.friendsPage,
      options.friendsLimit,
    ),
    rewardHistory: {
      totalEarned: authoritativeTotalEarned,
      ...paginateItems(
        rewardHistoryItems,
        options.rewardsPage,
        options.rewardsLimit,
      ),
    },
    invitationHistory: {
      order: invitationsOrder,
      ...paginateItems(
        invitationHistoryAll,
        options.invitationsPage,
        options.invitationsLimit,
      ),
    },
  };
}
