/**
 * Builds providers from configuration + stored credentials. A missing credential surfaces as a
 * NotConfigured error with an exact instruction — the system never falls back to simulated data.
 */

import * as repo from '../db/repo.js';
import type { MarketDataProvider, RateLimiter } from '../providers/base.js';
import { NotConfigured } from '../providers/base.js';
import {
  type AIProvider,
  AnthropicAI,
  type EmailSender,
  GmailApiSender,
  OllamaAI,
  OpenAICompatibleAI,
  SmtpSender,
} from '../providers/emailAi.js';
import { OandaProvider, TwelveDataProvider } from '../providers/marketData.js';
import {
  FmpCalendar,
  ForexFactoryCalendar,
  RssNewsProvider,
  TradingEconomicsCalendar,
} from '../providers/newsCalendar.js';
import type { AgentCtx } from './base.js';

export interface CalendarProvider {
  readonly name: string;
  fetch(start: Date, end: Date): Promise<import('../core/econCalendar.js').EconEvent[]>;
}

let limiter: RateLimiter | null = null;

export function setRateLimiter(fn: RateLimiter | null): void {
  limiter = fn;
}

const opts = () => ({ limiter });

export async function marketProvider(ctx: AgentCtx): Promise<MarketDataProvider> {
  const s = ctx.settings;
  if (s.marketDataProvider === 'twelvedata') {
    return new TwelveDataProvider(
      await repo.credential(ctx.env, 'twelvedata', 'TWELVEDATA_API_KEY'),
      s.twelvedataPriceMode,
      opts(),
    );
  }
  if (s.marketDataProvider === 'oanda') {
    return new OandaProvider(
      await repo.credential(ctx.env, 'oanda', 'OANDA_API_TOKEN'),
      await repo.credential(ctx.env, 'oanda', 'OANDA_ACCOUNT_ID'),
      s.oandaEnv,
      opts(),
    );
  }
  throw new NotConfigured(
    "No market data provider selected: set MARKET_DATA_PROVIDER to 'twelvedata' or 'oanda'",
  );
}

export async function calendarProvider(ctx: AgentCtx): Promise<CalendarProvider> {
  const s = ctx.settings;
  if (s.calendarProvider === 'tradingeconomics') {
    return new TradingEconomicsCalendar(
      await repo.credential(ctx.env, 'tradingeconomics', 'TRADINGECONOMICS_API_KEY'),
      opts(),
    );
  }
  if (s.calendarProvider === 'fmp') {
    return new FmpCalendar(await repo.credential(ctx.env, 'fmp', 'FMP_API_KEY'), s.fmpBaseUrl, opts());
  }
  // Needs no key, so it is the one calendar that works on a fresh deployment.
  if (s.calendarProvider === 'forexfactory') return new ForexFactoryCalendar(opts());
  throw new NotConfigured(
    "No economic calendar provider selected: set CALENDAR_PROVIDER to 'forexfactory', 'tradingeconomics' or 'fmp'",
  );
}

export function newsProvider(): RssNewsProvider {
  return new RssNewsProvider(opts());
}

export async function emailSender(ctx: AgentCtx): Promise<EmailSender> {
  const s = ctx.settings;
  if (s.emailBackend === 'smtp') {
    return new SmtpSender(
      s.smtpHost,
      s.smtpPort,
      await repo.credential(ctx.env, 'smtp', 'SMTP_USERNAME'),
      await repo.credential(ctx.env, 'smtp', 'SMTP_PASSWORD'),
      s.smtpFrom,
    );
  }
  if (s.emailBackend === 'gmail_api') {
    return new GmailApiSender(
      await repo.credential(ctx.env, 'gmail_api', 'GMAIL_CLIENT_ID'),
      await repo.credential(ctx.env, 'gmail_api', 'GMAIL_CLIENT_SECRET'),
      await repo.credential(ctx.env, 'gmail_api', 'GMAIL_REFRESH_TOKEN'),
      s.gmailSender,
    );
  }
  throw new NotConfigured("Email is disabled: set EMAIL_BACKEND to 'smtp' or 'gmail_api'");
}

/** AI is optional: a missing key means deterministic templates are used instead. */
export async function aiProvider(ctx: AgentCtx): Promise<AIProvider | null> {
  const s = ctx.settings;
  try {
    if (s.aiProvider === 'ollama') return new OllamaAI(String(ctx.env.OLLAMA_URL ?? ''), String(ctx.env.OLLAMA_MODEL ?? 'llama3'));
    if (s.aiProvider === 'openai_compatible') {
      return new OpenAICompatibleAI(
        s.openaiBaseUrl,
        await repo.credential(ctx.env, 'openai_compatible', 'OPENAI_API_KEY'),
        s.openaiModel,
      );
    }
    if (s.aiProvider === 'anthropic') {
      return new AnthropicAI(await repo.credential(ctx.env, 'anthropic', 'ANTHROPIC_API_KEY'), s.anthropicModel);
    }
  } catch (e) {
    if (e instanceof NotConfigured) return null;
    throw e;
  }
  return null;
}
