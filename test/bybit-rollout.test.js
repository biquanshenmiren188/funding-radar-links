const test = require('node:test');
const assert = require('node:assert/strict');
const { historicalBybitTerms } = require('../scripts/bybit-rollout.cjs');
const { bybitBaseInterest, fee, reconstruct } = require('../projection.js');

test('Bybit terms follow each batch and exclude uncertain transition settlements', () => {
  const hour = 3600000;
  for (const [coin, day] of [['LTC', '2026-11-24'], ['EVAA', '2026-11-26'], ['EUL', '2026-12-01']]) {
    const midnight = Date.parse(day + 'T00:00:00Z');
    assert.deepEqual(historicalBybitTerms(coin, midnight - 2 * hour, midnight - hour), { interest: .0000125, divisor: 1 });
    assert.equal(historicalBybitTerms(coin, midnight + 9 * hour, midnight + 10 * hour), null);
    assert.deepEqual(historicalBybitTerms(coin, midnight + 10 * hour, midnight + 11 * hour), { interest: .0001, divisor: 8 });
  }
  for (const coin of ['USDC', 'ETHBTC']) assert.equal(bybitBaseInterest(coin), 0);
  const params = { interest: bybitBaseInterest('EVAA'), divisor: 2, floor: -.002, cap: .003 };
  assert.equal(fee(.1, params), .003);
  assert.equal(fee(-.1, params), -.002);
});

test('post-rollout EUL one-hour minute closes reproduce the official settlement', () => {
  const { end, actual, closes } = require('./fixtures/bybit-after-rollout.json');
  const start = end - 3600000;
  const rows = closes.map((p, i) => ({ t: start + (i + 1) * 60000, p, close: p }));
  const result = reconstruct({ ...historicalBybitTerms('EUL', start, end), hours: 1,
    start, end, sampleOffset: 1, samples: 1, floor: -1, cap: 1 }, rows);
  assert.ok(Math.abs(result - actual) < 1e-8);
});
