import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getAddress } from 'ethers';
import { bookEntries, confirmedSends, entryNote, addWallet, forgetWallet, restoreWallet, bookText, BOOK_SHOWN } from '../wallet-src/address-book.js';
import { cleanTransfers, setLabel } from '../wallet-src/history-tools.js';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';

const ME = getAddress('0x1111111111111111111111111111111111111111');
const SECOND = getAddress('0x5a3c00000000000000000000000000000000b7e9');
// Same first 4 and last 4 hex characters as SECOND: a classic poisoning address.
const FAKE = getAddress('0x5a3c9999999999999999999999999999999fb7e9');
const LEDGER = getAddress('0x3333333333333333333333333333333333333333');
const h = n => `0x${String(n).padStart(64, '0')}`;
const named = (pairs, start = 1000) => pairs.reduce((labels, [address, name], i) => setLabel(labels, address, name, start + i).labels, {});
const baseSepolia = Object.values(NETWORKS).find(n => /sepolia/i.test(n.name) && /base/i.test(n.name));

test('saved wallets come out checksummed, with grouped addresses, newest name first when nothing was sent', () => {
  const labels = named([[SECOND.toLowerCase(), 'Second test wallet'], [LEDGER, 'Ledger']]);
  const list = bookEntries({ labels });
  assert.deepEqual(list.map(e => e.label), ['Ledger', 'Second test wallet']);
  assert.equal(list[1].address, SECOND);
  assert.equal(list[1].short, `${SECOND.slice(0, 6)}…${SECOND.slice(-4)}`);
  assert.match(list[1].grouped, /^0x( [0-9a-fA-F]{4}){10}$/);
  assert.equal(list[0].lastSent, null);
  assert.equal(entryNote(list[0]), 'not sent to yet');
  assert.deepEqual(bookEntries({}), []);
});

test('the most recently used wallet comes first: confirmed sends on this page, then the loaded history', () => {
  const labels = named([[SECOND, 'Second'], [LEDGER, 'Ledger'], [ME, 'Main']]);
  const journal = [
    { to: LEDGER.toLowerCase(), network: { id: 84532 }, result: { status: 'confirmed' }, submittedAt: 5_000, checkedAt: 6_000 },
    { to: LEDGER.toLowerCase(), network: { id: 84532 }, result: { status: 'confirmed' }, submittedAt: 7_000, checkedAt: 8_000 },
    { to: SECOND.toLowerCase(), network: { id: 84532 }, result: { status: 'failed' }, submittedAt: 9_000 },
    { to: SECOND.toLowerCase(), network: { id: 11155111 }, result: { status: 'confirmed' }, submittedAt: 9_500 },
    { to: 'not-an-address', network: { id: 84532 }, result: { status: 'confirmed' } }
  ];
  const sends = confirmedSends(journal, 84532);
  assert.deepEqual([...sends.entries()], [[LEDGER.toLowerCase(), { count: 2, at: 8_000 }]]);
  const transfers = cleanTransfers([{ hash: h(1), direction: 'out', token: 'ETH', amount: '0.001', from: ME, to: SECOND, time: '1970-01-01T00:00:20.000Z' }]);
  const list = bookEntries({ labels, journal, chainId: 84532, transfers, own: [ME] });
  assert.deepEqual(list.map(e => e.label), ['Second', 'Ledger', 'Main']);
  assert.equal(list[0].sentHistory, 1);
  assert.equal(list[1].sentHere, 2);
  assert.equal(list[2].own, true);
  assert.equal(entryNote(list[1], { networkName: 'Base Sepolia' }), 'sent from this page 2 times on Base Sepolia · last 1970-01-01');
  assert.equal(entryNote(list[0]), 'sent to once in the loaded history · last 1970-01-01');
  assert.match(entryNote(list[2]), /^your wallet/);
});

test('search finds saved wallets by name or by part of the address', () => {
  const labels = named([[SECOND, 'Second test wallet'], [LEDGER, 'Ledger cold']]);
  assert.deepEqual(bookEntries({ labels, query: 'ledger' }).map(e => e.label), ['Ledger cold']);
  assert.deepEqual(bookEntries({ labels, query: '0x5A3C' }).map(e => e.label), ['Second test wallet']);
  assert.deepEqual(bookEntries({ labels, query: 'b7e9' }).map(e => e.label), ['Second test wallet']);
  assert.deepEqual(bookEntries({ labels, query: 'nothing like it' }), []);
  // A single character of hex is too short to mean an address part, so it only matches names.
  assert.deepEqual(bookEntries({ labels, query: '3' }), []);
  assert.ok(BOOK_SHOWN >= 4);
});

test('two saved wallets that look alike are both flagged', () => {
  // Names given in Portfolio & history can include a look-alike; the book points it out on both sides.
  const labels = named([[SECOND, 'Second'], [FAKE, 'From history']]);
  const list = bookEntries({ labels });
  const second = list.find(e => e.label === 'Second'), fake = list.find(e => e.label === 'From history');
  assert.equal(second.lookalike.label, 'From history');
  assert.equal(fake.lookalike.label, 'Second');
  assert.ok(second.lookalike.start >= 4 && second.lookalike.end >= 4);
  assert.match(bookText(list), /looks like “Second”/);
  assert.equal(bookEntries({ labels: named([[SECOND, 'Second'], [LEDGER, 'Ledger']]) })[0].lookalike, null);
});

