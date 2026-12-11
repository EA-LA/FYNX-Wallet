// Wallet health check (Account security → "Your wallet's health"): read-only facts about the owner's OWN connected
// wallet on the network it is on, turned into a short list of plain-language checks:
//   1. Is it still a plain wallet, or has it been upgraded to a "smart account" (EIP-7702 delegation)? Drainer kits
//      trick people into signing exactly this upgrade, after which the attacker's contract controls the wallet.
//   2. Are transactions waiting in the network queue (pending nonce above the confirmed one)? Every later
//      transaction waits behind a stuck one.
//   3. Is there enough ETH for network fees? Without ETH, USDC cannot be moved at all.
//   4. Is the wallet on USDC's block list on this network?
// Pure helpers: the network is reached only through the `request` function the page passes in (the connected
// wallet's read calls). Nothing here signs, sends, changes or blocks anything. The only thing kept (in this browser)
// is the owner's own "I set this upgrade up myself" confirmation: network, wallet, upgrade contract and the day.
import { readFees, feeCosts, coverCount, ethText } from './fee-check.js';
import { readOwnBlock } from './recipient-activity.js';
import { getAddress } from 'ethers';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const QUANTITY = /^0x[0-9a-fA-F]+$/;
// EIP-7702: an upgraded wallet's code is exactly 0xef0100 followed by the 20-byte address of the contract it uses.
const DELEGATION = /^0xef0100([0-9a-fA-F]{40})$/;
export const HEALTH_FRESH_MS = 10 * 60 * 1000;
// Fewer USDC transfers than this covered by the ETH balance is worth a look.
export const LOW_FEE_TRANSFERS = 3;
export const ACK_KEY = 'fynx-owner-wallet-upgrades-v1';
export const MAX_ACKS = 20;

const big = v => (typeof v === 'string' && QUANTITY.test(v) ? BigInt(v) : null);
const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
// Short form in checksum case (as wallet apps and explorers show it): 0x5A3c…B7e9.
export const shortAddr = a => { if (typeof a !== 'string' || !ADDRESS.test(a)) return ''; const c = getAddress(a.toLowerCase()); return `${c.slice(0, 6)}…${c.slice(-4)}`; };

// Reads everything once. The wallet's code and confirmed transaction count are required; the waiting count, the fee
// reading (gas price + ETH balance) and the USDC block list are optional, and each failure leaves only its own check
// as "could not read".
export async function readWalletHealth(request, address, network = {}, { now = Date.now() } = {}) {
  if (!ADDRESS.test(String(address || ''))) throw new Error('Connect your wallet first.');
  if (!Number.isSafeInteger(Number(network.id)) || !network.name) throw new Error('Choose a supported network first.');
  const a = address.toLowerCase();
  const [code, latestHex, pendingHex, fees, usdcBlocked] = await Promise.all([
    request({ method: 'eth_getCode', params: [a, 'latest'] }),
    request({ method: 'eth_getTransactionCount', params: [a, 'latest'] }),
    request({ method: 'eth_getTransactionCount', params: [a, 'pending'] }).catch(() => null),
    readFees(request, network, { owner: a, now }).catch(() => null),
    readOwnBlock(request, a, network),
  ]);
  const latest = big(latestHex), pending = big(pendingHex);
  if (typeof code !== 'string' || !/^0x[0-9a-fA-F]*$/.test(code) || latest === null || latest > 10n ** 12n) {
    throw new Error('The network gave an unreadable answer. Try again in a moment.');
  }
  const delegated = code.match(DELEGATION);
  const bare = code === '0x' || /^0x0*$/.test(code);
  return {
    address: a, chainId: Number(network.id), checkedAt: now,
    kind: bare ? 'wallet' : delegated ? 'delegated' : 'contract',
    delegate: delegated ? `0x${delegated[1].toLowerCase()}` : null,
    latest: Number(latest),
    // Some wallets answer "pending" with the confirmed count or not at all; never below the confirmed count.
    pending: pending === null || pending > 10n ** 12n ? null : Number(pending < latest ? latest : pending),
    fees, usdcBlocked,
  };
}

