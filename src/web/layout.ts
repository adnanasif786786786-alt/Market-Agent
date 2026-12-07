/**
 * The page shell: `<head>`, navigation, top bar, the research-only banner and the footer.
 *
 * Every page is a full document rendered on the server. The only script is `/app.js` (plain ES5);
 * the CSP in `api/security.ts` allows no inline script, style or event handler.
 */

import { type Safe, html, join, raw } from '../lib/html.js';
import type { SessionUser } from '../api/security.js';
import { icon } from './icons.js';

export interface PageDef {
  slug: string;
  title: string;
  /** The `m-<area>.css` file this page needs on top of bp.css and app.css. */
  area: string;
  icon: string;
  /** Lowest role that may open the page. */
  role: 'viewer' | 'analyst' | 'admin';
}

export const PAGES: PageDef[] = [
  { slug: 'overview', title: 'Overview', area: 'overview', icon: 'layout-dashboard', role: 'viewer' },
  { slug: 'market', title: 'Live Forex Market', area: 'market', icon: 'candlestick-chart', role: 'viewer' },
  { slug: 'pair', title: 'Currency Pair Details', area: 'market', icon: 'line-chart', role: 'viewer' },
  { slug: 'news', title: 'News Intelligence', area: 'intel', icon: 'newspaper', role: 'viewer' },
  { slug: 'calendar', title: 'Economic Calendar', area: 'intel', icon: 'calendar-clock', role: 'viewer' },
  { slug: 'technical', title: 'Technical Analysis', area: 'market', icon: 'activity', role: 'viewer' },
  { slug: 'strategies', title: 'Strategy Library', area: 'research', icon: 'book-open', role: 'viewer' },
  { slug: 'research', title: 'Research Opportunities', area: 'research', icon: 'telescope', role: 'viewer' },
  { slug: 'signals', title: 'BUY / SELL Research Signals', area: 'signals', icon: 'signpost-big', role: 'viewer' },
  { slug: 'backtests', title: 'Backtesting', area: 'research', icon: 'flask-conical', role: 'viewer' },
  { slug: 'portfolio', title: 'Virtual Portfolio', area: 'portfolio', icon: 'wallet', role: 'viewer' },
  { slug: 'alerts', title: 'Email Alerts', area: 'admin', icon: 'bell-ring', role: 'viewer' },
  { slug: 'reports', title: 'Reports', area: 'admin', icon: 'file-text', role: 'viewer' },
  { slug: 'providers', title: 'Data Providers', area: 'admin', icon: 'plug', role: 'viewer' },
  { slug: 'system', title: 'System Monitoring', area: 'admin', icon: 'heart-pulse', role: 'viewer' },
  { slug: 'settings', title: 'Settings', area: 'admin', icon: 'settings', role: 'admin' },
];

/** Pages shown in the sidebar (the pair page is reached from a link, not the nav). */
const NAV_PAGES = PAGES.filter((p) => p.slug !== 'pair');

export const BANNER =
  'Research-only system. No live orders are ever placed. Scenarios are simulated; historical ' +
  'results do not predict future outcomes.';

export const DISPLAY_TIMEZONES = [
  'UTC',
  'Europe/London',
  'America/New_York',
  'Europe/Berlin',
  'Asia/Tokyo',
  'Asia/Karachi',
  'Asia/Dubai',
  'Australia/Sydney',
];

const ROLE_RANK: Record<string, number> = { viewer: 1, analyst: 2, admin: 3 };

export function visiblePages(role: string): PageDef[] {
  return NAV_PAGES.filter((p) => (ROLE_RANK[role] ?? 0) >= ROLE_RANK[p.role]);
}

export interface ShellOptions {
  page: PageDef;
  user: SessionUser;
  /** Appears to the right of the page title. */
  subtitle?: Safe | string;
  /** Market open/closed chip. */
  marketOpen?: boolean | null;
  displayTimezone: string;
  body: Safe;
}

function head(page: PageDef, csrf: string): Safe {
  return html`<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" content="#0b0f16">
<meta name="csrf-token" content="${csrf}">
<title>${page.title} · MarketMind AI</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icons/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/fonts/fonts.css">
<link rel="stylesheet" href="/bp.css">
<link rel="stylesheet" href="/app.css">
<link rel="stylesheet" href="/m-${page.area}.css">
<script src="/app.js" defer></script>
</head>`;
}

function nav(page: PageDef, user: SessionUser): Safe {
  const links = join(
    visiblePages(user.role).map(
      (p) =>
        html`<a class="nav-link${raw(p.slug === page.slug ? ' active' : '')}" href="/${p.slug}">${icon(p.icon)}<span>${p.title}</span></a>`,
    ),
  );
  return html`<aside class="nav" id="nav">
<div class="brand">Market<span>Mind</span> AI</div>
<nav class="nav-links" aria-label="Sections">${links}</nav>
<div class="nav-foot">
<div class="muted small">${user.email} · ${user.role}</div>
<form class="act" data-action="/api/auth/logout" data-method="POST" data-then="/login">
<button class="btn ghost small" type="submit">${icon('log-out')} Sign out</button>
</form>
</div>
</aside>`;
}

