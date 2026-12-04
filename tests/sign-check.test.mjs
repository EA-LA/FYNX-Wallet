import test from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, Interface, hexlify, toUtf8Bytes, MaxUint256 } from 'ethers';
import { explainRequest, checkSignature, knownAddresses, explainMarkdown, untilText, unitsText, proofMessage, PERMIT2 } from '../wallet-src/sign-check.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const OWN = '0x1111111111111111111111111111111111111111';
const FRIEND = '0x2222222222222222222222222222222222222222';
const STRANGER = '0x9999999999999999999999999999999999999999';
const ctx = { own: OWN, saved: [{ address: FRIEND, label: 'Savings' }], chainId: 84532 };
const BASE_SEPOLIA = NETWORKS[84532];
const ERC = new Interface([
  'function transfer(address,uint256)', 'function approve(address,uint256)', 'function setApprovalForAll(address,bool)',
  'function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))', 'function multicall(uint256,bytes[])', 'function unwrapWETH9(uint256,address)',
]);
const tx = (to, data, value = '0x0', chainId = 84532) => JSON.stringify({ to, data, value, chainId });

test('amount and date helpers are exact', () => {
  assert.equal(unitsText(1500000n, 6), '1.5');
  assert.equal(unitsText(25000000n, 6), '25');
  assert.equal(unitsText(1000000000000000n, 18), '0.001');
  assert.match(untilText(0).text, /no end date/);
  assert.equal(untilText(BigInt(NOW / 1000 + 86400 * 60), NOW).long, true);
  assert.equal(untilText(BigInt(NOW / 1000 - 10), NOW).past, true);
  assert.match(untilText(2n ** 48n - 1n, NOW).text, /never/);
});

test('known addresses: own and saved names win, FYNX contracts and Permit2 are named', () => {
  const k = knownAddresses(ctx);
  assert.equal(k.get(OWN).kind, 'own');
  assert.match(k.get(FRIEND).label, /Savings/);
  assert.equal(k.get(BASE_SEPOLIA.router.toLowerCase()).kind, 'fynx');
  assert.equal(k.get(PERMIT2).kind, 'permit2');
});

test('USDC transfer to a saved wallet looks as expected; to a stranger asks for care', () => {
  const good = explainRequest(tx(BASE_SEPOLIA.usdc, ERC.encodeFunctionData('transfer', [FRIEND, 1500000n])), ctx, NOW);
  assert.equal(good.level, 'safe');
  assert.match(good.what, /1\.5 USDC \(test token\).*Savings/);
  assert.ok(good.facts.some(([k, v]) => k === 'Network' && /Base Sepolia/.test(v)));
  const odd = explainRequest(tx(BASE_SEPOLIA.usdc, ERC.encodeFunctionData('transfer', [STRANGER, 1n])), ctx, NOW);
  assert.equal(odd.level, 'caution');
  assert.ok(odd.flags.some(f => /not one of your saved wallets/.test(f.text)));
});

test('unlimited approval to an unknown spender is a danger; exact approval to the FYNX router is not', () => {
  const bad = explainRequest(tx(BASE_SEPOLIA.usdc, ERC.encodeFunctionData('approve', [STRANGER, MaxUint256])), ctx, NOW);
  assert.equal(bad.level, 'danger');
  assert.match(bad.verdict, /ALL/);
  assert.ok(bad.facts.some(([k, v]) => k === 'Allowed amount' && /no limit/.test(v)));
  const ok = explainRequest(tx(BASE_SEPOLIA.usdc, ERC.encodeFunctionData('approve', [BASE_SEPOLIA.router, 25000000n])), ctx, NOW);
  assert.equal(ok.level, 'caution');
  assert.ok(ok.flags.some(f => f.level === 'safe' && /FYNX itself uses/.test(f.text)));
  const revoke = explainRequest(tx(BASE_SEPOLIA.usdc, ERC.encodeFunctionData('approve', [BASE_SEPOLIA.router, 0n])), ctx, NOW);
  assert.equal(revoke.level, 'safe');
  assert.match(revoke.verdict, /Removes/);
});

