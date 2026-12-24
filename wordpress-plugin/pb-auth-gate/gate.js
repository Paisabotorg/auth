/* pb-auth-gate/gate.js — client-side gate controller
 *
 * Runs fully in the browser so it works even when LiteSpeed/CDN caches
 * the page (server-side PHP cookies never fire on cached responses).
 *
 * The session cookies (pb_session, pb_refresh) are HttpOnly, so this script
 * cannot read them. Until 15 Dec it tried to (document.cookie), always
 * concluded "signed out", and showed the wall to signed-in readers — who then
 * signed in again, picked a language again, and hit the wall again. Now it asks
 * the auth service, which can see the cookies (same site, credentials included).
 *
 * Decision tree:
 *   1. GET /me/check says authenticated?        → reader is signed in, no gate.
 *   2. Refresh token present and POST /refresh succeeds? → renewed, no gate.
 *   3. Auth service unreachable?                 → fail open (no gate).
 *      A guest is treated as signed out when the service says guests are limited (PB_READING_POLICY),
 *      and nobody is gated when it says reading is open.
 *   4. Metered: more than freeReads different articles today (IST)? / immediate mode → show gate.
 */
(function () {
  'use strict';

  var cfg = window.PB_GATE;
  if (!cfg) return;

  var FREE_READS  = cfg.freeReads == null ? 3 : Number(cfg.freeReads);   // articles a day; 0 = none
  var MODE        = cfg.gateMode    || 'metered';
  var AUTH_SVC    = cfg.authService || 'https://auth.paisabot.com';
  var COUNTER_KEY = 'pb_reads';
  var TIMEOUT_MS  = 5000;

  var root    = document.getElementById('pb-gate-root');
  var spinner = document.getElementById('pb-gate-spinner');
  if (!root) return;

  // The free articles opened today, India time (QA R4): {day: "2026-12-20", ids: ["123", ...]}.
  // The old counter was a bare number that never reset, so one article used up the free reads for good.
  function istDay() {
    return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  }
  function todaysReads() {
    try {
      var v = JSON.parse(localStorage.getItem(COUNTER_KEY) || 'null');
      if (v && v.day === istDay() && Array.isArray(v.ids)) return v.ids;
    } catch (e) {}
    return [];
  }
  // True if this article is one of today's free ones. Opening it again does not use another.
  function freeRead() {
    var ids = todaysReads(), id = String(cfg.postId || location.pathname);
    if (ids.indexOf(id) >= 0) return true;
    if (ids.length >= FREE_READS) return false;
    ids.push(id);
    try { localStorage.setItem(COUNTER_KEY, JSON.stringify({ day: istDay(), ids: ids })); } catch (e) {}
    return true;
  }

  function call(path, method) {
    var opts = { method: method || 'GET', credentials: 'include', cache: 'no-store' };
    var req = fetch(AUTH_SVC + path, opts);
    var timer = new Promise(function (_, reject) {
      setTimeout(function () { reject(new Error('timeout')); }, TIMEOUT_MS);
    });
    return Promise.race([req, timer]);
  }

  function revealGate() {
    if (spinner) spinner.style.display = 'none';
    // .pb-gated-visible carries the fixed-overlay layout (see gate.css).
    root.classList.add('pb-gated-visible');
    document.documentElement.style.overflow = 'hidden'; // lock scroll behind the gate
    trapFocus(root);
  }

  function signedIn() {
    if (spinner) spinner.style.display = 'none';
    root.classList.remove('pb-gated-visible');
    document.documentElement.style.overflow = '';
    try { localStorage.removeItem(COUNTER_KEY); } catch (e) {}
    document.documentElement.classList.add('pb-signed-in');
  }

  // Already a guest: "Continue as guest" would lead straight back to this wall.
  function limitedGuest() {
    var b = root.querySelector('.pb-btn-guest');
    if (b) b.style.display = 'none';
    decideGate();
  }

  function trapFocus(el) {
    var focusable = el.querySelectorAll('a[href], button, input, [tabindex]:not([tabindex="-1"])');
    if (!focusable.length) return;
    var first = focusable[0];
    var last  = focusable[focusable.length - 1];
    first.focus();
    el.addEventListener('keydown', function (e) {
      if (e.key !== 'Tab') return;
      if (e.shiftKey) {
        if (document.activeElement === first) { e.preventDefault(); last.focus(); }
      } else {
        if (document.activeElement === last)  { e.preventDefault(); first.focus(); }
      }
    });
  }

  function decideGate() {
    if (MODE === 'immediate') { revealGate(); return; }
    if (!freeRead()) revealGate();
    // else: free read, gate stays hidden
  }

  // The gate stays hidden while we ask, so signed-in readers never see it flash.
  call('/me/check')
    .then(function (r) { return r.ok ? r.json() : { authenticated: false }; })
    .then(function (s) {
      if (s && s.open) { if (spinner) spinner.style.display = 'none'; return; }
      if (s && s.authenticated) return s.limited ? limitedGuest() : signedIn();
      if (!s || !s.refreshable) return decideGate();
      return call('/refresh', 'POST').then(function (r) {
        if (!r.ok) return decideGate();
        return r.json().then(function (j) { if (j && j.limited) limitedGuest(); else signedIn(); });
      });
    })
    .catch(function () {
      // Auth service down or blocked: let the reader read rather than wall them
      // behind a sign-in that cannot work right now.
      if (spinner) spinner.style.display = 'none';
    });
}());
