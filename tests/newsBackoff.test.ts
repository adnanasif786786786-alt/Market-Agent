/**
 * Resting a feed that keeps refusing us.
 *
 * Three of the configured feeds sit behind CDN bot protection and answer 403 to any automated
 * client. Before this policy existed they were re-fetched on every news cycle, which wrote the same
 * warning every six minutes — 232 consecutive failures on one of them — and that volume buries the
 * failures somebody should actually read. These tests pin the two properties that matter: a feed is
 * never rested before it has really failed, and a feed that comes back is still picked up the
 * same day rather than being written off for good.
 */

import { describe, expect, it } from 'vitest';
import { SOURCE_FAILURES_BEFORE_BACKOFF, skipSource, sourceBackoffMs } from '../src/core/news.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

describe('news source failure backoff', () => {
  it('rests nothing until a source has failed several times in a row', () => {
    for (let fails = 0; fails < SOURCE_FAILURES_BEFORE_BACKOFF; fails += 1) {
      expect(sourceBackoffMs(fails)).toBe(0);
      expect(skipSource(fails, iso(0), NOW)).toBe(false);
    }
  });

  it('backs off further with each failure but never gives up on a feed for longer than six hours', () => {
    const waits = [3, 4, 5, 6, 7, 8, 9, 40, 232].map(sourceBackoffMs);
    // monotonic, so a feed failing harder is never retried sooner
    for (let i = 1; i < waits.length; i += 1) expect(waits[i]).toBeGreaterThanOrEqual(waits[i - 1]);
    expect(sourceBackoffMs(3)).toBe(15 * MINUTE);
    expect(Math.max(...waits)).toBe(6 * HOUR);
    // the feed that has failed 232 times is still tried four times a day
    expect(sourceBackoffMs(232)).toBe(6 * HOUR);
  });

  it('skips a failing source inside its window and tries it again once the window passes', () => {
    expect(skipSource(3, iso(5 * MINUTE), NOW)).toBe(true);
    expect(skipSource(3, iso(16 * MINUTE), NOW)).toBe(false);
    expect(skipSource(232, iso(5 * HOUR), NOW)).toBe(true);
    expect(skipSource(232, iso(7 * HOUR), NOW)).toBe(false);
  });

  it('always tries a source it has never fetched, whatever the counter says', () => {
    // a counter without a fetch time cannot date the backoff window, and a new feed deserves a try
    expect(skipSource(99, null, NOW)).toBe(false);
    expect(skipSource(99, undefined, NOW)).toBe(false);
    expect(skipSource(99, 'not a date', NOW)).toBe(false);
  });
});
