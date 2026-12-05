import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, AbiCoder, solidityPacked, MaxUint256 } from 'ethers';
import { explainRequest, knownAddresses, readUniversal, decodeV3Path, cleanDecimals, universalExample, explainMarkdown, UNIVERSAL_ROUTERS, PERMIT2 } from '../wallet-src/sign-check.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const OWN = '0x1111111111111111111111111111111111111111';
const FRIEND = '0x2222222222222222222222222222222222222222';
const STRANGER = '0x9999999999999999999999999999999999999999';
const FEE_TAKER = '0x7777777777777777777777777777777777777777';
const SENDER = '0x0000000000000000000000000000000000000001';
const ROUTER_SELF = '0x0000000000000000000000000000000000000002';
const ctx = { own: OWN, saved: [{ address: FRIEND, label: 'Savings' }], chainId: 84532 };
const NET = NETWORKS[84532];
const UR = UNIVERSAL_ROUTERS[84532].routers['2.0'];
const IFACE = new Interface([
  'function execute(bytes commands,bytes[] inputs,uint256 deadline)',
  'function lockdown((address token,address spender)[] approvals)',
  'function invalidateNonces(address token,address spender,uint48 newNonce)',
  'function transferFrom(address from,address to,uint160 amount,address token)',
]);
const enc = (types, values) => AbiCoder.defaultAbiCoder().encode(types, values);
const SWAP_T = ['address', 'uint256', 'uint256', 'bytes', 'bool'];
const PERMIT_T = ['((address token,uint160 amount,uint48 expiration,uint48 nonce) details,address spender,uint256 sigDeadline)', 'bytes'];
const path = (...parts) => solidityPacked(parts.map((_, i) => (i % 2 ? 'uint24' : 'address')), parts);
const deadline = BigInt(NOW / 1000 + 1800);
const exec = (commands, inputs, value = '0x0', to = UR, dl = deadline) => JSON.stringify({ to, data: IFACE.encodeFunctionData('execute', [commands, inputs, dl]), value, chainId: 84532 });

test('official Universal Routers are named; v3 paths decode token by token', () => {
  const k = knownAddresses(ctx);
  assert.equal(k.get(UR.toLowerCase()).kind, 'uniswap');
  assert.match(k.get(UR.toLowerCase()).label, /Universal Router 2\.0 \(Base Sepolia\)/);
  for (const { routers } of Object.values(UNIVERSAL_ROUTERS)) for (const a of Object.values(routers)) assert.match(a, /^0x[0-9a-fA-F]{40}$/);
  const p = decodeV3Path(path(NET.usdc, 500, NET.weth));
  assert.deepEqual(p.fees, [500]);
  assert.equal(p.tokens[1], NET.weth.toLowerCase());
  assert.equal(decodeV3Path('0x1234'), null);
});

test('Uniswap app swap ETH → USDC: wrap, swap, fee, sweep to you looks as expected', () => {
  const r = explainRequest(exec('0x0b000604', [
    enc(['address', 'uint256'], [ROUTER_SELF, 10n ** 16n]),
    enc(SWAP_T, [ROUTER_SELF, 10n ** 16n, 30000000n, path(NET.weth, 500, NET.usdc), false]),
    enc(['address', 'address', 'uint256'], [NET.usdc, FEE_TAKER, 25n]),
    enc(['address', 'address', 'uint256'], [NET.usdc, SENDER, 29900000n]),
  ], '0x2386f26fc10000'), ctx, NOW);
  assert.equal(r.level, 'safe', JSON.stringify(r.flags));
  assert.equal(r.verdict, 'A Uniswap swap');
  assert.match(r.what, /0\.01 ETH sent with it.*at least 30 USDC \(test token\), sent to you/);
  const facts = Object.fromEntries(r.facts);
  assert.match(facts['Fee taken'], /0\.25% to 0x7777…7777/);
  assert.match(facts['Step 2'], /WETH → USDC \(0\.05% pool\)/);
  assert.match(facts['Must happen before'], /in about 1 hour/);
  assert.equal(r.facts.filter(([k]) => k === 'ETH sent with it').length, 0);
  assert.match(explainMarkdown(r, { date: '2026-12-05' }), /Looks as expected: A Uniswap swap/);
});

