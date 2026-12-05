import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTokenInput, decodeText, decodeUint, unitsText, readToken, tokenVerdict, tokenText, plainName, oddCharacters, claimedTicker, advertises, exampleFacts, SELECTORS, IMPLEMENTATION_SLOT, LEVELS } from '../wallet-src/token-check.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';
import { SECTIONS } from '../wallet-src/section-guide.js';
const WALLET_SECTIONS = SECTIONS.wallet;

const SEPOLIA = NETWORKS[11155111], BASE_SEPOLIA = NETWORKS[84532], BASE = NETWORKS[8453];
const ME = '0x5a3c00000000000000000000000000000000b7e9';
const TOKEN = '0x1234567890abcdef1234567890abcdef12345678';
const word = n => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
// ABI-encoded string answer: offset 32, length, bytes padded to 32.
const abiString = s => {
  const hex = Buffer.from(s, 'utf8').toString('hex');
  return `0x${(32).toString(16).padStart(64, '0')}${(hex.length / 2).toString(16).padStart(64, '0')}${hex.padEnd(Math.ceil(hex.length / 64) * 64 || 64, '0')}`;
};
const bytes32 = s => `0x${Buffer.from(s, 'utf8').toString('hex').padEnd(64, '0')}`;

// A fake read-only connection: answers only read methods for one token and records every call.
function fakeToken({ code = '0x6080', name = abiString('Test Token'), symbol = abiString('TEST'), decimals = word(18), supply = word(10n ** 24n), balance = word(0), slot = word(0), fail = [] } = {}) {
  const calls = [];
  const request = async ({ method, params }) => {
    calls.push({ method, params });
    if (method === 'eth_getCode') return code;
    if (method === 'eth_getStorageAt') { if (fail.includes('slot')) throw new Error('no'); assert.equal(params[1], IMPLEMENTATION_SLOT); return slot; }
    if (method === 'eth_call') {
      const data = params[0].data;
      const pick = { [SELECTORS.name]: ['name', name], [SELECTORS.symbol]: ['symbol', symbol], [SELECTORS.decimals]: ['decimals', decimals], [SELECTORS.totalSupply]: ['supply', supply] }[data];
      if (pick) { if (fail.includes(pick[0])) throw new Error('execution reverted'); return pick[1]; }
      if (data.startsWith(SELECTORS.balanceOf)) { if (fail.includes('balance')) throw new Error('reverted'); return balance; }
    }
    throw new Error(`unexpected method ${method}`);
  };
  return { request, calls };
}

test('input: addresses and explorer links are read; secrets, transaction IDs and several addresses are refused', () => {
  assert.deepEqual(parseTokenInput(`  ${TOKEN} `), { address: TOKEN, checksumOk: true });
  assert.equal(parseTokenInput(`https://basescan.org/token/${BASE.usdc}`).address, BASE.usdc.toLowerCase());
  assert.equal(parseTokenInput(`https://basescan.org/token/${BASE.usdc}`).checksumOk, true);
  assert.equal(parseTokenInput(`https://sepolia.etherscan.io/token/${SEPOLIA.usdc}?a=${SEPOLIA.usdc}`).address, SEPOLIA.usdc.toLowerCase(), 'the same address twice is fine');
  const typo = BASE.usdc.replace('fCD6', 'fcD6');
  assert.equal(parseTokenInput(typo).checksumOk, false, 'a broken checksum is reported');
  assert.equal(parseTokenInput('').empty, true);
  assert.match(parseTokenInput(`0x${'ab'.repeat(32)}`).error, /transaction ID/);
  assert.match(parseTokenInput('hello').error, /0x followed by 40/);
  assert.match(parseTokenInput(`${TOKEN} ${ME}`).error, /more than one/);
  assert.equal(parseTokenInput('abandon ability able about above absent absorb abstract absurd abuse access accident').secret, true);
  assert.equal(parseTokenInput(`private key 0x${'1f'.repeat(32)}`).secret, true);
});

