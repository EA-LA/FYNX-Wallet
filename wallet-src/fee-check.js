// Network fee check (Crypto tools → "What does a transaction cost right now?"): read-only.
// Reads the network's current gas price (the same eth_gasPrice that Step 3 and Step 4 use for their reviews),
// the latest block and, on Base and Base Sepolia, the L1 data fee upper bound from Base's GasPriceOracle
// predeploy. From those it shows what sending ETH, sending USDC, allowing USDC for a swap and a swap cost
// right now, how many of them the connected wallet's ETH covers, and how much ETH a pilot user should keep for
// fees. Pure helpers: the network is reached only through the `request` function the page passes in (the
// connected wallet's read calls). Nothing here signs, sends or changes anything. The page keeps only the gas used by the owner's own
// confirmed transactions ("Measured gas"), in this browser.
import { NETWORKS } from '../firebase-wallet/functions/networks.js';

// Base's GasPriceOracle predeploy (same address on Base and Base Sepolia, OP Stack documentation).
export const L1_ORACLE = '0x420000000000000000000000000000000000000f';
// getL1FeeUpperBound(uint256 unsignedTxSize) — Fjord upgrade; returns the most the L1 data fee can be for a
// transaction of that size (it already adds room for the signature).
export const L1_UPPER_SELECTOR = '0xf1c7a58b';
// Gas units per action. ETH to a standard wallet is always exactly 21,000. The others are typical upper
// amounts for these contracts (USDC to a wallet that never held USDC, an exact approval, a single-pool
// Uniswap v3 swap through the pinned router); the real amount is shown in Track after each transaction.
// `bytes` is an upper size of the unsigned transaction, used only for Base's L1 data fee.
export const FEE_ACTIONS = Object.freeze([
  Object.freeze({ id: 'eth', label: 'Send ETH', gas: 21000n, bytes: 60, exact: true }),
  Object.freeze({ id: 'usdc', label: 'Send USDC', gas: 65000n, bytes: 125, needs: 'usdc' }),
  Object.freeze({ id: 'approve', label: 'Allow USDC for a swap', gas: 60000n, bytes: 125, needs: 'router' }),
  Object.freeze({ id: 'swap', label: 'Swap ETH ↔ USDC', gas: 200000n, bytes: 450, needs: 'router' }),
]);
// A reading is current for this long; after that the card asks for a fresh one.
export const FEE_FRESH_MS = 5 * 60 * 1000;
// Pilot advice: how many USDC transfers the kept ETH should cover, and the room left for busier times.
export const KEEP_TRANSFERS = 10;
export const KEEP_HEADROOM = 3n;
export const MAX_HISTORY = 60;
const PRICE_FRESH_MS = 60 * 60 * 1000;
const HEX = /^0x[0-9a-fA-F]+$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export const usesL1Fee = network => [8453, 84532].includes(Number(network?.id));
const big = v => (typeof v === 'string' && HEX.test(v) ? BigInt(v) : null);
const actionsFor = network => FEE_ACTIONS.filter(a => !a.needs || Boolean(network?.[a.needs]));

// Reads everything once. The gas price is required (without it nothing can be said); the block, the L1 data
// fees and the wallet's ETH balance are optional and each failure only leaves its own part out.
export async function readFees(request, network = {}, { owner = null, now = Date.now() } = {}) {
  if (!NETWORKS[Number(network.id)]) throw new Error('Choose a supported network first.');
  const gasPrice = big(await request({ method: 'eth_gasPrice', params: [] }).catch(() => null));
  if (gasPrice === null || gasPrice <= 0n) throw new Error('The network did not give a fee reading. Try again in a moment.');
  const [block, balanceHex] = await Promise.all([
    request({ method: 'eth_getBlockByNumber', params: ['latest', false] }).catch(() => null),
    typeof owner === 'string' && ADDRESS.test(owner) ? request({ method: 'eth_getBalance', params: [owner, 'latest'] }).catch(() => null) : Promise.resolve(null),
  ]);
  const l1 = {};
  let l1Missing = false;
  if (usesL1Fee(network)) {
    for (const size of [...new Set(actionsFor(network).map(a => a.bytes))]) {
      try {
        const answer = await request({ method: 'eth_call', params: [{ to: L1_ORACLE, data: `${L1_UPPER_SELECTOR}${size.toString(16).padStart(64, '0')}` }, 'latest'] });
        if (typeof answer !== 'string' || !WORD.test(answer)) throw new Error();
        l1[size] = BigInt(answer);
      } catch { l1Missing = true; }
    }
  }
  const number = big(block?.number), baseFee = big(block?.baseFeePerGas), time = big(block?.timestamp);
  return {
    chainId: Number(network.id), at: now, gasPrice,
    block: number === null ? null : Number(number), baseFee,
    blockAt: time === null ? null : Number(time) * 1000,
    balance: big(balanceHex), owner: typeof owner === 'string' && ADDRESS.test(owner) ? owner.toLowerCase() : null,
    l1, l1Missing,
  };
}