test('USDC → ETH with a Permit2 signature and unwrap; unlimited permit is a caution, not a block', () => {
  const permit = [{ token: NET.usdc, amount: (1n << 160n) - 1n, expiration: BigInt(NOW / 1000 + 86400 * 30), nonce: 0n }, UR, deadline];
  const r = explainRequest(exec('0x0a000c', [
    enc(PERMIT_T, [permit, '0x' + '11'.repeat(65)]),
    enc(SWAP_T, [ROUTER_SELF, 25000000n, 7000000000000000n, path(NET.usdc, 500, NET.weth), true]),
    enc(['address', 'uint256'], [SENDER, 7000000000000000n]),
  ]), ctx, NOW);
  assert.equal(r.level, 'caution');
  const facts = Object.fromEntries(r.facts);
  assert.equal(facts['You pay'], '25 USDC (test token)');
  assert.equal(facts['You get at least'], '0.007 ETH');
  assert.match(facts['Paid to'], /you/);
  assert.ok(r.flags.some(f => /no limit on USDC/.test(f.text)));
  assert.ok(r.advice.some(a => /Spending permissions/.test(a)));
});

test('dangerous router transactions: stranger recipient, zero minimum, permit to another spender, high fee, look-alike router', () => {
  const toStranger = explainRequest(exec('0x00', [enc(SWAP_T, [STRANGER, 25000000n, 1n, path(NET.usdc, 500, NET.weth), true])]), ctx, NOW);
  assert.equal(toStranger.level, 'danger');
  assert.ok(toStranger.flags.some(f => /not yours/.test(f.text)));

  const noMin = explainRequest(exec('0x00', [enc(SWAP_T, [SENDER, 25000000n, 0n, path(NET.usdc, 500, NET.weth), true])]), ctx, NOW);
  assert.equal(noMin.level, 'danger');
  assert.ok(noMin.flags.some(f => /no minimum/.test(f.text)));

  const stuck = explainRequest(exec('0x00', [enc(SWAP_T, [ROUTER_SELF, 25000000n, 5n, path(NET.usdc, 500, NET.weth), true])]), ctx, NOW);
  assert.ok(stuck.flags.some(f => /stay in the router/.test(f.text)));

  const permit = [{ token: NET.usdc, amount: 25000000n, expiration: BigInt(NOW / 1000 + 3600), nonce: 0n }, STRANGER, deadline];
  const thief = explainRequest(exec('0x0a', [enc(PERMIT_T, [permit, '0x' + '11'.repeat(65)])]), ctx, NOW);
  assert.equal(thief.level, 'danger');
  assert.ok(thief.flags.some(f => /different contract than the router/.test(f.text)));

  const take = explainRequest(exec('0x02', [enc(['address', 'address', 'uint256'], [NET.usdc, STRANGER, 25000000n])]), ctx, NOW);
  assert.equal(take.level, 'danger');

  const fee = explainRequest(exec('0x0006', [
    enc(SWAP_T, [ROUTER_SELF, 25000000n, 5n, path(NET.usdc, 500, NET.weth), true]),
    enc(['address', 'address', 'uint256'], [NET.weth, FEE_TAKER, 900n]),
  ]), ctx, NOW);
  assert.equal(fee.level, 'danger');
  assert.ok(fee.flags.some(f => /fee is 9%/.test(f.text)));

  const copy = explainRequest(exec('0x00', [enc(SWAP_T, [SENDER, 25000000n, 5n, path(NET.usdc, 500, NET.weth), true])], '0x0', STRANGER), ctx, NOW);
  assert.equal(copy.level, 'caution');
  assert.ok(copy.flags.some(f => /not one of the official Uniswap Universal Routers/.test(f.text)));
});

