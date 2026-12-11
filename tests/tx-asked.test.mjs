// Transaction check: "Did it happen as asked?" compares a confirmed transaction the wallet sent itself with what its
// receipt recorded (token transfers, approvals, NFT approve-all, Permit2, WETH wrap/unwrap, FYNX and Uniswap swaps).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Interface, AbiCoder, solidityPacked } from 'ethers';
import { explainTransaction, compareRequest, decodeEvents, txText, TOPICS } from '../wallet-src/tx-explain.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';

const NET = NETWORKS[84532];
const USDC = NET.usdc.toLowerCase();
const WETH = NET.weth.toLowerCase();
const ROUTER = NET.router.toLowerCase();
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const ME = '0x5a3c00000000000000000000000000000000b7e9';
const FRIEND = '0x1111000000000000000000000000000000002222';
const STRANGER = '0x9e1d00000000000000000000000000000000c0de';
const ODD = '0x7777000000000000000000000000000000008888';
const HASH = `0x${'cd'.repeat(32)}`;
const I = new Interface([
  'function transfer(address to,uint256 amount)',
  'function approve(address spender,uint256 amount)',
  'function setApprovalForAll(address operator,bool approved)',
  'function approve(address token,address spender,uint160 amount,uint48 expiration)',
  'function deposit()',
  'function withdraw(uint256 amount)',
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params)',
  'function multicall(uint256 deadline,bytes[] data)',
  'function unwrapWETH9(uint256 amountMinimum,address recipient)',
  'function execute(bytes commands,bytes[] inputs,uint256 deadline)',
]);
const pad = a => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const word = n => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const transferLog = (token, from, to, amount) => ({ address: token, topics: [TOPICS.transfer, pad(from), pad(to)], data: word(amount) });
const approvalLog = (token, owner, spender, amount) => ({ address: token, topics: [TOPICS.approval, pad(owner), pad(spender)], data: word(amount) });
const UNLIMITED = 2n ** 256n - 1n;
const ctx = { own: ME, saved: [{ address: FRIEND, label: 'Savings' }] };
const tx = (to, data, logs, over = {}) => ({ hash: HASH, chainId: 84532, checkedAt: Date.UTC(2026, 11, 11, 12), found: true, from: ME, to, value: 0n, nonce: 1, type: 2, selector: data.slice(0, 10), input: data.toLowerCase(), authorizations: [], status: 'success', block: 10, fee: 1000n, logs, logsCut: false, tokens: {}, ...over });
const checks = f => compareRequest(f, decodeEvents(f.logs), NET, ctx);

test('a USDC send that arrived exactly as asked is confirmed', () => {
  const f = tx(USDC, I.encodeFunctionData('transfer', [FRIEND, 5_000_000n]), [transferLog(USDC, ME, FRIEND, 5_000_000n)]);
  const c = checks(f);
  assert.equal(c.length, 1); assert.equal(c[0].level, 'safe');
  assert.match(c[0].text, /Happened as asked: 5 test USDC went to .*Savings/);
  const r = explainTransaction(f, NET, ctx);
  assert.deepEqual(r.request.checks, c);
  assert.notEqual(r.level, 'danger');
  assert.match(txText(r, f, NET), /Did it happen as asked\?\n {2}✓ Happened as asked/);
});

test('a token that records no transfer, keeps a fee or redirects it is called out', () => {
  const data = I.encodeFunctionData('transfer', [FRIEND, 1000n]);
  const none = checks(tx(ODD, data, []));
  assert.equal(none[0].level, 'caution'); assert.match(none[0].text, /recorded no transfer/); assert.equal(none[0].token, ODD);
  const fee = checks(tx(ODD, data, [transferLog(ODD, ME, FRIEND, 950n)]));
  assert.equal(fee[0].level, 'caution'); assert.match(fee[0].text, /fee on every transfer/);
  const redirected = checks(tx(ODD, data, [transferLog(ODD, ME, STRANGER, 1000n)]));
  assert.ok(redirected.some(x => x.level === 'danger' && /although you asked/.test(x.text)));
  const more = checks(tx(ODD, data, [transferLog(ODD, ME, FRIEND, 1000n), transferLog(ODD, ME, STRANGER, 5000n)]));
  assert.ok(more.some(x => x.level === 'danger' && /More left your wallet/.test(x.text)));
  const r = explainTransaction(tx(ODD, data, [transferLog(ODD, ME, STRANGER, 1000n)]), NET, ctx);
  assert.equal(r.level, 'danger');
  assert.ok(r.actions.includes('emergency') && r.actions.includes('permissions'));
  assert.ok(r.advice.some(a => /not what you asked for/.test(a)));
});

