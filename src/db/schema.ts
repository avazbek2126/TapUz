import { relations } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    firebaseUid: text('firebase_uid').unique(),
    telegramId: text('telegram_id').unique(),
    username: text('username'),
    firstName: text('first_name').notNull(),
    isPremium: boolean('is_premium').notNull().default(false),
    isTelegramVerified: boolean('is_telegram_verified').notNull().default(false),
    referralCode: text('referral_code').notNull().unique(),
    referredByUserId: text('referred_by_user_id'),
    balance: integer('balance').notNull().default(0),
    totalEarned: integer('total_earned').notNull().default(0),
    referralEarnings: integer('referral_earnings').notNull().default(0),
    totalTaps: integer('total_taps').notNull().default(0),
    energy: integer('energy').notNull().default(100),
    maxEnergy: integer('max_energy').notNull().default(100),
    rechargeRate: integer('recharge_rate').notNull().default(1),
    energyUpdatedAt: timestamp('energy_updated_at', { withTimezone: true }).notNull().defaultNow(),
    tapPower: integer('tap_power').notNull().default(1),
    tapPowerLevel: integer('tap_power_level').notNull().default(1),
    energyLimitLevel: integer('energy_limit_level').notNull().default(1),
    rechargeSpeedLevel: integer('recharge_speed_level').notNull().default(1),
    freeRefillsLeft: integer('free_refills_left').notNull().default(3),
    dailyStreak: integer('daily_streak').notNull().default(0),
    longestDailyStreak: integer('longest_daily_streak').notNull().default(0),
    lastDailyClaimDate: text('last_daily_claim_date'),
    status: text('status').notNull().default('active'), // 'active' | 'flagged' | 'suspended' | 'removed'
    flagReasons: text('flag_reasons').notNull().default('[]'),
    riskScore: integer('risk_score').notNull().default(0),
    deviceFingerprint: text('device_fingerprint'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastActiveAt: timestamp('last_active_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_users_status').on(table.status),
    index('idx_users_device_fp').on(table.deviceFingerprint),
    index('idx_users_referred_by').on(table.referredByUserId),
  ],
);

export const referrals = pgTable(
  'referrals',
  {
    id: text('id').primaryKey(),
    referrerUserId: text('referrer_user_id')
      .notNull()
      .references(() => users.id),
    referredUserId: text('referred_user_id')
      .notNull()
      .unique()
      .references(() => users.id),
    referralCodeUsed: text('referral_code_used').notNull(),
    rewardAmount: integer('reward_amount').notNull(),
    rewardStatus: text('reward_status').notNull().default('credited'), // 'pending' | 'credited' | 'revoked' | 'blocked'
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    creditedAt: timestamp('credited_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [index('idx_referrals_referrer').on(table.referrerUserId)],
);

export const rewardClaims = pgTable(
  'reward_claims',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    claimType: text('claim_type').notNull(),
    claimKey: text('claim_key').notNull(),
    amount: integer('amount').notNull(),
    status: text('status').notNull().default('credited'), // 'credited' | 'revoked'
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_reward_claims_user_type_key').on(
      table.userId,
      table.claimType,
      table.claimKey,
    ),
  ],
);

