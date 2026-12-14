import assert from 'node:assert/strict';

// Run the generated bookmarklet itself, with browser APIs and made-up order pages.
{
  const { runInNewContext } = await import('node:vm');
  const { bookmarkletHref, SENDERS } = await import('./public/lib/bookmarklet.js');
  const { detectAndNormalize } = await import('./public/lib/normalize.js');
  const origin = 'http://127.0.0.1:4321';
  const order = (id) => ({ id, submission_date: '2025-01-02T10:00:00Z', price: 8.25, restaurant: { id: 9, name: 'Sample cafe' }, products: [] });
  const page = (orders, hasNext) => ({ ok: true, json: async () => ({ status: 'success', data: { orders, hasNext } }) });
  async function run(pages) {
    const calls = [], messages = [], errors = [], delays = [];
    const listeners = new Map();
    const popup = { postMessage: (data, target) => messages.push({ data: structuredClone(data), target }), close() { this.closed = true; } };
    runInNewContext(decodeURIComponent(bookmarkletHref(origin).slice('javascript:'.length)), {
      URL, URLSearchParams, location: { hostname: 'www.e-food.gr', origin: 'https://www.e-food.gr' },
      window: { open: () => popup },
      document: { get cookie() { throw new Error('The e-food bookmarklet must not read cookies'); } },
      fetch: async (url, opts) => { calls.push({ url: new URL(url, 'https://www.e-food.gr'), opts }); return pages[calls.length - 1] ?? pages.at(-1); },
      setTimeout: (fn, ms) => { delays.push(ms); queueMicrotask(fn); },
      addEventListener: (type, fn) => listeners.set(type, fn),
      removeEventListener: (type) => listeners.delete(type),
      alert: (message) => errors.push(message),
    });
    await new Promise(setImmediate);
    const receive = (source, sender) => listeners.get('message')?.({ source, origin: sender, data: 'tameio-ready' });
    const before = messages.filter((m) => m.data.tameio).length;
    receive(popup, 'https://example.com');
    receive({}, origin);
    assert.equal(messages.filter((m) => m.data.tameio).length, before, 'Only the Tameio popup may receive orders');
    receive(popup, origin);
    return { calls, messages, errors, delays, popup };
  }
  const result = await run([page([order(1), order(2)], true), page([order(3)], false)]);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.calls.map((c) => c.url.pathname), ['/api/user/orders/history', '/api/user/orders/history']);
  assert.deepEqual(result.calls.map((c) => c.url.searchParams.get('offset')), ['0', '2']);
  assert.ok(result.calls.every((c) => c.url.searchParams.get('limit') === '5' && c.url.searchParams.get('mode') === 'extended' && c.opts.credentials === 'same-origin'));
  assert.deepEqual(result.delays, [500]);
  const payloads = result.messages.filter((m) => m.data.tameio);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].target, origin);
  assert.deepEqual(detectAndNormalize(payloads[0].data.tameio).orders.map((o) => o.id), ['efood:1', 'efood:2', 'efood:3']);
  assert.ok(SENDERS.includes('https://www.e-food.gr'));
  assert.ok(!SENDERS.includes('https://untrusted.e-food.gr'));

  for (const pages of [
    [{ ok: false, status: 401, json: async () => ({}) }],
    [{ ok: false, status: 429, json: async () => ({}) }],
    [{ ok: true, json: async () => { throw new Error('Not JSON'); } }],
    [{ ok: true, json: async () => ({ status: 'success', data: {} }) }],
    [page([order(1)], true), { ok: false, status: 500, json: async () => { throw new Error('Not JSON'); } }],
    [page([order(1)], true)], // A server ignoring offset must not loop forever.
    [page([], true)],
  ]) {
    const failed = await run(pages);
    assert.equal(failed.errors.length, 1);
    assert.equal(failed.popup.closed, true);
    assert.equal(failed.messages.filter((m) => m.data.tameio).length, 0, 'Failed imports must not send partial history');
  }
  // What e-food really sends when you are signed out (checked against www.e-food.gr).
  const signedOut = await run([{ ok: false, status: 500, json: async () => ({ status: 'error', error_code: 'authentication_error' }) }]);
  assert.match(signedOut.errors[0], /Συνδέσου πρώτα/);
  const empty = await run([page([], false)]);
  assert.equal(empty.errors.length, 0);
  assert.equal(empty.messages.find((m) => m.data.tameio).data.tameio.data.orders.length, 0);
  const overlap = await run([page([order(1), order(2)], true), page([order(2), order(3)], false)]);
  assert.equal(overlap.messages.find((m) => m.data.tameio).data.tameio.data.orders.length, 3);
  const capped = await run(Array.from({ length: 2000 }, (_, i) => page([order(i)], true)));
  assert.equal(capped.calls.length, 2000);
  assert.equal(capped.errors.length, 1);
  assert.equal(capped.messages.filter((m) => m.data.tameio).length, 0);
}
console.log('e-food bookmarklet ok');