test('an approve with no Approval record points to a fake token; a different spender is an emergency', () => {
  const data = I.encodeFunctionData('approve(address,uint256)', [ROUTER, 1_000_000n]);
  const fake = explainTransaction(tx(ODD, data, []), NET, ctx);
  assert.match(fake.request.checks[0].text, /recorded no spending permission.*fake or broken/);
  assert.equal(fake.level, 'caution'); assert.equal(fake.token, ODD); assert.ok(fake.actions.includes('token'));
  const ok = checks(tx(USDC, data, [approvalLog(USDC, ME, ROUTER, 1_000_000n)]));
  assert.equal(ok[0].level, 'safe'); assert.match(ok[0].text, /may spend 1 test USDC/);
  const other = checks(tx(USDC, data, [approvalLog(USDC, ME, STRANGER, 1_000_000n)]));
  assert.equal(other[0].level, 'danger');
  const differs = checks(tx(USDC, data, [approvalLog(USDC, ME, ROUTER, UNLIMITED)]));
  assert.equal(differs[0].level, 'caution'); assert.match(differs[0].text, /no limit.*not the 1 test USDC/);
  const revoke = checks(tx(USDC, I.encodeFunctionData('approve(address,uint256)', [STRANGER, 0n]), [approvalLog(USDC, ME, STRANGER, 0n)]));
  assert.equal(revoke[0].level, 'safe'); assert.match(revoke[0].text, /can no longer spend/);
  const unlimited = checks(tx(USDC, I.encodeFunctionData('approve(address,uint256)', [ROUTER, UNLIMITED]), [approvalLog(USDC, ME, ROUTER, 2n ** 255n)]));
  assert.equal(unlimited[0].level, 'safe', 'both unlimited');
});

test('approve-all, Permit2 and WETH wrap/unwrap are compared with their records', () => {
  const col = ODD;
  const afa = (op, on) => ({ address: col, topics: [TOPICS.approvalForAll, pad(ME), pad(op)], data: word(on ? 1 : 0) });
  const revokeAll = I.encodeFunctionData('setApprovalForAll', [STRANGER, false]);
  assert.equal(checks(tx(col, revokeAll, [afa(STRANGER, false)]))[0].level, 'safe');
  assert.equal(checks(tx(col, revokeAll, [afa(STRANGER, true)]))[0].level, 'caution');
  assert.equal(checks(tx(col, revokeAll, [afa(ODD, false)]))[0].level, 'danger');
  assert.match(checks(tx(col, revokeAll, []))[0].text, /no change of control/);

  const p2 = I.encodeFunctionData('approve(address,address,uint160,uint48)', [USDC, ROUTER, 5_000_000n, 1_900_000_000]);
  const p2log = sp => ({ address: PERMIT2, topics: [TOPICS.permit2Approval, pad(ME), pad(USDC), pad(sp)], data: `0x${word(5_000_000n).slice(2)}${word(1_900_000_000).slice(2)}` });
  assert.equal(checks(tx(PERMIT2, p2, [p2log(ROUTER)]))[0].level, 'safe');
  assert.equal(checks(tx(PERMIT2, p2, [p2log(STRANGER)]))[0].level, 'danger');
  assert.match(checks(tx(ODD, p2, []))[0].text, /not Permit2/);

  const wrap = amount => ({ address: WETH, topics: [TOPICS.deposit, pad(ME)], data: word(amount) });
  const unwrap = amount => ({ address: WETH, topics: [TOPICS.withdrawal, pad(ME)], data: word(amount) });
  const dep = I.encodeFunctionData('deposit', []);
  assert.equal(checks(tx(WETH, dep, [wrap(10n ** 16n)], { value: 10n ** 16n }))[0].level, 'safe');
  assert.equal(checks(tx(WETH, dep, [wrap(10n ** 15n)], { value: 10n ** 16n }))[0].level, 'danger');
  assert.deepEqual(checks(tx(ODD, dep, [], { value: 10n ** 16n })), [], 'deposit() on another contract means anything');
  const wd = I.encodeFunctionData('withdraw', [10n ** 16n]);
  assert.match(checks(tx(WETH, wd, [unwrap(10n ** 16n)]))[0].text, /internal transfer/);
  assert.equal(checks(tx(WETH, wd, []))[0].level, 'caution');
});

