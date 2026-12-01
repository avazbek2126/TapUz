import crypto from 'node:crypto';
import {
  getAdminConfigValue,
  isAuthorizedAdminTelegramId,
  PRIMARY_ADMIN_TELEGRAM_ID,
  setAdminConfigIfAbsent,
} from '../src/db/repository.ts';

const SESSION_SIGNING_KEY =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16
    ? process.env.SESSION_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

const MAX_INIT_DATA_AGE_SECONDS = 86_400; // 24 hours
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export { isAuthorizedAdminTelegramId, PRIMARY_ADMIN_TELEGRAM_ID };

export interface VerifiedTelegramUser {
  telegramId: string;
  username: string | null;
  firstName: string;
  isPremium: boolean;
  startParam: string | null;
  authDate: number;
}

export interface SessionPayload {
  sub: string; // internal user ID or 'admin' / 'tg_admin:<id>'
  role: 'user' | 'admin';
  telegramId?: string;
  verified?: boolean;
  exp: number;
}

/**
 * Cryptographically verifies Telegram WebApp initData per Telegram's official specification:
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function verifyTelegramInitData(
  initDataRaw: string,
  botToken: string,
): { ok: true; data: VerifiedTelegramUser } | { ok: false; error: string } {
  if (!botToken || botToken.trim().length === 0) {
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN serverda sozlanmagan' };
  }
  if (!initDataRaw || typeof initDataRaw !== 'string' || initDataRaw.length > 8192) {
    return { ok: false, error: "Telegram initData noto'g'ri yoki bo'sh" };
  }

  const params = new URLSearchParams(initDataRaw);
  const providedHash = params.get('hash');
  if (!providedHash || !/^[a-f0-9]{64}$/i.test(providedHash)) {
    return { ok: false, error: 'Telegram imzosi (hash) topilmadi yoki yaroqsiz' };
  }

  const authDateRaw = params.get('auth_date');
  const authDate = authDateRaw ? Number(authDateRaw) : NaN;
  if (!Number.isFinite(authDate) || authDate <= 0) {
    return { ok: false, error: 'Telegram auth_date yaroqsiz' };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (nowSeconds - authDate > MAX_INIT_DATA_AGE_SECONDS || authDate - nowSeconds > 300) {
    return { ok: false, error: 'Telegram sessiyasi muddati tugagan' };
  }

  const pairs: string[] = [];
  params.forEach((value, key) => {
    if (key !== 'hash') {
      pairs.push(`${key}=${value}`);
    }
  });
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(botToken.trim())
    .digest();

  const computedHash = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const providedBuf = Buffer.from(providedHash.toLowerCase(), 'hex');
  const computedBuf = Buffer.from(computedHash.toLowerCase(), 'hex');
  if (providedBuf.length !== computedBuf.length || !crypto.timingSafeEqual(providedBuf, computedBuf)) {
    return { ok: false, error: 'Telegram initData imzosi tasdiqlanmadi' };
  }

  const userJson = params.get('user');
  if (!userJson) {
    return { ok: false, error: "Telegram foydalanuvchi ma'lumotlari topilmadi" };
  }

  try {
    const parsed = JSON.parse(userJson) as {
      id?: number | string;
      username?: string;
      first_name?: string;
      is_premium?: boolean;
    };

    const tgId = parsed.id !== undefined && parsed.id !== null ? String(parsed.id) : '';
    if (!/^\d{5,15}$/.test(tgId)) {
      return { ok: false, error: "Telegram ID formati noto'g'ri" };
    }

    const startParamRaw = params.get('start_param');
    const startParam =
      startParamRaw && /^[A-Za-z0-9_-]{4,32}$/.test(startParamRaw.trim())
        ? startParamRaw.trim()
        : null;

    return {
      ok: true,
      data: {
        telegramId: tgId,
        username: typeof parsed.username === 'string' ? parsed.username.slice(0, 64) : null,
        firstName:
          typeof parsed.first_name === 'string' && parsed.first_name.trim().length > 0
            ? parsed.first_name.trim().slice(0, 64)
            : 'Foydalanuvchi',
        isPremium: Boolean(parsed.is_premium),
        startParam,
        authDate,
      },
    };
  } catch {
    return { ok: false, error: 'Telegram foydalanuvchi JSON yaroqsiz' };
  }
}

/**
 * Computes the secret token sent by Telegram in X-Telegram-Bot-Api-Secret-Token header.
 * Derived deterministically from TELEGRAM_BOT_TOKEN (or TELEGRAM_WEBHOOK_SECRET if set)
 * using only Telegram-allowed characters [A-Za-z0-9_-].
 */
