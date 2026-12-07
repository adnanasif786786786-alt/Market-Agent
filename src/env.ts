/** Worker bindings and environment variables. Secrets are never hard-coded; see .env.example. */

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  // --- bindings
  DB: D1Database;
  JOBS: Queue<JobMessage>;
  ASSETS: Fetcher;
  LOGIN_RL: RateLimiter;
  API_RL: RateLimiter;
  /** Present only once R2 is enabled on the account and the binding is uncommented. */
  BACKUPS?: R2Bucket;

  // --- vars
  ENVIRONMENT?: string;
  APP_BASE_URL?: string;
  COOKIE_SECURE?: string;
  SESSION_HOURS?: string;
  DISPLAY_TIMEZONE?: string;
  MARKET_DATA_PROVIDER?: string;
  TWELVEDATA_PRICE_MODE?: string;
  OANDA_ENV?: string;
  CALENDAR_PROVIDER?: string;
  FMP_BASE_URL?: string;
  EMAIL_BACKEND?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_FROM?: string;
  GMAIL_SENDER?: string;
  ALERT_RECIPIENTS?: string;
  MAX_EMAILS_PER_HOUR?: string;
  AI_PROVIDER?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
  ANTHROPIC_MODEL?: string;
  HISTORY_DAYS?: string;
  RATE_LIMIT_PER_MINUTE?: string;
  LOGIN_RATE_LIMIT_PER_MINUTE?: string;

  // --- secrets (wrangler secret put ...)
  MARKETMIND_SECRETS_KEY?: string;
  /** Set only during a key rotation: used to decrypt rows written under the previous key. */
  MARKETMIND_SECRETS_KEY_PREVIOUS?: string;
  ADMIN_EMAIL?: string;
  ADMIN_INITIAL_PASSWORD?: string;
  TWELVEDATA_API_KEY?: string;
  OANDA_API_TOKEN?: string;
  OANDA_ACCOUNT_ID?: string;
  TRADINGECONOMICS_API_KEY?: string;
  FMP_API_KEY?: string;
  SMTP_USERNAME?: string;
  SMTP_PASSWORD?: string;
  GMAIL_CLIENT_ID?: string;
  GMAIL_CLIENT_SECRET?: string;
  GMAIL_REFRESH_TOKEN?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  HEALTHCHECK_PING_URL?: string;
  S3_ENDPOINT?: string;
  S3_BUCKET?: string;
  S3_REGION?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  /** Turnstile on the sign-in form; both set turns it on. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** Google sign-in; a Firebase project id, a Google OAuth client id, or both. */
  FIREBASE_PROJECT_ID?: string;
  GOOGLE_CLIENT_ID?: string;
  [key: string]: unknown;
}

/** A unit of background work carried on the Cloudflare queue. */
export type JobMessage =
  | { kind: 'job'; name: string; task: string; taskId: string }
  | { kind: 'backtest'; runId: number }
  | { kind: 'report'; reportKind: 'daily' | 'weekly'; send: boolean }
  | { kind: 'email'; notificationIds: number[] }
  | { kind: 'logs'; events: Array<{ level: string; component: string; message: string; details?: unknown }> };

export interface Settings {
  environment: string;
  appBaseUrl: string;
  cookieSecure: boolean;
  sessionHours: number;
  displayTimezone: string;
  marketDataProvider: string;
  twelvedataPriceMode: string;
  oandaEnv: string;
  calendarProvider: string;
  fmpBaseUrl: string;
  emailBackend: string;
  smtpHost: string;
  smtpPort: number;
  smtpFrom: string | null;
  gmailSender: string | null;
  alertRecipients: string[];
  maxEmailsPerHour: number;
  aiProvider: string;
  openaiBaseUrl: string;
  openaiModel: string;
  anthropicModel: string;
  historyDays: number;
  rateLimitPerMinute: number;
  loginRateLimitPerMinute: number;
  healthcheckPingUrl: string | null;
  turnstileSiteKey: string | null;
  turnstileSecret: string | null;
  firebaseProjectId: string | null;
  googleClientId: string | null;
  adminEmail: string | null;
  adminInitialPassword: string | null;
  secretsKey: string | null;
  secretsKeyPrevious: string | null;
}

