import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';
import { readFees, feeCosts, ethText, gweiText, usdFor, usdText, coverCount, keepAdvice, roundUp2, addReading, feeTrend, trendText, readingAge, feeHeadline, pilotLine, costLine, feeMarkdown, L1_ORACLE, L1_UPPER_SELECTOR, FEE_ACTIONS, FEE_FRESH_MS, usesL1Fee } from '../wallet-src/fee-check.js';
import { SECTIONS } from '../wallet-src/section-guide.js';

const BASE = NETWORKS[8453], BASE_SEPOLIA = NETWORKS[84532], SEPOLIA = NETWORKS[11155111];
const OWNER = '0x1111111111111111111111111111111111111111';
const hex = n => `0x${BigInt(n).toString(16)}`;
const word = n => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const T = Date.UTC(2026, 11, 3, 12);

// A fake network: records every call, answers from the given values, and refuses anything that could send.
function fakeNetwork({ gasPrice = 10_000_000n, l1 = { 60: 1_000_000_000n, 125: 2_000_000_000n, 450: 6_000_000_000n }, balance = 10n ** 16n, failL1 = false, failBlock = false } = {}) {
  const calls = [];
  const request = async ({ method, params }) => {
    calls.push({ method, params });
    if (/send|sign|Transaction$/i.test(method) && method !== 'eth_getTransaction') throw new Error(`refused ${method}`);
    if (method === 'eth_gasPrice') return gasPrice === null ? null : hex(gasPrice);
    if (method === 'eth_getBlockByNumber') { if (failBlock) throw new Error('no'); return { number: hex(12345678), baseFeePerGas: hex(gasPrice - 1000n), timestamp: hex(T / 1000) }; }
    if (method === 'eth_getBalance') return hex(balance);
    if (method === 'eth_call') {
      const { to, data } = params[0];
      assert.equal(to, L1_ORACLE);
      assert.ok(data.startsWith(L1_UPPER_SELECTOR));
      if (failL1) throw new Error('execution reverted');
      return word(l1[Number(BigInt(`0x${data.slice(10)}`))]);
    }
    throw new Error(`unexpected ${method}`);
  };
  return { request, calls };
}

test('reads the gas price, block, balance and Base data fees read-only', async () => {
  const { request, calls } = fakeNetwork();
  const r = await readFees(request, BASE, { owner: OWNER, now: T });
  assert.equal(r.chainId, 8453);
  assert.equal(r.gasPrice, 10_000_000n);
  assert.equal(r.block, 12345678);
  assert.equal(r.balance, 10n ** 16n);
  assert.deepEqual(r.l1, { 60: 1_000_000_000n, 125: 2_000_000_000n, 450: 6_000_000_000n });
  assert.equal(r.l1Missing, false);
  assert.ok(calls.every(c => ['eth_gasPrice', 'eth_getBlockByNumber', 'eth_getBalance', 'eth_call'].includes(c.method)), 'only read calls');
  assert.equal(calls.filter(c => c.method === 'eth_call').length, 3, 'one data-fee read per transaction size');
});

test('Ethereum Sepolia has no data fee, no swap rows; failures are partial or plain errors', async () => {
  const s = fakeNetwork();
  const r = await readFees(s.request, SEPOLIA, { now: T });
  assert.equal(s.calls.some(c => c.method === 'eth_call'), false);
  assert.equal(s.calls.some(c => c.method === 'eth_getBalance'), false, 'no balance read without a wallet');
  assert.deepEqual(feeCosts(r, SEPOLIA).map(x => x.id), ['eth', 'usdc']);
  assert.equal(usesL1Fee(SEPOLIA), false);
  assert.equal(feeCosts(r, SEPOLIA)[0].total, 21000n * 10_000_000n);

  const missing = await readFees(fakeNetwork({ failL1: true, failBlock: true }).request, BASE_SEPOLIA, { now: T });
  assert.equal(missing.l1Missing, true);
  assert.equal(missing.block, null);
  const rows = feeCosts(missing, BASE_SEPOLIA);
  assert.ok(rows.every(x => x.l1Unknown && x.total === x.l2));
  assert.match(costLine(rows[0], BASE_SEPOLIA).amount, /^> /);
  assert.equal(keepAdvice(rows), null, 'no advice without the full fee');

  await assert.rejects(readFees(fakeNetwork({ gasPrice: null }).request, BASE), /did not give a fee reading/);
  await assert.rejects(readFees(fakeNetwork().request, { id: 1, name: 'Ethereum' }), /supported network/);
});

test('costs add execution and Base data fees per action', async () => {
  const r = await readFees(fakeNetwork().request, BASE, { owner: OWNER, now: T });
  const rows = feeCosts(r, BASE);
  assert.deepEqual(rows.map(x => x.id), FEE_ACTIONS.map(a => a.id));
  const usdc = rows.find(x => x.id === 'usdc');
  assert.equal(usdc.l2, 65000n * 10_000_000n);
  assert.equal(usdc.l1, 2_000_000_000n);
  assert.equal(usdc.total, 650_000_000_000n + 2_000_000_000n);
  const eth = rows.find(x => x.id === 'eth');
  assert.equal(eth.exact, true);
  assert.equal(costLine(eth, BASE).amount, `${ethText(eth.total)} ETH`);
  assert.match(costLine(usdc, BASE).amount, /^≤ /);
  assert.match(costLine(usdc, BASE).detail, /65,000 gas at most, typically · includes up to 0\.000000002 ETH Base data fee/);
  assert.equal(coverCount(r.balance, usdc.total), Number(10n ** 16n / usdc.total));
  assert.equal(coverCount(null, usdc.total), null);
  assert.equal(coverCount(0n, usdc.total), 0);
});