// Cost per action: execution fee (gas × gas price) plus, on Base, the L1 data fee upper bound.
// `measured`: the owner's own confirmed transactions (see "Measured gas" below). When an action has some, the row
// also carries what it costs at today's price with the gas those transactions really used (`own`), and the pilot
// advice uses the higher of the typical amount and the most any of them used, so it is never short.
export function feeCosts(reading, network = {}, measured = []) {
  if (!reading || typeof reading.gasPrice !== 'bigint') return [];
  return actionsFor(network).map(a => {
    const l2 = a.gas * reading.gasPrice;
    const l1 = usesL1Fee(network) ? (typeof reading.l1?.[a.bytes] === 'bigint' ? reading.l1[a.bytes] : null) : 0n;
    const row = { id: a.id, label: a.label, gas: a.gas, exact: Boolean(a.exact), l2, l1, total: l2 + (l1 || 0n), l1Unknown: l1 === null };
    const m = a.exact ? null : measuredGas(measured, reading.chainId, a.id);
    row.measured = m;
    row.own = m ? BigInt(m.median) * reading.gasPrice + (l1 || 0n) : null;
    row.keepTotal = m && BigInt(m.high) > a.gas ? BigInt(m.high) * reading.gasPrice + (l1 || 0n) : row.total;
    return row;
  });
}

// ---- Measured gas: what the owner's own confirmed transactions really used. ----
// Kept in this browser only: the network, the kind of action, the gas used, the day and the public transaction ID
// (so one transaction is never counted twice). No wallet address, amount or recipient is kept.
export const GAS_KEY = 'fynx-owner-fee-gas-v1';
export const MAX_MEASURED = 20; // per network and action: the newest are kept
const SELECTORS = Object.freeze({ '0xa9059cbb': 'usdc', '0x095ea7b3': 'approve' });
const HASH = /^0x[0-9a-fA-F]{64}$/;
// Which fee action a transaction was, from its public call (to, input) on that network; null when it is none of
// them. A plain ETH send is always exactly 21,000 gas, so it is not measured. An approval of zero (a revoke) is
// cheaper than a real approval and would make the advice short, so it is not counted either.
export function actionOfCall(call, network = {}) {
  const to = typeof call?.to === 'string' ? call.to.toLowerCase() : null, input = typeof call?.input === 'string' ? call.input.toLowerCase() : '';
  if (!to || input.length < 10) return null;
  if (network.usdc && to === network.usdc.toLowerCase()) {
    const kind = SELECTORS[input.slice(0, 10)] || null;
    if (kind === 'approve' && input.length >= 138 && /^0+$/.test(input.slice(74, 138))) return null;
    return kind;
  }
  if (network.router && to === network.router.toLowerCase()) return 'swap';
  return null;
}
export function cleanMeasured(raw) {
  const list = Array.isArray(raw) ? raw : [], seen = new Set(), out = [];
  for (const m of list) {
    if (!m || !NETWORKS[Number(m.chainId)] || !['usdc', 'approve', 'swap'].includes(m.action)) continue;
    const gas = Number(m.gas);
    if (!Number.isSafeInteger(gas) || gas < 21000 || gas > 5000000) continue;
    if (typeof m.hash !== 'string' || !HASH.test(m.hash) || seen.has(m.hash.toLowerCase())) continue;
    seen.add(m.hash.toLowerCase());
    out.push({ chainId: Number(m.chainId), action: m.action, gas, at: Number.isFinite(m.at) ? m.at : 0, hash: m.hash.toLowerCase() });
  }
  return out;
}
// Adds one confirmed (or failed: it still used gas, but a failed one stops early, so only confirmed ones count)
// transaction. Returns the same list when nothing changes.
export function addMeasured(list, { chainId, call, status, fee, hash, at = Date.now() } = {}, network = NETWORKS[Number(chainId)]) {
  const clean = cleanMeasured(list);
  if (status !== 'confirmed' || !fee?.gasUsed || typeof hash !== 'string' || !HASH.test(hash)) return clean;
  const action = actionOfCall(call, network || {});
  if (!action || clean.some(m => m.hash === hash.toLowerCase())) return clean;
  const next = cleanMeasured([...clean, { chainId: Number(chainId), action, gas: Number(fee.gasUsed), at, hash }]);
  if (next.length === clean.length) return clean;
  // Keep only the newest MAX_MEASURED per network and action.
  const counts = {}, kept = [];
  for (const m of [...next].sort((a, b) => b.at - a.at)) {
    const k = `${m.chainId}:${m.action}`; counts[k] = (counts[k] || 0) + 1;
    if (counts[k] <= MAX_MEASURED) kept.push(m);
  }
  return kept.sort((a, b) => a.at - b.at);
}
export function measuredGas(list, chainId, action) {
  const gas = cleanMeasured(list).filter(m => m.chainId === Number(chainId) && m.action === action).map(m => m.gas).sort((a, b) => a - b);
  if (!gas.length) return null;
  const mid = Math.floor(gas.length / 2);
  const median = gas.length % 2 ? gas[mid] : Math.ceil((gas[mid - 1] + gas[mid]) / 2);
  return { count: gas.length, low: gas[0], high: gas.at(-1), median };
}
// One line about what has been measured on a network, for the card (empty when nothing has).
export function measuredSummary(list, chainId) {
  const names = { usdc: 'USDC send', approve: 'USDC approval', swap: 'swap' };
  const parts = ['usdc', 'approve', 'swap'].map(a => [a, measuredGas(list, chainId, a)]).filter(([, m]) => m).map(([a, m]) => `${m.count} ${names[a]}${m.count === 1 ? '' : 's'}`);
  return parts.length ? `Measured from your own confirmed transactions on this network: ${parts.join(', ')}.` : '';
}

