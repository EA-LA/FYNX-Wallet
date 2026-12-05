import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readWalletHealth, walletHealth, healthAge, healthText, cleanAcks, acknowledge, unacknowledge, ackKey, HEALTH_FRESH_MS, MAX_ACKS } from '../wallet-src/wallet-health.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';

const SEPOLIA = NETWORKS[11155111], BASE_SEPOLIA = NETWORKS[84532], BASE = NETWORKS[8453];
const ME = '0x5A3c00000000000000000000000000000000B7e9';
const DRAINER = `0xd31e${'0'.repeat(32)}e32b`;
const hex = n => `0x${BigInt(n).toString(16)}`;
const word = n => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const GWEI = 10n ** 9n, ETH = 10n ** 18n;

// A fake read-only connection: answers only read methods and records every call.
function fakeRequest({ code = '0x', latest = 3, pending = latest, pendingFails = false, eth = ETH / 10n, gasPrice = GWEI, gasFails = false, blocked = 0n, l1 = 1000n } = {}) {
  const calls = [];
  const request = async ({ method, params }) => {
    calls.push({ method, params });
    if (method === 'eth_getCode') return code;
    if (method === 'eth_getTransactionCount') { if (params[1] === 'pending') { if (pendingFails) throw new Error('unsupported'); return hex(pending); } return hex(latest); }
    if (method === 'eth_gasPrice') { if (gasFails) throw new Error('down'); return hex(gasPrice); }
    if (method === 'eth_getBlockByNumber') return { number: hex(100), baseFeePerGas: hex(GWEI), timestamp: hex(1_700_000_000) };
    if (method === 'eth_getBalance') return hex(eth);
    if (method === 'eth_call' && params[0].data.startsWith('0xfe575a87')) return word(blocked);
    if (method === 'eth_call' && params[0].data.startsWith('0xf1c7a58b')) return word(l1);
    throw new Error(`unexpected method ${method}`);
  };
  return { request, calls };
}
const READS = new Set(['eth_getCode', 'eth_getTransactionCount', 'eth_gasPrice', 'eth_getBlockByNumber', 'eth_getBalance', 'eth_call']);
const byId = (result, id) => result.checks.find(c => c.id === id);

test('reads the connected wallet with read-only calls only, and a plain healthy wallet passes every check', async () => {
  const { request, calls } = fakeRequest();
  const facts = await readWalletHealth(request, ME, SEPOLIA, { now: 1000 });
  assert.ok(calls.every(c => READS.has(c.method)), 'only read calls');
  assert.equal(facts.address, ME.toLowerCase());
  assert.deepEqual({ kind: facts.kind, latest: facts.latest, pending: facts.pending, blocked: facts.usdcBlocked, at: facts.checkedAt }, { kind: 'wallet', latest: 3, pending: 3, blocked: false, at: 1000 });
  const result = walletHealth(facts, SEPOLIA);
  assert.deepEqual(result.checks.map(c => [c.id, c.state]), [['upgrade', 'good'], ['waiting', 'good'], ['fees', 'good'], ['usdc', 'good']]);
  assert.equal(result.verdict, 'good');
  assert.equal(result.title, 'Healthy');
  assert.match(byId(result, 'waiting').detail, /sent 3 transactions on Ethereum Sepolia/);
  // 0.1 ETH at 1 gwei × 65,000 gas = about 1,538 USDC transfers
  assert.match(byId(result, 'fees').detail, /more than 1,000 test USDC transfers/);
});

test('an EIP-7702 upgrade the owner did not confirm needs them now, with the contract named and the emergency advice', async () => {
  const { request } = fakeRequest({ code: `0xef0100${DRAINER.slice(2)}` });
  const facts = await readWalletHealth(request, ME, BASE_SEPOLIA);
  assert.equal(facts.kind, 'delegated');
  assert.equal(facts.delegate, DRAINER);
  const result = walletHealth(facts, BASE_SEPOLIA);
  const up = byId(result, 'upgrade');
  assert.equal(up.state, 'bad');
  assert.equal(up.action, 'ack');
  assert.match(up.detail, /0xd31e…e32b/i);
  assert.match(up.detail, /treat it as an emergency/);
  assert.equal(result.verdict, 'bad');
  assert.equal(result.title, '1 thing needs you now');
});

