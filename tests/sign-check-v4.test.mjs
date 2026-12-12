// Signature check and Transaction check read Uniswap v4 swaps inside the Universal Router (command V4_SWAP): the
// actions, what you pay, what you get at least and where it goes, fees, hooks, and payouts to someone else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Interface, AbiCoder } from 'ethers';
import { explainRequest, readUniversal, readV4, summarizeV4, universalV4Example, explainMarkdown, UNIVERSAL_ROUTERS, V4_DYNAMIC_FEE } from '../wallet-src/sign-check.js';
import { compareRequest, decodeEvents, TOPICS } from '../wallet-src/tx-explain.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const OWN = '0x1111111111111111111111111111111111111111';
const STRANGER = '0x9999999999999999999999999999999999999999';
const FEE_TAKER = '0x7777777777777777777777777777777777777777';
const HOOK = '0x4444444444444444444444444444444444440080';
const SENDER = '0x0000000000000000000000000000000000000001';
const ROUTER_SELF = '0x0000000000000000000000000000000000000002';
const ETH = '0x0000000000000000000000000000000000000000';
const ctx = { own: OWN, saved: [], chainId: 84532 };
const NET = NETWORKS[84532];
const UR = UNIVERSAL_ROUTERS[84532].routers['2.0'];
const IFACE = new Interface(['function execute(bytes commands,bytes[] inputs,uint256 deadline)']);
const coder = AbiCoder.defaultAbiCoder();
const KEY = '(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)';
const PATH = '(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[]';
const deadline = BigInt(NOW / 1000 + 1800);

// v4 actions (Uniswap v4-periphery Actions.sol)
const A = { inSingle: 0x06, in: 0x07, outSingle: 0x08, settle: 0x0b, settleAll: 0x0c, take: 0x0e, takeAll: 0x0f, portion: 0x10, clearOrTake: 0x13, sweep: 0x14, unwrap: 0x16, mint: 0x02 };
const key = (c0, c1, fee = 500, hooks = ETH) => ({ currency0: c0, currency1: c1, fee, tickSpacing: 10, hooks });
const P = {
  inSingle: (k, zeroForOne, amountIn, amountOutMinimum) => coder.encode([`(${KEY} poolKey,bool zeroForOne,uint128 amountIn,uint128 amountOutMinimum,bytes hookData)`], [{ poolKey: k, zeroForOne, amountIn, amountOutMinimum, hookData: '0x' }]),
  outSingle: (k, zeroForOne, amountOut, amountInMaximum) => coder.encode([`(${KEY} poolKey,bool zeroForOne,uint128 amountOut,uint128 amountInMaximum,bytes hookData)`], [{ poolKey: k, zeroForOne, amountOut, amountInMaximum, hookData: '0x' }]),
  in: (currencyIn, hops, amountIn, amountOutMinimum) => coder.encode([`(address currencyIn,${PATH} path,uint128 amountIn,uint128 amountOutMinimum)`], [{ currencyIn, path: hops.map(([c, fee, hooks = ETH]) => ({ intermediateCurrency: c, fee, tickSpacing: 10, hooks, hookData: '0x' })), amountIn, amountOutMinimum }]),
  settle: (t, amount, user) => coder.encode(['address', 'uint256', 'bool'], [t, amount, user]),
  settleAll: (t, max) => coder.encode(['address', 'uint256'], [t, max]),
  take: (t, to, amount) => coder.encode(['address', 'address', 'uint256'], [t, to, amount]),
  takeAll: (t, min) => coder.encode(['address', 'uint256'], [t, min]),
  portion: (t, to, bips) => coder.encode(['address', 'address', 'uint256'], [t, to, bips]),
  clearOrTake: (t, max) => coder.encode(['address', 'uint256'], [t, max]),
  unwrap: amount => coder.encode(['uint256'], [amount]),
};
const v4 = list => coder.encode(['bytes', 'bytes[]'], [`0x${list.map(([c]) => c.toString(16).padStart(2, '0')).join('')}`, list.map(([, p]) => p)]);
const exec = (commands, inputs, value = '0x0') => JSON.stringify({ to: UR, data: IFACE.encodeFunctionData('execute', [commands, inputs, deadline]), value, chainId: 84532 });
const usdcEth = key(ETH, NET.usdc);

test('a V4_SWAP input is read action by action; anything else is not a v4 list', () => {
  const input = v4([[A.inSingle, P.inSingle(usdcEth, false, 25_000_000n, 10n ** 15n)], [A.settleAll, P.settleAll(NET.usdc, 25_000_000n)], [A.takeAll, P.takeAll(ETH, 10n ** 15n)]]);
  const actions = readV4(input);
  assert.deepEqual(actions.map(a => a.kind), ['in-single', 'settle-all', 'take-all']);
  const steps = readUniversal('0x10', [input]);
  assert.equal(steps[0].kind, 'v4'); assert.equal(steps[0].actions.length, 3);
  assert.equal(readV4('0x'), null);
  assert.equal(readV4(coder.encode(['bytes', 'bytes[]'], ['0x0606', [P.settleAll(NET.usdc, 1n)]])), null, 'one parameter set per action');
  const s = summarizeV4(actions);
  assert.deepEqual(s.output, { token: ETH, min: 10n ** 15n, to: SENDER, take: s.takes[0] });
  assert.deepEqual(s.paidIn, [{ token: NET.usdc.toLowerCase(), amount: 25_000_000n, atMost: false }]);
});

