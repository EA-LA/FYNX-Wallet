import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';
import { classify, paidFee, lookupFacts } from '../wallet-src/tx-tracker.js';
import { feeCosts, keepAdvice, costLine, pilotLine, feeMarkdown, actionOfCall, addMeasured, cleanMeasured, measuredGas, measuredSummary, pilotKeep, MAX_MEASURED, GAS_KEY, KEEP_FRESH_MS } from '../wallet-src/fee-check.js';
import { draftEmail, feeLine } from '../wallet-src/pilot-email.js';

const BASE = NETWORKS[8453], BASE_SEPOLIA = NETWORKS[84532], SEPOLIA = NETWORKS[11155111];
const hex = n => `0x${BigInt(n).toString(16)}`;
const H = i => `0x${String(i).padStart(64, '0')}`;
const RECIPIENT = '2222222222222222222222222222222222222222';
const T = Date.UTC(2026, 11, 4, 12);
const usdcSend = network => ({ to: network.usdc.toLowerCase(), value: '0', input: `0xa9059cbb${RECIPIENT.padStart(64, '0')}${(1_000_000n).toString(16).padStart(64, '0')}` });
const approve = (network, amount) => ({ to: network.usdc.toLowerCase(), value: '0', input: `0x095ea7b3${network.router.slice(2).toLowerCase().padStart(64, '0')}${BigInt(amount).toString(16).padStart(64, '0')}` });
const swap = network => ({ to: network.router.toLowerCase(), value: '1000', input: '0x04e45aaf' + '0'.repeat(64) });
const reading = (over = {}) => ({ chainId: 8453, at: T, gasPrice: 10_000_000n, block: 1, baseFee: null, blockAt: null, balance: null, owner: null, l1: { 60: 1_000_000_000n, 125: 2_000_000_000n, 450: 6_000_000_000n }, l1Missing: false, ...over });

test('the fee a mined transaction paid comes from its receipt, with Base data fee', () => {
  assert.deepEqual(paidFee({ gasUsed: hex(45000), effectiveGasPrice: hex(10_000_000), l1Fee: hex(2_000_000_000) }),
    { gasUsed: '45000', gasPrice: '10000000', l1: '2000000000', total: String(45000n * 10_000_000n + 2_000_000_000n) });
  // Older nodes without effectiveGasPrice: the transaction's own gas price.
  assert.equal(paidFee({ gasUsed: hex(21000) }, { gasPrice: hex(5) }).total, '105000');
  assert.equal(paidFee({ gasUsed: hex(21000), effectiveGasPrice: hex(5) }).l1, null, 'no Base data fee on other networks');
  for (const bad of [null, {}, { gasUsed: 'x', effectiveGasPrice: hex(1) }, { gasUsed: '0x0', effectiveGasPrice: hex(1) }]) assert.equal(paidFee(bad), null);
});

test('classify keeps the paid fee on confirmed and failed transactions, and lookups show it', () => {
  const hash = H(7), blockHash = H(99);
  const tx = { hash, from: '0x' + '1'.repeat(40), to: BASE.usdc, nonce: '0x3', value: '0x0', input: usdcSend(BASE).input };
  const receipt = { transactionHash: hash, blockNumber: hex(100), blockHash, status: '0x1', gasUsed: hex(45012), effectiveGasPrice: hex(10_000_000), l1Fee: hex(3_000_000_000) };
  const ok = classify({ hash, tx, receipt, latestBlock: 140, canonicalBlockHash: blockHash, network: BASE, now: T });
  assert.equal(ok.status, 'confirmed');
  assert.equal(ok.fee.gasUsed, '45012');
  const failed = classify({ hash, tx, receipt: { ...receipt, status: '0x0' }, latestBlock: 140, canonicalBlockHash: blockHash, network: BASE, now: T });
  assert.equal(failed.status, 'failed'); assert.ok(failed.fee);
  // No gas facts in the receipt: no fee claimed.
  const bare = classify({ hash, tx, receipt: { transactionHash: hash, blockNumber: hex(100), blockHash, status: '0x1' }, latestBlock: 140, canonicalBlockHash: blockHash, network: BASE, now: T });
  assert.equal(bare.fee, undefined);
  const rows = Object.fromEntries(lookupFacts(ok));
  assert.match(rows['Network fee paid'], /^0\.00000045312 ETH /);
  assert.match(rows['Network fee paid'], /45,012 gas, including the Base data fee/);
  assert.equal(Object.fromEntries(lookupFacts(bare))['Network fee paid'], undefined);
});

