import type { Request } from 'express';
import { db } from '../src/db/index.ts';
import {
  assignReferralAtomically,
  buildReferralLink,
  getOrCreateVerifiedTelegramUser,
  getUserReferralSummary,
  isAuthorizedAdminTelegramId,
  PREMIUM_REFERRAL_REWARD,
  REFERRAL_BOT_USERNAME,
  STANDARD_REFERRAL_REWARD,
} from '../src/db/repository.ts';
import { referrals, users } from '../src/db/schema.ts';
import { getTelegramWebhookSecret } from './telegramAuth.ts';

export const CANONICAL_PUBLIC_APP_URL = (
  process.env.PUBLIC_APP_URL?.trim() || 'https://tapuz-studio.ai.studio'
).replace(/\/+$/, '');

interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
  is_premium?: boolean;
}

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: string };
  text?: string;
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatCoins(value: number): string {
  return Math.floor(value).toLocaleString('en-US');
}

function isGatedOrLocalHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h.startsWith('localhost') ||
    h.startsWith('127.0.0.1') ||
    h.startsWith('0.0.0.0') ||
    h.includes('ais-dev-') ||
    h.includes('ais-pre-')
  );
}

export function resolvePublicBaseUrl(req?: Request): string {
  if (req) {
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '')
      .split(',')[0]
      .trim();
    if (host && !isGatedOrLocalHost(host)) {
      return `https://${host}`.replace(/\/+$/, '');
    }
  }
  const envPublic = process.env.PUBLIC_APP_URL?.trim();
  if (envPublic && /^https:\/\//i.test(envPublic)) {
    return envPublic.replace(/\/+$/, '');
  }
  return CANONICAL_PUBLIC_APP_URL;
}

/**
 * Calls Telegram Bot API without EVER logging or exposing the bot token in errors.
 */
async function callTelegramApi<T = unknown>(
  botToken: string,
  method: string,
  payload?: Record<string, unknown>,
): Promise<{ ok: true; result: T } | { ok: false; description: string }> {
  const token = botToken.trim();
  if (!token) {
    return { ok: false, description: 'TELEGRAM_BOT_TOKEN sozlanmagan' };
  }

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(6000),
    });

    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: T;
      description?: string;
    };

    if (!res.ok || !data.ok) {
      return {
        ok: false,
        description: data.description || `Telegram API xatosi (${res.status})`,
      };
    }

    return { ok: true, result: data.result as T };
  } catch {
    // Intentionally omit raw error message so token-containing URLs can never appear in logs
    console.error(`Telegram Bot API request failed for method: ${method}`);
    return { ok: false, description: "Telegram API bilan bog'lanishda xatolik" };
  }
}

export type TelegramNotificationDeliveryOutcome =
  | { status: 'sent'; messageId: number }
  | { status: 'blocked'; error: string }
  | { status: 'not_started'; error: string }
  | { status: 'failed'; error: string };

/**
 * Sends a direct Telegram notification to a single verified Telegram user ID via the existing bot.
 * Classifies blocked bots, users who have not started the bot, and handles 429 rate-limit backoff once.
 * Never logs or exposes the bot token.
 */