export function getTelegramWebhookSecret(botToken: string): string {
  const custom = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
  if (custom && /^[A-Za-z0-9_-]{16,128}$/.test(custom)) {
    return custom;
  }
  return crypto
    .createHmac('sha256', botToken.trim())
    .update('tapuz-telegram-webhook-secret-v1')
    .digest('base64url')
    .slice(0, 48);
}

export function verifyTelegramWebhookSecret(
  headerValue: string | undefined,
  botToken: string,
): boolean {
  if (!headerValue || !botToken.trim()) return false;
  const expected = getTelegramWebhookSecret(botToken);
  const a = Buffer.from(headerValue.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function signSessionToken(payload: Omit<SessionPayload, 'exp'>): string {
  const fullPayload: SessionPayload = {
    ...payload,
    exp: Date.now() + SESSION_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string | undefined | null): SessionPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
      return null;
    }
    if (parsed.role !== 'user' && parsed.role !== 'admin') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function getAdminAuthStatus(): Promise<{
  configuredViaEnv: boolean;
  claimedInDb: boolean;
  requiresSetup: boolean;
  telegramBotConfigured: boolean;
  adminTelegramId: string;
}> {
  const envPasscode = process.env.ADMIN_PASSCODE?.trim() ?? '';
  const configuredViaEnv = envPasscode.length > 0;
  const stored = await getAdminConfigValue('admin_passcode_hash');
  const claimedInDb = Boolean(stored);
  const telegramBotConfigured = (process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '').length > 0;

  return {
    configuredViaEnv,
    claimedInDb,
    requiresSetup: !configuredViaEnv && !claimedInDb,
    telegramBotConfigured,
    adminTelegramId: PRIMARY_ADMIN_TELEGRAM_ID,
  };
}

export function hashPasscode(passcode: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyHashedPasscode(passcode: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, hashHex] = parts;
  const derived = crypto.scryptSync(passcode, salt, 64);
  const expected = Buffer.from(hashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export async function verifyAdminPasscode(passcode: string): Promise<boolean> {
  if (!passcode || typeof passcode !== 'string') return false;
  const envPasscode = process.env.ADMIN_PASSCODE?.trim() ?? '';
  if (envPasscode.length > 0) {
    const a = crypto.createHash('sha256').update(passcode).digest();
    const b = crypto.createHash('sha256').update(envPasscode).digest();
    return crypto.timingSafeEqual(a, b);
  }

  const stored = await getAdminConfigValue('admin_passcode_hash');
  if (!stored) return false;
  return verifyHashedPasscode(passcode, stored);
}

export async function bootstrapAdminPasscode(
  passcode: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const envPasscode = process.env.ADMIN_PASSCODE?.trim() ?? '';
  if (envPasscode.length > 0) {
    return { ok: false, error: "Admin paroli server muhitida allaqachon o'rnatilgan" };
  }
  if (!passcode || passcode.trim().length < 6 || passcode.length > 128) {
    return { ok: false, error: "Parol kamida 6 ta belgidan iborat bo'lishi kerak" };
  }

  const hashed = hashPasscode(passcode);
  const inserted = await setAdminConfigIfAbsent('admin_passcode_hash', hashed);
  if (!inserted) {
    return { ok: false, error: 'Admin paroli allaqachon sozlangan' };
  }
  return { ok: true };
}
