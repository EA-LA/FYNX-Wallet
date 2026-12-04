import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getAddress } from 'ethers';
import { sendNetworks, usedOnText, networkSuggestions, suggestionText, bookEntries, setWalletNetwork, networkWarning, SUGGEST_MIN_SENDS } from '../wallet-src/address-book.js';
import { cleanTransfers, setLabel } from '../wallet-src/history-tools.js';

const ME = getAddress('0x1111111111111111111111111111111111111111');
const EXCHANGE = getAddress('0x2222222222222222222222222222222222222222');
const SECOND = getAddress('0x3333333333333333333333333333333333333333');
const h = n => `0x${String(n).padStart(64, '0')}`;
const named = pairs => pairs.reduce((labels, [address, name], i) => setLabel(labels, address, name, 1000 + i).labels, {});
const sent = (to, chain, n, status = 'confirmed') => ({ hash: h(n), to: to.toLowerCase(), network: { id: chain }, result: { status }, submittedAt: n });
const out = (to, n) => ({ hash: h(n), direction: 'out', token: 'ETH', amount: '0.001', from: ME, to, time: '2026-12-01T10:00:00Z', block: n });

test('sendNetworks counts confirmed page sends per network and loaded-history sends once each', () => {
  const journal = [sent(EXCHANGE, 8453, 1), sent(EXCHANGE, 8453, 2, 'failed'), sent(SECOND, 84532, 3), sent(SECOND, 11155111, 4), sent('nope', 8453, 5), sent(SECOND, 1, 6)];
  // Transfer 1 is on the page and in the history: counted once. An incoming transfer never counts.
  const transfers = cleanTransfers([out(EXCHANGE, 1), out(EXCHANGE, 7), { ...out(ME, 8), direction: 'in', from: EXCHANGE, to: ME }]);
  const used = sendNetworks({ journal, transfers, historyChainId: 8453 });
  assert.deepEqual([...used.get(EXCHANGE.toLowerCase())], [[8453, 2]]);
  assert.deepEqual([...used.get(SECOND.toLowerCase())].sort(), [[11155111, 1], [84532, 1]]);
  assert.equal(used.has(ME.toLowerCase()), false);
  // Without a known history network the history is not guessed.
  assert.deepEqual([...sendNetworks({ transfers }).keys()], []);
  assert.deepEqual([...sendNetworks().keys()], []);
  assert.equal(usedOnText(used.get(SECOND.toLowerCase())), 'Sent on Base Sepolia 1× · Ethereum Sepolia 1×');
  assert.equal(usedOnText(used.get(EXCHANGE.toLowerCase())), 'Sent on Base 2×');
  assert.equal(usedOnText(undefined), '');
});

test('a saved wallet whose sends all went over one network is offered a note; mixed, single, noted, own and dismissed are not', () => {
  assert.equal(SUGGEST_MIN_SENDS, 2);
  const labels = named([[EXCHANGE, 'Exchange deposit'], [SECOND, 'Second test wallet'], [ME, 'Main']]);
  const journal = [sent(EXCHANGE, 8453, 1), sent(EXCHANGE, 8453, 2), sent(EXCHANGE, 8453, 3), sent(SECOND, 84532, 4), sent(SECOND, 84532, 5), sent(SECOND, 11155111, 6), sent(ME, 84532, 7), sent(ME, 84532, 8)];
  let list = networkSuggestions({ labels, journal, own: [ME] });
  assert.deepEqual(list.map(s => [s.label, s.net, s.count]), [['Exchange deposit', 8453, 3]]);
  assert.equal(list[0].address, EXCHANGE);
  assert.equal(list[0].netName, 'Base');
  assert.match(suggestionText(list[0]), /Every send to “Exchange deposit” \(0x2222…2222\) that FYNX can see went over Base \(3 confirmed\)/);
  // "Not now" hides it for the open page.
  assert.deepEqual(networkSuggestions({ labels, journal, own: [ME] }, new Set([EXCHANGE.toLowerCase()])), []);
  // Only one send: not enough to suggest anything.
  assert.deepEqual(networkSuggestions({ labels, journal: [sent(EXCHANGE, 8453, 1)] }), []);
  // Once noted, the offer goes away and the noted wallet warns on another network.
  const noted = setWalletNetwork(labels, list[0].key, list[0].net).labels;
  list = networkSuggestions({ labels: noted, journal, own: [ME] });
  assert.deepEqual(list, []);
  assert.equal(networkWarning(noted, EXCHANGE, 84532).tone, 'warn');
  assert.equal(networkWarning(noted, EXCHANGE, 8453), null);
  // Your own wallet is offered when it is not the connected one (it could be a one-network smart account).
  assert.deepEqual(networkSuggestions({ labels, journal }).map(s => s.label), ['Exchange deposit', 'Main']);
});

test('history sends count toward the suggestion with the history network, and saved-wallet entries say where they were used', () => {
  const labels = named([[EXCHANGE, 'Exchange deposit']]);
  const transfers = cleanTransfers([out(EXCHANGE, 10), out(EXCHANGE, 11)]);
  assert.deepEqual(networkSuggestions({ labels, transfers, historyChainId: 84532 }).map(s => [s.net, s.count]), [[84532, 2]]);
  const [entry] = bookEntries({ labels, transfers, historyChainId: 84532, chainId: 84532 });
  assert.equal(entry.usedOn, 'Sent on Base Sepolia 2×');
  assert.equal(bookEntries({ labels })[0].usedOn, '');
});

test('the Send card offers the note with Note it / Not now, lists where each wallet was used, and forgets "Not now" on sign-out', () => {
  const html = readFileSync(new URL('../owner.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../wallet-src/app.js', import.meta.url), 'utf8');
  assert.match(html, /id="book-suggest" class="book-suggest" role="group" aria-labelledby="book-suggest-title" hidden/);
  assert.match(html, /id="book-suggest-yes" class="button secondary" type="button"/);
  assert.match(html, /id="book-suggest-no" class="text-button" type="button"/);
  assert.match(app, /networkSuggestions\(ctx, bookDismissed\)/);
  assert.match(app, /historyChainId: lastHistory\?\.chainId \?\? null/);
  assert.match(app, /setWalletNetwork\(walletNames, s\.key, s\.net\)/);
  assert.match(app, /journal\.clear\(\); bookDismissed\.clear\(\);/);
  assert.match(app, /el\('span', 'book-used', e\.usedOn\)/);
});