test('which fee action a transaction was, from its public call', () => {
  assert.equal(actionOfCall(usdcSend(BASE), BASE), 'usdc');
  assert.equal(actionOfCall(approve(BASE, 5_000_000), BASE), 'approve');
  assert.equal(actionOfCall(approve(BASE, 0), BASE), null, 'a revoke is cheaper and would make the advice short');
  assert.equal(actionOfCall(swap(BASE_SEPOLIA), BASE_SEPOLIA), 'swap');
  assert.equal(actionOfCall({ to: '0x' + RECIPIENT, value: '5', input: '0x' }, BASE), null, 'plain ETH is always 21,000 gas');
  assert.equal(actionOfCall(usdcSend(BASE), SEPOLIA), null, 'another network’s USDC is not this one');
  assert.equal(actionOfCall({ to: null, input: '0x6080' }, BASE), null);
  assert.equal(actionOfCall(null, BASE), null);
  assert.equal(actionOfCall({ to: SEPOLIA.usdc, input: '0xa9059cbb' }, SEPOLIA), 'usdc');
});

test('measured gas: only confirmed, only once, newest kept, nothing personal stored', () => {
  let list = [];
  const add = (i, gas, over = {}) => addMeasured(list, { chainId: 8453, call: usdcSend(BASE), status: 'confirmed', fee: { gasUsed: String(gas) }, hash: H(i), at: T + i, ...over });
  list = add(1, 45000);
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), ['action', 'at', 'chainId', 'gas', 'hash']);
  assert.equal(add(1, 45000).length, 1, 'the same transaction is never counted twice');
  assert.equal(add(2, 45000, { status: 'failed' }).length, 1, 'a failed one stops early');
  assert.equal(add(3, 45000, { status: 'pending' }).length, 1);
  assert.equal(add(4, 45000, { fee: null }).length, 1);
  assert.equal(add(5, 45000, { call: { to: null, input: '0x' } }).length, 1);
  list = add(6, 62000); list = add(7, 50000);
  assert.deepEqual(measuredGas(list, 8453, 'usdc'), { count: 3, low: 45000, high: 62000, median: 50000 });
  assert.equal(measuredGas(list, 84532, 'usdc'), null);
  assert.equal(measuredGas(list, 8453, 'swap'), null);
  list = add(8, 47000);
  assert.equal(measuredGas(list, 8453, 'usdc').median, 48500);
  for (let i = 10; i < 10 + MAX_MEASURED + 5; i++) list = add(i, 46000);
  assert.equal(measuredGas(list, 8453, 'usdc').count, MAX_MEASURED);
  assert.ok(!list.some(m => m.hash === H(1)), 'the oldest drop out first');
  assert.match(measuredSummary(list, 8453), /20 USDC sends/);
  assert.equal(measuredSummary(list, 84532), '');
  // Stored values are cleaned: unknown networks, actions, impossible gas and bad IDs are dropped.
  assert.deepEqual(cleanMeasured([{ chainId: 1, action: 'usdc', gas: 50000, hash: H(1) }, { chainId: 8453, action: 'eth', gas: 21000, hash: H(2) }, { chainId: 8453, action: 'usdc', gas: 10, hash: H(3) }, { chainId: 8453, action: 'usdc', gas: 50000, hash: 'nope' }, 'x', null]), []);
  assert.deepEqual(cleanMeasured('not a list'), []);
  assert.equal(GAS_KEY, 'fynx-owner-fee-gas-v1');
});

