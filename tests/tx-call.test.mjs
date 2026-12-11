// Transaction check: the function a transaction called, and "What you asked for" (the call read with Signature
// check's reader) for a transaction the wallet being looked at sent itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Interface, id } from 'ethers';
import { readTransaction, explainTransaction, describeCall, requestOf, callRequestText, txText, exampleTransaction, MAX_CALL, TOPICS } from '../wallet-src/tx-explain.js';
import { universalExample } from '../wallet-src/sign-check.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';

const NET = NETWORKS[84532];
const USDC = NET.usdc.toLowerCase();
const ME = '0x5a3c00000000000000000000000000000000b7e9';
const STRANGER = '0x9e1d00000000000000000000000000000000c0de';
const HASH = `0x${'cd'.repeat(32)}`;
const ERC = new Interface(['function approve(address spender,uint256 amount)', 'function transfer(address to,uint256 amount)', 'function transferFrom(address from,address to,uint256 amount)']);
const pad = a => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
const word = n => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const UNLIMITED = 2n ** 256n - 1n;
const approveData = ERC.encodeFunctionData('approve', [STRANGER, UNLIMITED]).toLowerCase();
const facts = (over = {}) => ({ hash: HASH, chainId: 84532, checkedAt: Date.UTC(2026, 11, 11, 12), found: true, from: ME, to: USDC, value: 0n, nonce: 1, type: 2, selector: approveData.slice(0, 10), input: approveData, authorizations: [], status: 'success', block: 10, fee: 1000n, logs: [], logsCut: false, tokens: {}, ...over });

test('the function is named from its selector; unknown ones, plain payments and contract creation are said plainly', () => {
  assert.equal(describeCall(facts()).text, 'approve: give or change a spending permission');
  assert.equal(describeCall(facts({ selector: '0xa9059cbb' })).signature, 'transfer(address,uint256)');
  assert.equal(describeCall(facts({ selector: id('transferFrom(address,address,uint256)').slice(0, 10) })).plain, 'move tokens using a permission given earlier');
  assert.equal(describeCall(facts({ selector: '0x3593564c' })).signature, 'execute(bytes,bytes[],uint256)');
  assert.equal(describeCall(facts({ selector: id('deposit()').slice(0, 10) })).text, 'deposit: deposit ETH (on WETH: wrap ETH)');
  const unknown = describeCall(facts({ selector: '0x12345678' }));
  assert.equal(unknown.kind, 'unknown'); assert.match(unknown.text, /^0x12345678: a function FYNX cannot name/);
  assert.equal(describeCall(facts({ selector: null, value: 5n })).text, 'None: a plain ETH payment');
  assert.equal(describeCall(facts({ selector: null })).text, 'None: no contract function');
  assert.equal(describeCall(facts({ to: null })).kind, 'create');
});

test('reading keeps the call data (up to the Signature check limit) through read calls only', async () => {
  const answer = input => async ({ method }) => {
    if (method === 'eth_getTransactionByHash') return { hash: HASH, from: ME, to: USDC, value: '0x0', nonce: '0x1', type: '0x2', input };
    if (method === 'eth_getTransactionReceipt') return { transactionHash: HASH, status: '0x1', blockNumber: '0xa', gasUsed: '0x1', effectiveGasPrice: '0x1', logs: [] };
    throw new Error(`unexpected ${method}`);
  };
  const f = await readTransaction(answer(approveData.toUpperCase().replace('0X', '0x')), HASH, NET);
  assert.equal(f.input, approveData);
  const long = `0xa9059cbb${'00'.repeat(MAX_CALL)}`;
  const g = await readTransaction(answer(long), HASH, NET);
  assert.equal(g.input, null, 'too long to keep'); assert.equal(g.selector, '0xa9059cbb', 'still named');
  const bad = await readTransaction(answer('0xa9059cbb0'), HASH, NET);
  assert.equal(bad.input, null);
});

test('your own unlimited approval: "What you asked for" reads it, without changing the verdict from the receipt', () => {
  const ctx = { own: ME, saved: [] };
  const log = { address: USDC, topics: [TOPICS.approval, pad(ME), pad(STRANGER)], data: word(UNLIMITED) };
  const r = explainTransaction(facts({ logs: [log] }), NET, ctx);
  assert.equal(r.level, 'danger');
  assert.ok(r.facts.some(([k, v]) => k === 'Function called' && v.startsWith('approve:')));
  assert.equal(r.request.heading, 'What you asked for');
  assert.match(r.request.verdict, /ALL of a token/);
  assert.match(r.request.what, /no limit/);
  assert.ok(r.request.facts.some(([k]) => k === 'Spender'));
  assert.ok(!r.request.facts.some(([k]) => k === 'Network'), 'the network is already in the facts');
  assert.ok(r.request.notes.some(n => n.level === 'danger' && /unknown/.test(n.text)));
  assert.ok(r.actions.includes('signcheck'));
  assert.match(txText(r, facts(), NET), /Function called: approve: give or change a spending permission/);
  assert.match(txText(r, facts(), NET), /What you asked for: Lets someone take ALL/);
  assert.ok(!txText(r, facts(), NET).includes(STRANGER), 'short addresses only in the copy text');
});