test('setApprovalForAll is flagged as handing over a collection', () => {
  const r = explainRequest(tx('0x3333333333333333333333333333333333333333', ERC.encodeFunctionData('setApprovalForAll', [STRANGER, true])), ctx, NOW);
  assert.equal(r.level, 'danger');
  assert.match(r.what, /EVERY item/);
});

test('a FYNX-style swap is read: pay, minimum, recipient; zero minimum and foreign recipient are flagged', () => {
  const n = BASE_SEPOLIA, deadline = BigInt(NOW / 1000 + 300);
  const swap = ERC.encodeFunctionData('exactInputSingle', [[n.weth, n.usdc, 500, n.router, 1000000000000000n, 2000000n, 0]]);
  const unwrapNone = ERC.encodeFunctionData('exactInputSingle', [[n.usdc, n.weth, 500, OWN, 2000000n, 100n, 0]]);
  const fine = explainRequest(tx(n.router, ERC.encodeFunctionData('multicall', [deadline, [ERC.encodeFunctionData('exactInputSingle', [[n.weth, n.usdc, 500, OWN, 1000000000000000n, 2000000n, 0]])]]), '0x38d7ea4c68000'), ctx, NOW);
  assert.equal(fine.level, 'safe');
  assert.match(fine.what, /0\.001 ETH for at least 2 USDC/);
  const toEth = explainRequest(tx(n.router, ERC.encodeFunctionData('multicall', [deadline, [unwrapNone]])), ctx, NOW);
  assert.equal(toEth.level, 'safe');
  const stolen = explainRequest(tx(n.router, ERC.encodeFunctionData('multicall', [deadline, [ERC.encodeFunctionData('exactInputSingle', [[n.weth, n.usdc, 500, STRANGER, 1n, 0n, 0]])]])), ctx, NOW);
  assert.equal(stolen.level, 'danger');
  assert.ok(stolen.flags.some(f => /no minimum/.test(f.text)));
  assert.ok(stolen.flags.some(f => /not yours/.test(f.text)));
  assert.ok(swap.startsWith('0x04e45aaf'));
});

test('unknown calls, plain ETH sends and wrong networks', () => {
  const unknown = explainRequest(tx(STRANGER, '0xdeadbeef00'), ctx, NOW);
  assert.equal(unknown.level, 'caution');
  assert.match(unknown.what, /0xdeadbeef/);
  const eth = explainRequest(JSON.stringify({ to: FRIEND, value: '0x38d7ea4c68000', chainId: '0x14a34' }), ctx, NOW);
  assert.equal(eth.level, 'safe');
  assert.match(eth.what, /0\.001 ETH/);
  const wrong = explainRequest(tx(FRIEND, '0x', '0x1', 8453), ctx, NOW);
  assert.equal(wrong.level, 'caution');
  assert.ok(wrong.flags.some(f => /not the network your wallet is on/.test(f.text)));
  // a JSON-RPC request, as some wallets and dev tools show it
  const rpc = explainRequest(JSON.stringify({ method: 'eth_sendTransaction', params: [{ to: BASE_SEPOLIA.usdc, data: ERC.encodeFunctionData('approve', [STRANGER, MaxUint256]) }] }), ctx, NOW);
  assert.equal(rpc.level, 'danger');
  // bare calldata without "to"
  const bare = explainRequest(ERC.encodeFunctionData('approve', [STRANGER, MaxUint256]), ctx, NOW);
  assert.equal(bare.level, 'danger');
  assert.ok(bare.advice.some(a => /whole transaction/.test(a)));
});