export async function sendTelegramNotificationMessage(
  botToken: string,
  params: {
    telegramId: string;
    htmlText: string;
    includeOpenAppButton?: boolean;
    miniAppUrl?: string;
  },
): Promise<TelegramNotificationDeliveryOutcome> {
  const token = botToken.trim();
  if (!token) {
    return { status: 'failed', error: 'TELEGRAM_BOT_TOKEN serverda sozlanmagan' };
  }

  const tgId = params.telegramId.trim();
  if (!/^\d{5,15}$/.test(tgId)) {
    return { status: 'failed', error: "Noto'g'ri Telegram foydalanuvchi ID" };
  }

  const appUrl = (params.miniAppUrl || CANONICAL_PUBLIC_APP_URL).trim();
  const replyMarkup =
    params.includeOpenAppButton !== false && appUrl.startsWith('https://')
      ? {
          inline_keyboard: [
            [
              {
                text: '⚡️ TapUz ilovasini ochish',
                web_app: { url: appUrl },
              },
            ],
          ],
        }
      : undefined;

  const attemptSend = async (): Promise<{
    httpStatus: number;
    ok: boolean;
    messageId: number;
    description: string;
    retryAfterSec: number | null;
  }> => {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: Number(tgId),
          text: params.htmlText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: replyMarkup,
        }),
        signal: AbortSignal.timeout(8000),
      });

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        result?: { message_id?: number };
        description?: string;
        parameters?: { retry_after?: number };
      };

      const rawDesc = String(data.description || `Telegram API error (${res.status})`);
      const safeDesc = rawDesc.replaceAll(token, '[REDACTED]').slice(0, 220);
      const retryAfterSec =
        typeof data.parameters?.retry_after === 'number' && data.parameters.retry_after > 0
          ? data.parameters.retry_after
          : null;

      return {
        httpStatus: res.status,
        ok: Boolean(res.ok && data.ok),
        messageId: typeof data.result?.message_id === 'number' ? data.result.message_id : 0,
        description: safeDesc,
        retryAfterSec,
      };
    } catch {
      return {
        httpStatus: 0,
        ok: false,
        messageId: 0,
        description: "Telegram API bilan bog'lanishda tarmoq xatoligi",
        retryAfterSec: null,
      };
    }
  };

  let attempt = await attemptSend();

  // Respect Telegram 429 Retry-After cleanly (bounded to 5 seconds per single retry)
  if (!attempt.ok && attempt.httpStatus === 429) {
    const waitMs = Math.min(Math.max(attempt.retryAfterSec ?? 1, 1), 5) * 1000;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    attempt = await attemptSend();
  }

  if (attempt.ok) {
    return { status: 'sent', messageId: attempt.messageId };
  }

  const lower = attempt.description.toLowerCase();
  if (
    lower.includes('bot was blocked by the user') ||
    lower.includes('user is deactivated') ||
    lower.includes('bot was kicked')
  ) {
    return { status: 'blocked', error: attempt.description };
  }

  if (
    lower.includes("bot can't initiate conversation") ||
    lower.includes('chat not found') ||
    lower.includes('forbidden: bot cannot initiate')
  ) {
    return { status: 'not_started', error: attempt.description };
  }

  return { status: 'failed', error: attempt.description };
}

export type VerifiedMemberStatus = 'member' | 'administrator' | 'creator';

export type ChannelMembershipCheckResult =
  | { ok: true; status: VerifiedMemberStatus }
  | {
      ok: false;
      reason: 'not_member' | 'bot_not_admin' | 'bot_not_configured' | 'invalid_input' | 'telegram_error';
      status?: string;
      error: string;
    };

/**
 * Verifies real Telegram channel subscription via Bot API getChatMember on the server.
 * Only 'member', 'administrator', and 'creator' qualify as subscribed.
 * 'left', 'kicked', 'restricted', and API errors are strictly rejected.
 */