// ETH from wei with up to `places` significant digits after the leading zeros, never rounded up:
// 2100000000000n → "0.0000021"; 1234567890000000000n → "1.234567".
export function ethText(wei, places = 2) {
  if (typeof wei !== 'bigint' || wei < 0n) return '';
  if (wei === 0n) return '0';
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, '0');
  if (whole > 0n) {
    const f = frac.slice(0, 6).replace(/0+$/, '');
    return `${whole.toLocaleString('en-US')}${f ? `.${f}` : ''}`;
  }
  const lead = frac.search(/[1-9]/);
  const f = frac.slice(0, Math.min(18, lead + places)).replace(/0+$/, '');
  return `0.${f}`;
}

// Gas price in gwei with sensible precision: 1500000000n → "1.5"; 5021000n → "0.005021".
export function gweiText(wei) {
  if (typeof wei !== 'bigint' || wei < 0n) return '';
  const whole = wei / 1000000000n, frac = (wei % 1000000000n).toString().padStart(9, '0');
  if (whole >= 10n) return whole.toLocaleString('en-US');
  if (whole > 0n) return `${whole}${frac.slice(0, 2).replace(/0+$/, '') ? `.${frac.slice(0, 2).replace(/0+$/, '')}` : ''}`;
  const lead = frac.search(/[1-9]/);
  return lead < 0 ? '0' : `0.${frac.slice(0, lead + 2).replace(/0+$/, '')}`;
}

