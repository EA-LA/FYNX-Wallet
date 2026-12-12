// Signature check and Transaction check read every Uniswap SwapRouter02 swap kind and bundles of several swaps in
// one multicall: multi-pool routes (exactInput / exactOutput), exact-amount-out swaps, Uniswap v2 pools, tokens held by
// the router between steps, unwrap / sweep payouts, refund of leftover ETH, and split routes paying the same token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, solidityPacked } from 'ethers';
import { explainRequest, readRouterSwaps, explainMarkdown } from '../wallet-src/sign-check.js';
import { compareRequest, decodeEvents, describeCall, TOPICS } from '../wallet-src/tx-explain.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const NET = NETWORKS[84532];
const USDC = NET.usdc.toLowerCase();
const WETH = NET.weth.toLowerCase();
const ROUTER = NET.router.toLowerCase();
const ODD = '0x7777000000000000000000000000000000008888';
const ME = '0x5a3c00000000000000000000000000000000b7e9';
const FRIEND = '0x1111000000000000000000000000000000002222';
const STRANGER = '0x9e1d00000000000000000000000000000000c0de';
const SENDER = '0x0000000000000000000000000000000000000001';
const SELF = '0x0000000000000000000000000000000000000002';
const ZERO = '0x0000000000000000000000000000000000000000';
const R = new Interface([
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params)',
  'function exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum) params)',
  'function exactOutputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountOut,uint256 amountInMaximum,uint160 sqrtPriceLimitX96) params)',
  'function exactOutput((bytes path,address recipient,uint256 amountOut,uint256 amountInMaximum) params)',
  'function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,address[] path,address to)',
  'function swapTokensForExactTokens(uint256 amountOut,uint256 amountInMax,address[] path,address to)',
  'function multicall(uint256 deadline,bytes[] data)',
  'function multicall(bytes32 previousBlockhash,bytes[] data)',
  'function multicall(bytes[] data)',
  'function unwrapWETH9(uint256 amountMinimum,address recipient)',
  'function unwrapWETH9(uint256 amountMinimum)',
  'function sweepToken(address token,uint256 amountMinimum,address recipient)',
  'function refundETH()',
  'function transfer(address to,uint256 amount)',
]);
const DEADLINE = BigInt(NOW / 1000 + 600);
const multi = calls => R.encodeFunctionData('multicall(uint256,bytes[])', [DEADLINE, calls]);
const inSingle = (tin, tout, recipient, amountIn, min, fee = 500) => R.encodeFunctionData('exactInputSingle', [[tin, tout, fee, recipient, amountIn, min, 0]]);
const path = (...hops) => solidityPacked(hops.map((_, i) => (i % 2 ? 'uint24' : 'address')), hops);
const ask = (data, value = 0n, to = ROUTER) => explainRequest(JSON.stringify({ to, data, value: `0x${value.toString(16)}`, chainId: 84532 }), { own: ME, saved: [{ address: FRIEND, label: 'Savings' }], chainId: 84532 }, NOW);

test('reader: a two-hop route, an exact-out swap, v2 pools and router conventions', () => {
  const b = readRouterSwaps([R.encodeFunctionData('exactInput', [[path(USDC, 500, ODD, 3000, WETH), SENDER, 10_000_000n, 10n ** 15n]])], ROUTER);
  assert.equal(b.swaps, 1);
  assert.deepEqual(b.steps[0].route, [USDC, ODD, WETH]);
  assert.deepEqual(b.steps[0].fees, [500, 3000]);
  assert.deepEqual(b.paidIn, [{ token: USDC, amount: 10_000_000n, atMost: false }]);
  assert.deepEqual(b.payouts, [{ token: WETH, min: 10n ** 15n, to: SENDER }]);
  // exactOutput's path is written from the token you get back to the token you pay.
  const out = readRouterSwaps([R.encodeFunctionData('exactOutput', [[path(WETH, 500, USDC), ME, 10n ** 15n, 3_000_000n]])], ROUTER);
  assert.deepEqual(out.steps[0].route, [USDC, WETH]);
  assert.deepEqual(out.paidIn, [{ token: USDC, amount: 3_000_000n, atMost: true }]);
  assert.deepEqual(out.payouts, [{ token: WETH, min: 10n ** 15n, to: ME }]);
  const v2 = readRouterSwaps([R.encodeFunctionData('swapExactTokensForTokens', [5_000_000n, 7n, [USDC, ODD], SENDER])], ROUTER);
  assert.equal(v2.steps[0].pools, 'v2');
  assert.deepEqual(v2.payouts, [{ token: ODD, min: 7n, to: SENDER }]);
  // A v3 swap to 0x0, to 0x…02 or to the router's own address all leave the tokens in the router.
  for (const holder of [ZERO, SELF, ROUTER]) {
    const h = readRouterSwaps([inSingle(USDC, WETH, holder, 1n, 5n)], ROUTER);
    assert.deepEqual(h.payouts, []); assert.deepEqual(h.left, [{ token: WETH, amount: 5n }]);
  }
  assert.equal(readRouterSwaps(['0xdeadbeef', R.encodeFunctionData('multicall(bytes[])', [[]])], ROUTER).unknown, 2);
});

