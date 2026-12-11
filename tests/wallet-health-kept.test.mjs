import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { walletHealth, acknowledge, cleanHealthMemos, rememberHealth, briefHealth, MAX_MEMOS, ALARM_DAYS, MEMO_STALE_DAYS } from '../wallet-src/wallet-health.js';
import { todayBrief, briefText } from '../wallet-src/today-brief.js';
import { emergencyPlan, sheetMarkdown } from '../wallet-src/emergency-plan.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';

const SEPOLIA = NETWORKS[11155111], BASE_SEPOLIA = NETWORKS[84532];
const ME = '0x5A3c00000000000000000000000000000000B7e9';
const DRAINER = `0xd31e${'0'.repeat(32)}e32b`;
const ETH = 10n ** 18n, GWEI = 10n ** 9n;
const DAY = 86400000, NOW = Date.UTC(2026, 11, 11, 12);
const fees = (balance = ETH / 10n) => ({ chainId: SEPOLIA.id, balance, gasPrice: GWEI, baseFee: GWEI, block: 100, blockAt: NOW, at: NOW, owner: null, l1: null, l1Missing: false });
const facts = (x = {}) => ({ address: ME.toLowerCase(), chainId: SEPOLIA.id, checkedAt: NOW, kind: 'wallet', delegate: null, latest: 3, pending: 3, fees: fees(), usdcBlocked: false, ...x });
const keep = (f, network = SEPOLIA, memos = [], opts = {}) => rememberHealth(memos, f, walletHealth(f, network, opts), network, NOW);

test('kept result: short address, network, verdict, counts and check ids only; never a balance or a full address', () => {
  const memos = keep(facts({ kind: 'delegated', delegate: DRAINER, pending: 5 }));
  assert.equal(memos.length, 1);
  const m = memos[0];
  assert.deepEqual(Object.keys(m).sort(), ['at', 'chainId', 'good', 'network', 'problems', 'scored', 'short', 'verdict']);
  assert.deepEqual({ ...m, problems: [...m.problems].sort() }, { chainId: SEPOLIA.id, network: SEPOLIA.name, short: '0x5a3c…B7E9', at: NOW, verdict: 'bad', good: 2, scored: 4, problems: ['upgrade:bad', 'waiting:warn'] });
  const json = JSON.stringify(memos);
  assert.ok(!json.toLowerCase().includes(ME.toLowerCase()), 'no full wallet address');
  assert.ok(!json.includes(DRAINER.slice(2, 12)), 'no contract address');
  assert.ok(!/balance|gas|0x[0-9a-f]{10}/i.test(json), 'no amounts or long hex');
});

test('kept result: one per network and wallet, newest wins, an older reading never replaces a newer one, capped', () => {
  let memos = keep(facts());
  memos = keep(facts({ chainId: BASE_SEPOLIA.id, checkedAt: NOW - 1000 }), BASE_SEPOLIA, memos);
  assert.deepEqual(memos.map(m => m.network), [SEPOLIA.name, BASE_SEPOLIA.name]);
  const older = keep(facts({ checkedAt: NOW - DAY, usdcBlocked: true }), SEPOLIA, memos);
  assert.deepEqual(older, memos, 'older Sepolia reading ignored');
  const newer = keep(facts({ checkedAt: NOW + 1000, pending: 4 }), SEPOLIA, memos);
  assert.equal(newer.length, 2);
  assert.deepEqual(newer[0].problems, ['waiting:warn']);
  const many = Array.from({ length: 12 }, (_, i) => ({ chainId: 1 + i, network: `Net ${i}`, short: '0x5A3c…B7e9', at: NOW - i * 1000, verdict: 'good', good: 4, scored: 4, problems: [] }));
  assert.equal(cleanHealthMemos(many, NOW).length, MAX_MEMOS);
});

test('kept result: junk, forged and future records are dropped when read back', () => {
  const good = { chainId: 84532, network: 'Base Sepolia', short: '0x5A3c…B7e9', at: NOW - DAY, verdict: 'warn', good: 3, scored: 4, problems: ['fees:warn'] };
  assert.equal(cleanHealthMemos([good], NOW).length, 1);
  for (const bad of [
    { ...good, short: ME }, { ...good, verdict: 'great' }, { ...good, problems: ['steal:all'] }, { ...good, at: NOW + DAY },
    { ...good, good: 5, scored: 4 }, { ...good, network: '' }, { ...good, chainId: -1 }, null, 'x',
  ]) assert.equal(cleanHealthMemos([bad], NOW).length, 0, JSON.stringify(bad));
  assert.equal(cleanHealthMemos([{ ...good, network: '<img src=x>Base' }], NOW)[0].network, 'img srcxBase');
  assert.deepEqual(cleanHealthMemos('nope', NOW), []);
  assert.equal(briefHealth([], NOW), null);
});

