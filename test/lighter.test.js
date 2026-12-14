const test = require('node:test');
const assert = require('node:assert/strict');
const { contract, classify, hourlyPercent, projection } = require('../lighter.js');
const { createClient } = require('../projection.js');
const { compactRate, describeLighter } = require('../projection-inline.js');

const H = 3600000, start = 1797235200000, now = start + 32 * 60000;
const market = {
  symbol: 'EWY', market_id: 166, market_type: 'perp', status: 'active',
  is_frozen: false, market_config: { hidden: false, force_reduce_only: false, trading_hours: '' },
  open_interest: 17968.2946, open_interest_limit: '708114.9978',
  funding_clamp_small: '0.0500', funding_clamp_big: '4.0000',
  base_interest_rate: '0.0032', funding_premium_multiplier: 50
};
const eth = { ...market, symbol: 'ETH', market_id: 0, funding_premium_multiplier: 100, base_interest_rate: '0.0100' };
const row = {
  symbol: 'EWY', market_id: 166, funding_timestamp: start, premium: '-1.0233',
  current_funding_rate: '-0.1247', funding_rate: '-0.1164', base_interest_rate: '0.0032',
  funding_clamp_small: '0.0500', funding_clamp_big: '4.0000'
};
const ethRow = { ...row, symbol: 'ETH', market_id: 0, premium: '0.1000', base_interest_rate: '0.0100',
  current_funding_rate: '0.0062', funding_rate: '0.0012' };
function frame(at = now, overrides = {}) {
  return { timestamp: at, type: 'subscribed/market_stats', channel: 'market_stats:all',
    market_stats: { 166: { ...row, ...overrides }, 0: ethRow } };
}

test('exact active perpetual and ID required, including a re-listing, market zero and multiplier prefixes', () => {
  const inactive = { ...market, status: 'inactive', market_id: 250 };
  const spot = { ...market, market_type: 'spot', market_id: 2048 };
  assert.equal(contract([spot, inactive, market], 'ewy'), market);
  assert.equal(contract([eth], 'ETH').market_id, 0);
  assert.throws(() => contract([market, { ...market, market_id: 250 }], 'EWY'));
  assert.throws(() => contract([market, { ...market, symbol: 'BTC' }], 'EWY'));
  assert.throws(() => contract([spot], 'EWY'));
  assert.throws(() => contract([{ ...market, symbol: '1000PEPE' }], 'PEPE'));
  for (const bad of [null, '', ' EWY', 'EWYUSDT', 'EWY/USDC', 'xyz:EWY', '..', 'EWY?a=B']) {
    assert.throws(() => contract([market], bad));
  }
});

test('only comparable public base quantities count toward the cap, with explicit status flags', () => {
  assert.equal(classify(market).state, 'open');
  assert.match(classify(market).reason, /2.54%/);
  assert.equal(classify({ ...market, open_interest: 0 }).state, 'open');
  for (const delta of [
    { open_interest_limit: String(market.open_interest) }, { open_interest_limit: '100.0' },
    { status: 'inactive' }, { is_frozen: true }, { market_config: { force_reduce_only: true } }
  ]) assert.equal(classify({ ...market, ...delta }).state, 'restricted');
  for (const delta of [
    { open_interest_limit: '0' }, { open_interest_limit: '' }, { open_interest: -1 },
    { open_interest: true }, { open_interest_limit: null }, { open_interest: 'NaN' },
    { is_frozen: undefined }, { status: 'unknown' }, { market_config: {} },
    { market_config: { ...market.market_config, hidden: true } },
    { market_config: { ...market.market_config, trading_hours: 'custom' } }
  ]) assert.throws(() => classify({ ...market, ...delta }));
});

