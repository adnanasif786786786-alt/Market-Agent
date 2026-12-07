/** Email alerts, reports, data providers, system monitoring and settings. */

import { type Safe, html, join, raw } from '../../lib/html.js';
import * as repo from '../../db/repo.js';
import type { AgentCtx } from '../../agents/base.js';
import { HEARTBEAT_AGENTS } from '../../agents/ops.js';
import type { SessionUser } from '../../api/security.js';
import { CATEGORIES, DEFAULT_THRESHOLDS } from '../../core/alerts.js';
import { DEFAULT_RISK_SETTINGS, riskSettings } from '../../core/positionSize.js';
import { CREDENTIAL_NAMES } from '../../env.js';
import { PBKDF2_ITERATIONS } from '../../lib/crypto.js';
import { TIMEFRAMES } from '../../core/timeframes.js';
import { DISPLAY_TIMEZONES } from '../layout.js';
import {
  ago,
  card,
  empty,
  grid,
  kv,
  link,
  num,
  pill,
  selectField,
  stat,
  table,
  ts,
} from '../components.js';

const isAdmin = (u: SessionUser): boolean => u.role === 'admin';

// ------------------------------------------------------------------ alerts

export async function alertsPage(ctx: AgentCtx, user: SessionUser): Promise<Safe> {
  const rules = await repo.alertRules(ctx.db);
  const notifications = await repo.notifications(ctx.db, 200);
  const recipients = (ctx.env.ALERT_RECIPIENTS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const sent = notifications.filter((n) => n.status === 'sent').length;
  const suppressed = notifications.filter((n) => n.status === 'suppressed').length;
  const failed = notifications.filter((n) => n.status === 'failed').length;

  const ruleCard = (r: (typeof rules)[number]): Safe => {
    const defaults = DEFAULT_THRESHOLDS[r.category] ?? {};
    const keys = [...new Set([...Object.keys(defaults), ...Object.keys(r.threshold)])];
    const form = isAdmin(user)
      ? html`<form class="act form-grid" data-action="/api/admin/alerts/${r.category}" data-method="PUT" data-reload="1">
<label>Enabled <select name="enabled" data-type="boolean"><option value="true"${raw(r.enabled ? ' selected' : '')}>yes</option><option value="false"${raw(r.enabled ? '' : ' selected')}>no</option></select></label>
<label>Cooldown (minutes) <input name="cooldown_minutes" type="number" min="0" max="10080" value="${String(r.cooldown_minutes)}" data-type="number"></label>
<label>Recipients (comma separated) <input name="recipients" type="text" value="${r.recipients.join(', ')}" data-type="list"></label>
<label>Thresholds (JSON) <input name="threshold" type="text" value="${JSON.stringify(r.threshold)}" data-type="json"></label>
<button class="btn primary small" type="submit">Save</button>
</form>`
      : html`${table(
          [
            { label: 'Threshold', key: 'name' },
            { label: 'Value', cell: (x) => JSON.stringify(x.value) },
          ],
          keys.map((k) => ({ name: k, value: r.threshold[k] ?? defaults[k] })),
          'No thresholds.',
        )}`;
    return card(
      CATEGORIES[r.category] ?? r.category,
      html`${kv([
        ['Cooldown', `${r.cooldown_minutes} minutes`],
        ['Recipients', r.recipients.join(', ') || `default (${recipients.join(', ') || 'none configured'})`],
      ])}
${form}`,
      pill(r.enabled ? 'enabled' : 'disabled'),
      'rule',
    );
  };

  return html`${grid('g4', [
    stat('Rules enabled', `${rules.filter((r) => r.enabled).length} of ${rules.length}`, '11 categories'),
    stat('Sent', String(sent), 'last 200 attempts'),
    stat('Suppressed', String(suppressed), 'cooldown or duplicate'),
    stat('Failed', String(failed), 'SMTP or Gmail error'),
  ])}
${
  recipients.length
    ? ''
    : html`<p class="notice warn">No default recipients: set the ALERT_RECIPIENTS variable, or give each rule its own recipients.</p>`
}
${
  isAdmin(user)
    ? html`<div class="row"><form class="act inline" data-action="/api/admin/alerts/test" data-method="POST">
<button class="btn ghost small" type="submit">Send a test email to the default recipients</button>
</form></div>`
    : ''
}
${join(rules.map(ruleCard))}
${card(
  'Notification log',
  table(
    [
      { label: 'When', cell: (r) => ts(r.created_at) },
      { label: 'Category', key: 'category' },
      { label: 'Subject', key: 'subject' },
      { label: 'Recipients', cell: (r) => ((r.recipients as string[]) ?? []).join(', ') },
      { label: 'Status', cell: (r) => pill(r.status) },
      { label: 'Reason', cell: (r) => String(r.reason ?? '') },
      { label: 'Error', cell: (r) => String(r.error ?? '') },
    ],
    notifications,
    'Nothing has been sent yet.',
  ),
  'every decision is logged, including suppressions',
)}`;
}

// ------------------------------------------------------------------ reports

export async function reportsPage(
  ctx: AgentCtx,
  user: SessionUser,
  params: { id?: string },
): Promise<Safe> {
  const list = await repo.reports(ctx.db, 100);
  const id = params.id ? Number.parseInt(params.id, 10) : null;
  const detail = id !== null && Number.isFinite(id) ? await repo.report(ctx.db, id) : null;
  const generate = isAdmin(user)
    ? html`<form class="act inline" data-action="/api/admin/reports/generate" data-method="POST">
${selectField('kind', ['daily', 'weekly'], 'daily', 'Kind').value}
<button class="btn primary small" type="submit">Generate now</button>
</form>`
    : raw('');
  const listCard = card(
    'Reports',
    table(
      [
        { label: '#', cell: (r) => link(`/reports?id=${String(r.id)}`, String(r.id)) },
        { label: 'Kind', cell: (r) => pill(r.kind) },
        { label: 'Period', cell: (r) => html`${ts(r.period_start)} → ${ts(r.period_end)}` },
        { label: 'Subject', key: 'subject' },
        { label: 'Created', cell: (r) => ts(r.created_at) },
      ],
      list,
      'No reports have been generated yet.',
    ),
  );
  if (!detail) return html`<div class="row">${generate}</div>${listCard}`;
  return html`<div class="row">${generate}</div>
${card(
  html`${String(detail.kind)} report #${String(detail.id)}`,
  html`${kv([
    ['Subject', String(detail.subject)],
    ['Period', html`${ts(detail.period_start)} → ${ts(detail.period_end)}`],
    ['Created', ts(detail.created_at)],
  ])}
<iframe class="report-frame" title="Report" src="/api/reports/${String(detail.id)}" sandbox=""></iframe>
<p><a class="btn ghost small" href="/api/reports/${String(detail.id)}">Open the HTML</a> <a class="btn ghost small" href="/reports">← all reports</a></p>`,
  'rendered in a sandboxed frame',
)}
${listCard}`;
}

// ------------------------------------------------------------------ providers

export async function providersPage(ctx: AgentCtx, user: SessionUser): Promise<Safe> {
  const statuses = await repo.providerStatuses(ctx.db);
  const sources = await repo.newsSources(ctx.db, false);
  const admin = isAdmin(user);
  const creds = admin ? await repo.credentialStatus(ctx.env) : {};
  const dq = await repo.latestDq(ctx.db);

  const credentialCard = (provider: string, names: string[]): Safe => {
    const state = creds[provider] ?? {};
    const rowsOut = names.map((n) => ({ name: n, state: state[n] ?? 'missing' }));
    const forms = admin
      ? join(
          names.map(
            (n) => html`<form class="act inline" data-action="/api/admin/credentials/${provider}" data-method="PUT">
