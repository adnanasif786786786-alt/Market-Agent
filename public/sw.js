/*
 * sw.js — the service worker: an offline page and a cache for the static shell.
 *
 * Deliberately conservative. MarketMind's pages carry live prices, signal labels and system health,
 * so a cached page could show a stale BUY label as though it were current: HTML is never cached and
 * never served from the cache. Only the versioned static shell (CSS, the script, fonts, icons and the
 * offline page) is cached, and an API request is always network-only.
 */

var VERSION = 'mm-v7';
var SHELL = [
  '/offline.html',
  '/bp.css',
  '/app.css',
  '/app.js',
  '/fonts/fonts.css',
  '/icons/icon.svg',
  '/icons/favicon.svg',
  '/manifest.webmanifest',
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches
      .open(VERSION)
      .then(function (cache) {
        // addAll fails as a unit; add one by one so a missing optional file cannot break install.
        return Promise.all(
          SHELL.map(function (url) {
            return cache.add(new Request(url, { cache: 'reload' })).catch(function () {});
          }),
        );
      })
      .then(function () {
        return self.skipWaiting();
      }),
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (keys) {
        return Promise.all(
          keys.map(function (k) {
            return k === VERSION ? null : caches.delete(k);
          }),
        );
      })
      .then(function () {
        return self.clients.claim();
      }),
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;

  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.indexOf('/api/') === 0) return; // always live

  var isHtml =
    request.mode === 'navigate' ||
    (request.headers.get('accept') || '').indexOf('text/html') !== -1;

  if (isHtml) {
    // Network only, with the offline page as the fallback: never a cached dashboard.
    event.respondWith(
      fetch(request).catch(function () {
        return caches.match('/offline.html').then(function (res) {
          return (
            res ||
            new Response('<h1>Offline</h1>', {
              status: 503,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            })
          );
        });
      }),
    );
    return;
  }

  // Static asset: cache first, then refresh the entry in the background.
  event.respondWith(
    caches.match(request).then(function (cached) {
      var network = fetch(request)
        .then(function (res) {
          if (res && res.ok && res.type === 'basic') {
            var copy = res.clone();
            caches.open(VERSION).then(function (cache) {
              cache.put(request, copy);
            });
          }
          return res;
        })
        .catch(function () {
          return cached || Response.error();
        });
      return cached || network;
    }),
  );
});
