// node --test tests/gate-metering.test.cjs  — QA R4: N articles a day, reset at midnight IST
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), vm = require('vm');
const src = fs.readFileSync(__dirname + '/../wordpress-plugin/pb-auth-gate/gate.js', 'utf8');

function browser() {
  const store = {};
  return async function open(postId, when, { auth = false, down = false, freeReads = 3, guest = '', open: noWall = false } = {}) {
    let gated = false;
    const el = { style: {}, classList: { add: c => { if (c === 'pb-gated-visible') gated = true; }, remove() {} },
                 querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
    class D extends Date { constructor(...a) { super(...(a.length ? a : [Date.parse(when)])); } static now() { return Date.parse(when); } }
    vm.runInNewContext(src, {
      window: { PB_GATE: { gateMode: 'metered', freeReads, postId } }, Date: D, JSON, Promise, String, Number, Array, Error,
      setTimeout: () => 0, location: { pathname: '/x/' },
      document: { getElementById: () => el, documentElement: { style: {}, classList: { add() {} } } },
      localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; }, removeItem: k => { delete store[k]; } },
      fetch: () => down ? Promise.reject(new Error('down')) : Promise.resolve({ ok: true, json: () => Promise.resolve({ authenticated: auth || !!guest, limited: guest === 'limited', open: noWall }) }),
    });
    await new Promise(r => setImmediate(r));
    return gated;
  };
}

test('three different articles a day, then the wall; re-reading is free', async () => {
  const open = browser(), t = '2026-12-20T10:00:00+05:30';
  assert.deepStrictEqual([await open(1, t), await open(2, t), await open(1, t), await open(3, t)], [false, false, false, false]);
  assert.strictEqual(await open(4, t), true);
  assert.strictEqual(await open(2, t), false);
});

test('resets at midnight in India, not UTC', async () => {
  const open = browser();
  for (const id of [1, 2, 3]) await open(id, '2026-12-20T23:50:00+05:30');
  assert.strictEqual(await open(4, '2026-12-20T23:59:00+05:30'), true);
  assert.strictEqual(await open(4, '2026-12-21T00:01:00+05:30'), false);      // still 20 Dec in UTC
});

test('old "1" counter, signed-in readers, auth outage and 0 free reads', async () => {
  const t = '2026-12-20T10:00:00+05:30', open = browser();
  assert.strictEqual(await open(9, t, { freeReads: 0 }), true);
  for (const id of [1, 2, 3, 4, 5]) assert.strictEqual(await open(id, t, { auth: true }), false);
  assert.strictEqual(await open(6, t, { down: true, freeReads: 0 }), false);
});

test('guests: no limit, the same limit, or no paywall at all, as the service says', async () => {
  const t = '2026-12-20T10:00:00+05:30', walls = async o => { const open = browser(), r = []; for (const id of [1, 2, 3, 4]) r.push(await open(id, t, o)); return r; };
  assert.deepStrictEqual(await walls({ guest: 'unlimited' }), [false, false, false, false]);
  assert.deepStrictEqual(await walls({ guest: 'limited' }), [false, false, false, true]);
  assert.deepStrictEqual(await walls({ open: true }), [false, false, false, false]);
});