test('hourly formula covers real EWY settlements, interest bands, multiplier and per-market cap exceptions', () => {
  // Observed final cumulative premiums and signed receipts, 2026-12-14 UTC.
  for (const [premium, rate] of [[-0.8326, -0.1009], [-0.8237, -0.0998], [-0.9565, -0.1164]]) {
    assert.equal(hourlyPercent(premium, market), rate);
  }
  assert.equal(hourlyPercent(-1.0233, market), -0.1247);
  assert.equal(hourlyPercent(0, market), 0.0004);
  assert.equal(hourlyPercent(0.1, eth), 0.0062);
  assert.equal(hourlyPercent(-0.05, eth), 0);
  assert.equal(hourlyPercent(0, eth), 0.0012);
  assert.equal(hourlyPercent(-0.1, { ...eth, funding_premium_multiplier: 1 }), -0.0124);
  assert.equal(hourlyPercent(0, { ...market, base_interest_rate: '0.0000' }), 0);
  for (const [big, rate] of [[4, 0.5], [16, 2], [20, 2.5]]) {
    assert.equal(hourlyPercent(30, { ...eth, funding_clamp_big: big }), rate);
    assert.equal(hourlyPercent(-30, { ...eth, funding_clamp_big: big }), -rate);
  }
});

test('already adjusted hourly rate is converted once, distinct from the prior receipt and 8h scenario', () => {
  const r = projection(market, frame(), now);
  assert.equal(r.predicted, -0.1247 / 100);
  assert.equal(r.previousRate, -0.1164 / 100);
  assert.equal(r.end, start + H);
  assert.equal(r.cap, .005);
  assert.equal(r.hours, 1);
  assert.equal(r.kind, 'official');
  const tooltip = describeLighter({ ...r, symbol: 'EWY' });
  for (const term of [/下次整点官方预估 -0.1247%/, /空付多收/, /12.47/, /上次已结算 -0.1164%/, /若连续 8 次费率等于官方预估，合计 -0.9976%/]) {
    assert.match(tooltip, term);
  }
  assert.match(describeLighter({ ...r, predicted: .000001 }), /多付空收/);
  assert.match(describeLighter({ ...r, predicted: 0 }), /预估为零/);
  assert.equal(compactRate(-0.001205, 'lighter'), '-0.121');
  assert.equal(compactRate(-0.000001, 'lighter'), '-0.000');
  assert.equal(compactRate(0.000001, 'lighter'), '+0.000');
});

test('no stale, crossed-hour, ambiguous, incomplete or inconsistent snapshots are priced', () => {
  for (const t of [now - 15001, now + 5001, start - 1, start + H, null]) {
    assert.throws(() => projection(market, frame(t), now));
  }
  for (const overrides of [
    { symbol: 'EW' }, { market_id: 0 }, { funding_timestamp: start - H }, { funding_timestamp: start/1000 },
    { premium: null }, { current_funding_rate: ' ' }, { current_funding_rate: '-0.1164' },
    { current_funding_rate: '-0.0156' }, { funding_rate: '' }, { base_interest_rate: '.0032' },
    { funding_clamp_small: '0.1500' }, { funding_clamp_big: '16.00' }
  ]) assert.throws(() => projection(market, frame(now, overrides), now));
  for (const value of [0, null, '', true, '0x32', 101, '50%', Infinity]) {
    assert.throws(() => projection({ ...market, funding_premium_multiplier: value }, frame(), now));
  }
  assert.throws(() => projection({ ...market, is_frozen: true }, frame(), now));
  assert.throws(() => projection(market, frame(start - 1), start + 1));
});