test('decoding: ABI strings, old 32-byte names, numbers and exact amounts', () => {
  assert.equal(decodeText(abiString('USD Coin')), 'USD Coin');
  assert.equal(decodeText(abiString('Ünïcode ✓')), 'Ünïcode ✓');
  assert.equal(decodeText(bytes32('MKR')), 'MKR', 'old tokens answer a fixed 32-byte value');
  assert.equal(decodeText(abiString('x'.repeat(300))).length, 121, 'long names are cut with an ellipsis');
  assert.equal(decodeText(abiString('a\u0007b')), 'a�b', 'control characters stay visible');
  assert.equal(decodeText('0x'), null); assert.equal(decodeText('nope'), null); assert.equal(decodeText(`0x${'ff'.repeat(32)}`), null, 'invalid UTF-8');
  assert.equal(decodeUint(word(6)), 6n); assert.equal(decodeUint(word(300), 255n), null); assert.equal(decodeUint('0x'), null);
  assert.equal(unitsText(1_500_000n, 6), '1.5'); assert.equal(unitsText(10n ** 24n, 18), '1,000,000');
  assert.equal(unitsText(1234567891234567n, 18), '0.001234567891234567', 'small amounts are exact');
  assert.equal(unitsText(1_000_000_123_456_789n, 9), '1,000,000.123456', 'large amounts keep six decimals');
  assert.match(unitsText(10n ** 40n, 0), /digits/);
  assert.equal(unitsText(5n, 99), '');
});

test('names: look-alike letters, invisible characters and famous tickers are recognised', () => {
  assert.equal(plainName('USDС'), 'USDC', 'Cyrillic С');
  assert.equal(plainName('ＵＳＤＣ'), 'USDC', 'fullwidth letters');
  assert.equal(plainName('US​DC'), 'USDC', 'zero-width space');
  assert.equal(plainName('Ꮪ𝐔DC'), 'SUDC');
  assert.deepEqual(oddCharacters('USDС'), { odd: 1, invisible: 0, lookalike: 1 });
  assert.deepEqual(oddCharacters('US​DC'), { odd: 1, invisible: 1, lookalike: 0 });
  assert.deepEqual(oddCharacters('Test Token'), { odd: 0, invisible: 0, lookalike: 0 });
  assert.equal(claimedTicker('USDC', 'whatever'), 'USDC');
  assert.equal(claimedTicker('XYZ', 'USD Coin'), 'USDC');
  assert.equal(claimedTicker('ETH', ''), 'ETH');
  assert.equal(claimedTicker('USDT', 'Tether'), 'USDT');
  assert.equal(claimedTicker('USDC.e', 'Bridged'), null, 'a longer symbol is not a claim');
  assert.equal(claimedTicker('TEST', 'Test Token'), null);
  for (const s of ['Visit usdc-claim.com', 'www.free-eth.io', 'Claim your reward', 'airdrop t.me/x', 'USDC-bonus [.] xyz', 'go to scam dot com']) assert.ok(advertises(s), s);
  for (const s of ['USD Coin', 'Wrapped Ether', 'Chainlink Token', 'Test Token', 'Coinbase Wrapped BTC']) assert.ok(!advertises(s), s);
});

test('reading: only read calls go to the token, and each failure only blanks its own answer', async () => {
  const { request, calls } = fakeToken({ balance: word(2_500_000n), decimals: word(6), supply: word(10n ** 12n) });
  const facts = await readToken(request, TOKEN.toUpperCase().replace('0X', '0x'), BASE_SEPOLIA, { owner: ME, now: 1 });
  assert.deepEqual(new Set(calls.map(c => c.method)), new Set(['eth_getCode', 'eth_call', 'eth_getStorageAt']));
  for (const c of calls.filter(c => c.method === 'eth_call')) { assert.equal(c.params[0].to, TOKEN); assert.equal(Object.keys(c.params[0]).length, 2, 'no from, value or gas'); }
  assert.ok(calls.some(c => c.params?.[0]?.data === `${SELECTORS.balanceOf}${ME.slice(2).padStart(64, '0')}`));
  assert.deepEqual({ ...facts }, { address: TOKEN, chainId: 84532, checkedAt: 1, owner: ME, hasCode: true, delegated: false, name: 'Test Token', symbol: 'TEST', decimals: 6, supply: 10n ** 12n, balance: 2_500_000n, implementation: null });

  const partial = await readToken(fakeToken({ fail: ['name', 'decimals', 'slot', 'balance'] }).request, TOKEN, BASE_SEPOLIA, { owner: ME });
  assert.equal(partial.name, null); assert.equal(partial.decimals, null); assert.equal(partial.balance, null); assert.equal(partial.implementation, null); assert.equal(partial.symbol, 'TEST');

  const noOwner = fakeToken();
  assert.equal((await readToken(noOwner.request, TOKEN, BASE_SEPOLIA)).balance, null);
  assert.ok(!noOwner.calls.some(c => c.params?.[0]?.data?.startsWith(SELECTORS.balanceOf)), 'no balance read without a connected wallet');

  const proxy = await readToken(fakeToken({ slot: `0x000000000000000000000000${'ab'.repeat(20)}` }).request, TOKEN, BASE_SEPOLIA);
  assert.equal(proxy.implementation, `0x${'ab'.repeat(20)}`);

  const empty = await readToken(fakeToken({ code: '0x' }).request, TOKEN, BASE_SEPOLIA);
  assert.equal(empty.hasCode, false); assert.equal(empty.name, null);

  await assert.rejects(readToken(fakeToken().request, 'nope', BASE_SEPOLIA), /token contract address/);
  await assert.rejects(readToken(fakeToken().request, TOKEN, {}), /supported network/);
  await assert.rejects(readToken(fakeToken({ code: null }).request, TOKEN, BASE_SEPOLIA), /unreadable/);
});