test('reader: tokens follow the router through the steps (hop, unwrap, sweep, split route)', () => {
  // USDC → WETH kept by the router, then all of it (amount 0 = CONTRACT_BALANCE) swapped on to ODD and paid to you.
  const hop = readRouterSwaps([inSingle(USDC, WETH, SELF, 10_000_000n, 10n ** 15n), inSingle(WETH, ODD, SENDER, 0n, 900n)], ROUTER);
  assert.equal(hop.swaps, 2);
  assert.deepEqual(hop.paidIn, [{ token: USDC, amount: 10_000_000n, atMost: false }], 'the second swap spends what the router holds, not your WETH');
  assert.deepEqual(hop.payouts, [{ token: ODD, min: 900n, to: SENDER }]);
  assert.deepEqual(hop.left, []);
  // Unwrap pays out the larger of its own minimum and what the swap guaranteed; the one-argument unwrap pays the sender.
  const eth = readRouterSwaps([inSingle(USDC, WETH, ROUTER, 10_000_000n, 2n * 10n ** 15n), R.encodeFunctionData('unwrapWETH9(uint256)', [10n ** 15n])], ROUTER);
  assert.deepEqual(eth.payouts, [{ token: 'eth', min: 2n * 10n ** 15n, to: SENDER }]);
  const swept = readRouterSwaps([inSingle(WETH, USDC, SELF, 10n ** 15n, 2_000_000n), R.encodeFunctionData('sweepToken', [USDC, 2_500_000n, FRIEND])], ROUTER);
  assert.deepEqual(swept.payouts, [{ token: USDC, min: 2_500_000n, to: FRIEND.toLowerCase() }]);
  // Split route: the same pair through two pools, both paid to you, is one payout with the minimums added.
  const split = readRouterSwaps([inSingle(USDC, WETH, SENDER, 6_000_000n, 6n, 500), inSingle(USDC, WETH, SENDER, 4_000_000n, 4n, 3000)], ROUTER);
  assert.deepEqual(split.paidIn, [{ token: USDC, amount: 10_000_000n, atMost: false }]);
  assert.deepEqual(split.payouts, [{ token: WETH, min: 10n, to: SENDER }]);
  const refund = readRouterSwaps([R.encodeFunctionData('exactOutputSingle', [[WETH, USDC, 500, SENDER, 2_000_000n, 10n ** 15n, 0]]), R.encodeFunctionData('refundETH', [])], ROUTER);
  assert.equal(refund.refund, true);
});

test('Signature check: a multi-pool route on FYNX\'s router paid to you looks as expected, with the route listed', () => {
  const r = ask(multi([R.encodeFunctionData('exactInput', [[path(USDC, 500, WETH), SENDER, 10_000_000n, 10n ** 15n]]), R.encodeFunctionData('exactInput', [[path(USDC, 3000, ODD, 500, WETH), SENDER, 5_000_000n, 4n * 10n ** 14n]])]));
  assert.equal(r.level, 'safe');
  assert.equal(r.verdict, '2 swaps in one');
  assert.match(r.what, /^2 swaps in one transaction: Swaps 15 USDC \(test token\) for at least 0\.0014 WETH, paid to you/);
  const steps = r.facts.filter(([k]) => /^Step/.test(k)).map(([, v]) => v);
  assert.equal(steps.length, 2);
  assert.match(steps[0], /USDC → WETH \(0\.05% pool\): 10 USDC .* in, at least 0\.001 WETH out/);
  assert.match(steps[1], /USDC → 0x7777…8888 → WETH \(0\.3% pool, 0\.05% pool\)/);
  assert.ok(r.facts.some(([k]) => k === 'Must happen before'));
  assert.match(explainMarkdown(r, { date: '2026-12-12' }), /Step 2: USDC → 0x7777…8888 → WETH/);
});