test('Uniswap app v4 swap USDC → ETH paid to you looks as expected', () => {
  const r = explainRequest(exec('0x10', [v4([[A.inSingle, P.inSingle(usdcEth, false, 25_000_000n, 10n ** 15n)], [A.settleAll, P.settleAll(NET.usdc, 25_000_000n)], [A.takeAll, P.takeAll(ETH, 10n ** 15n)]])]), ctx, NOW);
  assert.equal(r.level, 'safe', JSON.stringify(r.flags));
  assert.equal(r.verdict, 'A Uniswap swap');
  assert.match(r.what, /Swaps 25 USDC \(test token\) for at least 0\.001 ETH, sent to you/);
  const facts = Object.fromEntries(r.facts);
  assert.match(facts['Step 1'], /Uniswap v4: 3 action/);
  assert.match(facts['Step 1.1'], /USDC → ETH \(v4, 0\.05% pool\): pay 25 USDC/);
  assert.match(facts['Step 1.2'], /Pay at most 25 USDC .* from your wallet \(through Permit2\)/);
  assert.match(facts['Step 1.3'], /Send the ETH to you — at least 0\.001 ETH/);
  assert.match(explainMarkdown(r, { date: '2026-12-12' }), /Looks as expected: A Uniswap swap/);
});

test('ETH → USDC through v4 with an app fee (TAKE_PORTION) and a hooked pool', () => {
  const hooked = key(ETH, NET.usdc, V4_DYNAMIC_FEE, HOOK);
  const r = explainRequest(exec('0x10', [v4([
    [A.inSingle, P.inSingle(hooked, true, 10n ** 16n, 30_000_000n)],
    [A.settleAll, P.settleAll(ETH, 10n ** 16n)],
    [A.portion, P.portion(NET.usdc, FEE_TAKER, 25n)],
    [A.takeAll, P.takeAll(NET.usdc, 29_900_000n)],
  ])], '0x2386f26fc10000'), ctx, NOW);
  assert.equal(r.level, 'safe', JSON.stringify(r.flags));
  const facts = Object.fromEntries(r.facts);
  assert.match(facts['You pay'], /^0\.01 ETH sent with it$/, 'ETH settled from the value is not counted twice');
  assert.match(facts['You get at least'], /29\.925 USDC/, 'swap minimum after the 0.25% fee beats the take minimum');
  assert.match(facts['Fee taken'], /0\.25% to 0x7777…7777/);
  assert.match(facts['Step 1.1'], /fee set by the pool’s hook, pool with a hook/);
  assert.ok(r.flags.some(f => f.level === 'info' && /hook/.test(f.text) && /0x4444…0080/.test(f.text)));
});

test('a fake v4 swap: output to a stranger, no minimum, tokens given up, extra payouts', () => {
  const ex = explainRequest(universalV4Example(84532, NOW), ctx, NOW);
  assert.equal(ex.level, 'danger');
  assert.ok(ex.flags.some(f => /not yours/.test(f.text)));
  assert.ok(ex.flags.some(f => /no minimum/.test(f.text)));
  assert.equal(JSON.parse(universalV4Example(8453, NOW)).chainId, 8453);
  assert.equal(JSON.parse(universalV4Example(1, NOW)).chainId, 84532, 'a network FYNX does not support falls back to Base Sepolia');
  // Output fine, but a second TAKE sends the leftover input to a stranger.
  const extra = explainRequest(exec('0x10', [v4([
    [A.outSingle, P.outSingle(usdcEth, false, 10n ** 15n, 30_000_000n)],
    [A.settle, P.settle(NET.usdc, 30_000_000n, true)],
    [A.takeAll, P.takeAll(ETH, 10n ** 15n)],
    [A.take, P.take(NET.usdc, STRANGER, 0n)],
  ])]), ctx, NOW);
  assert.equal(extra.level, 'danger');
  assert.ok(extra.flags.some(f => /It also sends whatever is left of USDC to 0x9999…9999/.test(f.text)));
  assert.match(Object.fromEntries(extra.facts)['You pay'], /30 USDC/);
  // CLEAR_OR_TAKE on the output: small payouts are forfeited.
  const clear = explainRequest(exec('0x10', [v4([
    [A.inSingle, P.inSingle(usdcEth, false, 25_000_000n, 10n ** 15n)],
    [A.settleAll, P.settleAll(NET.usdc, 25_000_000n)],
    [A.clearOrTake, P.clearOrTake(ETH, 10n ** 18n)],
    [A.takeAll, P.takeAll(ETH, 0n)],
  ])]), ctx, NOW);
  assert.ok(clear.flags.some(f => f.level === 'danger' && /given up instead of paid to you/.test(f.text)));
  // A liquidity action is not part of a swap: a caution, not a guess.
  const odd = explainRequest(exec('0x10', [v4([[A.mint, '0x']])]), ctx, NOW);
  assert.equal(odd.level, 'caution');
  assert.match(Object.fromEntries(odd.facts)['Step 1.1'], /opening a liquidity position/);
});

