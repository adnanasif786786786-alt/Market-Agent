/**
 * Server-rendered pages.
 *
 * Each route builds a full HTML document from the template functions in this folder; there is no SPA
 * and no client-side router. A page that needs a session but has none redirects to `/login` instead
 * of returning 401, so a bookmark behaves the way a browser user expects.
 */

import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { agentCtx } from '../agents/base.js';
import { type AppBindings, type SessionUser, ROLE_RANK, currentUser } from '../api/security.js';
import { ValueError } from '../core/timeframes.js';
import * as repo from '../db/repo.js';
import { settings } from '../env.js';
import { html } from '../lib/html.js';
import { marketStatus } from '../core/sessions.js';
import { type PageDef, PAGES, errorPage, loginPage, shell } from './layout.js';
import { empty } from './components.js';
import { overviewPage } from './pages/overview.js';
import { marketPage, pairPage, technicalPage } from './pages/market.js';
import { calendarPage, newsPage } from './pages/intel.js';
import { backtestsPage, researchPage, strategiesPage } from './pages/research.js';
import { signalsPage } from './pages/signals.js';
import { portfolioPage } from './pages/portfolio.js';
import {
  alertsPage,
  providersPage,
  reportsPage,
  settingsPage,
  systemPage,
} from './pages/admin.js';

export const webRoutes = new Hono<AppBindings>();

const page = (slug: string): PageDef => {
  const p = PAGES.find((x) => x.slug === slug);
  if (!p) throw new Error(`unknown page ${slug}`);
  return p;
};

/** A GET page is read-only, so no CSRF header is demanded; the session cookie still is. */
async function session(c: Context<AppBindings>): Promise<SessionUser | null> {
  try {
    return await currentUser(c);
  } catch {
    return null;
  }
}

webRoutes.get('/login', async (c) => {
  const u = await session(c);
  if (u) return c.redirect('/overview', 302);
  const s = settings(c.env);
  return c.html(
    loginPage(null, '', {
      // Turnstile needs both halves: the widget without a server secret would check nothing.
      turnstileSiteKey: s.turnstileSecret ? s.turnstileSiteKey : null,
      googleClientId: s.googleClientId,
    }),
  );
});

/** `/` goes to the dashboard, or to sign-in when there is no session. */
webRoutes.get('/', async (c) => c.redirect((await session(c)) ? '/overview' : '/login', 302));

type Render = (
  ctx: ReturnType<typeof agentCtx>,
  user: SessionUser,
  params: Record<string, string>,
) => Promise<ReturnType<typeof html>>;

const RENDERERS: Record<string, Render> = {
  overview: (ctx) => overviewPage(ctx),
  market: (ctx) => marketPage(ctx),
  pair: (ctx, _u, p) => pairPage(ctx, p),
  news: (ctx, _u, p) => newsPage(ctx, p),
  calendar: (ctx, _u, p) => calendarPage(ctx, p),
  technical: (ctx, _u, p) => technicalPage(ctx, p),
  strategies: (ctx, u) => strategiesPage(ctx, u),
  research: (ctx, u) => researchPage(ctx, u),
  signals: (ctx, u, p) => signalsPage(ctx, u, p),
  backtests: (ctx, u, p) => backtestsPage(ctx, u, p),
  portfolio: (ctx, u) => portfolioPage(ctx, u),
  alerts: (ctx, u) => alertsPage(ctx, u),
  reports: (ctx, u, p) => reportsPage(ctx, u, p),
  providers: (ctx, u) => providersPage(ctx, u),
  system: (ctx, u) => systemPage(ctx, u),
  settings: (ctx, u) => settingsPage(ctx, u),
};

/** The subtitle shown next to each page's heading. */
const SUBTITLES: Record<string, string> = {
  overview: 'What the system is seeing right now',
  market: 'Stored quotes, sessions and data coverage',
  pair: 'One pair in full detail',
  news: 'Conventional readings with stated uncertainty',
  calendar: 'Scheduled releases and published results',
  technical: 'Indicator readings on stored candles',
  strategies: 'Rules, parameters and out-of-sample statistics',
  research: 'Transparent ranking of every pair',
  signals: 'Hypothetical research labels, never orders',
  backtests: 'Next-bar fills, costs included, out-of-sample only',
  portfolio: 'Simulated funds only',
  alerts: 'Eleven categories with cooldowns and recipients',
  reports: 'Daily and weekly research summaries',
  providers: 'Health, credentials and news sources',
  system: 'Heartbeats, jobs and audit trail',
  settings: 'Everything the research pipeline reads',
};

async function render(
  c: Context<AppBindings>,
  slug: string,
  params: Record<string, string> = {},
): Promise<Response> {
  const u = await session(c);
  if (!u) return c.redirect(`/login?next=${encodeURIComponent(new URL(c.req.url).pathname)}`, 302);
  const def = page(slug);
  if ((ROLE_RANK[u.role] ?? 0) < ROLE_RANK[def.role]) {
    return c.html(errorPage(403, `The ${def.title} page needs the ${def.role} role.`), 403);
  }
  const ctx = agentCtx(c.env);
  const query = c.req.query();
  const all = { ...query, ...params };
  let body: ReturnType<typeof html>;
  try {
    body = await RENDERERS[slug](ctx, u, all);
  } catch (e) {
    if (e instanceof ValueError) {
      body = empty(e.message);
    } else if (e instanceof HTTPException) {
      body = empty(e.message);
    } else {
      throw e;
    }
  }
  const tz = await repo.getSetting<string>(ctx.db, 'display_timezone', 'UTC');
  return c.html(
    shell({
      page: def,
      user: u,
      subtitle: SUBTITLES[slug] ?? '',
      marketOpen: marketStatus(ctx.now).market_open,
      displayTimezone: tz ?? 'UTC',
      body,
    }),
  );
}

for (const def of PAGES) {
  webRoutes.get(`/${def.slug}`, (c) => render(c, def.slug));
}

// The pair and technical pages also accept their selection in the path, so a link can be shared.
webRoutes.get('/pair/:pair', (c) => render(c, 'pair', { pair: c.req.param('pair') }));
webRoutes.get('/pair/:pair/:tf', (c) =>
  render(c, 'pair', { pair: c.req.param('pair'), tf: c.req.param('tf') }),
);
webRoutes.get('/technical/:pair', (c) => render(c, 'technical', { pair: c.req.param('pair') }));
webRoutes.get('/technical/:pair/:tf', (c) =>
  render(c, 'technical', { pair: c.req.param('pair'), tf: c.req.param('tf') }),
);