test('Signature check: exact-out, v2, ETH payouts and the refund step', () => {
  const out = ask(multi([R.encodeFunctionData('exactOutputSingle', [[WETH, USDC, 500, SENDER, 2_000_000n, 10n ** 15n, 0]]), R.encodeFunctionData('refundETH', [])]), 10n ** 15n);
  assert.equal(out.level, 'safe');
  assert.match(out.what, /Swaps at most 0\.001 ETH for at least 2 USDC/);
  assert.ok(out.facts.some(([k, v]) => k === 'Leftover ETH' && /returned to you/.test(v)));
  assert.ok(out.facts.some(([k, v]) => k === 'Route' && /exactly 2 USDC .* out, at most 0\.001 WETH in/.test(v)));
  // The same exact-out swap paid with ETH but without the refund step leaves the extra ETH in the router.
  const noRefund = ask(multi([R.encodeFunctionData('exactOutputSingle', [[WETH, USDC, 500, SENDER, 2_000_000n, 10n ** 15n, 0]])]), 10n ** 15n);
  assert.equal(noRefund.level, 'caution');
  assert.ok(noRefund.flags.some(f => /refund ETH/.test(f.text)));
  const v2 = ask(R.encodeFunctionData('swapTokensForExactTokens', [2_000_000n, 10n ** 15n, [WETH, USDC], ME]));
  assert.ok(v2.facts.some(([k, v]) => k === 'Route' && /Uniswap v2 pools/.test(v)));
  const toEth = ask(multi([inSingle(USDC, WETH, ZERO, 10_000_000n, 10n ** 15n), R.encodeFunctionData('unwrapWETH9(uint256,address)', [10n ** 15n, ME])]));
  assert.equal(toEth.level, 'safe');
  assert.match(toEth.what, /for at least 0\.001 ETH, paid to .*your connected wallet/);
});