export async function verifyTelegramChannelMembership(
  botToken: string,
  channelIdentifier: string,
  telegramUserId: string,
): Promise<ChannelMembershipCheckResult> {
  const token = botToken.trim();
  if (!token) {
    return {
      ok: false,
      reason: 'bot_not_configured',
      error: 'Telegram bot tokeni serverda sozlanmagan',
    };
  }

  const chatId = channelIdentifier.trim();
  const userIdNum = Number(telegramUserId);
  if (!chatId || !/^\d{5,15}$/.test(telegramUserId) || !Number.isSafeInteger(userIdNum)) {
    return {
      ok: false,
      reason: 'invalid_input',
      error: "Telegram foydalanuvchi yoki kanal ma'lumoti noto'g'ri",
    };
  }

  const res = await callTelegramApi<{ status?: string; is_member?: boolean }>(
    token,
    'getChatMember',
    {
      chat_id: chatId,
      user_id: userIdNum,
    },
  );

  if (!res.ok) {
    const desc = res.description.toLowerCase();
    if (
      desc.includes('member list is inaccessible') ||
      desc.includes('chat not found') ||
      desc.includes('not enough rights') ||
      desc.includes('bot was kicked') ||
      desc.includes('bot is not a member')
    ) {
      return {
        ok: false,
        reason: 'bot_not_admin',
        error:
          "Bot ushbu kanalda administrator emas yoki kanal topilmadi. Administrator bilan bog'laning.",
      };
    }
    if (desc.includes('user not found') || desc.includes('participant_id_invalid')) {
      return {
        ok: false,
        reason: 'not_member',
        status: 'left',
        error: "Siz hali kanalga obuna bo'lmagansiz. Avval obuna bo'ling va qayta tekshiring.",
      };
    }
    return {
      ok: false,
      reason: 'telegram_error',
      error: "Obunani Telegram orqali tekshirib bo'lmadi. Birozdan so'ng qayta urinib ko'ring.",
    };
  }

  const status = String(res.result?.status ?? '').toLowerCase();
  if (status === 'member' || status === 'administrator' || status === 'creator') {
    return { ok: true, status };
  }

  return {
    ok: false,
    reason: 'not_member',
    status: status || 'left',
    error: "Siz hali kanalga obuna bo'lmagansiz. Avval kanalga obuna bo'ling va qayta tekshiring.",
  };
}

export const REWARD_ANNOUNCEMENT_CHANNEL = '@tapuz_news';
export const NEUTRAL_REWARD_RECIPIENT_LABEL = 'TAPUZ ishtirokchisi';

/**
 * Produces a strictly privacy-safe public recipient label for @tapuz_news.
 * Shows ONLY a sanitized public @username, or a neutral anonymous label when none exists.
 * Never exposes Telegram ID, balance, wallet address, or internal IDs.
 */
export function formatPublicRewardRecipientLabel(username: string | null | undefined): string {
  const cleaned = typeof username === 'string' ? username.trim().replace(/^@+/, '') : '';
  if (/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(cleaned)) {
    return `@${cleaned}`;
  }
  return NEUTRAL_REWARD_RECIPIENT_LABEL;
}

export function formatRewardAnnouncementMessage(params: {
  recipientUsername: string | null | undefined;
  amount: number;
  reason: string;
}): string {
  const publicRecipient = escapeHtml(formatPublicRewardRecipientLabel(params.recipientUsername));
  const formattedAmount = formatCoins(params.amount);
  const safeReason = escapeHtml(params.reason.trim());

  return [
    '🏆 <b>TAPUZ MUKOFOT!</b>',
    '',
    '🎉 Foydalanuvchimiz maxsus mukofot bilan taqdirlandi!',
    '',
    `👤 Foydalanuvchi: ${publicRecipient}`,
    `🪙 Mukofot: ${formattedAmount} TAPUZ`,
    `🎁 Sabab: ${safeReason}`,
    '',
    'Tabriklaymiz! 🔥',
  ].join('\n');
}

export interface BotChannelPermissionStatus {
  botConfigured: boolean;
  botUsername: string;
  channel: string;
  canPost: boolean;
  status: string | null;
  error: string | null;
}

/**
 * Verifies on the server whether the existing Telegram bot is an administrator
 * with posting permission in @tapuz_news. Never exposes the bot token.
 */