// ---- "I set this upgrade up myself": kept in this browser only (no amounts, no names). ----
export const ackKey = (chainId, address, delegate) => `${Number(chainId)}:${String(address || '').toLowerCase()}:${String(delegate || '').toLowerCase()}`;
const ACK_ID = /^\d{1,12}:0x[0-9a-f]{40}:0x[0-9a-f]{40}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export function cleanAcks(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const entries = Object.entries(raw).filter(([k, v]) => ACK_ID.test(k) && typeof v === 'string' && DAY.test(v))
    .sort((x, y) => (x[1] < y[1] ? 1 : x[1] > y[1] ? -1 : 0)).slice(0, MAX_ACKS);
  for (const [k, v] of entries) out[k] = v;
  return out;
}
export function acknowledge(acks, facts, day) {
  if (!facts || facts.kind !== 'delegated' || !facts.delegate || !DAY.test(String(day))) return cleanAcks(acks);
  return cleanAcks({ ...cleanAcks(acks), [ackKey(facts.chainId, facts.address, facts.delegate)]: day });
}
export function unacknowledge(acks, facts) {
  const next = { ...cleanAcks(acks) };
  if (facts?.delegate) delete next[ackKey(facts.chainId, facts.address, facts.delegate)];
  return next;
}

// The checks. Each: { id, state: 'good' | 'warn' | 'bad' | 'info', title, detail, action? }.
// action: 'emergency' (the emergency plan), 'track' (Crypto tools → Track), 'guide' (test guide / faucets),
// 'fees' (Crypto tools → Network fees), 'ack' / 'unack' (confirm or take back "I set this up myself").
export function walletHealth(facts, network = {}, { acks = {}, measured = [] } = {}) {
  if (!facts) return null;
  const where = network.name || 'this network', eth = network.testnet ? 'test ETH' : 'ETH', usdc = network.testnet ? 'test USDC' : 'USDC';
  const checks = [];

  // 1. Plain wallet or upgraded.
  if (facts.kind === 'wallet') {
    checks.push({ id: 'upgrade', state: 'good', title: 'A plain wallet, not upgraded', detail: `No contract is attached to your wallet on ${where}: only your own key can move what it holds.` });
  } else if (facts.kind === 'delegated') {
    const day = cleanAcks(acks)[ackKey(facts.chainId, facts.address, facts.delegate)];
    const who = shortAddr(facts.delegate);
    checks.push(day
      ? { id: 'upgrade', state: 'info', title: 'Upgraded to a smart account (you confirmed it)', detail: `Your wallet on ${where} hands its behaviour to the contract ${who}. You confirmed on ${day} that you set this up yourself. If the contract ever changes, this check asks again.`, action: 'unack' }
      : { id: 'upgrade', state: 'bad', title: 'Upgraded to a smart account: did you do this?', detail: `Your wallet on ${where} has handed its behaviour to the contract ${who} (an EIP-7702 “smart account” upgrade). Some wallet apps offer this, but drainer scams trick people into signing the same upgrade, after which that contract controls everything in the wallet. If you did not switch this on yourself in your wallet app, treat it as an emergency: stop using this wallet and move what is left to a new one.`, action: 'ack' });
  } else {
    checks.push({ id: 'upgrade', state: 'info', title: 'A contract wallet', detail: `Your connected address runs its own code on ${where} (for example a Safe or another smart-contract wallet). FYNX’s transfer review is built for plain wallets, and only your wallet app can say who may control this one.` });
  }

  // 2. Waiting transactions.
  if (!Number.isSafeInteger(facts.pending)) {
    checks.push({ id: 'waiting', state: 'info', title: 'Waiting transactions: not readable', detail: 'Your wallet did not say how many transactions are waiting. Track shows each transaction sent from this page.', action: 'track' });
  } else if (facts.pending > facts.latest) {
    const n = facts.pending - facts.latest;
    checks.push({ id: 'waiting', state: 'warn', title: `${plural(n, 'transaction')} waiting`, detail: `${n === 1 ? 'One transaction has' : `${n} transactions have`} been sent but not confirmed on ${where} (number ${facts.latest}${n > 1 ? ` to ${facts.pending - 1}` : ''}). Everything you send later waits behind ${n === 1 ? 'it' : 'them'}. In Track you can speed up or cancel one sent from this page; otherwise use your wallet app.`, action: 'track' });
  } else {
    checks.push({ id: 'waiting', state: 'good', title: 'Nothing stuck', detail: `No transaction is waiting in the network queue. ${facts.latest ? `Your wallet has sent ${plural(facts.latest, 'transaction')} on ${where}.` : `Your wallet has not sent anything on ${where} yet.`}` });
  }

  // 3. ETH for fees.
  const reading = facts.fees;
  if (!reading || typeof reading.balance !== 'bigint') {
    checks.push({ id: 'fees', state: 'info', title: 'Network fee money: not readable', detail: `The ${eth} balance or today’s fee could not be read. Network fees shows both.`, action: 'fees' });
  } else if (reading.balance === 0n) {
    checks.push({ id: 'fees', state: 'bad', title: `No ${eth} for network fees`, detail: `Every transaction on ${where} is paid in ${eth}, so without any you cannot send ${network.usdc ? usdc : 'anything'} or swap. ${network.testnet ? 'Get free test ETH from a faucet (Test guide).' : `Send a little ${eth} to this wallet first.`}`, action: network.testnet ? 'guide' : 'fees' });
  } else {
    const rows = feeCosts(reading, network, measured);
    const row = rows.find(r => r.id === 'usdc') || rows.find(r => r.id === 'eth');
    const cost = row ? (typeof row.keepTotal === 'bigint' ? row.keepTotal : row.total) : null;
    const n = row ? coverCount(reading.balance, cost) : null;
    const what = row?.id === 'usdc' ? `${usdc} transfer` : `${eth} transfer`;
    const atLeast = row?.l1Unknown ? ' (before Base’s small data fee, which could not be read)' : '';
    if (n === null) {
      checks.push({ id: 'fees', state: 'info', title: `${ethText(reading.balance, 4)} ${eth} for fees`, detail: 'Today’s fee could not be worked out, so how many transfers this covers is not known.', action: 'fees' });
    } else if (n < LOW_FEE_TRANSFERS) {
      checks.push({ id: 'fees', state: 'warn', title: n === 0 ? `Not enough ${eth} for one ${what}` : `Only enough ${eth} for ${plural(n, what)}`, detail: `You hold ${ethText(reading.balance, 4)} ${eth}; one ${what} costs about ${ethText(cost, 2)} ${eth} at today’s fee${atLeast}. Fees move with traffic, so add a little ${eth} before you need it.${network.testnet ? ' Free test ETH: Test guide.' : ''}`, action: network.testnet ? 'guide' : 'fees' });
    } else {
      checks.push({ id: 'fees', state: 'good', title: `Enough ${eth} for fees`, detail: `${ethText(reading.balance, 4)} ${eth} covers ${n > 1000 ? 'more than 1,000' : `about ${n.toLocaleString('en-US')}`} ${what}s at today’s fee${atLeast}.` });
    }
  }

  // 4. USDC block list (only where FYNX has USDC).
  if (ADDRESS.test(network.usdc || '')) {
    if (facts.usdcBlocked === true) checks.push({ id: 'usdc', state: 'bad', title: `On USDC’s block list on ${where}`, detail: `Circle, the company that issues USDC, has blocked this wallet. Every ${usdc} transfer to or from it is refused, and failed attempts still cost a fee. ETH is not affected. If this is your real wallet, contact Circle support.`, action: 'emergency' });
    else if (facts.usdcBlocked === false) checks.push({ id: 'usdc', state: 'good', title: 'Not on USDC’s block list', detail: `${usdc} can move normally from this wallet on ${where}.` });
    else checks.push({ id: 'usdc', state: 'info', title: 'USDC block list: not readable', detail: 'The USDC contract did not answer just now. Check again in a moment.' });
  }

  const count = s => checks.filter(c => c.state === s).length;
  const bad = count('bad'), warn = count('warn'), good = count('good');
  const verdict = bad ? 'bad' : warn ? 'warn' : 'good';
  const title = bad ? `${plural(bad, 'thing')} need${bad === 1 ? 's' : ''} you now` : warn ? `${plural(warn, 'thing')} worth a look` : 'Healthy';
  return { checks, bad, warn, good, scored: bad + warn + good, verdict, title };
}