test('multi-hop v4 swap taken by the router, unwrapped and swept to you', () => {
  const r = explainRequest(exec('0x100c', [
    v4([[A.in, P.in(NET.usdc, [[STRANGER, 3000], [NET.weth, 500]], 25_000_000n, 10n ** 15n)], [A.settleAll, P.settleAll(NET.usdc, 25_000_000n)], [A.take, P.take(NET.weth, ROUTER_SELF, 0n)]]),
    coder.encode(['address', 'uint256'], [SENDER, 10n ** 15n]),
  ]), ctx, NOW);
  assert.equal(r.level, 'safe', JSON.stringify(r.flags));
  assert.match(r.what, /at least 0\.001 ETH, sent to you/);
  assert.match(Object.fromEntries(r.facts)['Step 1.1'], /USDC → 0x9999…9999 → WETH \(v4, 0\.3% pool, 0\.05% pool\)/);
});

// ---- Transaction check: did the v4 swap happen as asked? ----
const ME = '0x5a3c00000000000000000000000000000000b7e9';
const POOL_MANAGER = '0x5555555555555555555555555555555555555555'; // stands in for the pool manager
const pad = a => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const word = n => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const transferLog = (token, from, to, amount) => ({ address: token, topics: [TOPICS.transfer, pad(from), pad(to)], data: word(amount) });
const tx = (data, logs, over = {}) => ({ hash: `0x${'cd'.repeat(32)}`, chainId: 84532, checkedAt: NOW, found: true, from: ME, to: UR.toLowerCase(), value: 0n, nonce: 1, type: 2, selector: data.slice(0, 10), input: data.toLowerCase(), authorizations: [], status: 'success', block: 10, fee: 1000n, logs, logsCut: false, tokens: {}, ...over });
const checks = f => compareRequest(f, decodeEvents(f.logs), NET, { own: ME });

test('Transaction check compares a v4 swap with its minimum', () => {
  const data = IFACE.encodeFunctionData('execute', ['0x10', [v4([[A.inSingle, P.inSingle(key(NET.usdc, NET.weth), true, 10_000_000n, 10n ** 15n)], [A.settleAll, P.settleAll(NET.usdc, 10_000_000n)], [A.takeAll, P.takeAll(NET.weth, 10n ** 15n)]])], 1_900_000_000]);
  const usdc = NET.usdc.toLowerCase(), weth = NET.weth.toLowerCase();
  const paid = transferLog(usdc, ME, POOL_MANAGER, 10_000_000n);
  const ok = checks(tx(data, [paid, transferLog(weth, POOL_MANAGER, ME, 2n * 10n ** 15n)]));
  assert.equal(ok[0].level, 'safe'); assert.match(ok[0].text, /arrived in your wallet, at least/);
  assert.equal(checks(tx(data, [paid, transferLog(weth, POOL_MANAGER, ME, 1n)]))[0].level, 'danger');
  const over = checks(tx(data, [transferLog(usdc, ME, POOL_MANAGER, 20_000_000n), transferLog(weth, POOL_MANAGER, ME, 2n * 10n ** 15n)]));
  assert.ok(over.some(x => x.level === 'danger' && /More left your wallet/.test(x.text)));
  // ETH paid out by a v4 pool is plain ETH: no WETH unwrap to look for, so the check points to internal transactions.
  const toEth = IFACE.encodeFunctionData('execute', ['0x10', [v4([[A.inSingle, P.inSingle(usdcEth, false, 10_000_000n, 10n ** 15n)], [A.settleAll, P.settleAll(NET.usdc, 10_000_000n)], [A.takeAll, P.takeAll(ETH, 10n ** 15n)]])], 1_900_000_000]);
  const eth = checks(tx(toEth, [paid]));
  assert.equal(eth.length, 1); assert.equal(eth[0].level, 'info'); assert.match(eth[0].text, /at least 0\.001 test ETH, to your wallet.*internal transactions/);
  // Unreadable or non-swap v4 steps mean no comparison rather than a wrong one.
  assert.deepEqual(checks(tx(IFACE.encodeFunctionData('execute', ['0x10', [v4([[A.mint, '0x']])], 1_900_000_000]), [])), []);
});

test('the page offers the v4 example and says v4 pools are read', () => {
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  assert.ok(html.includes('id="sc-example-v4"'));
  assert.match(html, /including Uniswap v4 pools/);
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  assert.match(app, /universalV4Example\(/);
});