// Exercise the real receiver with controllable timers: progress extends its idle timeout.
{
  const { runInNewContext } = await import('node:vm');
  const { readFileSync } = await import('node:fs');
  const { SENDERS } = await import('./public/lib/bookmarklet.js');
  const src = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
  const receiver = src.slice(src.indexOf('let receiving = false;'), src.indexOf("if (location.hash === '#receive')"));
  const timeouts = new Map(), intervals = new Map(), listeners = new Map(), imports = [], notices = [];
  const opener = {};
  let nextTimer = 0;
  const context = {
    SENDERS, window: { opener }, state: { errors: {} },
    setTimeout: (fn) => { const id = ++nextTimer; timeouts.set(id, fn); return id; },
    clearTimeout: (id) => timeouts.delete(id),
    setInterval: (fn) => { const id = ++nextTimer; intervals.set(id, fn); return id; },
    clearInterval: (id) => intervals.delete(id),
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    document: {
      createElement: () => ({ remove() { this.removed = true; } }),
      body: { append: (notice) => notices.push(notice) }, dispatchEvent() {},
    },
    CustomEvent: class {}, history: { replaceState() {} },
    api: async (url, opts) => { imports.push({ url, opts }); return {}; },
    apply() {}, render() {}, toast() {},
  };
  runInNewContext(receiver + '\nstartReceive();', context);
  const receive = listeners.get('message');
  const firstTimeout = [...timeouts.keys()][0];
  for (const event of [
    { origin: 'https://example.com', source: opener, data: { tameioProgress: 5 } },
    { origin: 'https://www.e-food.gr', source: {}, data: { tameioProgress: 5 } },
    { origin: 'https://www.e-food.gr', source: opener, data: { tameioProgress: '5' } },
  ]) await receive(event);
  assert.equal(timeouts.has(firstTimeout), true);
  assert.equal(notices.length, 0);
  for (const count of [5, 10]) {
    await receive({ origin: 'https://www.e-food.gr', source: opener, data: { tameioProgress: count } });
    assert.equal(timeouts.size, 1);
    assert.equal(notices.length, 1, 'Update one progress notice rather than stacking toasts');
  }
  assert.equal(timeouts.has(firstTimeout), false);
  assert.match(notices[0].textContent, /10/);
  await receive({ origin: 'https://example.com', source: opener, data: { tameio: { data: { orders: [] } } } });
  assert.equal(imports.length, 0);
  await receive({ origin: 'https://www.e-food.gr', source: opener, data: { tameio: { data: { orders: [] } } } });
  assert.equal(imports.length, 1);
  assert.equal(imports[0].url, '/api/import?source=bookmarklet');
  assert.equal(timeouts.size, 0);
  assert.equal(intervals.size, 0);
  assert.equal(notices[0].removed, true);
  assert.equal(listeners.has('message'), false);

  // An abandoned import still expires and clears its progress notice.
  runInNewContext(receiver + '\nstartReceive();', { ...context });
  await listeners.get('message')({ origin: 'https://www.e-food.gr', source: opener, data: { tameioProgress: 5 } });
  [...timeouts.values()][0]();
  assert.equal(intervals.size, 0);
  assert.equal(listeners.has('message'), false);
  assert.equal(notices.at(-1).removed, true);
}
console.log('bookmarklet receiver ok');