// How old a check is: fresh for HEALTH_FRESH_MS, then the card asks for a new one.
export function healthAge(checkedAt, now = Date.now()) {
  if (!Number.isFinite(checkedAt) || !Number.isFinite(now)) return { stale: true, text: '' };
  const minutes = Math.max(0, Math.floor((now - checkedAt) / 60000));
  const hours = Math.floor(minutes / 60);
  const ago = minutes < 1 ? 'just now' : hours >= 1 ? `${plural(hours, 'hour')} ago` : `${plural(minutes, 'minute')} ago`;
  return { stale: now - checkedAt >= HEALTH_FRESH_MS, text: `Checked ${ago}` };
}

// Plain text for "Copy wallet check": the short address and fixed words only (no balance amounts beyond what the
// check says, no notes, nothing secret).
export function healthText(result, facts, network = {}) {
  if (!result || !facts) return '';
  const when = new Date(facts.checkedAt).toISOString().slice(0, 16).replace('T', ' ');
  const mark = { good: '✓', warn: '!', bad: '✗', info: 'i' };
  return [
    `FYNX wallet health · ${network.name || 'network'} · ${shortAddr(facts.address)} · ${when} UTC`,
    `Result: ${result.title}`,
    ...result.checks.map(c => `${mark[c.state]} ${c.title}: ${c.detail}`),
    'Read-only check from the owner workspace. Nothing was signed or sent.',
  ].join('\n');
}