test('a FYNX router swap: enough arrived, less than the minimum, or ETH paid out through an unwrap', () => {
  const params = (recipient, min) => ({ tokenIn: USDC, tokenOut: WETH, fee: 500, recipient, amountIn: 10_000_000n, amountOutMinimum: min, sqrtPriceLimitX96: 0n });
  const swap = I.encodeFunctionData('exactInputSingle', [params(ME, 10n ** 15n)]);
  const data = I.encodeFunctionData('multicall', [1_900_000_000, [swap]]);
  const paid = transferLog(USDC, ME, STRANGER, 10_000_000n);
  const good = checks(tx(ROUTER, data, [paid, transferLog(WETH, STRANGER, ME, 2n * 10n ** 15n)]));
  assert.equal(good.length, 1); assert.equal(good[0].level, 'safe'); assert.match(good[0].text, /0\.002 test WETH arrived in your wallet, at least the 0\.001/);
  const short = checks(tx(ROUTER, data, [paid, transferLog(WETH, STRANGER, ME, 10n ** 14n)]));
  assert.equal(short[0].level, 'danger', 'WETH takes no fee, so a short payout is impossible with a genuine router');
  const over = checks(tx(ROUTER, data, [transferLog(USDC, ME, STRANGER, 20_000_000n), transferLog(WETH, STRANGER, ME, 2n * 10n ** 15n)]));
  assert.ok(over.some(x => x.level === 'danger' && /More left your wallet than the swap allowed/.test(x.text)));
  // Paying out ETH: the router unwraps WETH; the ETH itself is an internal transfer.
  const toEth = I.encodeFunctionData('multicall', [1_900_000_000, [I.encodeFunctionData('exactInputSingle', [params('0x0000000000000000000000000000000000000000', 10n ** 15n)]), I.encodeFunctionData('unwrapWETH9', [10n ** 15n, ME])]]);
  const unwrapLog = amount => ({ address: WETH, topics: [TOPICS.withdrawal, pad(ROUTER)], data: word(amount) });
  assert.equal(checks(tx(ROUTER, toEth, [paid, unwrapLog(2n * 10n ** 15n)]))[0].level, 'safe');
  assert.equal(checks(tx(ROUTER, toEth, [paid, unwrapLog(10n ** 14n)]))[0].level, 'danger');
  assert.equal(checks(tx(ROUTER, toEth, [paid]))[0].level, 'caution');
  // A token FYNX does not pin, through the real router, paying out short: most likely a fee-on-transfer token.
  const oddSwap = I.encodeFunctionData('exactInputSingle', [{ ...params(ME, 1000n), tokenOut: ODD }]);
  const feeTok = checks(tx(ROUTER, oddSwap, [paid, transferLog(ODD, STRANGER, ME, 990n)]));
  assert.equal(feeTok[0].level, 'caution'); assert.match(feeTok[0].text, /fee on every transfer/); assert.equal(feeTok[0].token, ODD);
});

test('a Uniswap Universal Router swap paid to you (MSG_SENDER) is compared with its minimum', () => {
  const coder = AbiCoder.defaultAbiCoder();
  const path = solidityPacked(['address', 'uint24', 'address'], [NET.usdc, 500, NET.weth]);
  const input = coder.encode(['address', 'uint256', 'uint256', 'bytes', 'bool'], ['0x0000000000000000000000000000000000000001', 10_000_000n, 10n ** 15n, path, true]);
  const ur = '0x492e6456d9528771018deb9e87ef7750ef184104';
  const data = I.encodeFunctionData('execute', ['0x00', [input], 1_900_000_000]);
  const paid = transferLog(USDC, ME, STRANGER, 10_000_000n);
  const ok = checks(tx(ur, data, [paid, transferLog(WETH, STRANGER, ME, 2n * 10n ** 15n)]));
  assert.equal(ok[0].level, 'safe');
  const short = checks(tx(ur, data, [paid, transferLog(WETH, STRANGER, ME, 1n)]));
  assert.equal(short[0].level, 'danger');
  // A v4 step (not read) means no comparison rather than a wrong one.
  assert.deepEqual(checks(tx(ur, I.encodeFunctionData('execute', ['0x10', ['0x'], 1_900_000_000]), [])), []);
});

test('only confirmed transactions the wallet sent itself are compared; the page shows the list', () => {
  const data = I.encodeFunctionData('transfer', [FRIEND, 1000n]);
  assert.deepEqual(checks(tx(ODD, data, [], { status: 'failed' })), []);
  assert.deepEqual(checks(tx(ODD, data, [], { status: 'pending' })), []);
  assert.deepEqual(checks(tx(ODD, data, [], { from: STRANGER })), []);
  assert.deepEqual(compareRequest(tx(ODD, data, []), [], NET, {}), [], 'no wallet to look at');
  assert.deepEqual(checks(tx(ODD, '0x12345678', [])), []);
  const failed = explainTransaction(tx(ODD, data, [], { status: 'failed' }), NET, ctx);
  assert.deepEqual(failed.request.checks, []);
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  for (const x of ['xc-match-box', 'xc-match']) assert.ok(html.includes(`id="${x}"`), x);
  assert.match(html, /Did it happen as asked\?/);
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  assert.match(app, /show\('#xc-match-box', checks\.length > 0\)/);
});
