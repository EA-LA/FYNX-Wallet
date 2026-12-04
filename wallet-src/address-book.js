// Saved wallets ("address book") for Crypto tools → Step 3 Send: pure helpers (no DOM, no network).
// The owner's own names for wallets (history-tools labels, this browser only) become a short list to send to, so the
// recipient is chosen from your own records instead of being copied from a transaction history, which is how
// address-poisoning look-alikes get picked. Choosing a saved wallet only fills in the address box: the recipient check
// and the transfer review run exactly as for a typed address. Nothing here signs, sends or reads the network.
import { getAddress } from 'ethers';
import { checkRecipient, knownWallets, isLookalike, sharedEnds, shortAddr, grouped } from './address-check.js';
import { cleanLabels, setLabel, labelOf, LABEL_NETWORKS } from './history-tools.js';

// Plain names for the networks a saved wallet can be noted as "only on".
export const NETWORK_NAMES = Object.freeze({ 84532: 'Base Sepolia', 11155111: 'Ethereum Sepolia', 8453: 'Base' });
const netOf = value => { const n = Number(value); return LABEL_NETWORKS.includes(n) ? n : null; };

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const BOOK_SHOWN = 6;
const checksum = a => { try { return getAddress(a.toLowerCase()); } catch { return a; } };

// Confirmed transfers this page sent to each address on one network (page journal items: { to, network: { id },
// result: { status }, submittedAt, checkedAt }). Returns Map<lower address, { count, at }>.
export function confirmedSends(items, chainId) {
  const out = new Map();
  for (const i of items || []) {
    if (!i || typeof i.to !== 'string' || !ADDRESS.test(i.to) || i.result?.status !== 'confirmed') continue;
    if (chainId != null && Number(i.network?.id) !== Number(chainId)) continue;
    const k = i.to.toLowerCase(), at = i.checkedAt || i.submittedAt || 0, cur = out.get(k) || { count: 0, at: 0 };
    out.set(k, { count: cur.count + 1, at: Math.max(cur.at, at) });
  }
  return out;
}

// The saved wallets, most recently used first (a confirmed send on this page, then the loaded history), then the most
// recently named. ctx: { labels, chainId, journal: page journal items, transfers: cleaned history, own: [addresses],
// register: pilot register entries, query }.
// Each entry: { address (checksummed), key, label, short, grouped, own, sentHere, sentHistory, lastSent (ms or null),
// namedAt, lookalike: { label, short, start, end } | null }.
export function bookEntries(ctx = {}) {
  const labels = cleanLabels(ctx.labels), here = confirmedSends(ctx.journal, ctx.chainId);
  const wallets = knownWallets({ own: ctx.own, labels, transfers: ctx.transfers, register: ctx.register });
  const keys = Object.keys(labels);
  const used = sendNetworks({ journal: ctx.journal, transfers: ctx.transfers, historyChainId: ctx.historyChainId });
  const entries = keys.map(key => {
    const w = wallets.get(key) || {}, h = here.get(key);
    const historyAt = w.last && w.sent ? Date.parse(w.last) : 0;
    const lastSent = Math.max(h?.at || 0, historyAt || 0) || null;
    const address = checksum(key);
    // Two saved wallets that look alike are worth a warning: one of them may have been copied from a poisoned history.
    const twin = keys.find(other => other !== key && isLookalike(key, other));
    const ends = twin ? sharedEnds(key, twin) : null;
    // A wallet noted as "only on" another network than the one Send uses: still listed, but last and marked.
    const net = labels[key].net ?? null, chainId = netOf(ctx.chainId);
    return {
      net, netName: net ? NETWORK_NAMES[net] : '', usedOn: usedOnText(used.get(key)), offNetwork: Boolean(net && chainId && net !== chainId),
      address, key, label: labels[key].label, short: shortAddr(address), grouped: grouped(address), own: Boolean(w.own),
      sentHere: h?.count || 0, sentHistory: w.sent || 0, lastSent, namedAt: labels[key].at || 0,
      lookalike: twin ? { label: labels[twin].label, short: shortAddr(checksum(twin)), start: ends.start, end: ends.end } : null
    };
  });
  entries.sort((a, b) => Number(a.offNetwork) - Number(b.offNetwork) || (b.lastSent || 0) - (a.lastSent || 0) || b.namedAt - a.namedAt || a.label.localeCompare(b.label));
  const q = String(ctx.query ?? '').trim().toLowerCase();
  if (!q) return entries;
  const hex = q.replace(/^0x/, '');
  return entries.filter(e => e.label.toLowerCase().includes(q) || (/^[0-9a-f]+$/.test(hex) && hex.length >= 2 && e.key.slice(2).includes(hex)));
}