export async function checkBotChannelPostingPermission(
  botToken: string,
  channel = REWARD_ANNOUNCEMENT_CHANNEL,
): Promise<BotChannelPermissionStatus> {
  const token = botToken.trim();
  if (!token) {
    return {
      botConfigured: false,
      botUsername: REFERRAL_BOT_USERNAME,
      channel,
      canPost: false,
      status: null,
      error: 'TELEGRAM_BOT_TOKEN serverda sozlanmagan',
    };
  }

  const meRes = await callTelegramApi<{ id?: number; username?: string }>(token, 'getMe');
  if (!meRes.ok || typeof meRes.result?.id !== 'number') {
    return {
      botConfigured: true,
      botUsername: REFERRAL_BOT_USERNAME,
      channel,
      canPost: false,
      status: null,
      error: "Telegram bot ma'lumotini olib bo'lmadi",
    };
  }

  const botUsername = meRes.result.username || REFERRAL_BOT_USERNAME;
  const memberRes = await callTelegramApi<{
    status?: string;
    can_post_messages?: boolean;
  }>(token, 'getChatMember', {
    chat_id: channel,
    user_id: meRes.result.id,
  });

  if (!memberRes.ok) {
    return {
      botConfigured: true,
      botUsername,
      channel,
      canPost: false,
      status: null,
      error: `@${botUsername} botini ${channel} kanaliga Administrator (xabar yuborish huquqi bilan) qilib qo'shing (${memberRes.description})`,
    };
  }

  const status = String(memberRes.result?.status ?? '').toLowerCase();
  const isCreator = status === 'creator';
  const isPostingAdmin = status === 'administrator' && memberRes.result?.can_post_messages !== false;
  const canPost = isCreator || isPostingAdmin;

  return {
    botConfigured: true,
    botUsername,
    channel,
    canPost,
    status,
    error: canPost
      ? null
      : `@${botUsername} botida ${channel} kanaliga xabar yuborish (Post messages) huquqi yo'q`,
  };
}

/**
 * Publishes a privacy-safe reward announcement to @tapuz_news using the server-side bot token.
 */
export async function publishRewardAnnouncementToChannel(
  botToken: string,
  params: {
    channel?: string;
    recipientUsername: string | null | undefined;
    amount: number;
    reason: string;
  },
): Promise<{ ok: true; messageId: number } | { ok: false; error: string }> {
  const token = botToken.trim();
  const targetChannel = (params.channel || REWARD_ANNOUNCEMENT_CHANNEL).trim();
  if (!token) {
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN serverda sozlanmagan' };
  }

  const text = formatRewardAnnouncementMessage({
    recipientUsername: params.recipientUsername,
    amount: params.amount,
    reason: params.reason,
  });

  const sendRes = await callTelegramApi<{ message_id?: number }>(token, 'sendMessage', {
    chat_id: targetChannel,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });

  if (!sendRes.ok) {
    // Sanitize error so token can never appear
    const safeDesc = sendRes.description.replace(token, '[REDACTED]').slice(0, 260);
    return {
      ok: false,
      error: `${targetChannel} kanaliga yuborishda xatolik: ${safeDesc}`,
    };
  }

  return {
    ok: true,
    messageId: typeof sendRes.result?.message_id === 'number' ? sendRes.result.message_id : 0,
  };
}