test('unreadable steps, v4 swaps, allow-revert bits and past deadlines are said plainly', () => {
  const steps = readUniversal('0x9010', ['0x', '0x']);
  assert.equal(steps[0].mayFail, true);
  assert.equal(steps[0].kind, 'v4');
  assert.equal(steps[1].kind, 'v4');
  const r = explainRequest(exec('0x10', ['0x1234'], '0x0', UR, BigInt(NOW / 1000 - 60)), ctx, NOW);
  assert.equal(r.level, 'caution');
  assert.ok(r.flags.some(f => /deadline has already passed/.test(f.text)));
  assert.ok(r.flags.some(f => /cannot read fully/.test(f.text)));
  const odd = explainRequest(exec('0x3f', ['0x']), ctx, NOW);
  assert.equal(odd.verdict, 'A Uniswap router transaction');
});

test('Permit2 clean-ups are safe; Permit2 transferFrom to a stranger is not', () => {
  const lock = explainRequest(JSON.stringify({ to: PERMIT2, data: IFACE.encodeFunctionData('lockdown', [[{ token: NET.usdc, spender: UR }]]), chainId: 84532 }), ctx, NOW);
  assert.equal(lock.level, 'safe');
  assert.equal(lock.verdict, 'Removes Permit2 permissions');
  assert.match(Object.fromEntries(lock.facts)['Spender loses access'], /Universal Router/);
  const cancel = explainRequest(JSON.stringify({ to: PERMIT2, data: IFACE.encodeFunctionData('invalidateNonces', [NET.usdc, UR, 5n]), chainId: 84532 }), ctx, NOW);
  assert.equal(cancel.level, 'safe');
  const fake = explainRequest(JSON.stringify({ to: STRANGER, data: IFACE.encodeFunctionData('lockdown', [[{ token: NET.usdc, spender: UR }]]), chainId: 84532 }), ctx, NOW);
  assert.equal(fake.level, 'caution');
  const pull = explainRequest(JSON.stringify({ to: PERMIT2, data: IFACE.encodeFunctionData('transferFrom', [OWN, STRANGER, 25000000n, NET.usdc]), chainId: 84532 }), ctx, NOW);
  assert.equal(pull.level, 'danger');
});

test('token decimals typed by the owner show whole tokens for unknown tokens only', () => {
  assert.equal(cleanDecimals(''), null);
  assert.equal(cleanDecimals('18'), 18);
  assert.equal(cleanDecimals('37'), undefined);
  assert.equal(cleanDecimals('1.5'), undefined);
  const token = '0x5555555555555555555555555555555555555555';
  const data = new Interface(['function transfer(address,uint256)']).encodeFunctionData('transfer', [FRIEND, 2500000000000000000n]);
  const raw = explainRequest(JSON.stringify({ to: token, data }), ctx, NOW);
  assert.match(raw.what, /2,500,000,000,000,000,000 units/);
  const typed = explainRequest(JSON.stringify({ to: token, data }), { ...ctx, decimals: '18' }, NOW);
  assert.match(typed.what, /2\.5 of the token at 0x5555…5555 \(using the 18 decimals you entered\)/);
  const usdc = explainRequest(JSON.stringify({ to: NET.usdc, data: new Interface(['function transfer(address,uint256)']).encodeFunctionData('transfer', [FRIEND, 1500000n]) }), { ...ctx, decimals: '18' }, NOW);
  assert.match(usdc.what, /1\.5 USDC/);
  // The typed decimals never leak into the next check.
  assert.match(explainRequest(JSON.stringify({ to: token, data }), ctx, NOW).what, /units/);
  assert.match(explainRequest(JSON.stringify({ to: NET.usdc, data: new Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [UR, MaxUint256]) }), ctx, NOW).what, /no limit/);
});

test('the Uniswap example is a real router call that FYNX reads as a fake swap', () => {
  for (const id of [84532, 8453, 11155111]) {
    const json = JSON.parse(universalExample(id, NOW));
    assert.equal(json.chainId, id === 11155111 ? 84532 : id);
    const r = explainRequest(JSON.stringify(json), { ...ctx, chainId: json.chainId }, NOW);
    assert.equal(r.level, 'danger');
    assert.equal(r.verdict, 'A Uniswap swap');
    assert.ok(r.flags.some(f => /not yours/.test(f.text)) && r.flags.some(f => /no minimum/.test(f.text)));
    assert.match(Object.fromEntries(r.facts).Router, /Universal Router 2\.0/);
  }
});
