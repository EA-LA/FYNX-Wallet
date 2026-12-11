import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet, hashAuthorization, id } from 'ethers';
import { parseTxInput, readTransaction, decodeEvents, explainTransaction, txText, exampleTransaction, tokenAddresses, tokenLabel, TOPICS, LEVELS, MAX_LOGS } from '../wallet-src/tx-explain.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';
import { SECTIONS } from '../wallet-src/section-guide.js';
import { SITUATIONS } from '../wallet-src/support-playbook.js';
import { emergencyPlan } from '../wallet-src/emergency-plan.js';

const BASE_SEPOLIA = NETWORKS[84532], BASE = NETWORKS[8453];
const USDC = BASE_SEPOLIA.usdc.toLowerCase();
const ME = '0x5a3c00000000000000000000000000000000b7e9';
const FRIEND = '0x1111222233334444555566667777888899990000';
const STRANGER = '0x9e1d00000000000000000000000000000000c0de';
const TOKEN = '0x1234567890abcdef1234567890abcdef12345678';
const HASH = `0x${'ab'.repeat(32)}`;
const pad = a => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const word = n => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const abiString = s => {
  const hex = Buffer.from(s, 'utf8').toString('hex');
  return `0x${(32).toString(16).padStart(64, '0')}${(hex.length / 2).toString(16).padStart(64, '0')}${hex.padEnd(Math.ceil(hex.length / 64) * 64 || 64, '0')}`;
};
const transfer = (token, from, to, amount) => ({ address: token, topics: [TOPICS.transfer, pad(from), pad(to)], data: word(amount) });
const approval = (token, owner, spender, amount) => ({ address: token, topics: [TOPICS.approval, pad(owner), pad(spender)], data: word(amount) });
const facts = (over = {}) => ({ hash: HASH, chainId: 84532, checkedAt: Date.UTC(2026, 11, 11, 9, 30), found: true, from: ME, to: USDC, value: 0n, nonce: 4, type: 2, selector: '0xa9059cbb', authorizations: [], status: 'success', block: 100, fee: 21000n * 10n ** 9n, logs: [], logsCut: false, tokens: {}, ...over });
const ctx = { own: ME, saved: [{ address: FRIEND, label: 'Second test wallet' }] };

test('input: a transaction ID or an explorer link; addresses, secrets and junk are refused', () => {
  assert.deepEqual(parseTxInput(`  ${HASH.toUpperCase().replace('0X', '0x')} `), { hash: HASH });
  assert.deepEqual(parseTxInput(`https://sepolia.basescan.org/tx/${HASH}#eventlog`), { hash: HASH });
  assert.equal(parseTxInput('').empty, true);
  assert.match(parseTxInput(ME).error, /address/);
  assert.match(parseTxInput(`${HASH} ${'0x' + 'cd'.repeat(32)}`).error, /more than one/);
  assert.match(parseTxInput('hello').error, /64/);
  assert.equal(parseTxInput('abandon ability able about above absent absorb abstract absurd abuse access accident').secret, true);
  assert.match(parseTxInput('x'.repeat(401)).error, /too long/);
});