function buildMainKeyboard(params: {
  referralLink: string;
  miniAppUrl: string;
  isAdmin: boolean;
}) {
  const shareText = encodeURIComponent(
    "TapUz o'yiniga qo'shiling! Tasdiqlangan Telegram hisob orqali +2,500 TapCoin bonus oling:",
  );
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(params.referralLink)}&text=${shareText}`;

  const rows: Array<Array<Record<string, unknown>>> = [];

  if (params.miniAppUrl && params.miniAppUrl.startsWith('https://')) {
    rows.push([
      {
        text: '⚡️ TapUz ilovasini ochish',
        web_app: { url: params.miniAppUrl },
      },
    ]);
  }

  rows.push([
    { text: '👥 Referal havolam', callback_data: 'my_referral' },
    { text: '💰 Balansim', callback_data: 'my_balance' },
  ]);

  rows.push([{ text: "📤 Do'stlarga ulashish", url: shareUrl }]);

  if (params.isAdmin) {
    rows.push([{ text: '🛡 Admin holati', callback_data: 'admin_summary' }]);
  }

  return { inline_keyboard: rows };
}

export async function registerTelegramWebhook(
  botToken: string,
  baseUrl: string,
): Promise<{ ok: true; webhookUrl: string } | { ok: false; error: string }> {
  if (!baseUrl || !baseUrl.startsWith('https://')) {
    return {
      ok: false,
      error: "Telegram webhook faqat HTTPS manzilida ishlaydi (APP_URL aniqlanmadi)",
    };
  }

  const webhookUrl = `${baseUrl.replace(/\/+$/, '')}/api/telegram/webhook`;
  const secretToken = getTelegramWebhookSecret(botToken);

  const setRes = await callTelegramApi(botToken, 'setWebhook', {
    url: webhookUrl,
    secret_token: secretToken,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: false,
  });

  if (!setRes.ok) {
    return { ok: false, error: setRes.description };
  }

  // Register Uzbek slash commands for convenient access
  await callTelegramApi(botToken, 'setMyCommands', {
    commands: [
      { command: 'start', description: "TapUz o'yinini boshlash" },
      { command: 'referral', description: 'Shaxsiy referal havolamni olish' },
      { command: 'balance', description: 'TapCoin balansim va statistikam' },
      { command: 'help', description: "Yordam va qo'llanma" },
    ],
  });

  return { ok: true, webhookUrl };
}

export async function ensureTelegramWebhookSynced(
  botToken: string,
  baseUrl: string,
): Promise<{ ok: true; webhookUrl: string; changed: boolean } | { ok: false; error: string }> {
  const status = await getTelegramWebhookStatus(botToken, baseUrl);
  if (status.webhookSynced && status.activeWebhookUrl) {
    return { ok: true, webhookUrl: status.activeWebhookUrl, changed: false };
  }
  const reg = await registerTelegramWebhook(botToken, baseUrl);
  if (!reg.ok) return reg;
  return { ok: true, webhookUrl: reg.webhookUrl, changed: true };
}

export async function getTelegramWebhookStatus(
  botToken: string,
  baseUrl: string,
): Promise<{
  botConfigured: boolean;
  botUsername: string;
  expectedWebhookUrl: string;
  activeWebhookUrl: string | null;
  webhookSynced: boolean;
  pendingUpdateCount: number;
  lastErrorMessage: string | null;
  lastErrorDate: string | null;
}> {
  const expectedWebhookUrl = baseUrl
    ? `${baseUrl.replace(/\/+$/, '')}/api/telegram/webhook`
    : '';

  if (!botToken.trim()) {
    return {
      botConfigured: false,
      botUsername: REFERRAL_BOT_USERNAME,
      expectedWebhookUrl,
      activeWebhookUrl: null,
      webhookSynced: false,
      pendingUpdateCount: 0,
      lastErrorMessage: null,
      lastErrorDate: null,
    };
  }

  const infoRes = await callTelegramApi<{
    url?: string;
    pending_update_count?: number;
    last_error_message?: string;
    last_error_date?: number;
  }>(botToken, 'getWebhookInfo');

  if (!infoRes.ok) {
    return {
      botConfigured: true,
      botUsername: REFERRAL_BOT_USERNAME,
      expectedWebhookUrl,
      activeWebhookUrl: null,
      webhookSynced: false,
      pendingUpdateCount: 0,
      lastErrorMessage: infoRes.description,
      lastErrorDate: null,
    };
  }

  const activeUrl = infoRes.result.url || null;
  const lastErrorDate =
    typeof infoRes.result.last_error_date === 'number' && infoRes.result.last_error_date > 0
      ? new Date(infoRes.result.last_error_date * 1000).toISOString()
      : null;

  return {
    botConfigured: true,
    botUsername: REFERRAL_BOT_USERNAME,
    expectedWebhookUrl,
    activeWebhookUrl: activeUrl,
    webhookSynced: Boolean(activeUrl && expectedWebhookUrl && activeUrl === expectedWebhookUrl),
    pendingUpdateCount: infoRes.result.pending_update_count ?? 0,
    lastErrorMessage: infoRes.result.last_error_message ?? null,
    lastErrorDate,
  };
}

async function sendReferralCardMessage(params: {
  botToken: string;
  chatId: number;
  userId: string;
  firstName: string;
  baseUrl: string;
  isAdmin: boolean;
}) {
  const summary = await getUserReferralSummary(params.userId);
  if (!summary) return;

  const text = [
    `👥 <b>Shaxsiy TapUz referal havolangiz</b>`,
    '',
    `🔗 <code>${escapeHtml(summary.referralLink)}</code>`,
    `🆔 Kod: <code>${escapeHtml(summary.referralCode)}</code>`,
    '',
    `📊 Tasdiqlangan do'stlar: <b>${summary.validReferralCount} nafar</b>`,
    `💰 Referal daromadi: <b>${formatCoins(summary.referralEarnings)} TapCoin</b>`,
    '',
    `🎁 Har bir oddiy do'st uchun <b>+${formatCoins(STANDARD_REFERRAL_REWARD)}</b>, Telegram Premium do'st uchun <b>+${formatCoins(PREMIUM_REFERRAL_REWARD)} TapCoin</b> beriladi.`,
    `✅ Ushbu havola Telegram bot va TapUz Mini App ichida to'liq sinxronlangan.`,
  ].join('\n');

  await callTelegramApi(params.botToken, 'sendMessage', {
    chat_id: params.chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buildMainKeyboard({
      referralLink: summary.referralLink,
      miniAppUrl: params.baseUrl,
      isAdmin: params.isAdmin,
    }),
  });
}