test('confirming "I set this up myself" is kept per network, wallet and contract, and a different contract asks again', async () => {
  const facts = await readWalletHealth(fakeRequest({ code: `0xef0100${DRAINER.slice(2)}` }).request, ME, BASE_SEPOLIA);
  const acks = acknowledge({}, facts, '2026-12-05');
  assert.deepEqual(Object.keys(acks), [ackKey(84532, ME, DRAINER)]);
  const ok = byId(walletHealth(facts, BASE_SEPOLIA, { acks }), 'upgrade');
  assert.equal(ok.state, 'info');
  assert.equal(ok.action, 'unack');
  assert.match(ok.detail, /2026-12-05/);
  // the same upgrade on another network, or another contract, is not covered
  assert.equal(byId(walletHealth({ ...facts, chainId: 11155111 }, SEPOLIA, { acks }), 'upgrade').state, 'bad');
  assert.equal(byId(walletHealth({ ...facts, delegate: `0x${'1'.repeat(40)}` }, BASE_SEPOLIA, { acks }), 'upgrade').state, 'bad');
  assert.deepEqual(unacknowledge(acks, facts), {});
  // a plain wallet cannot be "acknowledged"
  assert.deepEqual(acknowledge({}, { ...facts, kind: 'wallet', delegate: null }, '2026-12-05'), {});
});

test('kept confirmations are cleaned: odd keys and days dropped, newest kept first, capped', () => {
  const good = ackKey(84532, ME, DRAINER);
  assert.deepEqual(cleanAcks({ [good]: '2026-12-05', 'x:y': '2026-12-05', [ackKey(1, ME, DRAINER)]: 'yesterday', '__proto__': '2026-01-01' }), { [good]: '2026-12-05' });
  assert.deepEqual(cleanAcks(null), {});
  assert.deepEqual(cleanAcks([good]), {});
  const many = {};
  for (let i = 0; i < MAX_ACKS + 5; i++) many[ackKey(84532, ME, `0x${String(i).padStart(40, '0')}`)] = `2026-01-${String(i + 1).padStart(2, '0')}`;
  const kept = cleanAcks(many);
  assert.equal(Object.keys(kept).length, MAX_ACKS);
  assert.ok(!Object.values(kept).includes('2026-01-01'), 'the oldest are dropped');
});

test('a contract wallet is information, not an alarm', async () => {
  const facts = await readWalletHealth(fakeRequest({ code: '0x6080604052' }).request, ME, SEPOLIA);
  const up = byId(walletHealth(facts, SEPOLIA), 'upgrade');
  assert.equal(facts.kind, 'contract');
  assert.equal(up.state, 'info');
  assert.match(up.detail, /Safe/);
});

test('waiting transactions are counted with their numbers and point to Track', async () => {
  const one = walletHealth(await readWalletHealth(fakeRequest({ latest: 5, pending: 6 }).request, ME, SEPOLIA), SEPOLIA);
  assert.equal(byId(one, 'waiting').state, 'warn');
  assert.equal(byId(one, 'waiting').title, '1 transaction waiting');
  assert.match(byId(one, 'waiting').detail, /number 5\)/);
  assert.equal(byId(one, 'waiting').action, 'track');
  assert.equal(one.title, '1 thing worth a look');
  const three = byId(walletHealth(await readWalletHealth(fakeRequest({ latest: 5, pending: 8 }).request, ME, SEPOLIA), SEPOLIA), 'waiting');
  assert.match(three.detail, /number 5 to 7/);
  // unsupported "pending" is not a failure of the whole check, and a pending count below confirmed is never "waiting"
  const unread = await readWalletHealth(fakeRequest({ pendingFails: true }).request, ME, SEPOLIA);
  assert.equal(unread.pending, null);
  assert.equal(byId(walletHealth(unread, SEPOLIA), 'waiting').state, 'info');
  const behind = await readWalletHealth(fakeRequest({ latest: 5, pending: 2 }).request, ME, SEPOLIA);
  assert.equal(byId(walletHealth(behind, SEPOLIA), 'waiting').state, 'good');
});