test('number formatting is exact and never rounds a fee up into view', () => {
  assert.equal(ethText(0n), '0');
  assert.equal(ethText(2_100_000_000_000n), '0.0000021');
  assert.equal(ethText(2_199_999_000_000n), '0.0000021');
  assert.equal(ethText(1_234_567_890_000_000_000n), '1.234567');
  assert.equal(ethText(10n ** 18n), '1');
  assert.equal(ethText(12_345_000_000_000_000n, 4), '0.01234');
  assert.equal(gweiText(1_500_000_000n), '1.5');
  assert.equal(gweiText(5_021_000n), '0.005');
  assert.equal(gweiText(25_000_000_000n), '25');
  assert.equal(gweiText(0n), '0');
  assert.equal(roundUp2(123_456n), 130_000n);
  assert.equal(roundUp2(120_000n), 120_000n);
  assert.equal(roundUp2(7n), 7n);
});

test('dollars only with a price under an hour old, tiny amounts said plainly', () => {
  const price = { usd: 3000, at: T };
  assert.equal(usdFor(10n ** 15n, price, T), 3);
  assert.equal(usdFor(10n ** 15n, price, T + 61 * 60000), null);
  assert.equal(usdFor(10n ** 15n, null, T), null);
  assert.equal(usdText(3), 'US$3.00');
  assert.equal(usdText(0.004), 'under US$0.01');
  assert.equal(usdText(null), '');
});

test('headline and pilot advice: Base in ETH and dollars, test networks pointed to Base', async () => {
  const price = { usd: 3000, at: T };
  const r = await readFees(fakeNetwork().request, BASE, { owner: OWNER, now: T });
  assert.match(feeHeadline(r, BASE, { price, now: T }), /^Send USDC on Base costs about 0\.00000065 ETH \(under US\$0\.01\) right now\.$/);
  const keep = keepAdvice(feeCosts(r, BASE));
  // 652,000,000,000 wei × 10 transfers × 3 = 19,560,000,000,000 → rounded up to two digits.
  assert.equal(keep.wei, 20_000_000_000_000n);
  assert.match(pilotLine(r, BASE, { price, now: T }), /Keeping 0\.00002 ETH \(US\$0\.06\) covers 10 USDC transfers/);

  const t = await readFees(fakeNetwork().request, BASE_SEPOLIA, { now: T });
  assert.match(feeHeadline(t, BASE_SEPOLIA, { price, now: T }), /test ETH has no value\.$/);
  assert.doesNotMatch(feeHeadline(t, BASE_SEPOLIA, { price, now: T }), /US\$/);
  assert.match(pilotLine(t, BASE_SEPOLIA), /Switch your wallet and this page to Base/);
});

test('this page keeps a short trend of readings per network', () => {
  let h = [];
  for (const [i, g] of [[0, 10n], [1, 20n], [2, 40n]].map(([i, g]) => [i, g * 1_000_000n])) h = addReading(h, { chainId: 8453, at: T + i * 60000, gasPrice: g });
  h = addReading(h, { chainId: 84532, at: T, gasPrice: 1n });
  const trend = feeTrend(h, 8453);
  assert.equal(trend.checks, 3);
  assert.equal(trend.low, 10_000_000n);
  assert.equal(trend.high, 40_000_000n);
  assert.equal(trend.ratio, 4);
  assert.match(trendText(trend), /between 0\.01 and 0\.04 gwei\. Now at the highest of these checks/);
  assert.equal(feeTrend(h, 84532), null, 'one reading is not a trend');
  assert.equal(addReading(h, null).length, h.length);
  let long = [];
  for (let i = 0; i < 70; i++) long = addReading(long, { chainId: 8453, at: T + i, gasPrice: 1n });
  assert.equal(long.length, 60);
  assert.equal(readingAge({ at: T }, T + FEE_FRESH_MS + 1).stale, true);
  assert.equal(readingAge({ at: T }, T + 30000).text, 'just now');
});

test('copied fees carry public facts only (no wallet address)', async () => {
  const r = await readFees(fakeNetwork().request, BASE, { owner: OWNER, now: T });
  const md = feeMarkdown(r, BASE, { price: { usd: 3000, at: T }, now: T, history: addReading(addReading([], { ...r, gasPrice: 5_000_000n, at: T - 60000 }), r) });
  assert.match(md, /^# Network fees on Base\n/);
  assert.match(md, /block 12,345,678/);
  assert.match(md, /- Swap ETH ↔ USDC: ≤ /);
  assert.match(md, /Keeping 0\.00002 ETH/);
  assert.match(md, /2 checks since/);
  assert.ok(!md.toLowerCase().includes(OWNER.slice(2)), 'no wallet address');
});

test('the fee card is in Crypto tools, wired read-only and listed in the section bar', () => {
  const owner = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  const start = owner.indexOf('<section id="tab-wallet"'), end = owner.indexOf('<section id="tab-security"');
  assert.ok(owner.slice(start, end).includes('id="fee-card"'));
  for (const id of ['fc-check', 'fc-status', 'fc-result', 'fc-headline', 'fc-list', 'fc-pilot', 'fc-copy']) assert.equal(owner.split(`id="${id}"`).length - 1, 1, id);
  assert.ok(SECTIONS.wallet.some(s => s.target === '#fee-card'));
  const block = app.slice(app.indexOf('async function refreshFees'), app.indexOf("$('#fc-check').addEventListener"));
  assert.doesNotMatch(block, /sendAction|prepare(Transfer|Swap|TokenTransfer)|eth_send|localStorage/);
  assert.match(app, /ethPrice = null; feeHistory = \[\];/, 'readings forgotten on sign-out');
});