// One line under each saved wallet, in plain words.
export function entryNote(entry, { networkName = '' } = {}) {
  const parts = [];
  if (entry.offNetwork) parts.push(`only on ${entry.netName}${networkName ? `, not ${networkName}` : ''}`);
  else if (entry.net) parts.push(`only on ${entry.netName}`);
  if (entry.own) parts.push('your wallet');
  if (entry.sentHere) parts.push(`sent from this page ${entry.sentHere === 1 ? 'once' : `${entry.sentHere} times`}${networkName ? ` on ${networkName}` : ''}`);
  else if (entry.sentHistory) parts.push(`sent to ${entry.sentHistory === 1 ? 'once' : `${entry.sentHistory} times`} in the loaded history`);
  if (entry.lastSent) parts.push(`last ${new Date(entry.lastSent).toISOString().slice(0, 10)}`);
  if (!parts.length) parts.push('not sent to yet');
  return parts.join(' · ');
}

// Note the one network a saved wallet is used on (null or 'any' clears the note). Returns { labels } or { error }.
export function setWalletNetwork(labels, address, net) {
  const clean = cleanLabels(labels), key = String(address || '').toLowerCase();
  if (!clean[key]) return { error: 'Save the wallet first.' };
  const n = net == null || net === '' || net === 'any' ? null : netOf(net);
  if (n == null && !(net == null || net === '' || net === 'any')) return { error: 'Choose one of the listed networks.' };
  const { net: _old, ...rest } = clean[key];
  return { labels: cleanLabels({ ...clean, [key]: n ? { ...rest, net: n } : rest }) };
}

// A plain warning when the chosen recipient is a saved wallet noted for another network than the one this transfer
// uses (the same address on another network may not be a wallet you control there, e.g. an exchange deposit address
// or a smart-contract wallet deployed on one network only). Never blocks the transfer. Returns { tone, text } or null.
export function networkWarning(labels, address, chainId) {
  const key = String(address || '').toLowerCase(), value = cleanLabels(labels)[key], chain = netOf(chainId);
  if (!value?.net || !chain || value.net === chain) return null;
  return { tone: 'warn', text: `You saved “${value.label}” as a wallet you use only on ${NETWORK_NAMES[value.net]}, and this transfer is on ${NETWORK_NAMES[chain]}. The same address on another network may not be a wallet you control there (an exchange deposit address or a smart-account wallet often exists on one network only). Switch networks, or check the receiving wallet supports ${NETWORK_NAMES[chain]}.` };
}

// The networks each address was really sent to: confirmed sends from this page (any network: journal items
// { hash, to, network: { id }, result: { status } }) plus outgoing transfers in the loaded history (one network:
// historyChainId). A transfer seen in both is counted once (same transaction ID).
// Returns Map<lower address, Map<chainId, count>>.
export function sendNetworks({ journal = [], transfers = [], historyChainId = null } = {}) {
  const out = new Map(), seen = new Set();
  const add = (to, chainId, hash) => {
    const net = netOf(chainId);
    if (!net || typeof to !== 'string' || !ADDRESS.test(to)) return;
    const id = typeof hash === 'string' && hash ? `${net}:${hash.toLowerCase()}` : null;
    if (id) { if (seen.has(id)) return; seen.add(id); }
    const key = to.toLowerCase(), nets = out.get(key) || new Map();
    nets.set(net, (nets.get(net) || 0) + 1); out.set(key, nets);
  };
  for (const i of journal || []) if (i && i.result?.status === 'confirmed') add(i.to, i.network?.id, i.hash);
  for (const t of transfers || []) if (t && t.direction === 'out') add(t.other, historyChainId, t.hash);
  return out;
}
// "Sent on Base Sepolia 3× · Base 1×" in network order (most used first).
export function usedOnText(nets) {
  const list = [...(nets instanceof Map ? nets : new Map()).entries()].sort((a, b) => b[1] - a[1] || LABEL_NETWORKS.indexOf(a[0]) - LABEL_NETWORKS.indexOf(b[0]));
  return list.length ? `Sent on ${list.map(([n, c]) => `${NETWORK_NAMES[n]} ${c}×`).join(' · ')}` : '';
}
export const SUGGEST_MIN_SENDS = 2;
// Saved wallets without a "Used on" note whose sends (at least two) all went over one network: FYNX offers to note
// it, so a later transfer on another network gets the "Careful" warning. Your own connected wallet is left out (you
// control it on every network), and so is anything you said "Not now" to (dismissed: Set of lower addresses).
// ctx: { labels, journal, transfers, historyChainId, own: [addresses] }. Returns the most-sent first:
// [{ key, address, label, short, net, netName, count }].
export function networkSuggestions(ctx = {}, dismissed = new Set()) {
  const labels = cleanLabels(ctx.labels), used = sendNetworks(ctx);
  const own = new Set((ctx.own || []).filter(a => typeof a === 'string').map(a => a.toLowerCase()));
  const out = [];
  for (const [key, value] of Object.entries(labels)) {
    if (value.net || own.has(key) || dismissed?.has?.(key)) continue;
    const nets = used.get(key);
    if (!nets || nets.size !== 1) continue;
    const [[net, count]] = [...nets.entries()];
    if (count < SUGGEST_MIN_SENDS) continue;
    const address = checksum(key);
    out.push({ key, address, label: value.label, short: shortAddr(address), net, netName: NETWORK_NAMES[net], count });
  }
  return out.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}
