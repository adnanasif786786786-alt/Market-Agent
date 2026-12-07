/**
 * Email senders (SMTP through worker-mailer, Gmail API) and optional AI text providers.
 *
 * Workers have no raw TCP for SMTP of their own, so sending goes through worker-mailer, which speaks
 * SMTP over Cloudflare's `connect()` socket API.
 */

import { WorkerMailer } from 'worker-mailer';
import { check } from '../core/aiGuard.js';
import { HttpClient, NotConfigured, ProviderError } from './base.js';

export interface EmailSender {
  readonly name: string;
  send(to: string[], subject: string, html: string, text: string): Promise<void>;
}

/** Works with Gmail (smtp.gmail.com:587 + a 16-character App Password; 2-Step Verification required). */
export class SmtpSender implements EmailSender {
  readonly name = 'smtp';
  private host: string;
  private port: number;
  private user: string;
  private pw: string;
  private sender: string;

  constructor(
    host: string,
    port: number,
    username: string | null,
    password: string | null,
    sender: string | null,
  ) {
    if (!username || !password) {
      throw new NotConfigured(
        'SMTP credentials missing: set SMTP_USERNAME and SMTP_PASSWORD (Gmail: use an App Password)',
      );
    }
    this.host = host;
    this.port = port;
    this.user = username;
    this.pw = password;
    this.sender = sender || username;
  }

  async send(to: string[], subject: string, html: string, text: string): Promise<void> {
    const mailer = await WorkerMailer.connect({
      host: this.host,
      port: this.port,
      // 587 upgrades with STARTTLS; 465 is implicit TLS.
      secure: this.port === 465,
      startTls: this.port !== 465,
      credentials: { username: this.user, password: this.pw },
      authType: ['plain', 'login'],
    });
    try {
      await mailer.send({ from: this.sender, to: to.join(', '), subject, text, html });
    } finally {
      await mailer.close();
    }
  }
}

/** RFC 5322 multipart/alternative message, base64url-encoded for the Gmail API. */
export function buildRawMessage(
  sender: string,
  to: string[],
  subject: string,
  html: string,
  text: string,
): string {
  const boundary = `mm-${crypto.randomUUID()}`;
  const encodeHeader = (v: string): string =>
    /^[\x20-\x7e]*$/.test(v) ? v : `=?utf-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(v)))}?=`;
  const message = [
    `From: ${sender}`,
    `To: ${to.join(', ')}`,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    text,
    `--${boundary}`,
    'Content-Type: text/html; charset="utf-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    html,
    `--${boundary}--`,
    '',
  ].join('\r\n');
  const bytes = new TextEncoder().encode(message);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Gmail API via an OAuth2 refresh token (scope: https://www.googleapis.com/auth/gmail.send). */
export class GmailApiSender implements EmailSender {
  readonly name = 'gmail_api';
  static readonly TOKEN_URL = 'https://oauth2.googleapis.com/token';
  static readonly SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
  private http = new HttpClient('gmail_api');

  constructor(
    private cid: string | null,
    private secret: string | null,
    private refresh: string | null,
    private sender: string | null,
  ) {
    if (!cid || !secret || !refresh || !sender) {
      throw new NotConfigured(
        'Gmail API needs GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN and GMAIL_SENDER',
      );
    }
  }

  async send(to: string[], subject: string, html: string, text: string): Promise<void> {
    const tok = await this.http.post<{ access_token?: string }>(GmailApiSender.TOKEN_URL, {
      form: {
        client_id: this.cid as string,
        client_secret: this.secret as string,
        refresh_token: this.refresh as string,
        grant_type: 'refresh_token',
      },
    });
    const access = tok.access_token;
    if (!access) throw new ProviderError('gmail_api: could not obtain access token');
    await this.http.post(GmailApiSender.SEND_URL, {
      json: { raw: buildRawMessage(this.sender as string, to, subject, html, text) },
      headers: { Authorization: `Bearer ${access}` },
    });
  }
}

// ------------------------------------------------------------------ optional AI

export const SYSTEM_PROMPT =
  'You are a cautious FX research assistant. Explain the supplied facts in plain English in at most 120 words. ' +
  'Use ONLY numbers that appear in the facts. Never predict prices, never give trading instructions, ' +
  'never express certainty. Mention conflicting evidence and uncertainty.';

export interface AIProvider {
  readonly name: string;
  complete(system: string, prompt: string): Promise<string>;
}

export class OllamaAI implements AIProvider {
  readonly name = 'ollama';
  private url: string;
  private http = new HttpClient('ollama', { timeoutMs: 60_000 });

  constructor(
    url: string,
    private model: string,
  ) {
    this.url = url.replace(/\/+$/, '');
  }

  async complete(system: string, prompt: string): Promise<string> {
    const r = await this.http.post<{ response?: string }>(`${this.url}/api/generate`, {
      json: { model: this.model, system, prompt, stream: false, options: { temperature: 0.2 } },
    });
    return r.response ?? '';
  }
}

export class OpenAICompatibleAI implements AIProvider {
  readonly name = 'openai_compatible';
  private base: string;
  private http = new HttpClient('openai_compatible', { timeoutMs: 60_000 });

  constructor(
    baseUrl: string,
    private key: string | null,
    private model: string,
  ) {
    if (!key) throw new NotConfigured('OPENAI_API_KEY missing');
    this.base = baseUrl.replace(/\/+$/, '');
  }

  async complete(system: string, prompt: string): Promise<string> {
    const r = await this.http.post<{ choices?: Array<{ message?: { content?: string } }> }>(
      `${this.base}/chat/completions`,
      {
        headers: { Authorization: `Bearer ${this.key}` },
        json: {
          model: this.model,
          temperature: 0.2,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
          ],
        },
      },
    );
    return r.choices?.[0]?.message?.content ?? '';
  }
}

export class AnthropicAI implements AIProvider {
  readonly name = 'anthropic';
  private http = new HttpClient('anthropic', { timeoutMs: 60_000 });

  constructor(
    private key: string | null,
    private model: string,
  ) {
    if (!key) throw new NotConfigured('ANTHROPIC_API_KEY missing');
  }

  async complete(system: string, prompt: string): Promise<string> {
    const r = await this.http.post<{ content?: Array<{ text?: string }> }>(
      'https://api.anthropic.com/v1/messages',
      {
        headers: { 'x-api-key': this.key as string, 'anthropic-version': '2023-06-01' },
        json: {
          model: this.model,
          max_tokens: 400,
          system,
          messages: [{ role: 'user', content: prompt }],
        },
      },
    );
    return (r.content ?? []).map((b) => b.text ?? '').join('');
  }
}

/** Return [text, source]. AI output is used only if it passes the numeric/certainty guard. */
export async function explain(
  ai: AIProvider | null,
  facts: string,
  fallback: string,
): Promise<[string, string]> {
  if (ai === null) return [fallback, 'template'];
  let out: string;
  try {
    out = await ai.complete(SYSTEM_PROMPT, `Facts:\n${facts}\n\nExplain these facts.`);
  } catch {
    // AI is optional; never break analysis
    return [fallback, 'template (AI unavailable)'];
  }
  const [ok] = check(out, facts);
  return ok ? [out.trim(), `ai:${ai.name}`] : [fallback, 'template (AI output rejected by guard)'];
}
