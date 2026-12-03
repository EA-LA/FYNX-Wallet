import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pilotReadiness, approvalMarkdown, ethPriceCheck, ethFor, cleanPrice, PRICE_FRESH_MS, CEILINGS } from '../wallet-src/pilot-readiness.js';

const plan = JSON.parse(readFileSync(new URL('../wallet-src/launch-checklist.json', import.meta.url)));
const NOW = Date.parse('2026-12-03T12:00:00Z');
const find = (r, title) => r.checks.find(c => c.title === title);
const limits = perTx => ({ 'pilot/limits': { people: '20', states: 'Texas', perTx: String(perTx), perMonth: '1000' } });
const price = (usd, ago = 120000) => ({ usd, at: NOW - ago, source: 'CoinGecko' });
const on = eth => ({ enabled: true, ETH: eth, USDC: '100' });

test('ethFor rounds down to 4 decimals so the amount never exceeds the dollar limit', () => {
  assert.equal(ethFor(250, 3000), '0.0833');
  assert.equal(ethFor(250, 2500), '0.1');
  assert.equal(ethFor(100, 3333.33), '0.03');
  assert.ok(Number(ethFor(77, 3141.59)) * 3141.59 <= 77);
  assert.equal(ethFor(0, 3000), '');
  assert.equal(ethFor(100, 0), '');
});

test('cleanPrice accepts only a positive price with a time', () => {
  assert.deepEqual(cleanPrice({ usd: 3000, at: NOW, source: 'CoinGecko' }), { usd: 3000, at: NOW, source: 'CoinGecko' });
  for (const bad of [null, {}, { usd: -1, at: NOW }, { usd: 3000 }, { usd: 'x', at: NOW }, { usd: Infinity, at: NOW }]) assert.equal(cleanPrice(bad), null);
});

test('with real-money sending on, an ETH limit worth more than the pilot limit blocks and names the ETH that fits', () => {
  const r = pilotReadiness({ plan, answers: limits(250), mainnet: on('0.1'), price: price(3000), now: NOW });
  const c = find(r, 'ETH limit in dollars');
  assert.equal(c.state, 'block');
  assert.match(c.detail, /0\.1 ETH per transfer, about US\$300\.00 at US\$3,000\.00 per ETH \(CoinGecko, 2 min ago\)/);
  assert.match(c.detail, /Lower the ETH limit in Real-money sending to 0\.0833 ETH or less/);
  assert.equal(c.action.kind, 'mainnet');
  assert.ok(r.blockers >= 1);
});

test('within the limit is OK; within 10% of it is a warning with the rise that would take it over', () => {
  const ok = find(pilotReadiness({ plan, answers: limits(250), mainnet: on('0.05'), price: price(3000), now: NOW }), 'ETH limit in dollars');
  assert.equal(ok.state, 'ok');
  assert.match(ok.detail, /about US\$150\.00 .*within your pilot limit of US\$250/);
  const close = find(pilotReadiness({ plan, answers: limits(250), mainnet: on('0.08'), price: price(3000), now: NOW }), 'ETH limit in dollars');
  assert.equal(close.state, 'warn');
  assert.match(close.detail, /a rise of 4% in the ETH price would take it over/);
});

test('an old price is shown but never counted as OK', () => {
  const c = find(pilotReadiness({ plan, answers: limits(250), mainnet: on('0.05'), price: price(3000, PRICE_FRESH_MS + 60000), now: NOW }), 'ETH limit in dollars');
  assert.equal(c.state, 'warn');
  assert.match(c.detail, /That price is old: check again/);
});

test('without a price the check stays a warning (switch on) and offers to read today’s price', () => {
  const c = find(pilotReadiness({ plan, answers: limits(250), mainnet: on('0.05'), now: NOW }), 'ETH limit in dollars');
  assert.equal(c.state, 'warn');
  assert.match(c.detail, /The switch allows 0\.05 ETH per transfer/);
  assert.equal(c.action.kind, 'price');
});

test('before the switch is on, FYNX’s ETH ceiling is compared as a note that says which ETH limit to set', () => {
  const none = find(pilotReadiness({ plan, answers: limits(100), now: NOW }), 'ETH limit in dollars');
  assert.equal(none.state, 'info');
  assert.equal(none.action.kind, 'price');
  const r = pilotReadiness({ plan, answers: limits(100), price: price(3000), now: NOW });
  const c = find(r, 'ETH limit in dollars');
  assert.equal(c.state, 'info', 'nothing to fix while sending is off');
  assert.match(c.detail, new RegExp(`FYNX’s ceiling is ${CEILINGS.ETH} ETH per transfer, about US\\$300\\.00`));
  assert.match(c.detail, /set the ETH limit to 0\.0333 ETH or less/);
  // No pilot limit decided yet: no ETH comparison is added (the limits decision is the blocker).
  assert.equal(find(pilotReadiness({ plan, price: price(3000), now: NOW }), 'ETH limit in dollars'), undefined);
});

test('ethPriceCheck with no pilot limit only reports the dollar value', () => {
  const c = ethPriceCheck({ eth: '0.1', price: price(2000), now: NOW, switchOn: true });
  assert.equal(c.state, 'info');
  assert.match(c.detail, /about US\$200\.00/);
  assert.equal(ethPriceCheck({ eth: '0', price: price(2000), now: NOW }), null);
});

test('the approval records the ETH price used, and leaves the line out without a price', () => {
  const r = pilotReadiness({ plan, answers: limits(250), mainnet: on('0.05'), price: price(3000), now: NOW });
  const text = approvalMarkdown(r, { plan, answers: limits(250), mainnet: on('0.05'), price: price(3000), date: new Date(NOW) });
  assert.match(text, /- ETH price used: US\$3,000\.00 per ETH from CoinGecko at 2026-12-03 11:58 UTC, so 0\.05 ETH is about US\$150\.00; 0\.0833 ETH fits your per-transfer limit\./);
  assert.doesNotMatch(approvalMarkdown(r, { plan, answers: limits(250), mainnet: on('0.05'), date: new Date(NOW) }), /ETH price used/);
});