export function shell(o: ShellOptions): string {
  const tzOptions = join(
    [...new Set([o.displayTimezone, ...DISPLAY_TIMEZONES])].map(
      (tz) => html`<option value="${tz}"${raw(tz === o.displayTimezone ? ' selected' : '')}>${tz}</option>`,
    ),
  );
  const marketChip =
    o.marketOpen === null || o.marketOpen === undefined
      ? raw('')
      : html`<span class="pill p-${raw(o.marketOpen ? 'open' : 'closed')}">${o.marketOpen ? 'Market open' : 'Market closed'}</span>`;
  return `<!DOCTYPE html>
<html lang="en">
${head(o.page, o.user.csrf).value}
<body class="app" data-page="${o.page.slug}">
${nav(o.page, o.user).value}
<div class="main-wrap">
<header class="topbar">
<button class="btn ghost small menu-btn" id="menuBtn" type="button" aria-label="Menu" aria-controls="nav">${icon('menu').value}</button>
<div class="page-title"><h1>${o.page.title}</h1><span class="muted small">${o.subtitle ?? ''}</span></div>
<div class="top-right">
${marketChip.value}
<label class="tz"><span class="sr-only">Display timezone</span><select id="tzSelect">${tzOptions.value}</select></label>
</div>
</header>
<p class="banner">${BANNER}</p>
<main class="main" id="main">
${o.body.value}
</main>
<footer class="foot muted small">MarketMind AI · research only · all times shown in <span id="tzLabel">${o.displayTimezone}</span></footer>
</div>
<div class="toast hidden" id="toast" role="status" aria-live="polite"></div>
</body>
</html>
`;
}

/** The sign-in page: its own minimal document, with no navigation and no session. */
/** Escape a value for an HTML attribute. The sign-in page is built without the `html` tag. */
function attr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** What the sign-in page needs to know about the optional widgets. */
export interface LoginOptions {
  turnstileSiteKey?: string | null;
  googleClientId?: string | null;
}

export function loginPage(error: string | null = null, email = '', opts: LoginOptions = {}): string {
  const turnstile = opts.turnstileSiteKey
    ? `<div class="cf-turnstile" data-sitekey="${attr(opts.turnstileSiteKey)}" data-callback="mmTurnstile" data-theme="auto"></div>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" defer></script>`
    : '';
  // The Google button renders itself into this element and posts the credential back through
  // app.js's `mmGoogle`, so there is still no inline script on the page.
  const google = opts.googleClientId
    ? `<div class="or-divider"><span>or</span></div>
<div id="g_id_onload" data-client_id="${attr(opts.googleClientId)}" data-callback="mmGoogle" data-auto_prompt="false" data-context="signin" data-ux_mode="popup"></div>
<div class="g_id_signin" data-type="standard" data-shape="rectangular" data-theme="outline" data-text="signin_with" data-size="large" data-logo_alignment="left"></div>
<script src="https://accounts.google.com/gsi/client" defer></script>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>Sign in · MarketMind AI</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icons/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/fonts/fonts.css">
<link rel="stylesheet" href="/bp.css">
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body class="login-body">
<main class="login">
<form class="login-card" id="loginForm" method="post" action="/api/auth/login" autocomplete="on">
<div class="brand big">Market<span>Mind</span> AI</div>
<p class="muted">Forex market intelligence · research only</p>
<label>Email <input name="email" type="email" value="${email.replace(/"/g, '&quot;')}" required autocomplete="username"></label>
<label>Password <input name="password" type="password" required autocomplete="current-password"></label>
${turnstile}
<button class="btn primary" type="submit">Sign in</button>
<p class="err" id="loginErr">${error ? error.replace(/</g, '&lt;') : ''}</p>
${google}
</form>
<p class="muted small login-note">${BANNER}</p>
</main>
</body>
</html>
`;
}

/** A standalone error document (403/404/500), styled like the shell but without data. */
export function errorPage(status: number, message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>${status} · MarketMind AI</title>
<link rel="stylesheet" href="/bp.css">
<link rel="stylesheet" href="/app.css">
</head>
<body class="login-body">
<main class="login">
<div class="login-card">
<div class="brand big">Market<span>Mind</span> AI</div>
<h2>${status}</h2>
<p class="muted">${message.replace(/</g, '&lt;')}</p>
<p><a class="btn" href="/overview">Back to the dashboard</a></p>
</div>
</main>
</body>
</html>
`;
}