test('EIP-712 permits: gasless USDC permit, Permit2 single with long expiry, Seaport giveaway', () => {
  const permit = {
    types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'Permit', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: BASE_SEPOLIA.usdc },
    message: { owner: OWN, spender: STRANGER, value: MaxUint256.toString(), nonce: '0', deadline: String(NOW / 1000 + 86400 * 365) },
  };
  const r = explainRequest(JSON.stringify(permit), ctx, NOW);
  assert.equal(r.level, 'danger');
  assert.match(r.verdict, /gasless/);
  assert.ok(r.facts.some(([k, v]) => k === 'Amount' && /no limit/.test(v)));
  assert.ok(r.flags.some(f => /30 days or more/.test(f.text)));
  const rpc = explainRequest(JSON.stringify({ method: 'eth_signTypedData_v4', params: [OWN, JSON.stringify(permit)] }), ctx, NOW);
  assert.equal(rpc.verdict, r.verdict);

  const p2 = {
    types: { PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }], PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }] },
    primaryType: 'PermitSingle', domain: { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 },
    message: { details: { token: NETWORKS[8453].usdc, amount: '5000000', expiration: String(NOW / 1000 + 86400 * 90), nonce: '0' }, spender: STRANGER, sigDeadline: String(NOW / 1000 + 600) },
  };
  const q = explainRequest(JSON.stringify(p2), ctx, NOW);
  assert.equal(q.level, 'danger');
  assert.ok(q.facts.some(([k, v]) => k === 'Amount' && v === '5 USDC'));
  assert.ok(q.flags.some(f => /not the network your wallet is on/.test(f.text)));

  const seaport = {
    types: { OrderComponents: [{ name: 'offerer', type: 'address' }, { name: 'offer', type: 'OfferItem[]' }, { name: 'consideration', type: 'ConsiderationItem[]' }, { name: 'endTime', type: 'uint256' }], OfferItem: [{ name: 'token', type: 'address' }], ConsiderationItem: [{ name: 'recipient', type: 'address' }] },
    primaryType: 'OrderComponents', domain: { name: 'Seaport', chainId: 84532 },
    message: { offerer: OWN, offer: [{ token: STRANGER }], consideration: [{ recipient: STRANGER }], endTime: '0' },
  };
  const s = explainRequest(JSON.stringify(seaport), ctx, NOW);
  assert.equal(s.level, 'danger');
  assert.ok(s.flags.some(f => /gives your items away/.test(f.text)));
});

test('sign-in messages: matching site is fine, a different page address is a danger', () => {
  const siwe = (uri) => `app.example.com wants you to sign in with your Ethereum account:\n${OWN}\n\nSign in.\n\nURI: ${uri}\nVersion: 1\nChain ID: 84532\nNonce: abc12345\nIssued At: 2026-12-04T12:00:00Z`;
  const ok = explainRequest(siwe('https://app.example.com/login'), ctx, NOW);
  assert.equal(ok.kind, 'signin');
  assert.equal(ok.level, 'safe');
  assert.ok(ok.facts.some(([k, v]) => k === 'Account' && /your connected wallet/.test(v)));
  const bad = explainRequest(siwe('https://app-example.co/login'), ctx, NOW);
  assert.equal(bad.level, 'danger');
  // the same message as hex (personal_sign shows it that way)
  const hex = explainRequest(hexlify(toUtf8Bytes(siwe('https://app.example.com/'))), ctx, NOW);
  assert.equal(hex.kind, 'signin');
});

test('plain messages, scam words, blind hashes and secrets', () => {
  assert.equal(explainRequest('Welcome to the app. Nonce 42', ctx, NOW).level, 'safe');
  assert.equal(explainRequest('Claim your free airdrop now', ctx, NOW).level, 'caution');
  assert.equal(explainRequest('Enter your seed phrase to verify', ctx, NOW).level, 'danger');
  const blind = explainRequest(`0x${'ab'.repeat(32)}`, ctx, NOW);
  assert.equal(blind.kind, 'blind');
  assert.equal(blind.level, 'danger');
  const phrase = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
  assert.equal(explainRequest(phrase, ctx, NOW).kind, 'secret');
  assert.equal(explainRequest('ab'.repeat(32), ctx, NOW).kind, 'secret');
  assert.equal(explainMarkdown(explainRequest(phrase, ctx, NOW)), '');
  assert.equal(explainRequest('', ctx, NOW).kind, 'empty');
  assert.equal(explainRequest('0x123', ctx, NOW).kind, 'unknown');
});