test('Signature check: dangers in a bundle are still caught', () => {
  // One of two payouts goes to a stranger.
  const stolen = ask(multi([inSingle(USDC, WETH, SENDER, 5_000_000n, 1n), inSingle(USDC, ODD, STRANGER, 5_000_000n, 1n)]));
  assert.equal(stolen.level, 'danger');
  assert.ok(stolen.flags.some(f => /not yours/.test(f.text)));
  assert.ok(stolen.facts.some(([k]) => /^Paid to \(/.test(k)), 'each payout gets its own recipient line');
  // Everything stays in the router.
  const stuck = ask(multi([inSingle(USDC, WETH, SELF, 5_000_000n, 1n)]));
  assert.equal(stuck.level, 'danger');
  assert.ok(stuck.flags.some(f => /Nothing is paid out/.test(f.text)));
  // A hop whose final minimum is 0.
  const noMin = ask(multi([inSingle(USDC, WETH, SELF, 5_000_000n, 10n ** 15n), inSingle(WETH, ODD, SENDER, 0n, 0n)]));
  assert.equal(noMin.level, 'danger');
  assert.ok(noMin.flags.some(f => /no minimum/.test(f.text)));
  // A token left in the router, an unreadable extra step, another router and ETH no step uses.
  const left = ask(multi([inSingle(USDC, WETH, SELF, 5_000_000n, 5n), inSingle(USDC, ODD, SENDER, 5_000_000n, 5n), '0xdeadbeef']), 1n, STRANGER);
  assert.equal(left.level, 'caution');
  assert.ok(left.flags.some(f => /WETH from an earlier step stays in the router/.test(f.text)));
  assert.ok(left.flags.some(f => /1 other thing/.test(f.text)));
  assert.ok(left.flags.some(f => /not the one FYNX uses/.test(f.text)));
  assert.ok(left.flags.some(f => /no step pays with ETH/.test(f.text)));
  // A bundle with no swap at all is still "several actions FYNX cannot read".
  assert.equal(ask(multi([R.encodeFunctionData('refundETH', [])])).verdict, 'Several contract actions in one');
});

// ---- Transaction check: "Did it happen as asked?" for bundles ----
const pad = a => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const word = n => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const transferLog = (token, from, to, amount) => ({ address: token, topics: [TOPICS.transfer, pad(from), pad(to)], data: word(amount) });
const tx = (data, logs, over = {}) => ({ hash: `0x${'cd'.repeat(32)}`, chainId: 84532, checkedAt: NOW, found: true, from: ME, to: ROUTER, value: 0n, nonce: 1, type: 2, selector: data.slice(0, 10), input: data.toLowerCase(), authorizations: [], status: 'success', block: 10, fee: 1000n, logs, logsCut: false, tokens: {}, ...over });
const checks = f => compareRequest(f, decodeEvents(f.logs), NET, { own: ME, saved: [{ address: FRIEND, label: 'Savings' }] });

test('Transaction check: a multi-pool swap and a split route are compared with their minimums once', () => {
  const route = R.encodeFunctionData('exactInput', [[path(USDC, 500, ODD, 3000, WETH), SENDER, 10_000_000n, 10n ** 15n]]);
  const paid = transferLog(USDC, ME, STRANGER, 10_000_000n);
  const good = checks(tx(route, [paid, transferLog(ODD, STRANGER, ROUTER, 50n), transferLog(WETH, STRANGER, ME, 2n * 10n ** 15n)]));
  assert.equal(good.length, 1); assert.equal(good[0].level, 'safe');
  assert.match(good[0].text, /0\.002 test WETH arrived in your wallet, at least the 0\.001/);
  assert.equal(checks(tx(route, [paid, transferLog(WETH, STRANGER, ME, 10n ** 14n)]))[0].level, 'danger');
  // Split route: 6 + 4 USDC in, minimums 6 + 4 units out; paying 10 USDC is not "more than allowed".
  const split = multi([inSingle(USDC, WETH, SENDER, 6_000_000n, 6n, 500), inSingle(USDC, WETH, SENDER, 4_000_000n, 4n, 3000)]);
  const both = checks(tx(split, [transferLog(USDC, ME, STRANGER, 6_000_000n), transferLog(USDC, ME, FRIEND, 4_000_000n), transferLog(WETH, STRANGER, ME, 7n), transferLog(WETH, FRIEND, ME, 5n)]));
  assert.equal(both.length, 1); assert.equal(both[0].level, 'safe');
  const over = checks(tx(split, [transferLog(USDC, ME, STRANGER, 16_000_000n), transferLog(WETH, STRANGER, ME, 12n)]));
  assert.ok(over.some(c => c.level === 'danger' && /More left your wallet than the swap allowed/.test(c.text)));
});

test('Transaction check: two different outputs get one line each; exact-out and v2 swaps are read', () => {
  const two = multi([inSingle(USDC, WETH, SENDER, 5_000_000n, 10n ** 15n), inSingle(USDC, ODD, SENDER, 5_000_000n, 100n)]);
  const c = checks(tx(two, [transferLog(USDC, ME, STRANGER, 10_000_000n), transferLog(WETH, STRANGER, ME, 10n ** 15n), transferLog(ODD, STRANGER, ME, 99n)]));
  assert.equal(c.length, 2);
  assert.equal(c[0].level, 'safe');
  assert.equal(c[1].level, 'caution', 'a token FYNX does not pin paying out short is most likely a fee-on-transfer token');
  const exactOut = R.encodeFunctionData('exactOutputSingle', [[USDC, WETH, 500, ME, 10n ** 15n, 3_000_000n, 0]]);
  const e = checks(tx(exactOut, [transferLog(USDC, ME, STRANGER, 2_900_000n), transferLog(WETH, STRANGER, ME, 10n ** 15n)]));
  assert.deepEqual(e.map(x => x.level), ['safe']);
  assert.ok(checks(tx(exactOut, [transferLog(USDC, ME, STRANGER, 3_100_000n), transferLog(WETH, STRANGER, ME, 10n ** 15n)])).some(x => x.level === 'danger'));
  const v2 = R.encodeFunctionData('swapExactTokensForTokens', [5_000_000n, 10n ** 15n, [USDC, WETH], SENDER]);
  assert.equal(checks(tx(v2, [transferLog(USDC, ME, STRANGER, 5_000_000n), transferLog(WETH, STRANGER, ME, 10n ** 15n)]))[0].level, 'safe');
  // A hop paid out as ETH through the one-argument unwrap.
  const toEth = multi([inSingle(USDC, WETH, ZERO, 10_000_000n, 10n ** 15n), R.encodeFunctionData('unwrapWETH9(uint256)', [10n ** 15n])]);
  const unwrapLog = amount => ({ address: WETH, topics: [TOPICS.withdrawal, pad(ROUTER)], data: word(amount) });
  assert.equal(checks(tx(toEth, [transferLog(USDC, ME, STRANGER, 10_000_000n), unwrapLog(10n ** 15n)]))[0].level, 'safe');
});

test('Transaction check names the SwapRouter02 functions', () => {
  const name = data => describeCall({ to: ROUTER, value: 0n, selector: data.slice(0, 10) }).text;
  assert.match(name(R.encodeFunctionData('exactInput', [[path(USDC, 500, WETH), ME, 1n, 1n]])), /^exactInput: swap on Uniswap through one or more pools/);
  assert.match(name(R.encodeFunctionData('exactOutputSingle', [[USDC, WETH, 500, ME, 1n, 1n, 0]])), /exact amount/);
  assert.match(name(R.encodeFunctionData('swapExactTokensForTokens', [1n, 1n, [USDC, WETH], ME])), /Uniswap v2/);
  assert.match(name(R.encodeFunctionData('refundETH', [])), /return leftover ETH/);
  assert.match(name(R.encodeFunctionData('sweepToken', [USDC, 1n, ME])), /pays? out what the router holds/);
  assert.match(name(R.encodeFunctionData('multicall(bytes32,bytes[])', [`0x${'00'.repeat(32)}`, []])), /several steps/);
});