<input type="hidden" name="name" value="${n}">
<input name="value" type="password" placeholder="${n}" autocomplete="off">
<button class="btn small" type="submit">Store</button>
</form>
<form class="act inline" data-action="/api/admin/credentials/${provider}/${n}" data-method="DELETE" data-reload="1">
<button class="btn ghost small" type="submit">Clear</button>
</form>`,
          ),
        )
      : raw('');
    return card(
      provider,
      html`${table(
        [
          { label: 'Credential', key: 'name' },
          { label: 'State', cell: (r) => pill(r.state) },
        ],
        rowsOut,
      )}
${forms}`,
      '',
      'credential',
    );
  };

  return html`${
    admin
      ? html`<p class="notice">Stored credentials are encrypted with AES-GCM using MARKETMIND_SECRETS_KEY and are never shown again after they are saved. A value stored here takes precedence over the same Worker secret.</p>`
      : html`<p class="notice">Only an administrator can see or change credentials.</p>`
  }
${card(
  'Provider health',
  table(
    [
      { label: 'Provider', key: 'provider' },
      { label: 'Status', cell: (r) => pill(r.status) },
      { label: 'Consecutive failures', num: true, cell: (r) => num(r.consecutive_failures, 0) },
      { label: 'Last success', cell: (r) => ago(r.last_success_at) },
      { label: 'Last failure', cell: (r) => ago(r.last_failure_at) },
      { label: 'Circuit open until', cell: (r) => ts(r.circuit_open_until) },
      { label: 'Last error', cell: (r) => String(r.last_error ?? '') },
    ],
    statuses,
    'No provider has been called yet.',
  ),
  'a provider that fails repeatedly is skipped until its circuit closes',
)}
${admin ? grid('g3', Object.entries(CREDENTIAL_NAMES).map(([p, names]) => credentialCard(p, names))) : ''}
${card(
  'News sources',
  html`${table(
    [
      { label: 'Name', key: 'name' },
      { label: 'Publisher', key: 'publisher' },
      { label: 'URL', cell: (r) => String(r.url) },
      { label: 'Type', cell: (r) => pill(r.source_type) },
      { label: 'Official', cell: (r) => pill(r.official ? 'yes' : 'no') },
      { label: 'Enabled', cell: (r) => pill(r.enabled ? 'yes' : 'no') },
      { label: 'Last fetch', cell: (r) => ago(r.last_fetched_at) },
      { label: 'Status', cell: (r) => pill(r.last_status ?? 'never') },
      { label: 'Failures', num: true, cell: (r) => num(r.consecutive_failures, 0) },
      {
        label: '',
        cell: (r) =>
          admin
            ? html`<form class="act inline" data-action="/api/admin/news-sources/${String(r.id)}" data-method="PATCH" data-reload="1">
<input type="hidden" name="enabled" value="${r.enabled ? 'false' : 'true'}" data-type="boolean">
<button class="btn small" type="submit">${r.enabled ? 'Disable' : 'Enable'}</button>
</form>
<form class="act inline" data-action="/api/admin/news-sources/${String(r.id)}" data-method="DELETE" data-reload="1" data-confirm="Delete this source?">
<button class="btn ghost small" type="submit">Delete</button>
</form>`
            : raw(''),
      },
    ],
    sources,
    'No sources configured.',
  )}
${
  admin
    ? html`<form class="act form-grid" data-action="/api/admin/news-sources" data-method="POST" data-reload="1">
<label>Name <input name="name" type="text" required></label>
<label>Publisher <input name="publisher" type="text" required></label>
<label>Feed URL <input name="url" type="url" required></label>
${selectField('source_type', ['rss', 'atom'], 'rss', 'Type').value}
<label>Official source <select name="official" data-type="boolean"><option value="true">yes</option><option value="false" selected>no</option></select></label>
<button class="btn primary small" type="submit">Add the source</button>
</form>`
    : ''
}`,
)}
${card(
  'Latest data-quality reports',
  table(
    [
      { label: 'Pair', key: 'symbol' },
      { label: 'TF', key: 'timeframe' },
      { label: 'Provider', key: 'provider' },
      { label: 'Checked', cell: (r) => ts(r.checked_at) },
      { label: 'Freshness', cell: (r) => pill(r.freshness) },
      { label: 'Missing', num: true, cell: (r) => num(r.missing_candles, 0) },
      { label: 'Invalid', num: true, cell: (r) => num(r.invalid_rows, 0) },
    ],
    dq,
    'No validation has run yet.',
  ),
)}`;
}

// ------------------------------------------------------------------ system

export async function systemPage(ctx: AgentCtx, user: SessionUser): Promise<Safe> {
  const beats = await repo.heartbeats(ctx.db);
  const jobs = await repo.jobSchedules(ctx.db);
  const runs = await repo.jobRuns(ctx.db, 100);
  const events = await repo.systemEvents(ctx.db, 200);
  const audit = isAdmin(user) ? await repo.auditLogs(ctx.db, 200) : [];
  const paused = await repo.getSetting<boolean>(ctx.db, 'analysis_paused', false);
  const beatMap = new Map(beats.map((b) => [String(b.agent), b]));
  const agentNames = Object.keys(HEARTBEAT_AGENTS);
  const stale = agentNames.filter((a) => {
    const b = beatMap.get(a);
    return !b || Number(b.age_seconds ?? Infinity) > HEARTBEAT_AGENTS[a] * 60;
  });
  const admin = isAdmin(user);

  const pauseForm = admin
    ? html`<form class="act inline" data-action="/api/admin/analysis/${paused ? 'resume' : 'pause'}" data-method="POST" data-reload="1">