const str = (v: unknown, d: string): string => (typeof v === 'string' && v !== '' ? v : d);
const orNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown, d: number): number => {
  const n = Number.parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) ? n : d;
};
const bool = (v: unknown, d: boolean): boolean => {
  if (typeof v !== 'string' || v === '') return d;
  return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
};

export function settings(env: Env): Settings {
  return {
    environment: str(env.ENVIRONMENT, 'production'),
    appBaseUrl: str(env.APP_BASE_URL, 'http://localhost:8787').replace(/\/+$/, ''),
    cookieSecure: bool(env.COOKIE_SECURE, true),
    sessionHours: int(env.SESSION_HOURS, 12),
    displayTimezone: str(env.DISPLAY_TIMEZONE, 'UTC'),
    marketDataProvider: str(env.MARKET_DATA_PROVIDER, 'twelvedata'),
    twelvedataPriceMode: str(env.TWELVEDATA_PRICE_MODE, 'unknown'),
    oandaEnv: str(env.OANDA_ENV, 'practice'),
    calendarProvider: str(env.CALENDAR_PROVIDER, 'tradingeconomics'),
    fmpBaseUrl: str(env.FMP_BASE_URL, 'https://financialmodelingprep.com/stable'),
    emailBackend: str(env.EMAIL_BACKEND, 'smtp'),
    smtpHost: str(env.SMTP_HOST, 'smtp.gmail.com'),
    smtpPort: int(env.SMTP_PORT, 587),
    smtpFrom: orNull(env.SMTP_FROM),
    gmailSender: orNull(env.GMAIL_SENDER),
    alertRecipients: str(env.ALERT_RECIPIENTS, '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
    maxEmailsPerHour: int(env.MAX_EMAILS_PER_HOUR, 12),
    aiProvider: str(env.AI_PROVIDER, 'none'),
    openaiBaseUrl: str(env.OPENAI_BASE_URL, 'https://api.openai.com/v1'),
    openaiModel: str(env.OPENAI_MODEL, 'gpt-4o-mini'),
    anthropicModel: str(env.ANTHROPIC_MODEL, 'claude-sonnet-4-5'),
    historyDays: int(env.HISTORY_DAYS, 730),
    rateLimitPerMinute: int(env.RATE_LIMIT_PER_MINUTE, 120),
    loginRateLimitPerMinute: int(env.LOGIN_RATE_LIMIT_PER_MINUTE, 10),
    healthcheckPingUrl: orNull(env.HEALTHCHECK_PING_URL),
    turnstileSiteKey: orNull(env.TURNSTILE_SITE_KEY),
    turnstileSecret: orNull(env.TURNSTILE_SECRET_KEY),
    firebaseProjectId: orNull(env.FIREBASE_PROJECT_ID),
    googleClientId: orNull(env.GOOGLE_CLIENT_ID),
    adminEmail: orNull(env.ADMIN_EMAIL),
    adminInitialPassword: orNull(env.ADMIN_INITIAL_PASSWORD),
    secretsKey: orNull(env.MARKETMIND_SECRETS_KEY),
    secretsKeyPrevious: orNull(env.MARKETMIND_SECRETS_KEY_PREVIOUS),
  };
}

/**
 * Credentials that may come from a Worker secret OR be stored encrypted in D1 by an
 * administrator (the stored value wins).
 */
export const CREDENTIAL_NAMES: Record<string, string[]> = {
  twelvedata: ['TWELVEDATA_API_KEY'],
  oanda: ['OANDA_API_TOKEN', 'OANDA_ACCOUNT_ID'],
  tradingeconomics: ['TRADINGECONOMICS_API_KEY'],
  fmp: ['FMP_API_KEY'],
  smtp: ['SMTP_USERNAME', 'SMTP_PASSWORD'],
  gmail_api: ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN'],
  openai_compatible: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
};
