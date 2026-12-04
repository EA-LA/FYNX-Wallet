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

test('a saved wallet can be noted as used on one network; renaming, forgetting and Undo keep the note', async () => {
  const { setWalletNetwork, networkWarning, NETWORK_NAMES } = await import('../wallet-src/address-book.js');
  const { cleanLabels } = await import('../wallet-src/history-tools.js');
  let labels = named([[SECOND, 'Exchange deposit'], [LEDGER, 'Ledger']]);
  const noted = setWalletNetwork(labels, SECOND, 84532);
  assert.equal(noted.labels[SECOND.toLowerCase()].net, 84532);
  labels = noted.labels;
  // Unknown networks, and noting a wallet that is not saved, are refused; 'any' clears the note.
  assert.ok(setWalletNetwork(labels, SECOND, 1).error);
  assert.ok(setWalletNetwork(labels, ME, 84532).error);
  assert.equal(setWalletNetwork(labels, SECOND, 'any').labels[SECOND.toLowerCase()].net, undefined);
  assert.equal(cleanLabels({ [SECOND.toLowerCase()]: { label: 'x', at: 1, net: 999 } })[SECOND.toLowerCase()].net, undefined);
  // Renaming from Portfolio & history (setLabel) keeps the network.
  const renamed = setLabel(labels, SECOND, 'Coinbase deposit', 5000).labels;
  assert.deepEqual(renamed[SECOND.toLowerCase()], { label: 'Coinbase deposit', at: 5000, net: 84532 });
  const { labels: after, removed } = forgetWallet(renamed, SECOND);
  assert.equal(after[SECOND.toLowerCase()], undefined);
  assert.equal(restoreWallet(after, removed)[SECOND.toLowerCase()].net, 84532);
  assert.equal(NETWORK_NAMES[84532], 'Base Sepolia');
});

test('on another network the noted wallet is listed last, marked, and a warning (never a block) is given', async () => {
  const { setWalletNetwork, networkWarning } = await import('../wallet-src/address-book.js');
  let labels = named([[SECOND, 'Exchange deposit'], [LEDGER, 'Ledger']]);
  labels = setWalletNetwork(labels, SECOND, 84532).labels;
  // SECOND was named first but used most recently; on Base Sepolia it leads.
  const journal = [{ to: SECOND.toLowerCase(), network: { id: 84532 }, result: { status: 'confirmed' }, submittedAt: 9000 }];
  const here = bookEntries({ labels, chainId: 84532, journal });
  assert.deepEqual(here.map(e => e.label), ['Exchange deposit', 'Ledger']);
  assert.equal(here[0].offNetwork, false);
  assert.equal(entryNote(here[0], { networkName: 'Base Sepolia' }), 'only on Base Sepolia · sent from this page once on Base Sepolia · last 1970-01-01');
  const there = bookEntries({ labels, chainId: 11155111, journal });
  assert.deepEqual(there.map(e => e.label), ['Ledger', 'Exchange deposit']);
  assert.equal(there[1].offNetwork, true);
  assert.match(entryNote(there[1], { networkName: 'Ethereum Sepolia' }), /^only on Base Sepolia, not Ethereum Sepolia/);
  // Without a known network nothing is "off".
  assert.equal(bookEntries({ labels }).find(e => e.label === 'Exchange deposit').offNetwork, false);
  const warn = networkWarning(labels, SECOND, 11155111);
  assert.equal(warn.tone, 'warn');
  assert.match(warn.text, /only on Base Sepolia, and this transfer is on Ethereum Sepolia/);
  assert.equal(networkWarning(labels, SECOND, 84532), null);
  assert.equal(networkWarning(labels, LEDGER, 11155111), null);
  assert.equal(networkWarning(labels, ME, 11155111), null);
  assert.equal(networkWarning(labels, SECOND, null), null);
  assert.match(bookText(there, { date: '2026-12-04' }), /Exchange deposit: 0x[0-9a-fA-F]{40} {2}\[only on Base Sepolia\]/);
});

test('Add a wallet saves the chosen network, keeps it on rename unless changed, and clears it with Every network', () => {
  let r = addWallet({}, SECOND, 'Exchange deposit', { net: '84532' }, 1000);
  assert.equal(r.net, 84532); assert.equal(r.labels[SECOND.toLowerCase()].net, 84532);
  const kept = addWallet(r.labels, SECOND, 'Deposit', {}, 2000);
  assert.equal(kept.renamed, true); assert.equal(kept.net, 84532);
  const cleared = addWallet(r.labels, SECOND, 'Deposit', { net: 'any' }, 3000);
  assert.equal(cleared.net, null); assert.equal(cleared.labels[SECOND.toLowerCase()].net, undefined);
  r = addWallet({}, SECOND, 'Deposit', { net: '42' }, 1000);
  assert.equal(r.field, 'network');
});

test('Send has the "Used on" choice and shows the network warning in the recipient check', () => {
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  assert.match(html, /<label for="book-net">Used on<\/label><select id="book-net"[^>]*><option value="any">Every network<\/option><option value="84532">Base Sepolia only<\/option><option value="11155111">Ethereum Sepolia only<\/option><option value="8453">Base only<\/option><\/select>/);
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  assert.match(app, /networkWarning\(walletNames, result\.address, recipientContext\(\)\.chainId\)/);
  assert.match(app, /net: \$\('#book-net'\)\.value/);
});

test('the recipient check reads "Careful" for a known wallet saved for another network', () => {
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  assert.match(app, /const shownState = offNet \? 'caution' : result\.state;/);
  assert.match(app, /box\.className = `rcpt-check is-\$\{shownState\}`/);
});