// Dollar value of a wei amount at a fresh ETH price, or null (no price, or older than an hour).
export function usdFor(wei, price, now = Date.now()) {
  if (typeof wei !== 'bigint' || !price || !(Number(price.usd) > 0) || !(now - Number(price.at) <= PRICE_FRESH_MS)) return null;
  return Number(wei) / 1e18 * Number(price.usd);
}
export function usdText(n) {
  if (n === null || !Number.isFinite(n)) return '';
  if (n > 0 && n < 0.01) return 'under US$0.01';
  return `US$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// How many times the wallet's ETH covers one action's fee (whole times, never rounded up).
export function coverCount(balance, total) {
  if (typeof balance !== 'bigint' || typeof total !== 'bigint' || total <= 0n || balance < 0n) return null;
  return Number(balance / total);
}

// ETH a pilot user should keep for fees: KEEP_TRANSFERS USDC transfers at today's fee, times KEEP_HEADROOM for
// busier hours, rounded UP to two significant digits so the advice is easy to type and never short.
export function keepAdvice(rows, transfers = KEEP_TRANSFERS) {
  const usdc = rows.find(r => r.id === 'usdc') || rows.find(r => r.id === 'eth');
  if (!usdc || usdc.l1Unknown) return null;
  const raw = (typeof usdc.keepTotal === 'bigint' ? usdc.keepTotal : usdc.total) * BigInt(transfers) * KEEP_HEADROOM;
  return { wei: roundUp2(raw), transfers, action: usdc.id };
}
export function roundUp2(wei) {
  if (typeof wei !== 'bigint' || wei <= 0n) return 0n;
  const digits = wei.toString().length;
  if (digits <= 2) return wei;
  const step = 10n ** BigInt(digits - 2);
  return ((wei + step - 1n) / step) * step;
}

// Readings kept in this page only, to show whether fees are high or low compared with earlier checks.
export function addReading(history, reading, max = MAX_HISTORY) {
  const list = Array.isArray(history) ? history.filter(h => h && typeof h.gasPrice === 'bigint') : [];
  if (!reading || typeof reading.gasPrice !== 'bigint') return list;
  return [...list, { chainId: reading.chainId, at: reading.at, gasPrice: reading.gasPrice }].slice(-max);
}
export function feeTrend(history, chainId) {
  const list = (Array.isArray(history) ? history : []).filter(h => h.chainId === Number(chainId));
  if (list.length < 2) return null;
  const prices = list.map(h => h.gasPrice);
  const low = prices.reduce((a, b) => (b < a ? b : a)), high = prices.reduce((a, b) => (b > a ? b : a));
  const now = prices.at(-1);
  const ratio = low > 0n ? Number((now * 100n) / low) / 100 : null;
  return { checks: list.length, since: list[0].at, low, high, now, ratio };
}
export function trendText(trend) {
  if (!trend) return '';
  const range = trend.low === trend.high ? `steady at ${gweiText(trend.low)} gwei` : `between ${gweiText(trend.low)} and ${gweiText(trend.high)} gwei`;
  const where = trend.now === trend.low ? 'Now at the lowest of these checks.' : trend.now === trend.high ? 'Now at the highest of these checks: waiting may be cheaper if nothing is urgent.' : (trend.ratio >= 2 ? `Now ${trend.ratio.toFixed(1)}× the lowest.` : 'Now in the usual range.');
  return `${trend.checks} checks since ${new Date(trend.since).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}: ${range}. ${where}`;
}

export function readingAge(reading, now = Date.now()) {
  if (!reading) return null;
  const minutes = Math.max(0, Math.floor((now - reading.at) / 60000));
  return { minutes, stale: now - reading.at > FEE_FRESH_MS, text: minutes < 1 ? 'just now' : minutes === 1 ? '1 minute ago' : `${minutes} minutes ago` };
}

// One plain sentence that leads the card.
export function feeHeadline(reading, network = {}, { price = null, now = Date.now() } = {}) {
  const rows = feeCosts(reading, network);
  const usdc = rows.find(r => r.id === 'usdc'), eth = rows.find(r => r.id === 'eth');
  const lead = usdc || eth;
  if (!lead) return '';
  const unit = network.testnet ? 'test ETH' : 'ETH';
  const money = network.testnet ? '' : usdText(usdFor(lead.total, price, now));
  const amount = `${lead.l1Unknown ? 'more than ' : ''}${ethText(lead.total)} ${unit}${money ? ` (${money})` : ''}`;
  return `${lead.label} on ${network.name} costs about ${amount} right now${network.testnet ? ' — test ETH has no value' : ''}.`;
}

// What the numbers mean for the pilot, in a sentence or two (or null on test networks without a Base reading).
export function pilotLine(reading, network = {}, { price = null, now = Date.now(), measured = [] } = {}) {
  const rows = feeCosts(reading, network, measured);
  if (network.testnet) return `Fees on ${network.name} are not what pilot users will pay. Switch your wallet and this page to Base (read-only) and check again to see real costs.`;
  const keep = keepAdvice(rows);
  if (!keep) return 'The Base data fee could not be read, so FYNX cannot suggest how much ETH to keep. Check again in a moment.';
  const money = usdText(usdFor(keep.wei, price, now));
  return `Someone who holds only USDC on Base cannot send it: the fee is paid in ETH. Keeping ${ethText(keep.wei)} ETH${money ? ` (${money})` : ''} covers ${keep.transfers} USDC transfers at today's fee with three times the room for busier hours. Worth saying in the pilot invitation and support replies.`;
}

