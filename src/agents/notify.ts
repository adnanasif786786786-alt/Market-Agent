/** Email Notification Agent (#10) — gated sending with dedup, cooldowns and an hourly cap. */

import { type AlertCandidate, AlertGate, type AlertRule, CATEGORIES, alertRule } from '../core/alerts.js';
import { renderAlert } from '../core/reports.js';
import { redact } from '../lib/crypto.js';
import * as repo from '../db/repo.js';
import { NotConfigured } from '../providers/base.js';
import type { EmailSender } from '../providers/emailAi.js';
import { type AgentCtx, type AgentOutput, agentOutput, runAgent } from './base.js';
import { emailSender } from './context.js';

export const SUBJECT_PREFIX = '[MARKETMIND AI]';

export interface NotifyResult {
  dedup_key: string;
  status: 'sent' | 'suppressed' | 'failed';
  reason: string | null;
}

export interface NotifyOutput extends AgentOutput {
  sent: number;
  suppressed: Record<string, number>;
  failed: number;
  results: NotifyResult[];
}

/** Build one alert candidate from facts, rendered with the shared alert template. */
export function candidate(
  ctx: AgentCtx,
  category: string,
  dedupKey: string,
  title: string,
  facts: Array<[string, string]>,
  body = '',
  linkPath = '',
): AlertCandidate {
  const [html, text] = renderAlert(
    CATEGORIES[category],
    title,
    facts,
    body,
    linkPath ? `${ctx.settings.appBaseUrl}${linkPath}` : null,
  );
  return {
    category,
    dedup_key: dedupKey,
    subject: `${SUBJECT_PREFIX} ${title}`,
    html,
    text,
    details: {},
  };
}

/** Rules keyed by category, with the configured recipients falling back to ALERT_RECIPIENTS. */
export async function alertRulesWithRecipients(ctx: AgentCtx): Promise<Record<string, AlertRule>> {
  const out: Record<string, AlertRule> = {};
  for (const r of await repo.alertRules(ctx.db)) {
    out[r.category] = alertRule({
      ...r,
      recipients: r.recipients.length ? r.recipients : ctx.settings.alertRecipients,
    });
  }
  return out;
}

/** Decide and send each candidate; every outcome is logged to `notifications`. */
export async function notify(ctx: AgentCtx, candidates: AlertCandidate[]): Promise<NotifyOutput> {
  return runAgent(ctx, 'email_notification', async () => {
    const out = agentOutput('email_notification', {
      sent: 0,
      suppressed: {} as Record<string, number>,
      failed: 0,
      results: [] as NotifyResult[],
    });
    const rules = await alertRulesWithRecipients(ctx);
    const gate = new AlertGate(
      rules,
      (key, since) => repo.wasSent(ctx.db, key, since === null ? null : new Date(since).toISOString()),
      (since) => repo.sentCount(ctx.db, new Date(since).toISOString()),
      ctx.settings.maxEmailsPerHour,
    );
    let sender: EmailSender | null = null;
    try {
      sender = await emailSender(ctx);
    } catch (e) {
      if (!(e instanceof NotConfigured)) throw e;
      out.warnings = [e.message];
    }
    for (const c of candidates) {
      const [ok, reason] = await gate.decide(c, ctx.now);
      const recipients = rules[c.category]?.recipients ?? [];
      if (!ok) {
        out.suppressed[reason] = (out.suppressed[reason] ?? 0) + 1;
        out.results.push({ dedup_key: c.dedup_key, status: 'suppressed', reason });
        if (reason !== 'duplicate') await repo.logNotification(ctx.db, c, recipients, 'suppressed', reason);
        continue;
      }
      if (sender === null) {
        const err = out.warnings[0] ?? 'email backend not configured';
        await repo.logNotification(ctx.db, c, recipients, 'failed', null, err);
        out.failed += 1;
        out.results.push({ dedup_key: c.dedup_key, status: 'failed', reason: err });
        continue;
      }
      try {
        await sender.send(recipients, c.subject, c.html, c.text);
        await repo.logNotification(ctx.db, c, recipients, 'sent');
        out.sent += 1;
        out.results.push({ dedup_key: c.dedup_key, status: 'sent', reason: null });
      } catch (e) {
        const err = redact(`${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`);
        await repo.logNotification(ctx.db, c, recipients, 'failed', null, err);
        await repo.systemEvent(ctx.db, 'ERROR', 'email_notification', `email send failed: ${err}`);
        out.failed += 1;
        out.errors.push(err);
        out.results.push({ dedup_key: c.dedup_key, status: 'failed', reason: err });
      }
    }
    out.ok = out.failed === 0;
    return out;
  });
}