export const adminAuditLogs = pgTable(
  'admin_audit_logs',
  {
    id: text('id').primaryKey(),
    adminActor: text('admin_actor').notNull(),
    action: text('action').notNull(),
    targetUserId: text('target_user_id'),
    details: text('details').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_audit_created_at').on(table.createdAt)],
);

export const adminConfig = pgTable('admin_config', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const sponsorChannels = pgTable(
  'sponsor_channels',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    telegramUsername: text('telegram_username').notNull(),
    inviteUrl: text('invite_url').notNull(),
    rewardAmount: integer('reward_amount').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    isArchived: boolean('is_archived').notNull().default(false),
    createdByTelegramId: text('created_by_telegram_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_sponsor_channels_active').on(table.isActive, table.isArchived, table.createdAt),
    index('idx_sponsor_channels_username').on(table.telegramUsername),
  ],
);

export const sponsorChannelClaims = pgTable(
  'sponsor_channel_claims',
  {
    id: text('id').primaryKey(),
    channelId: text('channel_id')
      .notNull()
      .references(() => sponsorChannels.id, { onDelete: 'restrict' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    telegramId: text('telegram_id').notNull(),
    rewardAmount: integer('reward_amount').notNull(),
    memberStatus: text('member_status').notNull(), // 'member' | 'administrator' | 'creator'
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_sponsor_claims_channel_user').on(table.channelId, table.userId),
    uniqueIndex('uq_sponsor_claims_channel_tg').on(table.channelId, table.telegramId),
    index('idx_sponsor_claims_user').on(table.userId),
    index('idx_sponsor_claims_channel_time').on(table.channelId, table.claimedAt),
  ],
);

export const adminUserRewards = pgTable(
  'admin_user_rewards',
  {
    id: text('id').primaryKey(),
    transactionRef: text('transaction_ref').notNull().unique(),
    adminTelegramId: text('admin_telegram_id').notNull(),
    recipientUserId: text('recipient_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    recipientTelegramId: text('recipient_telegram_id'),
    recipientUsername: text('recipient_username'),
    amount: integer('amount').notNull(),
    reason: text('reason').notNull(),
    announcementChannel: text('announcement_channel').notNull().default('@tapuz_news'),
    announcementStatus: text('announcement_status').notNull().default('pending'), // 'pending' | 'sent' | 'failed'
    announcementMessageId: integer('announcement_message_id'),
    announcementError: text('announcement_error'),
    announcementAttempts: integer('announcement_attempts').notNull().default(0),
    announcedAt: timestamp('announced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_admin_user_rewards_tx_ref').on(table.transactionRef),
    index('idx_admin_user_rewards_created_at').on(table.createdAt),
    index('idx_admin_user_rewards_recipient').on(table.recipientUserId),
  ],
);

export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    taskType: text('task_type').notNull(), // 'telegram_channel' | 'telegram_group' | 'instagram' | 'youtube' | 'tap_milestone' | 'custom'
    category: text('category').notNull().default('ijtimoiy'), // 'barchasi' | 'ijtimoiy' | 'faollik'
    rewardAmount: integer('reward_amount').notNull(),
    targetUrl: text('target_url'),
    telegramTarget: text('telegram_target'),
    verificationMethod: text('verification_method').notNull().default('link_visit'), // 'telegram_member' | 'tap_milestone' | 'link_visit'
    targetTaps: integer('target_taps'),
    displayOrder: integer('display_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    isArchived: boolean('is_archived').notNull().default(false),
    createdByTelegramId: text('created_by_telegram_id').notNull().default('1011130669'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_tasks_active_order').on(
      table.isActive,
      table.isArchived,
      table.displayOrder,
      table.createdAt,
    ),
    index('idx_tasks_category').on(table.category),
  ],
);

export const usersRelations = relations(users, ({ many }) => ({
  referralsMade: many(referrals, { relationName: 'referrer' }),
  rewardClaims: many(rewardClaims),
  sponsorChannelClaims: many(sponsorChannelClaims),
  adminUserRewards: many(adminUserRewards),
}));

export const referralsRelations = relations(referrals, ({ one }) => ({
  referrer: one(users, {
    fields: [referrals.referrerUserId],
    references: [users.id],
    relationName: 'referrer',
  }),
  referred: one(users, {
    fields: [referrals.referredUserId],
    references: [users.id],
  }),
}));

export const rewardClaimsRelations = relations(rewardClaims, ({ one }) => ({
  user: one(users, {
    fields: [rewardClaims.userId],
    references: [users.id],
  }),
}));

export const sponsorChannelsRelations = relations(sponsorChannels, ({ many }) => ({
  claims: many(sponsorChannelClaims),
}));

export const sponsorChannelClaimsRelations = relations(sponsorChannelClaims, ({ one }) => ({
  channel: one(sponsorChannels, {
    fields: [sponsorChannelClaims.channelId],
    references: [sponsorChannels.id],
  }),
  user: one(users, {
    fields: [sponsorChannelClaims.userId],
    references: [users.id],
  }),
}));

export const adminUserRewardsRelations = relations(adminUserRewards, ({ one }) => ({
  recipient: one(users, {
    fields: [adminUserRewards.recipientUserId],
    references: [users.id],
  }),
}));

export type UserRecord = typeof users.$inferSelect;
export type ReferralRecord = typeof referrals.$inferSelect;
export type RewardClaimRecord = typeof rewardClaims.$inferSelect;
export type AdminAuditLogRecord = typeof adminAuditLogs.$inferSelect;
export type SponsorChannelRecord = typeof sponsorChannels.$inferSelect;
export type SponsorChannelClaimRecord = typeof sponsorChannelClaims.$inferSelect;
export type AdminUserRewardRecord = typeof adminUserRewards.$inferSelect;
export type TaskRecord = typeof tasks.$inferSelect;