<button class="btn ${raw(paused ? 'primary' : 'ghost')} small" type="submit">${paused ? 'Resume analysis' : 'Pause analysis'}</button>
</form>`
    : raw('');

  return html`${grid('g4', [
    /*
     * Both sides of this count the scheduled agents only. `beats` also holds the agents that run on
     * demand from a page request, and counting those against the five scheduled ones read as
     * "14 of 5" — a figure that looks like a fault in the page rather than a healthy system.
     */
    stat(
      'Agents reporting',
      `${agentNames.filter((a) => beatMap.has(a)).length} of ${agentNames.length}`,
      stale.length ? `stale: ${stale.join(', ')}` : 'all fresh',
    ),
    stat('Jobs enabled', `${jobs.filter((j) => j.enabled).length} of ${jobs.length}`, 'cron dispatches the due ones'),
    stat('Analysis', paused ? 'paused' : 'running', paused ? 'scheduled research is skipped' : ''),
    stat(
      'Failures in the last 100 runs',
      String(runs.filter((r) => r.status === 'failed' || r.status === 'partial').length),
      `${runs.filter((r) => String(r.status).startsWith('skipped')).length} skipped (overlap or paused)`,
    ),
  ])}
<div class="row">${pauseForm}</div>
${card(
  'Agent heartbeats',
  table(
    [
      { label: 'Agent', key: 'agent' },
      { label: 'Status', cell: (r) => pill(r.status) },
      { label: 'Last beat', cell: (r) => ts(r.last_seen) },
      { label: 'Age', cell: (r) => ago(r.last_seen) },
      { label: 'Stale after', cell: (r) => `${HEARTBEAT_AGENTS[String(r.agent)] ?? '?'} min` },
      {
        label: 'Details',
        cell: (r) =>
          Object.entries((r.details as Record<string, unknown>) ?? {})
            .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
            .join(' '),
      },
    ],
    agentNames.map(
      (a) => beatMap.get(a) ?? { agent: a, status: 'never', last_seen: null, details: {} },
    ),
  ),
)}
${card(
  'Scheduled jobs',
  table(
    [
      { label: 'Job', key: 'name' },
      { label: 'Task', key: 'task' },
      { label: 'Every', num: true, cell: (r) => `${num(r.interval_seconds, 0)} s` },
      { label: 'Enabled', cell: (r) => pill(r.enabled ? 'yes' : 'no') },
      { label: 'Analysis job', cell: (r) => pill(r.is_analysis ? 'yes' : 'no') },
      { label: 'Next run', cell: (r) => ts(r.next_run_at) },
      { label: 'Last enqueued', cell: (r) => ts(r.last_enqueued_at) },
      { label: 'Last finished', cell: (r) => ts(r.last_finished_at) },
      { label: 'Last status', cell: (r) => pill(r.last_status ?? 'never') },
      { label: 'Description', key: 'description' },
      {
        label: '',
        cell: (r) =>
          admin
            ? html`<form class="act inline" data-action="/api/admin/jobs/${String(r.name)}" data-method="PATCH" data-reload="1">
<input type="hidden" name="enabled" value="${r.enabled ? 'false' : 'true'}" data-type="boolean">
<button class="btn small" type="submit">${r.enabled ? 'Disable' : 'Enable'}</button>
</form>
<form class="act inline" data-action="/api/admin/jobs/${String(r.name)}/run" data-method="POST">
<button class="btn ghost small" type="submit">Run now</button>
</form>`
            : raw(''),
      },
    ],
    jobs,
    'No jobs are scheduled.',
  ),
  'a minute cron dispatches due jobs onto the queue; a lease stops overlap',
)}
${card(
  'Recent job runs',
  table(
    [
      { label: 'Job', key: 'job_name' },
      { label: 'Started', cell: (r) => ts(r.started_at) },
      { label: 'Finished', cell: (r) => ts(r.finished_at) },
      { label: 'Status', cell: (r) => pill(r.status) },
      { label: 'Error', cell: (r) => String(r.error ?? '') },
      {
        label: 'Details',
        cell: (r) =>
          Object.entries((r.details as Record<string, unknown>) ?? {})
            .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
            .join(' '),
      },
    ],
    runs,
    'No job has run yet.',
  ),
)}
${card(
  'System events',
  table(
    [
      { label: 'When', cell: (r) => ts(r.ts) },
      { label: 'Level', cell: (r) => pill(r.level) },
      { label: 'Component', key: 'component' },
      { label: 'Message', key: 'message' },
      {
        label: 'Details',
        cell: (r) =>
          Object.entries((r.details as Record<string, unknown>) ?? {})
            .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
            .join(' '),
      },
    ],
    events,
    'No events recorded.',
  ),
)}
${
  admin
    ? card(
        'Audit log',
        table(
          [
            { label: 'When', cell: (r) => ts(r.ts) },
            { label: 'User', cell: (r) => String(r.email ?? r.user_id ?? 'system') },
            { label: 'Action', key: 'action' },
            { label: 'Target', cell: (r) => String(r.target ?? '') },
            { label: 'IP', cell: (r) => String(r.ip ?? '') },
            {
              label: 'Details',
              cell: (r) =>
                Object.entries((r.details as Record<string, unknown>) ?? {})
                  .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
                  .join(' '),
            },
          ],
          audit,
          'Nothing recorded.',
        ),
        'credential values are never logged',
      )
    : ''
}`;
}

// ------------------------------------------------------------------ settings

const JSON_SETTINGS = [
  ['signal_config', 'Signal classification: factors, thresholds and hold rules'],
  ['indicators', 'Indicator periods (RSI, EMA, MACD, Bollinger, ATR, ADX, Stochastic)'],
  ['ranking_weights', 'Research ranking weights and multipliers'],
  ['research_criteria', 'Thresholds a pair must meet to qualify as an opportunity'],
  ['backtest_costs', 'Default slippage and commission, in pips'],
] as const;

export async function settingsPage(ctx: AgentCtx, user: SessionUser): Promise<Safe> {
  const settings = await repo.allSettings(ctx.db);
  const pairs = await repo.pairs(ctx.db);
  const userRows = await repo.users(ctx.db);
  const admin = isAdmin(user);
  const primary = String(settings.primary_timeframe ?? '1h');
  const analysis = (settings.analysis_timeframes as string[]) ?? ['1d', '4h', '1h', '15m'];
  const stored = (settings.stored_timeframes as string[]) ?? ['1w', '1d', '4h', '1h', '15m'];
  const signalTfs = (settings.signal_timeframes as string[]) ?? ['1h'];
  const tz = String(settings.display_timezone ?? 'UTC');
  const risk = riskSettings(settings.risk_settings ?? DEFAULT_RISK_SETTINGS);

  const put = (key: string, body: Safe | string): Safe =>
    html`<form class="act form-grid" data-action="/api/admin/settings/${key}" data-method="PUT" data-reload="1">${body}<button class="btn primary small" type="submit">Save</button></form>`;

  const jsonCards = JSON_SETTINGS.map(([key, note]) =>
    card(
      key,
      admin
        ? put(
            key,
            html`<label class="wide">${note} <textarea name="value" rows="10" data-type="json" spellcheck="false">${JSON.stringify(settings[key] ?? {}, null, 2)}</textarea></label>`,
          )
        : html`<p class="muted small">${note}</p><pre class="json">${JSON.stringify(settings[key] ?? {}, null, 2)}</pre>`,
      '',
      'setting',
    ),
  );

  return html`${
    admin
      ? ''
      : html`<p class="notice">You can read these settings; only an administrator can change them.</p>`
  }