// ---- The last result, kept in this browser so Today and the emergency plan can show it after the page is closed. ----
// One small record per network and wallet: the network's name, the SHORT wallet address, when it was checked, the
// verdict, the counts and which checks were not fine (fixed ids). No balances, no amounts, no full address.
export const MEMO_KEY = 'fynx-owner-wallet-health-v1';
export const MAX_MEMOS = 8;
// A security finding (unconfirmed smart-account upgrade, USDC block list) leads Today for this long after the check.
export const ALARM_DAYS = 7;
// After this long the kept result is old: Today asks for a new check.
export const MEMO_STALE_DAYS = 30;
const DAY_MS = 86400000;
const PROBLEMS = {
  'upgrade:bad': 'a smart-account upgrade you have not confirmed',
  'usdc:bad': 'the wallet on USDC’s block list',
  'fees:bad': 'no ETH for network fees',
  'fees:warn': 'little ETH left for network fees',
  'waiting:warn': 'transactions waiting',
};
const ALARMS = ['upgrade:bad', 'usdc:bad'];
const SHORT = /^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/;
const memoKey = m => `${m.chainId}:${m.short.toLowerCase()}`;
const cleanName = v => (typeof v === 'string' ? v.replace(/[^\p{L}\p{N} ().-]/gu, '').trim().slice(0, 40) : '');

export function cleanHealthMemos(raw, now = Date.now()) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set(), out = [];
  const items = raw.filter(m => m && typeof m === 'object'
    && Number.isSafeInteger(m.chainId) && m.chainId > 0 && typeof m.short === 'string' && SHORT.test(m.short)
    && cleanName(m.network) && Number.isFinite(m.at) && m.at <= now + 5 * 60000 && m.at > now - 400 * DAY_MS
    && ['good', 'warn', 'bad'].includes(m.verdict)
    && [m.good, m.scored].every(n => Number.isInteger(n) && n >= 0 && n <= 10) && m.good <= m.scored
    && Array.isArray(m.problems) && m.problems.every(p => Object.hasOwn(PROBLEMS, p)))
    .sort((a, b) => b.at - a.at);
  for (const m of items) {
    const k = memoKey(m); if (seen.has(k)) continue; seen.add(k);
    out.push({ chainId: m.chainId, network: cleanName(m.network), short: m.short, at: m.at, verdict: m.verdict, good: m.good, scored: m.scored, problems: [...new Set(m.problems)] });
    if (out.length >= MAX_MEMOS) break;
  }
  return out;
}