const base = (over = {}) => ({ address: TOKEN, chainId: 84532, checkedAt: Date.UTC(2026, 11, 5, 12), owner: null, hasCode: true, delegated: false, name: 'Test Token', symbol: 'TEST', decimals: 18, supply: 10n ** 24n, balance: null, implementation: null, ...over });

test('verdict: the official USDC and WETH are recognised on every network FYNX knows', () => {
  for (const n of [SEPOLIA, BASE_SEPOLIA, BASE]) {
    const r = tokenVerdict(base({ address: n.usdc.toLowerCase(), name: 'USDC', symbol: 'USDC', decimals: 6, implementation: `0x${'cd'.repeat(20)}` }), n);
    assert.equal(r.level, 'safe', n.name); assert.equal(r.official, 'USDC'); assert.match(r.verdict, new RegExp(`real USDC on ${n.name}`));
    assert.ok(r.flags.some(f => /upgrade/.test(f.text)));
    assert.equal(r.explorer, `${n.explorer}/token/${n.usdc}`);
  }
  const w = tokenVerdict(base({ address: BASE.weth.toLowerCase(), name: 'Wrapped Ether', symbol: 'WETH' }), BASE);
  assert.equal(w.level, 'safe'); assert.equal(w.official, 'WETH');
});

test('verdict: copies of USDC, WETH and ETH, look-alike letters and website names are flagged as scams', () => {
  const fake = tokenVerdict(base({ name: 'USD Coin', symbol: 'USDC', decimals: 6 }), BASE);
  assert.equal(fake.level, 'danger'); assert.match(fake.flags[0].text, /not the real USDC on Base\. Circle’s USDC here is 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913/);
  assert.ok(fake.advice.some(a => /Do not visit/.test(a)));

  const cyr = tokenVerdict(base({ name: 'USD Coin', symbol: 'USDС' }), BASE_SEPOLIA);
  assert.equal(cyr.level, 'danger'); assert.ok(cyr.flags.some(f => /look-alike letter from another alphabet/.test(f.text)));

  assert.equal(tokenVerdict(base({ name: 'Wrapped Ether', symbol: 'WETH' }), BASE).level, 'danger');
  const sepoliaWeth = tokenVerdict(base({ name: 'Wrapped Ether', symbol: 'WETH' }), SEPOLIA);
  assert.equal(sepoliaWeth.level, 'caution', 'no official WETH address on Ethereum Sepolia to compare with');
  assert.equal(tokenVerdict(base({ name: 'Ether', symbol: 'ETH' }), SEPOLIA).level, 'danger');

  const ad = tokenVerdict(base({ name: '$500 reward - visit eth-gift.xyz', symbol: 'GIFT' }), BASE);
  assert.equal(ad.level, 'danger'); assert.ok(ad.flags.some(f => /airdrop scam/.test(f.text)));

  const ex = tokenVerdict(exampleFacts(BASE_SEPOLIA, 0), BASE_SEPOLIA);
  assert.equal(ex.level, 'danger'); assert.ok(ex.flags.length >= 3, 'the example shows several warning signs');
});