${card(
  'Position sizing',
  admin
    ? html`<form class="act form-grid" data-action="/api/admin/risk-settings" data-method="PUT" data-reload="1">${html`<label>Account balance <input name="account_balance" type="number" step="0.01" min="0.01" value="${String(risk.account_balance)}" data-type="number"></label>
<label>Risk per scenario (%) <input name="risk_percent" type="number" step="0.05" min="0.05" max="10" value="${String(risk.risk_percent)}" data-type="number"></label>
<label>Account currency <input name="account_currency" type="text" maxlength="3" value="${risk.account_currency}"></label>`}<button class="btn primary small" type="submit">Save</button></form>`
    : kv([
        ['Account balance', `${risk.account_balance} ${risk.account_currency}`],
        ['Risk per scenario', `${risk.risk_percent}%`],
      ]),
  'Used only to size the hypothetical position shown with a BUY or SELL scenario. No order is ever placed.',
)}

${card(
  'Timeframes and display',
  admin
    ? html`${put('primary_timeframe', selectField('value', TIMEFRAMES, primary, 'Primary timeframe (signals and freshness)'))}
${put(
  'analysis_timeframes',
  html`<label>Analysis timeframes (comma separated, highest first) <input name="value" type="text" value="${analysis.join(', ')}" data-type="list"></label>`,
)}
${put(
  'stored_timeframes',
  html`<label>Stored timeframes (what the market job downloads) <input name="value" type="text" value="${stored.join(', ')}" data-type="list"></label>`,
)}
${put(
  'signal_timeframes',
  html`<label>Signal timeframes <input name="value" type="text" value="${signalTfs.join(', ')}" data-type="list"></label>`,
)}
${put('display_timezone', selectField('value', DISPLAY_TIMEZONES, tz, 'Display timezone'))}`
    : kv([
        ['Primary timeframe', primary],
        ['Analysis timeframes', analysis.join(', ')],
        ['Stored timeframes', stored.join(', ')],
        ['Signal timeframes', signalTfs.join(', ')],
        ['Display timezone', tz],
      ]),
)}
${grid('g2', jsonCards)}
${card(
  'Currency pairs',
  html`${table(
    [
      { label: 'Symbol', key: 'symbol' },
      { label: 'Pip size', num: true, cell: (r) => String(r.pip_size) },
      { label: 'Spread assumption (pips)', num: true, cell: (r) => num(r.spread_pips_assumption, 1) },
      { label: 'Enabled', cell: (r) => pill(r.enabled ? 'yes' : 'no') },
      {
        label: '',
        cell: (r) =>
          admin
            ? html`<form class="act inline" data-action="/api/admin/pairs/${String(r.id)}" data-method="PATCH" data-reload="1">
<input type="hidden" name="enabled" value="${r.enabled ? 'false' : 'true'}" data-type="boolean">
<button class="btn small" type="submit">${r.enabled ? 'Disable' : 'Enable'}</button>
</form>
<form class="act inline" data-action="/api/admin/pairs/${String(r.id)}?purge=true" data-method="DELETE" data-reload="1" data-confirm="Remove this pair and all its stored candles?">
<button class="btn ghost small" type="submit">Delete</button>
</form>`
            : raw(''),
      },
    ],
    pairs as unknown as Array<Record<string, unknown>>,
    'No pairs configured.',
  )}
${
  admin
    ? html`<form class="act form-grid" data-action="/api/admin/pairs" data-method="POST" data-reload="1">
<label>Symbol (e.g. EUR/USD) <input name="symbol" type="text" required></label>
<label>Spread assumption (pips) <input name="spread_pips_assumption" type="number" step="0.1" min="0" max="100" value="1.5" data-type="number"></label>
<button class="btn primary small" type="submit">Add the pair</button>
</form>`
    : ''
}`,
)}
${
  admin
    ? card(
        'Users',
        html`${table(
          [
            { label: '#', key: 'id' },
            { label: 'Email', key: 'email' },
            { label: 'Role', cell: (r) => pill(r.role) },
            { label: 'Active', cell: (r) => pill(r.active ? 'yes' : 'no') },
            { label: 'Created', cell: (r) => ts(r.created_at) },
            { label: 'Last login', cell: (r) => ago(r.last_login_at) },
            { label: 'Failures', num: true, cell: (r) => num(r.failed_logins, 0) },
            { label: 'Locked until', cell: (r) => ts(r.locked_until) },
            {
              label: '',
              cell: (r) =>
                Number(r.id) === user.id
                  ? html`<span class="muted small">you</span>`
                  : html`<form class="act inline" data-action="/api/admin/users/${String(r.id)}" data-method="PATCH" data-reload="1">
${selectField('role', ['viewer', 'analyst', 'admin'], String(r.role)).value}
<input type="hidden" name="active" value="${r.active ? 'false' : 'true'}" data-type="boolean">
<button class="btn small" type="submit">${r.active ? 'Save & disable' : 'Save & enable'}</button>
</form>`,
            },
          ],
          userRows,
        )}
<form class="act form-grid" data-action="/api/admin/users" data-method="POST" data-reload="1">
<label>Email <input name="email" type="email" required autocomplete="off"></label>
<label>Password <input name="password" type="password" required minlength="12" autocomplete="new-password"></label>
${selectField('role', ['viewer', 'analyst', 'admin'], 'viewer', 'Role').value}
<button class="btn primary small" type="submit">Create the user</button>
</form>`,
        `passwords are PBKDF2-SHA256 with ${PBKDF2_ITERATIONS.toLocaleString('en-GB')} iterations`,
      )
    : ''
}
${card(
  'Your account',
  html`<form class="act form-grid" data-action="/api/auth/change-password" data-method="POST">
<label>Current password <input name="current_password" type="password" required autocomplete="current-password"></label>
<label>New password <input name="new_password" type="password" required minlength="12" autocomplete="new-password"></label>
<button class="btn primary small" type="submit">Change the password</button>
</form>
<p class="muted small">Changing it signs out every session, including this one.</p>`,
  `${user.email} · ${user.role}`,
)}
${
  admin
    ? card(
        'Import candles from a file',
        html`<form class="act form-grid" data-action="/api/admin/import-candles" data-method="POST" data-upload="1">
${selectField('pair', pairs.map((p) => p.symbol), null, 'Pair').value}
${selectField('timeframe', TIMEFRAMES, '1h', 'Timeframe').value}
${selectField('format', ['generic', 'histdata', 'dukascopy'], 'generic', 'Format').value}
<label>CSV file <input name="file" type="file" accept=".csv,text/csv" required></label>
<button class="btn primary small" type="submit">Import</button>
</form>
<p class="muted small">Up to 25 MB. Rows are validated, de-duplicated and stored as provider "import"; gaps are reported, never filled.</p>`,
      )
    : ''
}
${card(
  'All stored settings',
  table(
    [
      { label: 'Key', key: 'name' },
      { label: 'Value', cell: (r) => JSON.stringify(r.value) },
    ],
    Object.entries(settings).map(([name, value]) => ({ name, value })),
    'No settings stored.',
  ),
)}`;
}

export { empty };