// Keep (or update) the record for this network and wallet. An older reading never replaces a newer one.
export function rememberHealth(memos, facts, result, network = {}, now = Date.now()) {
  const list = cleanHealthMemos(memos, now);
  const short = facts ? shortAddr(facts.address) : '';
  if (!facts || !result || !short || !cleanName(network.name)) return list;
  const memo = {
    chainId: Number(facts.chainId), network: cleanName(network.name), short, at: facts.checkedAt,
    verdict: result.verdict, good: result.good, scored: result.scored,
    problems: result.checks.filter(c => c.state === 'bad' || c.state === 'warn').map(c => `${c.id}:${c.state}`).filter(p => Object.hasOwn(PROBLEMS, p)),
  };
  const old = list.find(m => memoKey(m) === memoKey(memo));
  if (old && old.at > memo.at) return list;
  return cleanHealthMemos([memo, ...list.filter(m => m !== old)], now);
}

const agoText = (at, now) => {
  const mins = Math.max(0, Math.floor((now - at) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 48 * 60) return `${Math.floor(mins / 60)} h ago`;
  return `${Math.floor(mins / 1440)} days ago`;
};
export const problemWords = p => PROBLEMS[p] || '';
const joinWords = list => (list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);

// What Today and the emergency plan show. null when nothing was ever checked in this browser.
//   latest: the newest kept record; alarm: the newest record from the last ALARM_DAYS days with a security finding
//   (an unconfirmed smart-account upgrade or the USDC block list), with a headline; stale: latest older than
//   MEMO_STALE_DAYS; value / detail / tone for the Today tile; line for the emergency plan.
export function briefHealth(memos, now = Date.now()) {
  const list = cleanHealthMemos(memos, now);
  if (!list.length) return null;
  const latest = list[0];
  const ago = agoText(latest.at, now);
  const stale = now - latest.at > MEMO_STALE_DAYS * DAY_MS;
  const alarmMemo = list.find(m => now - m.at <= ALARM_DAYS * DAY_MS && m.problems.some(p => ALARMS.includes(p)));
  const alarm = alarmMemo ? {
    ...alarmMemo,
    words: alarmMemo.problems.filter(p => ALARMS.includes(p)).map(problemWords),
    headline: `Your wallet check found ${joinWords(alarmMemo.problems.filter(p => ALARMS.includes(p)).map(problemWords))} (${alarmMemo.short} on ${alarmMemo.network}, ${agoText(alarmMemo.at, now)}). If you did not do this yourself, follow the emergency plan now.`,
  } : null;
  const words = latest.problems.map(problemWords);
  const detail = `${words.length ? `${words[0]}${words.length > 1 ? ` (+${words.length - 1})` : ''} · ` : ''}${latest.network} · checked ${ago}${stale ? ' · check again' : ''}`;
  const tone = latest.verdict === 'bad' ? 'overdue' : latest.verdict === 'warn' || stale ? 'soon' : 'done';
  const result = latest.verdict === 'good' ? 'healthy' : latest.verdict === 'bad' ? `${words.length ? `found ${joinWords(words)}` : 'needs you'}` : `worth a look: ${joinWords(words)}`;
  const line = `Last wallet check: ${latest.short} on ${latest.network}, ${ago}: ${result}.${stale ? ' That is old; check again.' : ''}`;
  return { latest, alarm, stale, ago, value: `${latest.good}/${latest.scored}`, detail, tone, line, others: list.length - 1 };
}