test('brief: an unconfirmed upgrade leads Today for a week and points to the emergency plan; confirming it clears the alarm', () => {
  const f = facts({ kind: 'delegated', delegate: DRAINER });
  const memos = keep(f);
  const brief = briefHealth(memos, NOW + 3 * 3600000);
  assert.ok(brief.alarm);
  assert.match(brief.alarm.headline, /^Your wallet check found a smart-account upgrade you have not confirmed \(0x5a3c…B7E9 on Ethereum Sepolia, 3 h ago\)\. If you did not do this yourself, follow the emergency plan now\.$/);
  const today = todayBrief({ overview: { done: 1, total: 10, percent: 10, yours: 5, yoursDone: 0 }, dates: { overdue: 2 }, health: brief, now: NOW });
  assert.equal(today.tone, 'overdue');
  assert.equal(today.headline, brief.alarm.headline, 'outranks overdue dates');
  const rb = todayBrief({ rollback: { practice: false, headline: 'Rollback under way', done: 1, total: 7 }, health: brief });
  assert.equal(rb.headline, 'Rollback under way', 'a real rollback still comes first');
  assert.equal(briefHealth(memos, NOW + (ALARM_DAYS + 1) * DAY).alarm, null, 'older than a week: tile only');
  // The owner confirms they set the upgrade up: the re-drawn result replaces the record and the alarm goes.
  const acks = acknowledge({}, f, '2026-12-11');
  const after = rememberHealth(memos, f, walletHealth(f, SEPOLIA, { acks }), SEPOLIA, NOW);
  assert.equal(briefHealth(after, NOW).alarm, null);
  assert.equal(after[0].verdict, 'good');
});

test('brief: USDC block list is an alarm too; low fees and waiting transactions are a tile, not a headline', () => {
  assert.match(briefHealth(keep(facts({ usdcBlocked: true })), NOW).alarm.headline, /found the wallet on USDC’s block list/);
  const low = briefHealth(keep(facts({ fees: fees(0n), pending: 4 })), NOW);
  assert.equal(low.alarm, null);
  assert.equal(low.tone, 'overdue');
  assert.equal(low.detail, 'transactions waiting (+1) · Ethereum Sepolia · checked just now');
  const t = todayBrief({ overview: { done: 1, total: 10, percent: 10, yours: 5, yoursDone: 0 }, health: low });
  assert.match(t.headline, /^Nothing is due/);
});

test('Today tile: healthy, old, never checked, or left out; Copy today carries one fixed line', () => {
  const ok = briefHealth(keep(facts()), NOW + 5 * 60000);
  const b = todayBrief({ health: ok, now: NOW });
  const tile = b.stats.find(s => s.id === 'health');
  assert.deepEqual(tile, { id: 'health', value: '4/4', label: 'wallet health checks fine', detail: 'Ethereum Sepolia · checked 5 min ago', tone: 'done' });
  assert.match(briefText(b), /\nLast wallet check: 0x5a3c…B7E9 on Ethereum Sepolia, 5 min ago: healthy\.$/);
  const old = briefHealth(keep(facts()), NOW + (MEMO_STALE_DAYS + 2) * DAY);
  assert.equal(old.tone, 'soon');
  assert.match(old.detail, /32 days ago · check again$/);
  assert.match(old.line, /That is old; check again\.$/);
  assert.deepEqual(todayBrief({ health: { unchecked: true } }).stats.find(s => s.id === 'health'), { id: 'health', value: '—', label: 'wallet health', detail: 'not checked yet', tone: 'info' });
  assert.equal(todayBrief({}).stats.some(s => s.id === 'health'), false);
  assert.ok(!briefText(todayBrief({ health: { unchecked: true } })).includes('Last wallet check'));
});

test('emergency plan: the unexpected-approval situation sends the owner to the wallet check, and the sheet says so', () => {
  const plan = emergencyPlan({});
  const steps = plan.scenarios.find(s => s.id === 'phishing').steps;
  const i = steps.findIndex(s => s.action === 'health'), tx = steps.findIndex(s => s.action === 'txcheck'), spend = steps.findIndex(s => s.action === 'spend');
  assert.ok(i > tx && i < spend, 'after the transaction check, before permissions');
  assert.match(sheetMarkdown(plan, '2026-12-11'), /Is your wallet healthy\?”: Check my wallet says at once whether your wallet was upgraded/);
});

test('page wiring: kept results box, Forget, Today tile target, emergency button and storage key', () => {
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  assert.match(html, /<div id="wh-kept" class="wh-kept" hidden><\/div>/);
  assert.ok(!html.includes('nothing about your wallet is saved'), 'card text no longer says nothing is kept');
  assert.match(app, /health: \(\) => openWalletHealth\(\)/);
  assert.match(app, /health: 'Check my wallet now ↑'/);
  assert.match(app, /id = 'wh-forget'/);
  assert.match(app, /localStorage\.setItem\(HEALTH_MEMO_KEY/);
});