test('fee money: none is bad (faucet on test networks), little is a warning, unreadable is information', async () => {
  const none = byId(walletHealth(await readWalletHealth(fakeRequest({ eth: 0n }).request, ME, SEPOLIA), SEPOLIA), 'fees');
  assert.deepEqual([none.state, none.action, none.title], ['bad', 'guide', 'No test ETH for network fees']);
  const noneReal = byId(walletHealth(await readWalletHealth(fakeRequest({ eth: 0n }).request, ME, BASE), BASE), 'fees');
  assert.equal(noneReal.action, 'fees');
  assert.doesNotMatch(noneReal.detail, /faucet/);
  // 65,000 gas × 1 gwei = 0.000065 ETH (+ 1000 wei data fee on Base): 0.0001 ETH covers one
  const little = byId(walletHealth(await readWalletHealth(fakeRequest({ eth: 10n ** 14n }).request, ME, BASE_SEPOLIA), BASE_SEPOLIA), 'fees');
  assert.equal(little.state, 'warn');
  assert.equal(little.title, 'Only enough test ETH for 1 test USDC transfer');
  const tooLittle = byId(walletHealth(await readWalletHealth(fakeRequest({ eth: 10n ** 12n }).request, ME, SEPOLIA), SEPOLIA), 'fees');
  assert.equal(tooLittle.title, 'Not enough test ETH for one test USDC transfer');
  const unread = byId(walletHealth(await readWalletHealth(fakeRequest({ gasFails: true }).request, ME, SEPOLIA), SEPOLIA), 'fees');
  assert.equal(unread.state, 'info');
});

test('USDC block list: blocked is bad, unreadable is information, and networks without USDC have no such check', async () => {
  const blocked = walletHealth(await readWalletHealth(fakeRequest({ blocked: 1n }).request, ME, BASE), BASE);
  assert.equal(byId(blocked, 'usdc').state, 'bad');
  assert.match(byId(blocked, 'usdc').detail, /Circle/);
  assert.equal(byId(walletHealth({ ...blocked && (await readWalletHealth(fakeRequest().request, ME, BASE)), usdcBlocked: null }, BASE), 'usdc').state, 'info');
  const noUsdc = { ...SEPOLIA, usdc: undefined };
  const facts = await readWalletHealth(fakeRequest().request, ME, noUsdc);
  assert.equal(facts.usdcBlocked, null);
  assert.equal(byId(walletHealth(facts, noUsdc), 'usdc'), undefined);
});

test('refuses to run without a wallet or on an unreadable answer', async () => {
  await assert.rejects(readWalletHealth(fakeRequest().request, '', SEPOLIA), /Connect your wallet/);
  await assert.rejects(readWalletHealth(fakeRequest().request, ME, {}), /supported network/);
  await assert.rejects(readWalletHealth(fakeRequest({ code: 'nonsense' }).request, ME, SEPOLIA), /unreadable/);
  assert.equal(walletHealth(null, SEPOLIA), null);
});

test('age and copied text: fresh for 10 minutes, short address and fixed words only', async () => {
  assert.deepEqual(healthAge(0, 30_000), { stale: false, text: 'Checked just now' });
  assert.deepEqual(healthAge(0, 5 * 60_000), { stale: false, text: 'Checked 5 minutes ago' });
  assert.equal(healthAge(0, HEALTH_FRESH_MS).stale, true);
  assert.equal(healthAge(0, 2 * 3600_000).text, 'Checked 2 hours ago');
  assert.equal(healthAge(NaN).stale, true);
  const facts = await readWalletHealth(fakeRequest({ latest: 1, pending: 2 }).request, ME, SEPOLIA, { now: Date.UTC(2026, 11, 5, 9, 30) });
  const text = healthText(walletHealth(facts, SEPOLIA), facts, SEPOLIA);
  assert.match(text, /^FYNX wallet health · Ethereum Sepolia · 0x5a3c…B7E9 · 2026-12-05 09:30 UTC/);
  assert.match(text, /Result: 1 thing worth a look/);
  assert.match(text, /! 1 transaction waiting/);
  assert.ok(!text.includes(ME) && !text.toLowerCase().includes(ME.toLowerCase()), 'the full address is never copied');
});

test('the owner workspace wires the card read-only and the module never signs or sends', () => {
  const src = readFileSync(new URL('../wallet-src/wallet-health.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /eth_sendTransaction|eth_sign|personal_sign|signTypedData|wallet_/);
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  assert.match(html, /id="wallet-health"/);
  assert.match(html, /id="wh-check"/);
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  assert.match(app, /readWalletHealth\(request => current\.provider\.request\(request\)/);
});