test('event signatures are the standard ones', () => {
  assert.equal(TOPICS.transfer, '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
  assert.equal(TOPICS.approval, '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925');
  assert.equal(TOPICS.approvalForAll, '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31');
  assert.equal(TOPICS.transferSingle, '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62');
});

test('decodes ERC-20, NFT, approve-all, ERC-1155, WETH and Permit2 events; skips malformed ones', () => {
  const logs = [
    transfer(USDC, ME, FRIEND, 1_500_000),
    { address: TOKEN, topics: [TOPICS.transfer, pad(ME), pad(STRANGER), word(42)], data: '0x' },
    { address: TOKEN, topics: [TOPICS.approvalForAll, pad(ME), pad(STRANGER)], data: word(1) },
    { address: TOKEN, topics: [TOPICS.transferSingle, pad(STRANGER), pad(ME), pad(FRIEND)], data: `${word(7)}${word(3).slice(2)}` },
    { address: BASE_SEPOLIA.weth.toLowerCase(), topics: [TOPICS.deposit, pad(ME)], data: word(10n ** 15n) },
    { address: '0x000000000022d473030f116ddee9f6b43ac78ba3', topics: [TOPICS.permit2Approval, pad(ME), pad(USDC), pad(STRANGER)], data: `${word(5)}${word(1_800_000_000).slice(2)}` },
    { address: TOKEN, topics: [TOPICS.transfer, pad(ME)], data: word(1) },
    { address: TOKEN, topics: [id('Something(uint256)')], data: word(1) },
  ];
  const ev = decodeEvents(logs);
  assert.equal(ev.length, 6);
  assert.deepEqual(ev[0], { kind: 'transfer', standard: 'erc20', token: USDC, from: ME, to: FRIEND, amount: 1_500_000n });
  assert.equal(ev[1].standard, 'nft'); assert.equal(ev[1].tokenId, 42n);
  assert.equal(ev[2].kind, 'approvalForAll'); assert.equal(ev[2].approved, true);
  assert.equal(ev[3].standard, 'erc1155'); assert.equal(ev[3].amount, 3n); assert.equal(ev[3].to, FRIEND);
  assert.equal(ev[4].kind, 'wrap');
  assert.equal(ev[5].standard, 'permit2'); assert.equal(ev[5].token, USDC); assert.equal(ev[5].spender, STRANGER); assert.equal(ev[5].expiration, 1_800_000_000);
  assert.deepEqual(tokenAddresses(logs), [USDC, TOKEN, BASE_SEPOLIA.weth.toLowerCase()]);
});

test('reads the transaction, the receipt and unknown token names through read calls only', async () => {
  const calls = [];
  const request = async ({ method, params }) => {
    calls.push(method);
    if (method === 'eth_getTransactionByHash') return { hash: HASH, from: STRANGER, to: STRANGER, value: '0x0', nonce: '0x7', type: '0x2', input: '0x23b872dd0000' };
    if (method === 'eth_getTransactionReceipt') return { transactionHash: HASH, status: '0x1', blockNumber: '0x64', gasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00', l1Fee: '0x10', logs: [transfer(USDC, ME, STRANGER, 25_000_000), transfer(TOKEN, STRANGER, ME, 0)] };
    if (method === 'eth_call') { assert.equal(params[0].to, TOKEN); return params[0].data === '0x95d89b41' ? abiString('Visit usdc-claim.com') : word(18); }
    throw new Error(`unexpected ${method}`);
  };
  const f = await readTransaction(request, HASH, BASE_SEPOLIA, { now: 1 });
  assert.ok(calls.every(m => ['eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_call'].includes(m)));
  assert.equal(calls.filter(m => m === 'eth_call').length, 2, 'USDC is named from the pinned contract, not asked');
  assert.equal(f.status, 'success'); assert.equal(f.block, 100); assert.equal(f.nonce, 7);
  assert.equal(f.fee, 21000n * 10n ** 9n + 16n);
  assert.deepEqual(f.tokens[TOKEN], { symbol: 'Visit usdc-claim.com', decimals: 18, official: false });
  assert.equal(f.tokens[USDC].symbol, 'USDC');
  const r = explainTransaction(f, BASE_SEPOLIA, ctx);
  assert.equal(r.level, 'danger');
  assert.ok(r.events.some(e => /someone else sent/.test(e.text)));
  assert.ok(r.events.some(e => /advertises a website/.test(e.text)));
  assert.equal(r.token, TOKEN);
  assert.equal(r.explorer, `https://sepolia.basescan.org/tx/${HASH}`);
});

test('not found, waiting and unreadable answers', async () => {
  const none = await readTransaction(async ({ method }) => (method === 'eth_getTransactionByHash' ? null : null), HASH, BASE_SEPOLIA);
  assert.equal(none.found, false);
  const r = explainTransaction(none, BASE_SEPOLIA, ctx);
  assert.equal(r.level, 'caution'); assert.match(r.verdict, /Not found on Base Sepolia/);
  const waiting = await readTransaction(async ({ method }) => (method === 'eth_getTransactionByHash' ? { hash: HASH, from: ME, to: FRIEND, value: '0x5af3107a4000' } : null), HASH, BASE_SEPOLIA);
  assert.equal(waiting.status, 'pending');
  const w = explainTransaction(waiting, BASE_SEPOLIA, ctx);
  assert.equal(w.verdict, 'Waiting: nothing changed yet'); assert.ok(w.actions.includes('track'));
  await assert.rejects(readTransaction(async () => ({ hash: '0x12', from: ME }), HASH, BASE_SEPOLIA), /unreadable/);
  await assert.rejects(readTransaction(async () => null, 'nope', BASE_SEPOLIA), /transaction ID/);
});

test('an ordinary USDC send to a saved wallet is calm and lists what left the wallet', () => {
  const r = explainTransaction(facts({ logs: [transfer(USDC, ME, FRIEND, 1_000_000)] }), BASE_SEPOLIA, ctx);
  assert.equal(r.level, 'safe');
  assert.equal(r.verdict, 'Nothing unusual for your wallet');
  assert.deepEqual(r.you.map(m => m.dir), ['fee', 'out']);
  assert.match(r.you[1].text, /^1 test USDC to 0x1111…0000 — your saved wallet “Second test wallet”$/);
  assert.match(r.what, /You sent this transaction on Base Sepolia\. 1 thing left your wallet\./);
  assert.deepEqual(r.actions, []);
});

test('a failed transaction only cost the fee', () => {
  const r = explainTransaction(facts({ status: 'failed', logs: [] }), BASE_SEPOLIA, ctx);
  assert.equal(r.level, 'caution'); assert.equal(r.verdict, 'Failed: only the fee was spent');
  assert.deepEqual(r.you.map(m => m.dir), ['fee']);
});

test('approvals: unknown unlimited is an emergency, the FYNX router is a caution, a revoke is good', () => {
  const unknown = explainTransaction(facts({ logs: [approval(USDC, ME, STRANGER, 2n ** 256n - 1n)] }), BASE_SEPOLIA, ctx);
  assert.equal(unknown.level, 'danger');
  assert.ok(unknown.actions.includes('emergency') && unknown.actions.includes('permissions'));
  assert.match(unknown.events[0].text, /spend any amount of test USDC \(no limit\)\. FYNX does not know this address/);
  const limited = explainTransaction(facts({ logs: [approval(USDC, ME, STRANGER, 5_000_000)] }), BASE_SEPOLIA, ctx);
  assert.equal(limited.level, 'caution'); assert.match(limited.events[0].text, /5 test USDC/);
  const router = explainTransaction(facts({ logs: [approval(USDC, ME, BASE_SEPOLIA.router, 2n ** 255n)] }), BASE_SEPOLIA, ctx);
  assert.equal(router.level, 'caution'); assert.match(router.events[0].text, /Uniswap swap router FYNX uses/);
  const revoke = explainTransaction(facts({ logs: [approval(USDC, ME, BASE_SEPOLIA.router, 0)] }), BASE_SEPOLIA, ctx);
  assert.equal(revoke.level, 'safe'); assert.match(revoke.events[0].text, /removed the permission/);
});

test('"approve all" for a collection to an unknown address is an emergency', () => {
  const r = explainTransaction(facts({ logs: [{ address: TOKEN, topics: [TOPICS.approvalForAll, pad(ME), pad(STRANGER)], data: word(1) }] }), BASE_SEPOLIA, ctx);
  assert.equal(r.level, 'danger'); assert.match(r.events[0].text, /EVERY item/);
  const off = explainTransaction(facts({ logs: [{ address: TOKEN, topics: [TOPICS.approvalForAll, pad(ME), pad(STRANGER)], data: word(0) }] }), BASE_SEPOLIA, ctx);
  assert.equal(off.level, 'safe');
});

test('address poisoning: zero transfers "from you" and dust from a look-alike of a saved wallet', () => {
  const LOOK = '0x1111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000';
  const zero = explainTransaction(facts({ from: STRANGER, to: USDC, logs: [transfer(USDC, ME, LOOK, 0)] }), BASE_SEPOLIA, ctx);
  assert.equal(zero.level, 'danger');
  assert.equal(zero.you.length, 0, 'nothing left the wallet');
  assert.match(zero.events[0].text, /zero “transfer” from your wallet to 0x1111…0000, which looks like 0x1111…0000 — your saved wallet/);
  assert.ok(!zero.events.some(e => /Tokens left your wallet/.test(e.text)));
  const dust = explainTransaction(facts({ from: STRANGER, to: USDC, logs: [transfer(USDC, LOOK, ME, 1)] }), BASE_SEPOLIA, ctx);
  assert.equal(dust.level, 'danger'); assert.ok(dust.events.some(e => /arrived from an address that looks like/.test(e.text)));
  const sentToLook = explainTransaction(facts({ logs: [transfer(USDC, ME, LOOK, 2_000_000)] }), BASE_SEPOLIA, ctx);
  assert.equal(sentToLook.level, 'danger'); assert.ok(sentToLook.events.some(e => /looks like/.test(e.text)));
});

test('received tokens: unknown ones ask for Token check, copies of famous names are a caution', () => {
  const unknown = explainTransaction(facts({ from: STRANGER, to: TOKEN, logs: [transfer(TOKEN, STRANGER, ME, 10n ** 20n)], tokens: { [TOKEN]: { symbol: 'FUN', decimals: 18, official: false } } }), BASE_SEPOLIA, ctx);
  assert.equal(unknown.level, 'caution'); assert.equal(unknown.token, TOKEN);
  assert.match(unknown.you[0].text, /^100 “FUN” \(token 0x1234…5678\) from 0x9E1d…c0de$/);
  const copy = explainTransaction(facts({ from: STRANGER, to: TOKEN, logs: [transfer(TOKEN, STRANGER, ME, 10n ** 20n)], tokens: { [TOKEN]: { symbol: 'USDC', decimals: 18, official: false } } }), BASE_SEPOLIA, ctx);
  assert.ok(copy.events.some(e => e.level === 'caution' && /not the official contract/.test(e.text)));
  assert.equal(tokenLabel(TOKEN, {}, BASE_SEPOLIA), 'the token at 0x1234…5678');
  assert.equal(tokenLabel(BASE.usdc, {}, BASE), 'USDC');
});

test('EIP-7702: the upgraded wallet is recovered from the signature; your own upgrade is an emergency unless confirmed', async () => {
  const signer = new Wallet(`0x${'11'.repeat(32)}`);
  const auth = { address: STRANGER, nonce: 3n, chainId: 84532n };
  const sig = signer.signingKey.sign(hashAuthorization(auth));
  const tx = { hash: HASH, from: STRANGER, to: signer.address, value: '0x0', type: '0x4', authorizationList: [{ address: STRANGER, chainId: '0x14a34', nonce: '0x3', yParity: `0x${sig.yParity}`, r: sig.r, s: sig.s }] };
  const request = async ({ method }) => (method === 'eth_getTransactionByHash' ? tx : { transactionHash: HASH, status: '0x1', blockNumber: '0x5', logs: [] });
  const f = await readTransaction(request, HASH, BASE_SEPOLIA);
  assert.equal(f.authorizations[0].authority, signer.address.toLowerCase());
  const own = { own: signer.address };
  const r = explainTransaction(f, BASE_SEPOLIA, own);
  assert.equal(r.level, 'danger'); assert.ok(r.actions.includes('health'));
  assert.match(r.events[0].text, /Your wallet was upgraded to run the code at 0x9E1d…c0de/);
  assert.ok(r.facts.some(([k, v]) => k === 'Kind' && /EIP-7702/.test(v)));
  const acks = { [`84532:${signer.address.toLowerCase()}:${STRANGER}`]: '2026-12-01' };
  assert.equal(explainTransaction(f, BASE_SEPOLIA, { ...own, acks }).events[0].level, 'info');
  const removed = explainTransaction({ ...f, authorizations: [{ ...f.authorizations[0], address: '0x0000000000000000000000000000000000000000' }] }, BASE_SEPOLIA, own);
  assert.equal(removed.level, 'safe'); assert.match(removed.events[0].text, /plain wallet again/);
});

test('without a wallet to look at, it lists moves between addresses; huge receipts are cut', () => {
  const r = explainTransaction(facts({ from: STRANGER, logs: [transfer(USDC, STRANGER, FRIEND, 3_000_000)] }), BASE_SEPOLIA, {});
  assert.equal(r.level, 'info'); assert.match(r.events[0].text, /3 test USDC moved from 0x9E1d…c0de to 0x1111…0000/);
  assert.ok(r.advice.some(a => /Connect your wallet/.test(a)));
  const cut = explainTransaction(facts({ logsCut: true }), BASE_SEPOLIA, ctx);
  assert.ok(cut.events.some(e => e.text.includes(`more than ${MAX_LOGS} events`)));
});

test('the example is a labelled drain and the copy text has short addresses only', () => {
  const f = exampleTransaction(BASE_SEPOLIA, ME, Date.UTC(2026, 11, 11, 9, 30));
  assert.equal(f.example, true);
  const r = explainTransaction(f, BASE_SEPOLIA, { own: ME });
  assert.equal(r.level, 'danger'); assert.ok(r.actions.includes('emergency'));
  const text = txText(r, f, BASE_SEPOLIA);
  assert.match(text, /^FYNX transaction check · Base Sepolia · 0xabababab…ababab · 2026-12-11 09:30 UTC/);
  assert.match(text, /Result: Act now\./);
  assert.match(text, /Out: 25 test USDC/);
  assert.ok(!text.includes(ME), 'no full wallet address');
  assert.match(text, /Nothing was signed or sent\.$/);
  assert.equal(txText(null, f, BASE_SEPOLIA), '');
  assert.equal(LEVELS.danger, 'Act now');
});

test('the card is on the page, in the section bar, in Find, the support playbook and the emergency plan', () => {
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  for (const x of ['txcheck-card', 'xc-input', 'xc-wallet', 'xc-check', 'xc-example', 'xc-clear', 'xc-result', 'xc-verdict', 'xc-you', 'xc-flags', 'xc-facts', 'xc-advice', 'xc-emergency', 'xc-permissions', 'xc-token', 'xc-copy', 'xc-status']) assert.ok(html.includes(`id="${x}"`), x);
  assert.ok(SECTIONS.wallet.some(s => s.id === 'txcheck' && s.target === '#txcheck-card'));
  for (const sid of ['unknown-outgoing', 'unexpected-approval']) assert.ok(SITUATIONS.find(s => s.id === sid).actions.some(a => a.kind === 'txcheck'), sid);
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  // Support playbook buttons open their card (Signature check and Token check did nothing before 2026-12-11).
  const spb = app.slice(app.indexOf('function spbAction('), app.indexOf('function spbActions('));
  for (const kind of ['txcheck', 'signcheck', 'tokencheck']) assert.ok(spb.includes(`action.kind === '${kind}'`), kind);
  assert.match(app, /action === 'txcheck'/);
  const search = readFileSync(new URL('../wallet-src/workspace-search.js', import.meta.url), 'utf8');
  assert.match(search, /txcheck: 'transaction check what did this transaction do/);
  const plan = emergencyPlan({});
  const phishing = plan.scenarios.find(s => s.id === 'phishing');
  assert.ok(phishing.steps.some(s => s.action === 'txcheck'));
});
