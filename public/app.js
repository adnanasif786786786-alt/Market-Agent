/*
 * app.js — the whole browser script. Plain ES5, no framework, no build step.
 *
 * The CSP allows no inline script, no inline style and no on* attribute, so every behaviour here is
 * bound by delegation and driven by data- attributes the server wrote:
 *
 *   form.act[data-action][data-method]  send JSON (or a file) to the API with the CSRF header
 *   form.act[data-navigate]             fill a path template or a query string from the fields and go
 *   [data-type]                         how to coerce a field: number | boolean | json | list
 *   data-reload | data-then             reload, or go somewhere, once the call succeeds
 *   data-confirm                        ask first
 *   time[data-ts]                       re-render in the chosen display timezone
 */

(function () {
  'use strict';

  var TZ_KEY = 'marketmind.tz';
  var toast = null;
  var toastTimer = null;

  function byId(id) {
    return document.getElementById(id);
  }

  function csrf() {
    var m = document.querySelector('meta[name="csrf-token"]');
    return m ? m.getAttribute('content') : '';
  }

  function show(message, kind) {
    if (!toast) toast = byId('toast');
    if (!toast) {
      return;
    }
    toast.textContent = message;
    toast.className = 'toast ' + (kind || '');
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      toast.className = 'toast hidden';
    }, kind === 'err' ? 9000 : 4500);
  }

  // ---------------------------------------------------------------- timezone

  function storedTz() {
    try {
      return window.localStorage.getItem(TZ_KEY) || '';
    } catch (e) {
      return '';
    }
  }

  function storeTz(tz) {
    try {
      window.localStorage.setItem(TZ_KEY, tz);
    } catch (e) {
      /* private mode: fall back to the server's timezone for this page only */
    }
  }

  function pad(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function relative(then, now) {
    var sec = Math.max(0, Math.round((now - then) / 1000));
    if (sec < 90) return sec + 's ago';
    if (sec < 5400) return Math.round(sec / 60) + 'm ago';
    if (sec < 172800) return Math.round(sec / 3600) + 'h ago';
    return Math.round(sec / 86400) + 'd ago';
  }

  function formatIn(date, tz, withDate) {
    var parts;
    try {
      parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(date);
    } catch (e) {
      return null; // an unknown zone: leave the server's UTC text in place
    }
    var v = {};
    for (var i = 0; i < parts.length; i++) v[parts[i].type] = parts[i].value;
    var time = v.hour + ':' + v.minute;
    return withDate ? v.year + '-' + v.month + '-' + v.day + ' ' + time : time;
  }

  function renderTimes(tz) {
    var nodes = document.querySelectorAll('time[data-ts]');
    var now = Date.now();
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var iso = node.getAttribute('datetime');
      if (!iso) continue;
      var t = Date.parse(iso);
      if (isNaN(t)) continue;
      var mode = node.getAttribute('data-ts');
      if (mode === 'ago') {
        node.textContent = relative(t, now);
        node.title = iso;
        continue;
      }
      var text = formatIn(new Date(t), tz, mode !== 'time');
      if (text) {
        node.textContent = text;
        node.title = iso + ' (UTC)';
      }
    }
    var label = byId('tzLabel');
    if (label) label.textContent = tz;
  }

  function initTimezone() {
    var select = byId('tzSelect');
    var serverTz = select ? select.value : 'UTC';
    var tz = storedTz() || serverTz;
    if (select && tz !== select.value) {
      var found = false;
      for (var i = 0; i < select.options.length; i++) {
        if (select.options[i].value === tz) found = true;
      }
      if (found) select.value = tz;
      else tz = serverTz;
    }
    renderTimes(tz);
    if (select) {
      select.addEventListener('change', function () {
        storeTz(select.value);
        renderTimes(select.value);
      });
    }
    // Keep "x minutes ago" honest without reloading the page.
    window.setInterval(function () {
      renderTimes(byId('tzSelect') ? byId('tzSelect').value : tz);
    }, 60000);
  }

  // ---------------------------------------------------------------- form payloads

  function coerce(value, type, name) {
    if (type === 'number') {
      if (value === '') return null;
      var n = Number(value);
      if (isNaN(n)) throw new Error(name + ' must be a number');
      return n;
    }
    if (type === 'boolean') return value === 'true' || value === '1' || value === 'yes';
    if (type === 'json') {
      if (value === '') return {};
      try {
        return JSON.parse(value);
      } catch (e) {
        throw new Error(name + ' is not valid JSON');
      }
    }
    if (type === 'list') {
      var out = [];
      var raw = value.split(',');
      for (var i = 0; i < raw.length; i++) {
        var item = raw[i].replace(/^\s+|\s+$/g, '');
        if (item) out.push(item);
      }
      return out;
    }
    return value;
  }

  /** Every named, non-empty field of a form, coerced by its data-type. */
  function collect(form) {
    var fields = form.querySelectorAll('input[name], select[name], textarea[name]');
    var body = {};
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (!f.name || f.disabled || f.type === 'file') continue;
      if ((f.type === 'checkbox' || f.type === 'radio') && !f.checked) continue;
      var type = f.getAttribute('data-type') || 'string';
      if (f.value === '' && type !== 'boolean' && f.getAttribute('data-keep-empty') === null) continue;
      body[f.name] = coerce(f.value, type, f.name);
    }
    return body;
  }

  /** `/admin/settings/:key` style endpoints take the value, not an object. */
  function singleValue(body) {
    var keys = Object.keys(body);
    return keys.length === 1 && keys[0] === 'value' ? { value: body.value } : body;
  }

  function queryString(body) {
    var parts = [];
    var keys = Object.keys(body);
    for (var i = 0; i < keys.length; i++) {
      var v = body[keys[i]];
      if (v === null || v === undefined || v === '') continue;
      parts.push(encodeURIComponent(keys[i]) + '=' + encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : v));
    }
    return parts.join('&');
  }

  // ---------------------------------------------------------------- navigation forms

  function navigate(form) {
    var template = form.getAttribute('data-navigate');
    var body = collect(form);
    if (form.getAttribute('data-query') !== null) {
      var qs = queryString(body);
      window.location.href = template + (qs ? '?' + qs : '');
      return;
    }
    var path = template.replace(/:([a-zA-Z_]+)/g, function (_m, key) {
      var v = body[key];
      return encodeURIComponent(String(v === undefined || v === null ? '' : v).replace('/', '-'));
    });
    window.location.href = path.replace(/\/+$/, '');
  }

  // ---------------------------------------------------------------- API forms

  function busy(form, on) {
    var buttons = form.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      if (on) buttons[i].setAttribute('aria-busy', 'true');
      else buttons[i].removeAttribute('aria-busy');
    }
  }

  function after(form, result) {
    var then = form.getAttribute('data-then');
    if (then) {
      window.location.href = then;
      return;
    }
    if (form.getAttribute('data-reload') !== null) {
      window.location.reload();
      return;
    }
    var note = 'Done.';
    if (result && typeof result === 'object') {
      if (result.queued) note = 'Queued.';
      else if (typeof result.sent === 'number') note = 'Sent ' + result.sent + ', failed ' + result.failed + '.';
      else if (result.ok === false && result.problems) note = result.problems.length + ' problem(s) found.';
      else if (result.ok === true && result.problems) note = 'No look-ahead problem found.';
      else if (result.id) note = 'Created #' + result.id + '.';
    }
    show(note, 'ok');
  }

  function send(form) {
    var action = form.getAttribute('data-action');
    var method = (form.getAttribute('data-method') || 'POST').toUpperCase();
    var confirmText = form.getAttribute('data-confirm');
    if (confirmText && !window.confirm(confirmText)) return;

    var url = action;
    var init = { method: method, headers: { 'X-CSRF-Token': csrf() }, credentials: 'same-origin' };

    if (form.getAttribute('data-upload') !== null) {
      init.body = new FormData(form);
    } else {
      var body;
      try {
        body = singleValue(collect(form));
      } catch (e) {
        show(e.message, 'err');
        return;
      }
      if (form.getAttribute('data-query') !== null) {
        var qs = queryString(body);
        if (qs) url += (url.indexOf('?') === -1 ? '?' : '&') + qs;
      } else if (method !== 'GET' && method !== 'DELETE') {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
    }

    busy(form, true);
    window
      .fetch(url, init)
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            return { ok: res.ok, status: res.status, data: data };
          });
      })
      .then(function (r) {
        busy(form, false);
        if (!r.ok) {
          if (r.status === 401) {
            window.location.href = '/login';
            return;
          }
          show((r.data && (r.data.detail || r.data.message)) || 'Request failed (' + r.status + ')', 'err');
          return;
        }
        after(form, r.data);
      })
      .catch(function (e) {
        busy(form, false);
        show(e && e.message ? e.message : 'Network error', 'err');
      });
  }

  // ---------------------------------------------------------------- sign-in

  /* Turnstile writes its token into a hidden input named cf-turnstile-response, and also calls
     mmTurnstile (data-callback) once solved. Either way the token is read from the form. */
  /*
   * Where to land after a successful sign-in, from ?next= on the sign-in URL.
   *
   * The path must start with a single slash. A leading '//' is a protocol-relative URL, so
   * '//example.com' passes a "starts with /" test and then sends the freshly signed-in browser
   * straight off this origin — the usual shape of an open redirect. A backslash is rejected too,
   * because some browsers normalise '/\\example.com' the same way.
   */
  function afterSignIn() {
    var next = new URLSearchParams(window.location.search).get('next');
    if (!next || next.charAt(0) !== '/') return '/overview';
    if (next.charAt(1) === '/' || next.charAt(1) === '\\') return '/overview';
    return next;
  }

  function turnstileToken(form) {
    var field = form.querySelector('[name="cf-turnstile-response"]');
    return field && field.value ? field.value : '';
  }

  window.mmTurnstile = function () {
    var err = byId('loginErr');
    if (err && err.textContent.indexOf('human check') !== -1) err.textContent = '';
  };

  /* The Google Identity Services button calls this with its credential. There is no self-service
     sign-up: the server only accepts an address that already belongs to an enabled user. */
  window.mmGoogle = function (response) {
    var err = byId('loginErr');
    var token = response && response.credential;
    if (!token) {
      if (err) err.textContent = 'Google did not return a sign-in token.';
      return;
    }
    window
      .fetch('/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ credential: token }),
      })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            return { ok: res.ok, status: res.status, data: data };
          });
      })
      .then(function (r) {
        if (r.ok) {
          window.location.href = afterSignIn();
          return;
        }
        if (err) err.textContent = (r.data && r.data.detail) || 'Google sign-in was refused.';
      })
      .catch(function () {
        if (err) err.textContent = 'Network error.';
      });
  };

  function initLogin() {
    var form = byId('loginForm');
    if (!form) return;
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var err = byId('loginErr');
      var body = { email: form.email.value, password: form.password.value };
      var human = turnstileToken(form);
      if (human) body.turnstile = human;
      busy(form, true);
      window
        .fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body),
        })
        .then(function (res) {
          return res
            .json()
            .catch(function () {
              return {};
            })
            .then(function (data) {
              return { ok: res.ok, status: res.status, data: data };
            });
        })
        .then(function (r) {
          busy(form, false);
          if (r.ok) {
            window.location.href = afterSignIn();
            return;
          }
          if (err) {
            err.textContent =
              r.status === 429
                ? 'Too many attempts. Wait a minute and try again.'
                : (r.data && r.data.detail) || 'Sign-in failed.';
          }
        })
        .catch(function () {
          busy(form, false);
          if (err) err.textContent = 'Network error.';
        });
    });
  }

  // ---------------------------------------------------------------- shell

  function initShell() {
    var btn = byId('menuBtn');
    if (btn) {
      btn.addEventListener('click', function () {
        document.body.classList.toggle('nav-open');
      });
    }
    document.addEventListener('click', function (ev) {
      if (!document.body.classList.contains('nav-open')) return;
      var nav = byId('nav');
      if (!nav || nav.contains(ev.target) || ev.target === btn || (btn && btn.contains(ev.target))) return;
      document.body.classList.remove('nav-open');
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') document.body.classList.remove('nav-open');
    });
  }

  function initForms() {
    document.addEventListener('submit', function (ev) {
      var form = ev.target;
      if (!form || !form.className || form.className.indexOf('act') === -1) return;
      ev.preventDefault();
      if (form.getAttribute('data-navigate') !== null) navigate(form);
      else if (form.getAttribute('data-action')) send(form);
    });
  }

  function initServiceWorker() {
    if (!('serviceWorker' in window.navigator) || window.location.protocol === 'http:') return;
    window.navigator.serviceWorker.register('/sw.js').catch(function () {
      /* offline support is a nicety: a failed registration changes nothing else */
    });
  }

  /*
   * Auto-refresh for the dashboard.
   *
   * The overview is a live view: a price and a classification from five minutes ago are not what
   * someone opening the page is asking for, and nobody should have to press reload to find out
   * whether gold has moved. Only the overview refreshes — every other page either holds a form or
   * is read at the reader's own pace.
   *
   * It stays out of the way: nothing happens while the tab is in the background, or while a control
   * has focus (which is what mid-entry looks like), and the scroll position is carried across so
   * the page does not jump out from under whoever is reading it.
   */
  var REFRESH_MS = 60000;
  var SCROLL_KEY = 'mm.overview.scroll';

  function initAutoRefresh() {
    if (!document.body || document.body.getAttribute('data-page') !== 'overview') return;

    try {
      var saved = window.sessionStorage.getItem(SCROLL_KEY);
      if (saved !== null) {
        window.sessionStorage.removeItem(SCROLL_KEY);
        window.scrollTo(0, Number(saved) || 0);
      }
    } catch (e) {
      /* a blocked sessionStorage costs us the scroll position and nothing else */
    }

    window.setInterval(function () {
      if (document.hidden) return;
      var el = document.activeElement;
      if (el && /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(el.tagName)) return;
      try {
        window.sessionStorage.setItem(SCROLL_KEY, String(window.scrollY || window.pageYOffset || 0));
      } catch (e) {
        /* see above */
      }
      window.location.reload();
    }, REFRESH_MS);
  }

  function start() {
    initShell();
    initForms();
    initLogin();
    initTimezone();
    initServiceWorker();
    initAutoRefresh();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