async function sendAdminSummaryMessage(params: {
  botToken: string;
  chatId: number;
  telegramId: string;
  baseUrl: string;
}) {
  if (!isAuthorizedAdminTelegramId(params.telegramId)) {
    await callTelegramApi(params.botToken, 'sendMessage', {
      chat_id: params.chatId,
      text: "⛔️ Ushbu bo'lim faqat tasdiqlangan TapUz administratori uchun.",
    });
    return;
  }

  const allUsers = await db.select().from(users);
  const allRefs = await db.select().from(referrals);

  const activeCount = allUsers.filter((u) => u.status === 'active').length;
  const flaggedCount = allUsers.filter((u) => u.status === 'flagged').length;
  const suspendedCount = allUsers.filter((u) => u.status === 'suspended').length;
  const verifiedCount = allUsers.filter((u) => u.isTelegramVerified && u.status !== 'removed').length;
  const creditedRefs = allRefs.filter((r) => r.rewardStatus === 'credited').length;

  const text = [
    `🛡 <b>TapUz Admin Nazorat Markazi</b>`,
    `👤 Admin Telegram ID: <code>${escapeHtml(params.telegramId)}</code>`,
    '',
    `👥 Jami hisoblar: <b>${allUsers.length}</b>`,
    `✅ Tasdiqlangan Telegram: <b>${verifiedCount}</b>`,
    `🟢 Faol (halol): <b>${activeCount}</b>`,
    `⚠️ Shubhali (tekshiruvda): <b>${flaggedCount}</b>`,
    `🚫 To'xtatilgan: <b>${suspendedCount}</b>`,
    `🔗 Faol referal aloqalari: <b>${creditedRefs}</b>`,
    '',
    `To'liq audit va foydalanuvchilarni boshqarish uchun quyidagi tugma orqali TapUz ilovasini oching va <b>Profilim → Admin nazorat paneli</b>ga kiring.`,
  ].join('\n');

  const keyboard: Array<Array<Record<string, unknown>>> = [];
  if (params.baseUrl && params.baseUrl.startsWith('https://')) {
    keyboard.push([
      {
        text: '🛡 Admin panelini ochish',
        web_app: { url: params.baseUrl },
      },
    ]);
  }

  await callTelegramApi(params.botToken, 'sendMessage', {
    chat_id: params.chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: keyboard.length > 0 ? { inline_keyboard: keyboard } : undefined,
  });
}