test('copied summary has short addresses only and says nothing was signed', () => {
  const r = explainRequest(tx(BASE_SEPOLIA.usdc, ERC.encodeFunctionData('approve', [STRANGER, MaxUint256])), ctx, NOW);
  const md = explainMarkdown(r, { date: '2026-12-04' });
  assert.match(md, /^Signature check — 2026-12-04\nDo not sign:/);
  assert.match(md, /Nothing was signed or sent/);
  assert.doesNotMatch(md, /0x9999999999999999999999999999999999999999/i);
});

test('who signed this: real signatures from a throwaway wallet', async () => {
  const w = Wallet.createRandom(), other = Wallet.createRandom();
  const message = proofMessage({ address: w.address, reference: 'T-12', date: '2026-12-04' });
  assert.match(message, /I confirm that I control the wallet 0x/);
  assert.match(message, /FYNX support request T-12, 2026-12-04/);
  const sig = await w.signMessage(message);
  const yes = checkSignature({ message, signature: sig, address: w.address }, ctx);
  assert.equal(yes.ok, true);
  assert.equal(yes.matches, true);
  assert.match(yes.headline, /the address claimed/);
  const no = checkSignature({ message, signature: sig, address: other.address }, ctx);
  assert.equal(no.matches, false);
  assert.match(no.headline, /NOT signed by the claimed address/);
  assert.ok(no.notes.some(n => /smart-contract wallet/.test(n)));
  const changed = checkSignature({ message: `${message} `, signature: sig, address: w.address }, ctx);
  assert.equal(changed.matches, false);
  const open = checkSignature({ message, signature: sig }, ctx);
  assert.equal(open.signer, w.address);
  assert.equal(open.matches, null);
  // typed data signature
  const domain = { name: 'Test', chainId: 84532 }, types = { Hello: [{ name: 'text', type: 'string' }] }, value = { text: 'hi' };
  const tsig = await w.signTypedData(domain, types, value);
  const typed = checkSignature({ message: JSON.stringify({ domain, types, primaryType: 'Hello', message: value }), signature: tsig, address: w.address }, ctx);
  assert.equal(typed.matches, true);
  assert.match(typed.how, /typed data/);
  // input errors
  assert.equal(checkSignature({ message: '', signature: sig }).ok, false);
  assert.equal(checkSignature({ message, signature: '0x1234' }).ok, false);
  assert.equal(checkSignature({ message, signature: sig, address: '0x12' }).ok, false);
  assert.equal(checkSignature({ message: 'abandon ability able about above absent absorb abstract absurd abuse access accident', signature: sig }).secret, true);
});

test('a signature by a saved wallet is named', async () => {
  const w = Wallet.createRandom();
  const sig = await w.signMessage('hello');
  const r = checkSignature({ message: 'hello', signature: sig }, { saved: [{ address: w.address, label: 'Pilot tester' }] });
  assert.match(r.headline, /Pilot tester/);
});

test('the owner page has the signature check card; app.js never stores or sends the pasted text and clears it on sign-out', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  for (const id of ['signcheck-card', 'sc-input', 'sc-check', 'sc-result', 'sc-msg', 'sc-sig', 'sc-addr', 'sc-verify-btn', 'sc-status']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /<label for="sc-input">/);
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  const block = app.slice(app.indexOf('// Signature check (wallet-src/sign-check.js)'), app.indexOf('async function refreshBalances'));
  assert.ok(block.length > 1000);
  assert.doesNotMatch(block, /localStorage|sessionStorage|indexedDB|fetch\(|api\(|provider\.request|signMessage|sendTransaction/);
  assert.match(app, /clearFind\(\); clearSignCheck\(\);/, 'cleared on sign-out');
  const sections = readFileSync(new URL('../wallet-src/section-guide.js', import.meta.url), 'utf8');
  assert.match(sections, /id: 'signcheck', label: 'Signature check', target: '#signcheck-card'/);
});