test('failed and waiting transactions say what they tried or ask to do', () => {
  const ctx = { own: ME };
  assert.equal(explainTransaction(facts({ status: 'failed' }), NET, ctx).request.heading, 'What it tried to do');
  assert.equal(explainTransaction(facts({ status: 'pending', block: null, fee: null }), NET, ctx).request.heading, 'What it asks for');
});

test('a transaction someone else sent: the function is named, no "What you asked for", Signature check can read it', () => {
  const data = ERC.encodeFunctionData('transferFrom', [ME, STRANGER, 25_000_000n]).toLowerCase();
  const f = facts({ from: STRANGER, selector: data.slice(0, 10), input: data, logs: [{ address: USDC, topics: [TOPICS.transfer, pad(ME), pad(STRANGER)], data: word(25_000_000) }] });
  const r = explainTransaction(f, NET, { own: ME });
  assert.equal(r.request, null);
  assert.ok(r.facts.some(([k, v]) => k === 'Function called' && /^transferFrom: move tokens using a permission/.test(v)));
  assert.ok(r.actions.includes('signcheck'));
  const box = JSON.parse(callRequestText(f));
  assert.deepEqual([box.from, box.to, box.data, box.value, box.chainId], [STRANGER, USDC, data, '0x0', 84532]);
  assert.equal(requestOf(f, NET, {}), null, 'no wallet to look at, no "your side"');
  assert.equal(callRequestText(facts({ input: null })), '');
  assert.equal(callRequestText(facts({ to: null })), '');
});

test('a Uniswap app swap you sent is read step by step; the passed deadline is left out', () => {
  const ex = JSON.parse(universalExample(84532, Date.UTC(2026, 11, 11, 12)));
  const f = facts({ to: ex.to.toLowerCase(), selector: ex.data.slice(0, 10), input: ex.data.toLowerCase(), checkedAt: Date.UTC(2026, 11, 12) });
  const r = explainTransaction(f, NET, { own: ME });
  assert.ok(r.facts.some(([k, v]) => k === 'Function called' && v.startsWith('execute: run Uniswap Universal Router steps')));
  assert.ok(r.request, 'read');
  assert.ok(!r.request.facts.some(([k, v]) => /Must happen before/.test(k) || /already passed/.test(v)));
  assert.ok(r.request.notes.length > 0, 'pays someone else / no minimum is called out');
});

test('plain ETH payments and unreadable calls add no "What you asked for"', () => {
  const plain = explainTransaction(facts({ selector: null, input: '0x', value: 10n ** 15n, to: STRANGER }), NET, { own: ME });
  assert.equal(plain.request, null); assert.ok(!plain.actions.includes('signcheck'));
  assert.ok(plain.facts.some(([k, v]) => k === 'Function called' && v === 'None: a plain ETH payment'));
  const odd = explainTransaction(facts({ selector: '0x12345678', input: '0x12345678' }), NET, { own: ME });
  assert.equal(odd.request, null, 'Signature check cannot read it either');
  assert.ok(odd.actions.includes('signcheck'));
});

test('the example drain names its transferFrom call and the page has the new parts', () => {
  const f = exampleTransaction(NET, ME, Date.UTC(2026, 11, 11, 9, 30));
  assert.equal(ERC.parseTransaction({ data: f.input }).name, 'transferFrom');
  const r = explainTransaction(f, NET, { own: ME });
  assert.ok(r.facts.some(([k, v]) => k === 'Function called' && v.startsWith('transferFrom:')));
  assert.ok(!r.actions.includes('signcheck'), 'no Signature check button for the made-up example');
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  for (const x of ['xc-call-box', 'xc-call-head', 'xc-call-verdict', 'xc-call-what', 'xc-call-facts', 'xc-call-notes', 'xc-signcheck']) assert.ok(html.includes(`id="${x}"`), x);
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  assert.match(app, /\$\('#xc-signcheck'\)\.addEventListener\('click'/);
  assert.match(app, /callRequestText\(xcState\?\.facts\)/);
});