// The offer in plain words.
export function suggestionText(s) {
  return `Every send to “${s.label}” (${s.short}) that FYNX can see went over ${s.netName} (${s.count} confirmed). If it is a wallet you use only there, for example an exchange deposit address, note it, so a transfer on another network warns you first.`;
}

// Save a new wallet (or rename one) from the "Add a wallet" form. The address goes through the same recipient check as
// Step 3: typos, burn addresses, contracts and look-alikes of wallets you trust are refused, so a poisoned address
// cannot be saved by mistake. ctx.net: the one network it is used on ('any' or empty for every network).
// Returns { labels, address, label, renamed, net } or { error, field: 'address' | 'name' | 'network' }.
export function addWallet(labels, rawAddress, rawName, ctx = {}, now = Date.now()) {
  const text = String(rawAddress ?? '').trim();
  if (!text) return { error: 'Paste the wallet address first.', field: 'address' };
  const name = String(rawName ?? '').trim();
  if (!name) return { error: 'Give the wallet a short name, for example “Second test wallet”.', field: 'name' };
  const clean = cleanLabels(labels);
  const check = checkRecipient(text, { ...ctx, labels: clean });
  if (check.state === 'invalid') return { error: `${check.title}. ${check.lines[0]?.text || ''}`.trim(), field: 'address' };
  if (check.state === 'danger') return { error: `Not saved: ${check.title.charAt(0).toLowerCase()}${check.title.slice(1)}. ${check.lines[0]?.text || ''}`.trim(), field: 'address' };
  const renamed = Boolean(labelOf(clean, check.address));
  const result = setLabel(clean, check.address, name, now);
  if (result.error) return { ...result, field: 'name' };
  if (!labelOf(result.labels, check.address)) return { error: 'Give the wallet a short name.', field: 'name' };
  let next = result.labels;
  if ('net' in ctx) {
    const noted = setWalletNetwork(next, check.address, ctx.net);
    if (noted.error) return { error: noted.error, field: 'network' };
    next = noted.labels;
  }
  const net = next[check.address.toLowerCase()]?.net ?? null;
  return { labels: next, renamed, net, address: checksum(check.address), label: labelOf(next, check.address) };
}

// Forget a saved wallet. Returns { labels, removed: { address, label, at } } so the page can offer Undo.
export function forgetWallet(labels, address) {
  const clean = cleanLabels(labels), key = String(address || '').toLowerCase();
  if (!clean[key]) return { labels: clean, removed: null };
  const removed = { address: key, ...clean[key] };
  const result = setLabel(clean, key, '');
  return { labels: result.labels, removed };
}
// Put a forgotten wallet back with its original naming time (Undo).
export function restoreWallet(labels, removed) {
  if (!removed || !ADDRESS.test(removed.address || '')) return cleanLabels(labels);
  return cleanLabels({ ...cleanLabels(labels), [removed.address]: { label: removed.label, at: removed.at || 0, ...(removed.net ? { net: removed.net } : {}) } });
}

// A plain list to keep with your records: names and public addresses only.
export function bookText(entries, { date = new Date().toISOString().slice(0, 10) } = {}) {
  const lines = [`FYNX saved wallets — ${date}`, 'Names and public addresses only. Compare each address in groups of four with the receiving wallet before sending.', ''];
  if (!entries.length) lines.push('No saved wallets yet.');
  for (const e of entries) lines.push(`${e.label}: ${e.address}${e.net ? `  [only on ${e.netName}]` : ''}${e.lookalike ? `  (looks like “${e.lookalike.label}”: check which one is right)` : ''}`);
  return lines.join('\n');
}