test('adding a wallet runs the recipient check and refuses typos, contracts, burn and look-alike addresses', () => {
  const labels = named([[SECOND, 'Second']]);
  assert.deepEqual(addWallet(labels, '', 'x'), { error: 'Paste the wallet address first.', field: 'address' });
  assert.equal(addWallet(labels, LEDGER, '  ').field, 'name');
  assert.match(addWallet(labels, '0x123', 'Short').error, /missing/);
  assert.equal(addWallet(labels, '0x123', 'Short').field, 'address');
  // A wrong capital letter fails the built-in checksum.
  const i = SECOND.slice(2).search(/[a-fA-F]/) + 2, c = SECOND[i];
  const broken = SECOND.slice(0, i) + (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()) + SECOND.slice(i + 1);
  assert.notEqual(broken, SECOND);
  assert.equal(addWallet(labels, broken, 'Typo').field, 'address');
  assert.match(addWallet(labels, broken, 'Typo').error, /^Not saved: this address has a typo/);
  assert.match(addWallet(labels, '0x000000000000000000000000000000000000dEaD', 'Burn').error, /^Not saved/);
  if (baseSepolia?.usdc) assert.match(addWallet(labels, baseSepolia.usdc, 'USDC').error, /contract/i);
  const lookalike = addWallet(labels, FAKE, 'Looks fine', {});
  assert.match(lookalike.error, /^Not saved: look-alike of a wallet you use/);
  assert.equal(lookalike.field, 'address');
  // Secrets and emails are never kept as names.
  assert.equal(addWallet(labels, LEDGER, 'me@example.com').field, 'name');
  assert.equal(addWallet(labels, LEDGER, 'x'.repeat(41)).field, 'name');
});

test('adding saves a checksummed address, and saving the same address again renames it', () => {
  const first = addWallet({}, LEDGER.toLowerCase(), '  Ledger   test ', {}, 50);
  assert.equal(first.error, undefined);
  assert.equal(first.address, LEDGER);
  assert.equal(first.label, 'Ledger test');
  assert.equal(first.renamed, false);
  assert.deepEqual(first.labels, { [LEDGER.toLowerCase()]: { label: 'Ledger test', at: 50 } });
  const again = addWallet(first.labels, LEDGER, 'Ledger device', {}, 60);
  assert.equal(again.renamed, true);
  assert.equal(bookEntries({ labels: again.labels })[0].label, 'Ledger device');
  // Your own connected wallet can be saved too (a caution, not a refusal).
  assert.equal(addWallet(again.labels, ME, 'Main', { own: [ME] }).error, undefined);
});

test('forget removes one wallet and Undo puts it back with its original time', () => {
  const labels = named([[SECOND, 'Second'], [LEDGER, 'Ledger']], 100);
  const gone = forgetWallet(labels, LEDGER);
  assert.deepEqual(gone.removed, { address: LEDGER.toLowerCase(), label: 'Ledger', at: 101 });
  assert.deepEqual(bookEntries({ labels: gone.labels }).map(e => e.label), ['Second']);
  assert.deepEqual(restoreWallet(gone.labels, gone.removed), labels);
  assert.equal(forgetWallet(labels, ME).removed, null);
  assert.deepEqual(restoreWallet(labels, null), labels);
  assert.deepEqual(restoreWallet(labels, { address: 'nope', label: 'x' }), labels);
});

test('the copied list has names and public addresses only', () => {
  const text = bookText(bookEntries({ labels: named([[SECOND, 'Second']]) }), { date: '2026-12-04' });
  assert.equal(text.split('\n')[0], 'FYNX saved wallets — 2026-12-04');
  assert.match(text, new RegExp(`Second: ${SECOND}`));
  assert.match(bookText([]), /No saved wallets yet/);
});

test('the Step 3 page has the saved-wallets controls inside the transfer form, wired in app.js', () => {
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  const form = html.slice(html.indexOf('<form id="send-form">'), html.indexOf('</form>', html.indexOf('<form id="send-form">')));
  for (const id of ['book', 'book-manage', 'book-query', 'book-list', 'book-panel', 'book-address', 'book-name', 'book-save', 'book-manage-list', 'book-copy', 'book-status']) assert.ok(form.includes(`id="${id}"`), id);
  // Every button in the saved-wallets area must not submit the transfer form.
  const book = form.slice(form.indexOf('id="book"'), form.indexOf('id="rcpt-check"'));
  for (const b of book.match(/<button[^>]*>/g)) assert.match(b, /type="button"/);
  assert.ok(form.indexOf('id="book"') < form.indexOf('id="rcpt-check"'));
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  assert.match(app, /from '\.\/address-book\.js'/);
  // Enter in the book's boxes never starts a transfer review.
  assert.match(app, /for \(const id of \['#book-address', '#book-name', '#book-query'\]\)[^\n]*keydown/);
});