export function costLine(row, network = {}, { price = null, now = Date.now() } = {}) {
  const unit = network.testnet ? 'test ETH' : 'ETH';
  const money = network.testnet ? '' : usdText(usdFor(row.total, price, now));
  const parts = [`${row.gas.toLocaleString('en-US')} gas${row.exact ? '' : ' at most, typically'}`];
  if (usesL1Fee(network)) parts.push(row.l1Unknown ? 'Base data fee not read' : `includes up to ${ethText(row.l1)} ${unit} Base data fee`);
  let own = '';
  if (row.measured && typeof row.own === 'bigint') {
    const m = row.measured, range = m.low === m.high ? `${m.low.toLocaleString('en-US')} gas` : `${m.low.toLocaleString('en-US')}–${m.high.toLocaleString('en-US')} gas`;
    const ownMoney = network.testnet ? '' : usdText(usdFor(row.own, price, now));
    own = `Your ${m.count === 1 ? 'confirmed one' : `${m.count} confirmed`} used ${range}: about ${row.l1Unknown ? 'more than ' : ''}${ethText(row.own)} ${unit}${ownMoney ? ` (${ownMoney})` : ''} at today's price.`;
  }
  return { own, amount: `${row.l1Unknown ? '> ' : row.exact ? '' : '≤ '}${ethText(row.total)} ${unit}`, money, detail: parts.join(' · ') };
}

// Markdown copy for notes, the pilot invitation or a support reply. Public facts only: no wallet address.
export function feeMarkdown(reading, network = {}, { price = null, now = Date.now(), history = [], measured = [] } = {}) {
  const rows = feeCosts(reading, network, measured);
  if (!rows.length) return '';
  const when = new Date(reading.at).toISOString().slice(0, 16).replace('T', ' ');
  const lines = [`# Network fees on ${network.name}`, '', `Read ${when} UTC${reading.block !== null ? ` at block ${reading.block.toLocaleString('en-US')}` : ''}. Gas price ${gweiText(reading.gasPrice)} gwei.`, ''];
  for (const row of rows) {
    const c = costLine(row, network, { price, now });
    lines.push(`- ${row.label}: ${c.amount}${c.money ? ` (${c.money})` : ''} — ${c.detail}${c.own ? `. ${c.own}` : ''}`);
  }
  const p = cleanSentence(pilotLine(reading, network, { price, now, measured }));
  if (p) lines.push('', p);
  const t = trendText(feeTrend(history, reading.chainId));
  if (t) lines.push('', t);
  if (!network.testnet && price && usdFor(1n, price, now) !== null) lines.push('', `Dollar amounts use US$${Number(price.usd).toLocaleString('en-US', { maximumFractionDigits: 2 })} per ETH from the price service. Fees change block by block.`);
  else lines.push('', 'Fees change block by block.');
  return `${lines.join('\n')}\n`;
}
const cleanSentence = s => (typeof s === 'string' ? s.trim() : '');

// For the pilot invitation email: how much ETH a pilot member should keep on Base for fees, from a Base (not test
// network) reading no older than KEEP_FRESH_MS. Null otherwise, so the email simply leaves the line out.
export const KEEP_FRESH_MS = 60 * 60 * 1000;
export function pilotKeep(reading, network = {}, { measured = [], now = Date.now() } = {}) {
  if (!reading || network.testnet !== false || Number(network.id) !== 8453 || reading.chainId !== 8453) return null;
  if (!(now - reading.at <= KEEP_FRESH_MS) || reading.at > now + 60000) return null;
  const keep = keepAdvice(feeCosts(reading, network, measured));
  return keep ? { eth: ethText(keep.wei), transfers: keep.transfers, at: reading.at } : null;
}