export async function handleTelegramUpdate(
  update: TelegramUpdate,
  opts: { botToken: string; baseUrl: string },
): Promise<void> {
  const { botToken, baseUrl } = opts;

  // 1. Callback query handling (inline buttons)
  if (update.callback_query) {
    const cq = update.callback_query;
    const from = cq.from;
    if (!from || from.is_bot) return;

    const telegramId = String(from.id);
    const { user } = await getOrCreateVerifiedTelegramUser({
      telegramId,
      username: from.username ?? null,
      firstName: from.first_name?.trim() || 'Foydalanuvchi',
      isPremium: Boolean(from.is_premium),
    });
    void import('../src/db/notifications.ts')
      .then((m) => m.clearTelegramUserBlocked(telegramId))
      .catch(() => {});

    await callTelegramApi(botToken, 'answerCallbackQuery', {
      callback_query_id: cq.id,
    });

    const chatId = cq.message?.chat.id ?? from.id;
    const isAdmin = isAuthorizedAdminTelegramId(telegramId);

    if (cq.data === 'my_referral') {
      await sendReferralCardMessage({
        botToken,
        chatId,
        userId: user.id,
        firstName: user.firstName,
        baseUrl,
        isAdmin,
      });
      return;
    }

    if (cq.data === 'my_balance') {
      const summary = await getUserReferralSummary(user.id);
      const text = [
        `⚡️ <b>${escapeHtml(user.firstName)} — TapUz hisobi</b>`,
        '',
        `💰 Balans: <b>${formatCoins(user.balance)} TapCoin</b>`,
        `👥 Tasdiqlangan do'stlar: <b>${summary?.validReferralCount ?? 0} nafar</b>`,
        `🎁 Referal daromadi: <b>${formatCoins(user.referralEarnings)} TapCoin</b>`,
        `🔗 Shaxsiy havola: <code>${escapeHtml(buildReferralLink(user.referralCode))}</code>`,
      ].join('\n');

      await callTelegramApi(botToken, 'sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildMainKeyboard({
          referralLink: buildReferralLink(user.referralCode),
          miniAppUrl: baseUrl,
          isAdmin,
        }),
      });
      return;
    }

    if (cq.data === 'admin_summary') {
      await sendAdminSummaryMessage({ botToken, chatId, telegramId, baseUrl });
      return;
    }

    return;
  }

  // 2. Incoming text command handling
  const msg = update.message;
  if (!msg || !msg.from || msg.from.is_bot) return;

  const telegramId = String(msg.from.id);
  const firstName = msg.from.first_name?.trim() || 'Foydalanuvchi';
  const username = msg.from.username ?? null;
  const isPremium = Boolean(msg.from.is_premium);
  const chatId = msg.chat.id;
  const text = (msg.text ?? '').trim();
  const isAdmin = isAuthorizedAdminTelegramId(telegramId);

  const { user } = await getOrCreateVerifiedTelegramUser({
    telegramId,
    username,
    firstName,
    isPremium,
  });
  void import('../src/db/notifications.ts')
    .then((m) => m.clearTelegramUserBlocked(telegramId))
    .catch(() => {});

  if (user.status === 'suspended' || user.status === 'removed') {
    await callTelegramApi(botToken, 'sendMessage', {
      chat_id: chatId,
      text: '⛔️ Ushbu TapUz hisobi administrator tomonidan cheklangan.',
    });
    return;
  }

  const personalReferralLink = buildReferralLink(user.referralCode);

  if (text.startsWith('/start')) {
    const parts = text.split(/\s+/);
    const startPayload = parts.length > 1 ? parts[1].trim() : '';

    let referralNotice = '';
    let referrerNotifyTarget: {
      referrerUserId: string;
      referrerTelegramId: string;
      referrerName: string;
      rewardAmount: number;
    } | null = null;
    if (startPayload && /^[A-Za-z0-9_-]{4,32}$/.test(startPayload) && !user.referredByUserId) {
      const assigned = await assignReferralAtomically(user.id, startPayload);
      if (assigned.ok) {
        referralNotice = `\n🎉 Siz <b>${escapeHtml(assigned.referrerName)}</b> taklifi orqali muvaffaqiyatli qo'shildingiz!`;
        if (assigned.referrerTelegramId && /^\d{5,15}$/.test(assigned.referrerTelegramId)) {
          referrerNotifyTarget = {
            referrerUserId: assigned.referrerUserId,
            referrerTelegramId: assigned.referrerTelegramId,
            referrerName: assigned.referrerName,
            rewardAmount: assigned.rewardAmount,
          };
        }
      }
    }

    const summary = await getUserReferralSummary(user.id);
    const welcomeText = [
      `⚡️ <b>TapUz — Bosing • Ishlang • O'sing!</b>`,
      '',
      `Salom, <b>${escapeHtml(firstName)}</b>!${referralNotice}`,
      '',
      `💰 Balansingiz: <b>${formatCoins(user.balance)} TapCoin</b>`,
      `👥 Taklif qilingan do'stlar: <b>${summary?.validReferralCount ?? 0} nafar</b>`,
      '',
      `🔗 <b>Shaxsiy referal havolangiz:</b>`,
      `<code>${escapeHtml(personalReferralLink)}</code>`,
      '',
      `TapUz ilovasini ochib tanga bosing yoki do'stlaringizni taklif qilib bonus oling!`,
    ].join('\n');

    const outboundCalls: Array<Promise<unknown>> = [
      callTelegramApi(botToken, 'sendMessage', {
        chat_id: chatId,
        text: welcomeText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: buildMainKeyboard({
          referralLink: personalReferralLink,
          miniAppUrl: baseUrl,
          isAdmin,
        }),
      }),
    ];

    if (referrerNotifyTarget) {
      outboundCalls.push(
        import('../src/db/notifications.ts')
          .then((m) =>
            m.notifyReferralRewardReceived({
              referrerUser: {
                id: referrerNotifyTarget!.referrerUserId,
                telegramId: referrerNotifyTarget!.referrerTelegramId,
                firstName: referrerNotifyTarget!.referrerName,
                status: 'active',
                isTelegramVerified: true,
              },
              referredUserId: user.id,
              referredFirstName: firstName,
              rewardAmount: referrerNotifyTarget!.rewardAmount,
            }),
          )
          .catch(() => {}),
      );
    }

    await Promise.allSettled(outboundCalls);
    return;
  }

  if (text.startsWith('/referral') || text.startsWith('/ref')) {
    await sendReferralCardMessage({
      botToken,
      chatId,
      userId: user.id,
      firstName: user.firstName,
      baseUrl,
      isAdmin,
    });
    return;
  }

  if (text.startsWith('/balance') || text.startsWith('/profile')) {
    const summary = await getUserReferralSummary(user.id);
    const balanceText = [
      `⚡️ <b>${escapeHtml(user.firstName)} — TapUz profili</b>`,
      '',
      `💰 Balans: <b>${formatCoins(user.balance)} TapCoin</b>`,
      `👥 Tasdiqlangan do'stlar: <b>${summary?.validReferralCount ?? 0} nafar</b>`,
      `🎁 Referal daromadi: <b>${formatCoins(user.referralEarnings)} TapCoin</b>`,
      `🔗 Referal havolangiz: <code>${escapeHtml(personalReferralLink)}</code>`,
    ].join('\n');

    await callTelegramApi(botToken, 'sendMessage', {
      chat_id: chatId,
      text: balanceText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildMainKeyboard({
        referralLink: personalReferralLink,
        miniAppUrl: baseUrl,
        isAdmin,
      }),
    });
    return;
  }

  if (text.startsWith('/admin')) {
    await sendAdminSummaryMessage({ botToken, chatId, telegramId, baseUrl });
    return;
  }

  // Default /help or unrecognized message
  const helpText = [
    `⚡️ <b>TapUz buyruqlari:</b>`,
    `/start — Ilovani ochish va boshlash`,
    `/referral — Shaxsiy referal havolangizni ko'rish`,
    `/balance — Balans va referal statistikasi`,
    isAdmin ? `/admin — Admin nazorat xulosasi` : '',
    '',
    `🔗 Havolangiz: <code>${escapeHtml(personalReferralLink)}</code>`,
  ]
    .filter(Boolean)
    .join('\n');

  await callTelegramApi(botToken, 'sendMessage', {
    chat_id: chatId,
    text: helpText,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buildMainKeyboard({
      referralLink: personalReferralLink,
      miniAppUrl: baseUrl,
      isAdmin,
    }),
  });
}