test('verdict: unusual answers ask for care; a normal unknown token is "no warning signs", never "safe"', () => {
  const usdt = tokenVerdict(base({ name: 'Tether USD', symbol: 'USDT', decimals: 6 }), BASE);
  assert.equal(usdt.level, 'caution'); assert.match(usdt.flags[0].text, /issuer’s own website/);
  const bridged = tokenVerdict(base({ name: 'Bridged USDC', symbol: 'USDC.e', decimals: 6 }), BASE);
  assert.equal(bridged.level, 'caution'); assert.match(bridged.flags[0].text, /looks like USDC but it is a different token \(the real USDC on Base is 0x8335…2913\)/);
  assert.equal(tokenVerdict(base({ name: null, symbol: null }), BASE).level, 'caution');
  assert.equal(tokenVerdict(base({ decimals: null }), BASE).level, 'caution');
  assert.equal(tokenVerdict(base({ decimals: 77 }), BASE).level, 'caution');
  assert.equal(tokenVerdict(base({ supply: 0n }), BASE).level, 'caution');
  const emoji = tokenVerdict(base({ name: 'Moon 🚀' }), BASE);
  assert.equal(emoji.level, 'info', 'an emoji alone is not a look-alike trick');

  const plain = tokenVerdict(base({ owner: ME, balance: 5n * 10n ** 17n, implementation: `0x${'ef'.repeat(20)}` }), BASE);
  assert.equal(plain.level, 'info'); assert.equal(plain.verdict, LEVELS.info);
  assert.ok(plain.flags.some(f => /Your wallet holds 0\.5 of it/.test(f.text)));
  assert.ok(plain.flags.some(f => /upgradeable/.test(f.text)));
  assert.ok(plain.advice.some(a => /cannot prove a token can be sold/.test(a)));
  const rows = Object.fromEntries(plain.facts);
  assert.equal(rows['Total supply'], '1,000,000'); assert.equal(rows['Your wallet holds'], '0.5'); assert.match(rows.Upgradeable, /^Yes/);
});

test('verdict: an address without code is not a token, and a saved wallet is named', () => {
  const none = tokenVerdict(base({ hasCode: false, name: null, symbol: null }), BASE_SEPOLIA);
  assert.equal(none.level, 'caution'); assert.match(none.verdict, /No token at this address on Base Sepolia/);
  assert.deepEqual(none.facts.map(r => r[0]), ['Network', 'Contract']);
  const saved = tokenVerdict(base({ hasCode: false }), BASE_SEPOLIA, { known: [{ address: TOKEN, label: 'your saved wallet “Savings”' }] });
  assert.match(saved.what, /your saved wallet “Savings”: a wallet, not a token contract/);
});

test('copy text has the short address, the verdict and fixed words only', () => {
  const facts = base({ name: 'USD Coin', symbol: 'USDC' });
  const text = tokenText(tokenVerdict(facts, BASE), facts, BASE);
  assert.match(text, /^FYNX token check · Base · 0x1234…5678 · 2026-12-05 12:00 UTC/);
  assert.match(text, /Result: Do not trust this token\./);
  assert.match(text, /Explorer: https:\/\/basescan\.org\/token\/0x/);
  assert.match(text, /Nothing was signed or sent\.$/);
  assert.equal(tokenText(null, facts, BASE), '');
});

test('the card is on the page, in the section bar, in Find and in the support playbook', async () => {
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  for (const id of ['tokencheck-card', 'tc-input', 'tc-check', 'tc-example', 'tc-clear', 'tc-result', 'tc-verdict', 'tc-facts', 'tc-flags', 'tc-advice', 'tc-copy', 'tc-status']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(WALLET_SECTIONS.some(s => s.id === 'tokencheck' && s.target === '#tokencheck-card'));
  const { SITUATIONS } = await import('../wallet-src/support-playbook.js');
  const s = SITUATIONS.find(x => x.id === 'unknown-token');
  assert.ok(s && s.actions.some(a => a.kind === 'tokencheck'));
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  assert.match(app, /action\.kind === 'tokencheck'/);
});

 test('verdict: missing supply is explicitly incomplete, not a clean check', async () => {
  const missing = await readToken(fakeToken({ fail: ['supply'] }).request, TOKEN, BASE_SEPOLIA);
  assert.equal(missing.supply, null);
  const r = tokenVerdict(missing, BASE_SEPOLIA);
  assert.equal(r.level, 'caution');
  assert.ok(r.flags.some(f => /check is incomplete/.test(f.text)));
  assert.equal(Object.fromEntries(r.facts)['Total supply'], 'did not answer');
  const scam = tokenVerdict(base({ supply: null, name: 'Claim reward' }), BASE);
  assert.equal(scam.level, 'danger');
  assert.equal(Object.fromEntries(scam.facts)['Total supply'], 'did not answer');
});