function harness({ rows = [market, eth], status = 200, code = 200, timeout = 1000 } = {}) {
  let time = now;
  const loads = [], sockets = [];
  const query = createClient(async (url, init) => {
    loads.push({ url, init });
    return { ok: status === 200, status, json: async () => ({ code, order_book_details: rows }) };
  }, () => time, undefined, { queryTimeoutMs: timeout, socketFactory: url => {
    const socket = {
      url, sent: [], closed: false,
      send(data) { this.sent.push(JSON.parse(data)); },
      close() { this.closed = true; },
      receive(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
    };
    sockets.push(socket);
    queueMicrotask(() => socket.onopen?.());
    return socket;
  } });
  return { query, loads, sockets, tick: ms => { time += ms; }, flush: () => new Promise(resolve => setImmediate(resolve)) };
}

test('one anonymous catalogue and one initial snapshot serve limit + projection across markets', async () => {
  const { query, loads, sockets, flush } = harness();
  const results = Promise.all([query('lighter', 'ewy'), query('lighter', 'ETH'), query.lighterLimit('EWY'), query.lighterLimit('ETH')]);
  await flush();
  assert.equal(loads.length, 1);
  assert.equal(loads[0].url, 'https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails');
  assert.equal(loads[0].init.credentials, 'omit');
  assert.equal(loads[0].init.redirect, 'error');
  assert.equal(loads[0].init.body, undefined);
  assert.equal(sockets.length, 1);
  const [socket] = sockets;
  assert.equal(socket.url, 'wss://mainnet.zklighter.elliot.ai/stream');
  socket.receive({ type: 'ping' });
  assert.deepEqual(socket.sent, [{ type: 'subscribe', channel: 'market_stats/all' }, { type: 'pong' }]);
  socket.receive({ ...frame(), type: 'update/market_stats' });
  assert.equal(socket.closed, false);
  socket.receive(frame());
  const [p, q, a, b] = await results;
  assert.equal(p.exchange, 'lighter');
  assert.equal(p.symbol, 'EWY');
  assert.equal(q.predicted, .0062 / 100);
  assert.equal(a.state, 'open');
  assert.equal(b.market, 'lighter:0');
  assert.equal(socket.closed, true);
  assert.deepEqual(await query('lighter', 'EWY'), p);
  assert.equal((await query.lighterLimit('ETH')).checkedAt, now);
  assert.equal(loads.length, 1);
  assert.equal(sockets.length, 1);
});

test('stopping one market leaves its neighbor running, last cancellation closes the stream', async () => {
  const { query, sockets, flush, tick } = harness();
  const x = new AbortController();
  const a = query('lighter', 'EWY', { signal: x.signal });
  const b = query('lighter', 'ETH');
  await flush(); x.abort(); await assert.rejects(a); await flush();
  assert.equal(sockets[0].closed, false);
  sockets[0].receive(frame());
  assert.equal((await b).ok, true);
  assert.equal(sockets[0].closed, true);
  tick(10000);
  const y = new AbortController(), c = query('lighter', 'EWY', { signal: y.signal });
  await flush(); y.abort(); await assert.rejects(c); await flush();
  assert.equal(sockets[1].closed, true);
  const retry = query('lighter', 'EWY'); await flush();
  sockets[2].receive(frame(now + 10000));
  assert.equal((await retry).ok, true);
});

test('disconnection, short deadline, unknown symbol and HTTP failures never become a number or green limit', async () => {
  const h = harness();
  const a = h.query('lighter', 'EWY'); await h.flush(); h.sockets[0].onerror();
  assert.equal((await a).ok, false); assert.equal(h.sockets[0].closed, true);
  assert.equal((await h.query('lighter', 'ETH')).ok, false);
  assert.equal(h.sockets.length, 1);
  const t = harness({ timeout: 15 });
  const b = await t.query('lighter', 'EWY');
  assert.equal(b.ok, false); assert.equal(t.sockets[0].closed, true);
  for (const config of [{ status: 429 }, { code: 0 }, { rows: [] }, { rows: [eth] }]) {
    const bad = harness(config);
    assert.equal((await bad.query.lighterLimit('EWY')).state, 'unknown');
    assert.equal((await bad.query('lighter', 'EWY')).ok, false);
    assert.equal(bad.sockets.length, 0);
  }
});

test('refresh cannot carry a successful snapshot into the next hour, even within nine seconds', async () => {
  const h = harness();
  const end = start + H;
  h.tick(end - now - 1000);
  const a = h.query('lighter', 'EWY'); await h.flush();
  h.sockets[0].receive(frame(end - 1000));
  assert.equal((await a).end, end);
  h.tick(2000);
  const b = h.query('lighter', 'EWY'); await h.flush();
  assert.equal(h.sockets.length, 2);
  h.sockets[1].receive(frame(end + 1000, { funding_timestamp: end, funding_rate: '-0.1247',
    premium: '0.0000', current_funding_rate: '0.0004' }));
  assert.equal((await b).end, end + H);
  assert.equal((await b).predicted, 0.0004/100);
});

test('worker only accepts Lighter limits from the authorized dashboard frame, without any page or account read', async () => {
  const vm = require('node:vm'), fs = require('node:fs');
  const listeners = [], calls = [];
  const query = Object.assign(async () => {}, {
    lighterLimit: async symbol => { calls.push(symbol); return { state: 'open', market: 'lighter:166' }; }
  });
  const context = { URL, importScripts() {}, FundingRadarProjection: { createClient: () => query },
    FundingRadarLimits: { createClient: () => () => { throw Error('unexpected HL request'); } },
    chrome: {
      runtime: { id: 'unit', onMessage: { addListener: f => listeners.push(f) }, onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
      storage: { local: { get: async () => ({ siteOrigin: 'https://dashboard.example' }) } }
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../background.js'), 'utf8'), context);
  const send = (sender, symbol = 'EWY') => new Promise(resolve => {
    assert.ok(listeners.some(f => f({ type: 'lighter-limit-query', symbol }, sender, resolve)));
  });
  const sender = { id: 'unit', url: 'https://dashboard.example/cards', frameId: 0, tab: { id: 27 } };
  for (const overrides of [{ id: 'wrong' }, { url: 'https://other.example' }, { frameId: 1 }, { tab: {} }]) {
    assert.equal((await send({ ...sender, ...overrides })).state, 'unknown');
  }
  assert.equal((await send(sender, 'A'.repeat(61))).state, 'unknown');
  assert.equal((await send(sender)).state, 'open');
  assert.deepEqual(calls, ['EWY']);
});

test('replay every active perpetual at four independent hourly settlement boundaries', () => {
  const { periods, rows } = require('../audit/lighter-20261214.json');
  assert.equal(new Set(rows.map(row => row[0])).size, 218);
  assert.equal(rows.length, 218);
  assert.equal(periods.length, 4);
  for (const [market_id, symbol, funding_premium_multiplier, funding_clamp_small, funding_clamp_big, base_interest_rate, ...observations] of rows) {
    const config = { market_id, symbol, funding_premium_multiplier, funding_clamp_small, funding_clamp_big, base_interest_rate };
    assert.equal(observations.length, periods.length);
    observations.forEach(([observed, premium, actual], i) => {
      assert.ok(observed >= periods[i] - 60000 && observed < periods[i]);
      assert.equal(hourlyPercent(premium, config), actual, symbol + ' at ' + periods[i]);
    });
  }
});

test('HTTP rate limits pause all Lighter cards and both features, with no per-symbol retry storm', async () => {
  const h = harness({ status: 429 });
  assert.equal((await h.query('lighter','ETH')).ok, false);
  h.tick(10000);
  assert.equal((await h.query.lighterLimit('EWY')).state, 'unknown');
  h.tick(20000);
  assert.equal((await h.query('lighter','EWY')).ok, false);
  assert.equal(h.loads.length, 1);
  h.tick(30000);
  await h.query.lighterLimit('ETH');
  assert.equal(h.loads.length, 2);
});

test('a rollover echo is hidden across all contracts, even when it happens to equal the interest rate', () => {
  const at = start + 1500;
  const reset = frame(at, { premium: '0.0000', funding_rate: '0.0004', current_funding_rate: '0.0004' });
  Object.assign(reset.market_stats[0], { premium: '0.0000', funding_rate: '0.0009', current_funding_rate: '0.0009' });
  for (const m of [eth, market]) {
    const pending = projection(m, reset, at);
    assert.equal(pending.waitingForSample, true);
    assert.equal(pending.ok, false);
    assert.equal(pending.predicted, undefined);
  }
  assert.equal(projection(market, frame(at, { funding_timestamp: start - H }), at).waitingForSample, true);
  // A real zero is allowed once the other current-hour markets have sampled.
  reset.market_stats[0].premium = '-0.0480';
  assert.equal(projection(market, reset, at).predicted, .0004/100);
});

test('EWY first real observations after 17:00 preserve the official estimate and separate the flat-premium scenario', () => {
  for (const [offset, premium, current, held] of [
    [57729, '-1.1856', '-0.1334', -.1450],
    [63000, '-1.1856', '-0.1334', -.1450],
    [75379, '-1.1945', '-0.1380', -.1461],
    [142700, '-1.1799', '-0.1387', -.1443],
    [505240, '-1.1800', '-0.1421', -.1443],
    [598790, '-1.1804', '-0.1444', -.1444]
  ]) {
    const at = start + offset;
    const r = projection(market, frame(at, { premium, funding_rate: '-0.1218', current_funding_rate: current }), at);
    assert.equal(r.predicted, Number(current)/100);
    assert.equal(r.previousRate, -.1218/100);
    assert.equal(r.heldRate, held/100);
    assert.match(describeLighter({ ...r, symbol: 'EWY' }), /已采溢价均值保持/);
  }
});

test('rejecting out-of-window mixtures and handling a slightly fast server clock at rollover', () => {
  const at = start + 11 * 60000;
  assert.throws(() => projection(market, frame(at, {premium:'-1.1800', funding_rate:'-0.1218', current_funding_rate:'-0.1421'}), at));
  const next = frame(start + H + 1000, {funding_timestamp:start + H});
  assert.equal(projection(market, next, start + H - 500).waitingForSample, true);
});

test('the official funding second can have milliseconds, but never crosses hours or borrows a future receipt', () => {
  for (const ms of [0, 1, 2, 999]) {
    const next = projection(market, frame(now, { funding_timestamp: start + ms,
      premium: '-1.5146', current_funding_rate: '-0.1862', funding_rate: '-0.1913' }), now);
    assert.equal(next.predicted, -.1862 / 100);
    assert.equal(next.previousRate, -.1913 / 100);
    assert.equal(next.end, start + H);
    assert.equal(next.dataAsOf, now);
  }
  for (const funding_timestamp of [start - 1, start - H + 2, start + 1000, start / 1000,
    start + 0.5, String(start + 2), start + H + 2, null]) {
    assert.throws(() => projection(market, frame(now, { funding_timestamp }), now));
  }
  assert.throws(() => projection(market, frame(start + 1, { funding_timestamp: start + 2 }), start + 1));
});

test('millisecond offsets preserve rollover waiting and genuine zeros across market IDs', () => {
  const at = start + 8000;
  const data = frame(at, { premium: '0', funding_timestamp: start + 2, current_funding_rate: '0.0004', funding_rate: '0.0004' });
  data.market_stats[0] = { ...ethRow, funding_timestamp: start - H + 2 };
  assert.ok(projection(market, data, at).waitingForSample);
  data.market_stats[0].funding_timestamp = start + 2;
  assert.equal(projection(market, data, at).predicted, .0004 / 100);
  assert.ok(projection(market, frame(at, { funding_timestamp: start - H + 2 }), at).waitingForSample);
  assert.ok(projection(market, frame(start + H + 1000, { funding_timestamp: start + H + 2 }), start + H - 500).waitingForSample);
});