test('the card prices your measured gas and the pilot advice never goes short', () => {
  const measured = [45000, 62000, 50000].map((gas, i) => ({ chainId: 8453, action: 'usdc', gas, at: T + i, hash: H(i + 1) }));
  const plain = feeCosts(reading(), BASE), mine = feeCosts(reading(), BASE, measured);
  const usdc = mine.find(r => r.id === 'usdc');
  assert.equal(usdc.own, 50000n * 10_000_000n + 2_000_000_000n);
  assert.equal(usdc.keepTotal, usdc.total, 'measured high is below the typical 65,000, so the typical amount stays');
  assert.equal(mine.find(r => r.id === 'eth').measured, null);
  assert.deepEqual(keepAdvice(mine), keepAdvice(plain));
  const line = costLine(usdc, BASE, { price: { usd: 3000, at: T }, now: T });
  assert.match(line.own, /^Your 3 confirmed used 45,000–62,000 gas: about 0\.0000005 ETH \(under US\$0\.01\) at today's price\.$/);
  assert.equal(costLine(plain.find(r => r.id === 'usdc'), BASE).own, '');
  // A measured transfer above the typical amount raises the advice.
  const heavy = [...measured, { chainId: 8453, action: 'usdc', gas: 130000, at: T + 9, hash: H(9) }];
  const rows = feeCosts(reading(), BASE, heavy);
  assert.ok(keepAdvice(rows).wei > keepAdvice(plain).wei);
  assert.notEqual(pilotLine(reading(), BASE, { measured: heavy }), pilotLine(reading(), BASE));
  assert.match(feeMarkdown(reading(), BASE, { measured }), /Your 3 confirmed used/);
  assert.doesNotMatch(feeMarkdown(reading(), BASE, { measured }), /0x[0-9a-f]{40}/i, 'copied fees carry no address or ID');
  // One measured value says so in the singular.
  assert.match(costLine(feeCosts(reading(), BASE, measured.slice(0, 1)).find(r => r.id === 'usdc'), BASE).own, /^Your confirmed one used 45,000 gas/);
});

test('pilot invitation: a fee line only from a fresh Base reading', () => {
  const keep = pilotKeep(reading(), BASE, { now: T + 60000 });
  assert.ok(keep && /^0\.\d+$/.test(keep.eth) && keep.transfers === 10 && keep.at === T);
  assert.equal(pilotKeep(reading(), BASE, { now: T + KEEP_FRESH_MS + 1 }), null, 'older than an hour');
  assert.equal(pilotKeep(reading({ chainId: 84532 }), BASE_SEPOLIA, { now: T }), null, 'test networks are not what pilot users pay');
  assert.equal(pilotKeep(reading(), BASE_SEPOLIA, { now: T }), null);
  assert.equal(pilotKeep(reading({ l1: {} }), BASE, { now: T }), null, 'no Base data fee, no advice');
  assert.equal(pilotKeep(null, BASE), null);

  const plain = draftEmail('invite', {});
  const withFee = draftEmail('invite', { feeKeep: keep });
  assert.doesNotMatch(plain.body, /Network fees/);
  assert.match(withFee.body, new RegExp(`- Network fees on Base are paid in ETH, even when you send USDC\\. Keep about ${keep.eth.replace('.', '\\.')} ETH`));
  assert.equal(withFee.gaps.length, plain.gaps.length, 'the fee line is optional, never a gap');
  assert.doesNotMatch(draftEmail('reminder', { feeKeep: keep }).body, /Network fees/, 'the reminder stays short');
  for (const bad of [null, {}, { eth: '0' }, { eth: '-1' }, { eth: '1e3' }, { eth: '<b>' }]) assert.equal(feeLine(bad), '');
});

test('wired: Track shows the fee paid, the card learns and can forget, the email offers the fee line', () => {
  const owner = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  for (const id of ['fc-measured', 'fc-measured-text', 'fc-forget']) assert.match(owner, new RegExp(`id="${id}"`));
  assert.match(app, /addMeasured\(measuredFees/);
  assert.match(app, /localStorage\.setItem\(GAS_KEY/);
  assert.match(app, /\$\('#fc-forget'\)\.addEventListener/);
  assert.match(app, /Network fee paid: /);
  assert.match(app, /feeKeep: mailFeeKeep\(\)/);
  assert.match(app, /baseFeeReading = null/, 'the Base reading is cleared on sign-out');
  // Measuring never sends: the fee card still has no signing or sending calls.
  const fee = readFileSync(new URL('../wallet-src/fee-check.js', import.meta.url), 'utf8');
  assert.doesNotMatch(fee, /eth_send|personal_sign|eth_sign|signTypedData/);
});
