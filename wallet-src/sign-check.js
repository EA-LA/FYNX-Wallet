// Signature check (Crypto tools → "What is this asking you to sign?"): two read-only helpers for the owner and for
// pilot support.
//
// 1. explainRequest(): paste what a site or a customer's wallet shows as a signing request — transaction data
//    (0x…), a whole transaction or JSON-RPC request, EIP-712 typed data, a sign-in (SIWE) message, a plain message
//    or a bare 32-byte hash — and get, in plain words, whether it can move money, to whom, how much and until when.
//    Spenders and recipients are matched against the connected wallet, saved wallets and the contracts FYNX itself
//    uses, so an unknown address stands out.
// 2. checkSignature(): paste a message and its signature (for example a customer proving they own an address) and
//    see which wallet signed it, and whether that is the address they claimed.
//
// Pure: no network, no storage. Nothing here signs, sends, approves or saves anything. Smart-contract wallets
// (EIP-1271) cannot be checked offline, which the result says.
import { Interface, getAddress, verifyMessage, verifyTypedData, toUtf8String, getBytes, TypedDataEncoder } from 'ethers';
import { NETWORKS } from '../firebase-wallet/functions/networks.js';
import { looksSecret } from './launch-tracker.js';

export const MAX_INPUT = 20000;
// From this many token units up, an amount is "no limit" (same threshold as Spending permissions).
export const UNLIMITED_FROM = 2n ** 128n;
// A permission that stays valid this long or longer is called out as long-lived.
export const LONG_DAYS = 30;
// Uniswap's Permit2 contract has the same address on every network (Uniswap deployment documentation).
export const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = '0x0000000000000000000000000000000000000000';

const ERC = new Interface([
  'function transfer(address to,uint256 amount)',
  'function approve(address spender,uint256 amount)',
  'function transferFrom(address from,address to,uint256 amount)',
  'function increaseAllowance(address spender,uint256 addedValue)',
  'function setApprovalForAll(address operator,bool approved)',
  'function safeTransferFrom(address from,address to,uint256 tokenId)',
  'function safeTransferFrom(address from,address to,uint256 tokenId,bytes data)',
  'function permit(address owner,address spender,uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s)',
  'function approve(address token,address spender,uint160 amount,uint48 expiration)',
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params)',
  'function multicall(uint256 deadline,bytes[] data)',
  'function multicall(bytes[] data)',
  'function unwrapWETH9(uint256 amountMinimum,address recipient)',
]);

const lower = a => (typeof a === 'string' && ADDRESS.test(a) ? a.toLowerCase() : null);
export const shortAddr = a => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
const checksum = a => { try { return getAddress(a); } catch { return a; } };

// Exact token amount without rounding: units 1500000n, decimals 6 → "1.5".
export function unitsText(units, decimals) {
  if (typeof units !== 'bigint' || units < 0n || !Number.isInteger(decimals) || decimals < 0) return '';
  const base = 10n ** BigInt(decimals), whole = units / base;
  const frac = decimals ? (units % base).toString().padStart(decimals, '0').replace(/0+$/, '') : '';
  return `${whole.toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
}

// Addresses FYNX can name: the connected wallet, the owner's saved wallets and the contracts FYNX itself uses on
// every supported network. Later entries never overwrite earlier ones, so the owner's own names win.
export function knownAddresses({ own = null, saved = [] } = {}) {
  const map = new Map();
  const add = (address, label, kind) => { const k = lower(address); if (k && !map.has(k)) map.set(k, { label, kind }); };
  add(own, 'your connected wallet', 'own');
  for (const s of Array.isArray(saved) ? saved : []) add(s?.address || s?.key, s?.label ? `your saved wallet “${String(s.label).slice(0, 40)}”` : 'one of your saved wallets', 'saved');
  for (const n of Object.values(NETWORKS)) {
    add(n.router, `the Uniswap swap router FYNX uses (${n.name})`, 'fynx');
    add(n.usdc, `the USDC token contract (${n.name})`, 'token');
    add(n.weth, 'the wrapped ETH (WETH) contract', 'token');
  }
  add(PERMIT2, 'Uniswap Permit2 (a shared approval contract many apps use)', 'permit2');
  return map;
}

// Token name and decimals for a contract address on any supported network (USDC and WETH only).
export function tokenInfo(address) {
  const k = lower(address);
  if (!k) return null;
  for (const n of Object.values(NETWORKS)) {
    if (lower(n.usdc) === k) return { symbol: 'USDC', decimals: 6, network: n.name, testnet: n.testnet };
    if (lower(n.weth) === k) return { symbol: 'WETH', decimals: 18, network: n.name, testnet: n.testnet };
  }
  return null;
}

function amountText(units, token) {
  if (typeof units !== 'bigint') return '';
  if (units >= UNLIMITED_FROM) return `no limit (everything ${token ? `of this ${tokenInfo(token)?.symbol || 'token'}` : 'it holds'})`;
  const info = tokenInfo(token);
  if (info) return `${unitsText(units, info.decimals)} ${info.symbol}${info.testnet ? ' (test token)' : ''}`;
  return `${units.toLocaleString('en-US')} units of the token at ${shortAddr(checksum(token || ''))} (FYNX does not know its decimals)`;
}

function who(address, known) {
  const k = lower(address);
  if (!k) return { text: 'an unreadable address', known: false };
  if (k === ZERO) return { text: 'the zero address (nobody)', known: true, kind: 'zero' };
  const hit = known.get(k);
  return hit ? { text: `${shortAddr(checksum(k))} — ${hit.label}`, known: true, kind: hit.kind } : { text: `${shortAddr(checksum(k))} — not one of your saved wallets or FYNX's contracts`, known: false };
}

// Deadline or expiry in seconds → plain words relative to `now` (ms).
export function untilText(seconds, now = Date.now()) {
  let s;
  try { s = BigInt(seconds); } catch { return { text: 'unreadable', long: false, past: false }; }
  if (s === 0n) return { text: 'no end date', long: true, past: false };
  if (s >= 10n ** 11n) return { text: 'never (the date is thousands of years away)', long: true, past: false };
  const ms = Number(s) * 1000, days = (ms - now) / 86400000;
  const date = new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  if (ms <= now) return { text: `${date} (already passed)`, long: false, past: true };
  const span = days < 1 ? `in about ${Math.max(1, Math.round(days * 24))} hour(s)` : `in about ${Math.round(days).toLocaleString('en-US')} day(s)`;
  return { text: `${date} (${span})`, long: days >= LONG_DAYS, past: false };
}

const RESULT = (kind, level, verdict, what, extra = {}) => ({ kind, level, verdict, what, facts: [], flags: [], advice: [], ...extra });
const flag = (r, level, text) => { r.flags.push({ level, text }); };
const worst = (a, b) => (['stop', 'danger', 'caution', 'safe', 'info'].indexOf(a) <= ['stop', 'danger', 'caution', 'safe', 'info'].indexOf(b) ? a : b);
function raise(r, level) { r.level = worst(r.level, level); return r; }

function networkLine(r, chainId, ctx) {
  const id = Number(chainId);
  if (!Number.isSafeInteger(id) || id <= 0) return;
  const n = NETWORKS[id];
  r.facts.push(['Network', n ? `${n.name}${n.testnet ? ' (test network)' : ' (real money)'}` : `chain ${id} (not a network FYNX supports)`]);
  if (ctx.chainId && Number(ctx.chainId) !== id) { flag(r, 'caution', `It is for ${n ? n.name : `chain ${id}`}, not the network your wallet is on in Step 1. A site that asks for the wrong network is a warning sign.`); raise(r, 'caution'); }
}

// ---------- transactions ----------
function explainCall(data, to, value, ctx, now) {
  const known = ctx.known;
  const sel = data.slice(0, 10).toLowerCase();
  const target = who(to, known);
  let parsed = null;
  try { parsed = ERC.parseTransaction({ data, value: value ?? 0n }); } catch { parsed = null; }
  if (!parsed) {
    const r = RESULT('transaction', 'caution', 'A contract action FYNX cannot read', `A transaction that calls function ${sel} on ${to ? target.text : 'a contract'}. FYNX only reads token transfers, approvals and its own swaps, so it cannot tell you what this does.`);
    if (value > 0n) { r.facts.push(['ETH sent with it', `${unitsText(value, 18)} ETH`]); flag(r, 'caution', 'It also sends ETH.'); }
    r.advice.push('Only approve it if you started this action yourself on an app you trust, and your wallet shows the same contract.', 'If someone sent you a link or a message asking you to approve it, reject it.');
    return r;
  }
  const a = parsed.args, name = parsed.name, sig = parsed.signature;
  const token = to;
  if (sig === 'transfer(address,uint256)') {
    const rcpt = who(a.to, known);
    const r = RESULT('transaction', rcpt.known ? 'safe' : 'caution', 'Sends tokens now', `Sends ${amountText(a.amount, token)} from your wallet to ${rcpt.text}.`);
    r.facts.push(['Token', who(token, known).text], ['Amount', amountText(a.amount, token)], ['Recipient', rcpt.text]);
    if (!rcpt.known) { flag(r, 'caution', 'The recipient is not one of your saved wallets. Compare every character with your own records, not with your history.'); }
    if (rcpt.kind === 'token' || rcpt.kind === 'fynx') { flag(r, 'danger', 'The recipient is a contract, not a person: tokens sent there are usually lost.'); raise(r, 'danger'); }
    return r;
  }
  if (sig === 'approve(address,uint256)' || sig === 'increaseAllowance(address,uint256)') {
    const amount = sig.startsWith('approve') ? a.amount : a.addedValue, sp = who(a.spender, known);
    if (sig.startsWith('approve') && amount === 0n) {
      const r = RESULT('transaction', 'safe', 'Removes a permission', `Sets the amount ${sp.text} may take to zero: this revokes an earlier approval.`);
      r.facts.push(['Token', who(token, known).text], ['Spender', sp.text]);
      return r;
    }
    const unlimited = amount >= UNLIMITED_FROM;
    const r = RESULT('transaction', unlimited ? 'danger' : 'caution', unlimited ? 'Lets someone take ALL of a token, any time' : 'Lets someone take tokens later',
      `${sig.startsWith('approve') ? 'Allows' : 'Raises what'} ${sp.text} ${sig.startsWith('approve') ? 'to take' : 'may take by'} ${amountText(amount, token)} out of your wallet later, without asking you again.`);
    r.facts.push(['Token', who(token, known).text], ['Allowed amount', amountText(amount, token)], ['Spender', sp.text]);
    if (sp.kind === 'fynx') flag(r, 'safe', 'This is the swap router FYNX itself uses: Step 4 asks for exactly the amount of one swap.');
    else if (!sp.known) { flag(r, 'danger', 'The spender is unknown. Scam sites ask for approvals to their own contract, then empty the wallet days later.'); raise(r, 'danger'); }
    if (unlimited) flag(r, 'danger', 'No limit: if that contract is ever hacked or malicious, it can take everything of this token.');
    if (sp.kind === 'own' || sp.kind === 'saved') { flag(r, 'caution', 'The spender is a personal wallet. Apps never need that: only approve it if you set it up yourself.'); raise(r, 'caution'); }
    r.advice.push('Approve only the amount you are about to use, never “unlimited”.', 'Afterwards, check it in Spending permissions and revoke it when you are done.');
    return r;
  }
  if (sig === 'transferFrom(address,address,uint256)') {
    const from = who(a.from, known), rcpt = who(a.to, known);
    const r = RESULT('transaction', 'caution', 'Moves tokens using a permission', `Moves ${amountText(a.amount, token)} from ${from.text} to ${rcpt.text}, using an approval given earlier.`);
    r.facts.push(['Token', who(token, known).text], ['From', from.text], ['To', rcpt.text], ['Amount', amountText(a.amount, token)]);
    if (from.kind === 'own' && !rcpt.known) { flag(r, 'danger', 'It takes tokens out of your wallet to an unknown address.'); raise(r, 'danger'); }
    return r;
  }
  if (sig === 'setApprovalForAll(address,bool)') {
    const op = who(a.operator, known);
    if (!a.approved) { const r = RESULT('transaction', 'safe', 'Removes a collection permission', `Stops ${op.text} from moving your items in this collection.`); r.facts.push(['Collection', who(token, known).text], ['Operator', op.text]); return r; }
    const r = RESULT('transaction', 'danger', 'Hands over a whole collection', `Lets ${op.text} move EVERY item you own in the collection at ${shortAddr(checksum(token || ''))}, now and later, without asking you again.`);
    r.facts.push(['Collection', who(token, known).text], ['Operator', op.text]);
    flag(r, 'danger', 'This is how most NFT thefts happen. FYNX never asks for it.');
    r.advice.push('Reject it unless you are listing on a marketplace you opened yourself and the operator is that marketplace’s published contract.');
    return r;
  }
  if (name === 'safeTransferFrom') {
    const from = who(a.from, known), rcpt = who(a.to, known);
    const r = RESULT('transaction', rcpt.known ? 'caution' : 'danger', 'Sends a collectible (NFT)', `Sends item #${a.tokenId.toString()} of the collection at ${shortAddr(checksum(token || ''))} from ${from.text} to ${rcpt.text}.`);
    r.facts.push(['Collection', who(token, known).text], ['Item', `#${a.tokenId.toString()}`], ['To', rcpt.text]);
    if (!rcpt.known) flag(r, 'danger', 'The recipient is unknown. A “verify your NFT” or “claim” page that asks for this is stealing it.');
    return r;
  }
  if (sig === 'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)') {
    const sp = who(a.spender, known), until = untilText(a.deadline, now);
    const r = RESULT('transaction', sp.known ? 'caution' : 'danger', 'Submits a signed permission', `Turns a signed permit into an approval: ${sp.text} may take ${amountText(a.value, token)} from ${who(a.owner, known).text}.`);
    r.facts.push(['Token', who(token, known).text], ['Spender', sp.text], ['Amount', amountText(a.value, token)], ['Valid until', until.text]);
    return r;
  }
  if (sig === 'approve(address,address,uint160,uint48)') {
    const sp = who(a.spender, known), until = untilText(a.expiration, now), unlimited = a.amount >= UNLIMITED_FROM;
    const r = RESULT('transaction', sp.known ? 'caution' : 'danger', 'Gives a Permit2 permission', `Through Permit2, lets ${sp.text} take ${amountText(a.amount, a.token)} until ${until.text}.`);
    r.facts.push(['Token', who(a.token, known).text], ['Spender', sp.text], ['Amount', amountText(a.amount, a.token)], ['Valid until', until.text]);
    if (unlimited) flag(r, 'danger', 'No limit on the amount.');
    if (until.long) flag(r, 'caution', `It stays valid for ${LONG_DAYS} days or more.`);
    if (!sp.known) flag(r, 'danger', 'The spender is unknown.');
    return r;
  }
  // Uniswap swap router calls (the kind FYNX's Step 4 builds).
  if (name === 'multicall' || name === 'exactInputSingle' || name === 'unwrapWETH9') {
    const inner = name === 'multicall' ? [...a.data] : [data];
    const parts = [];
    for (const d of inner) { try { parts.push(ERC.parseTransaction({ data: d })); } catch { parts.push(null); } }
    const swap = parts.find(p => p?.name === 'exactInputSingle'), unwrap = parts.find(p => p?.name === 'unwrapWETH9');
    const unknownParts = parts.filter(p => !p || !['exactInputSingle', 'unwrapWETH9'].includes(p.name)).length;
    if (!swap) return explainUnknownMulticall(to, value, target, now, a, name);
    const p = swap.args.params;
    const inInfo = tokenInfo(p.tokenIn);
    const payWith = inInfo?.symbol === 'WETH' && value > 0n ? `${unitsText(p.amountIn, 18)} ETH` : amountText(p.amountIn, p.tokenIn);
    const getOut = unwrap ? `${unitsText(p.amountOutMinimum, 18)} ETH` : amountText(p.amountOutMinimum, p.tokenOut);
    const rcpt = who(unwrap ? unwrap.args.recipient : p.recipient, known);
    const routerOk = target.kind === 'fynx';
    const r = RESULT('transaction', routerOk && rcpt.kind === 'own' && !unknownParts ? 'safe' : 'caution', 'A swap', `Swaps ${payWith} for at least ${getOut}, paid to ${rcpt.text}.`);
    r.facts.push(['Router', target.text], ['You pay', payWith], ['You get at least', getOut], ['Paid to', rcpt.text]);
    if (name === 'multicall' && a.length === 2) r.facts.push(['Must happen before', untilText(a.deadline, now).text]);
    if (!routerOk) flag(r, 'caution', 'The router is not the one FYNX uses. Make sure the app is the one you opened.');
    if (!rcpt.known) { flag(r, 'danger', 'The swapped tokens go to an address that is not yours.'); raise(r, 'danger'); }
    else if (rcpt.kind !== 'own') flag(r, 'caution', 'The swapped tokens do not go to your connected wallet.');
    if (p.amountOutMinimum === 0n) { flag(r, 'danger', 'There is no minimum: you could receive almost nothing. FYNX always sets one.'); raise(r, 'danger'); }
    if (unknownParts) { flag(r, 'caution', `It also does ${unknownParts} other thing(s) FYNX cannot read.`); raise(r, 'caution'); }
    return r;
  }
  return RESULT('transaction', 'caution', 'A contract action', `Calls ${sig} on ${target.text}.`);
}

function explainUnknownMulticall(to, value, target, now, a, name) {
  const r = RESULT('transaction', 'caution', 'Several contract actions in one', `A bundle of ${name === 'multicall' ? a.data.length : 1} action(s) on ${target.text} that FYNX cannot read one by one.`);
  if (value > 0n) r.facts.push(['ETH sent with it', `${unitsText(value, 18)} ETH`]);
  r.advice.push('Only approve it if you started this action yourself on an app you trust.');
  return r;
}

function explainTransaction(tx, ctx, now) {
  const to = tx.to ?? null, data = typeof (tx.data ?? tx.input) === 'string' ? (tx.data ?? tx.input) : '0x';
  let value = 0n;
  try { value = tx.value === undefined || tx.value === null || tx.value === '' ? 0n : BigInt(tx.value); } catch { value = 0n; }
  if (to !== null && !lower(to)) return RESULT('unknown', 'caution', 'The “to” address is not a full address', 'A transaction needs a 0x address of 40 characters in “to”.');
  if (!/^0x([0-9a-fA-F]{2})*$/.test(data)) return RESULT('unknown', 'caution', 'The data is not readable', 'Transaction data must be 0x followed by pairs of hex characters.');
  let r;
  if (!to) {
    r = RESULT('transaction', 'caution', 'Creates a new contract', 'This transaction has no recipient: it deploys a new contract. Wallet users never need to do this for a site.');
  } else if (data === '0x') {
    const rcpt = who(to, ctx.known);
    r = RESULT('transaction', rcpt.known ? 'safe' : 'caution', 'Sends ETH now', `Sends ${unitsText(value, 18)} ETH to ${rcpt.text}.`);
    r.facts.push(['Amount', `${unitsText(value, 18)} ETH`], ['Recipient', rcpt.text]);
    if (!rcpt.known) flag(r, 'caution', 'The recipient is not one of your saved wallets. Compare every character with your own records.');
    if (rcpt.kind === 'token') { flag(r, 'danger', 'The recipient is a token contract: ETH sent there is usually lost.'); raise(r, 'danger'); }
  } else {
    r = explainCall(data, to, value, ctx, now);
    if (value > 0n && !r.facts.some(f => /ETH/.test(f[0]) || /ETH$/.test(f[1]))) r.facts.push(['ETH sent with it', `${unitsText(value, 18)} ETH`]);
  }
  networkLine(r, tx.chainId !== undefined ? Number(BigInt(tx.chainId)) : null, ctx);
  return r;
}

// ---------- typed data (EIP-712) ----------
function explainTyped(td, ctx, now) {
  const domain = td.domain || {}, msg = td.message || {}, primary = String(td.primaryType || '');
  const known = ctx.known;
  try { const types = { ...td.types }; delete types.EIP712Domain; TypedDataEncoder.from(types); } catch {
    return RESULT('unknown', 'caution', 'Typed data FYNX cannot read', 'It looks like a structured signature request (EIP-712) but its “types” are incomplete.');
  }
  const app = domain.name ? `“${String(domain.name).slice(0, 60)}”` : 'an app';
  const contract = who(domain.verifyingContract, known);
  let r;
  if (primary === 'Permit' && msg.spender !== undefined) {
    const token = domain.verifyingContract, sp = who(msg.spender, known), until = untilText(msg.deadline ?? 0, now);
    let amount = 0n; try { amount = BigInt(msg.value); } catch { /* unreadable */ }
    r = RESULT('typed', 'danger', 'A gasless approval (permit)', `A signature that lets ${sp.text} take ${amountText(amount, token)} from ${who(msg.owner, known).text}. It costs you nothing to sign, which is why scam sites prefer it: the spender submits it later.`);
    r.facts.push(['Token', contract.text], ['Spender', sp.text], ['Amount', amountText(amount, token)], ['Valid until', until.text]);
    if (sp.kind === 'fynx') r.level = 'caution';
    if (!sp.known) flag(r, 'danger', 'The spender is unknown.');
    if (until.long) flag(r, 'caution', `It stays valid for ${LONG_DAYS} days or more.`);
  } else if ((primary === 'PermitSingle' || primary === 'PermitBatch') && msg.details) {
    const list = Array.isArray(msg.details) ? msg.details : [msg.details], sp = who(msg.spender, known);
    r = RESULT('typed', sp.known ? 'caution' : 'danger', 'A Permit2 approval', `A signature that lets ${sp.text} take ${list.length === 1 ? 'a token' : `${list.length} tokens`} from your wallet through Permit2, without another approval.`);
    for (const d of list) {
      let amount = 0n; try { amount = BigInt(d.amount); } catch { /* unreadable */ }
      const until = untilText(d.expiration ?? 0, now);
      r.facts.push(['Token', who(d.token, known).text], ['Amount', amountText(amount, d.token)], ['Valid until', until.text]);
      if (amount >= UNLIMITED_FROM) flag(r, 'danger', `No limit on ${tokenInfo(d.token)?.symbol || 'one token'}.`);
      if (until.long) flag(r, 'caution', `The permission for ${tokenInfo(d.token)?.symbol || 'one token'} stays valid for ${LONG_DAYS} days or more.`);
    }
    r.facts.push(['Spender', sp.text]);
    if (!sp.known) flag(r, 'danger', 'The spender is unknown.');
  } else if ((primary === 'PermitTransferFrom' || primary === 'PermitBatchTransferFrom' || primary === 'PermitWitnessTransferFrom') && msg.permitted) {
    const list = Array.isArray(msg.permitted) ? msg.permitted : [msg.permitted], sp = who(msg.spender, known);
    r = RESULT('typed', sp.known ? 'caution' : 'danger', 'A one-time Permit2 transfer', `A signature that lets ${sp.text} move tokens out of your wallet once, without another approval.`);
    for (const d of list) { let amount = 0n; try { amount = BigInt(d.amount); } catch { /* unreadable */ } r.facts.push(['Token', who(d.token, known).text], ['Amount', amountText(amount, d.token)]); }
    r.facts.push(['Spender', sp.text], ['Valid until', untilText(msg.deadline ?? 0, now).text]);
    if (!sp.known) flag(r, 'danger', 'The spender is unknown.');
  } else if (primary === 'OrderComponents' && Array.isArray(msg.offer)) {
    const offerer = lower(msg.offerer), cons = Array.isArray(msg.consideration) ? msg.consideration : [];
    const toYou = cons.filter(c => lower(c.recipient) === offerer);
    r = RESULT('typed', toYou.length ? 'caution' : 'danger', 'A marketplace listing', `A ${app} order that offers ${msg.offer.length} item(s) from ${who(msg.offerer, known).text}. It can be filled by anyone until it expires.`);
    r.facts.push(['You give', `${msg.offer.length} item(s)`], ['Paid back to you', toYou.length ? `${toYou.length} payment(s)` : 'nothing'], ['Valid until', untilText(msg.endTime ?? 0, now).text]);
    if (!toYou.length) flag(r, 'danger', 'Nothing in this order is paid to you: it gives your items away. This is a known NFT scam.');
  } else {
    r = RESULT('typed', 'caution', 'A structured signature request', `A signature of type “${primary.slice(0, 60) || 'unknown'}” for ${app}. FYNX does not recognise this type, so read every field in your wallet before signing.`);
    for (const [k, v] of Object.entries(msg).slice(0, 8)) {
      const text = typeof v === 'string' && lower(v) ? who(v, known).text : typeof v === 'object' ? '(several fields)' : String(v).slice(0, 80);
      r.facts.push([k.slice(0, 40), text]);
    }
  }
  if (domain.name) r.facts.unshift(['Asked by', `${app}${domain.verifyingContract ? ` · contract ${contract.text}` : ''}`]);
  networkLine(r, domain.chainId, ctx);
  r.advice.push('A signature like this can be used later, even if you close the site. Only sign on a site you opened yourself.');
  return r;
}

// ---------- messages ----------
const SIWE = /^(?<domain>\S+) wants you to sign in with your Ethereum account:\n(?<address>0x[0-9a-fA-F]{40})\n/;
function field(text, name) { const m = text.match(new RegExp(`^${name}: (.+)$`, 'm')); return m ? m[1].trim() : ''; }

function explainMessage(text, ctx, now) {
  const known = ctx.known;
  const siwe = text.match(SIWE);
  if (siwe) {
    const acct = who(siwe.groups.address, known), uri = field(text, 'URI'), exp = field(text, 'Expiration Time');
    const r = RESULT('signin', 'safe', 'A sign-in message', `Proves to ${siwe.groups.domain} that you control ${acct.text}. Signing it cannot move money by itself.`);
    r.facts.push(['Site asking', siwe.groups.domain], ['Account', acct.text]);
    if (uri) r.facts.push(['Address of the page', uri.slice(0, 120)]);
    if (exp) r.facts.push(['Expires', exp.slice(0, 40)]);
    let host = '';
    try { host = uri ? new URL(uri).host : ''; } catch { host = ''; }
    if (host && host !== siwe.groups.domain) { flag(r, 'danger', `The page address (${host}) is not the site named at the top (${siwe.groups.domain}). That is how a fake site borrows a real one's sign-in.`); raise(r, 'danger'); }
    const chain = field(text, 'Chain ID');
    if (chain) networkLine(r, chain, ctx);
    r.advice.push(`Only sign if the site you are on is exactly ${siwe.groups.domain}.`);
    return r;
  }
  const t = text.toLowerCase();
  const r = RESULT('message', 'safe', 'A plain message', 'Text to sign. A plain message cannot move money by itself; it proves you control the wallet.');
  r.facts.push(['Message', text.length > 160 ? `${text.slice(0, 160)}…` : text]);
  if (/(seed|recovery|secret)\s*(phrase|words)|private\s*key|mnemonic/.test(t)) { flag(r, 'danger', 'It mentions a recovery phrase or private key. No real service ever asks for those.'); raise(r, 'danger'); }
  if (/\b(approve|transfer|withdraw|send|permit|authori[sz]e)\b/.test(t)) { flag(r, 'caution', 'It talks about approving or moving funds. A plain message cannot do that, so a site that says it does is misleading you.'); raise(r, 'caution'); }
  if (/\b(airdrop|claim|reward|free|bonus|verify your wallet|wallet validation|sync)\b/.test(t)) { flag(r, 'caution', 'It uses words common in scams (claim, airdrop, verify your wallet).'); raise(r, 'caution'); }
  return r;
}

function decodeHexMessage(hex) {
  try { const s = toUtf8String(getBytes(hex)); return /^[\P{Cc}\n\r\t]*$/u.test(s) ? s : null; } catch { return null; }
}

// ---------- entry point ----------
function parseJson(text) { try { return JSON.parse(text); } catch { return undefined; } }

export function explainRequest(raw, ctx = {}, now = Date.now()) {
  const text = String(raw ?? '').trim();
  const c = { chainId: ctx.chainId ?? null, known: ctx.known instanceof Map ? ctx.known : knownAddresses(ctx) };
  if (!text) return RESULT('empty', 'info', '', '');
  if (text.length > MAX_INPUT) return RESULT('unknown', 'caution', 'Too long to check', `Paste at most ${MAX_INPUT.toLocaleString('en-US')} characters.`);
  if (looksSecret(text) || /^[0-9a-fA-F]{64}$/.test(text)) {
    return RESULT('secret', 'stop', 'This looks like a recovery phrase or private key', 'Never paste it anywhere, and never sign or send it to a site or to support. FYNX did not save or send it, and the box has been cleared. If you gave it to anyone, treat that wallet as lost: move the funds to a new wallet.');
  }
  const json = /^[[{]/.test(text) ? parseJson(text) : undefined;
  if (json !== undefined) return explainObject(json, c, now);
  if (/^0x[0-9a-fA-F]{64}$/.test(text)) {
    const r = RESULT('blind', 'danger', 'A blind signature (32-byte hash)', 'If a site asks your wallet to sign this, you cannot see what it approves: it can be a transaction that empties your wallet. Reject it. (If you copied a transaction ID to look up, use Track instead.)');
    r.advice.push('Real apps ask for a readable message or a typed request. Most wallets now block this kind (“eth_sign”); do not turn that protection off.');
    return r;
  }
  if (/^0x[0-9a-fA-F]{8}([0-9a-fA-F]{2})*$/.test(text)) {
    const msg = decodeHexMessage(text);
    if (msg !== null && /[a-zA-Z]{3}/.test(msg)) { const r = explainMessage(msg, c, now); r.facts.push(['Shown in the request as', 'hex (decoded above)']); return r; }
    const r = explainCall(text, null, 0n, c, now);
    r.advice.push('Tip: paste the whole transaction (with its “to” address) so FYNX can name the token or contract.');
    return r;
  }
  if (/^0x/.test(text) && /^0x[0-9a-fA-F]*$/.test(text)) return RESULT('unknown', 'caution', 'Incomplete data', 'Hex data must start with 0x and have an even number of characters (at least 8). Copy the whole value again.');
  return explainMessage(text, c, now);
}

function explainObject(o, c, now) {
  if (Array.isArray(o)) return o.length ? explainObject(o[0], c, now) : RESULT('unknown', 'caution', 'Empty list', 'There is nothing in the brackets to check.');
  if (!o || typeof o !== 'object') return RESULT('unknown', 'caution', 'Not a signing request', 'FYNX could not find a transaction, a message or typed data in this text.');
  if (typeof o.method === 'string' && Array.isArray(o.params)) {
    const m = o.method, p = o.params;
    if (m === 'eth_sendTransaction' || m === 'eth_signTransaction') return explainTransaction(p[0] || {}, c, now);
    if (m === 'personal_sign') { const raw = String(p[0] ?? ''); const msg = /^0x([0-9a-fA-F]{2})*$/.test(raw) ? decodeHexMessage(raw) : raw; return msg === null ? RESULT('blind', 'danger', 'Unreadable bytes to sign', 'The message is not readable text. You cannot see what you would agree to: reject it.') : explainMessage(msg, c, now); }
    if (m === 'eth_sign') return explainRequest(String(p[1] ?? ''), c, now);
    if (/^eth_signTypedData/.test(m)) { const td = typeof p[1] === 'string' ? parseJson(p[1]) : p[1]; return td && typeof td === 'object' ? explainTyped(td, c, now) : RESULT('unknown', 'caution', 'Typed data FYNX cannot read', 'The typed data in this request is not valid JSON.'); }
    return RESULT('unknown', 'caution', `A “${m.slice(0, 40)}” request`, 'This request does not sign or send anything FYNX can check.');
  }
  if (o.types && o.primaryType && o.message) return explainTyped(o, c, now);
  if ('to' in o || 'data' in o || 'input' in o) return explainTransaction(o, c, now);
  return RESULT('unknown', 'caution', 'Not a signing request', 'FYNX could not find a transaction, a message or typed data in this text.');
}

// Plain-text summary for a note or a support reply. Never includes the pasted text itself for messages longer than
// the fact line, and never includes a full address (short forms only).
export function explainMarkdown(r, { date = new Date().toISOString().slice(0, 10) } = {}) {
  if (!r || r.kind === 'empty' || r.kind === 'secret') return '';
  const LEVEL = { danger: 'Do not sign', caution: 'Check carefully', safe: 'Looks as expected', info: '', stop: 'Stop' };
  const lines = [`Signature check — ${date}`, `${LEVEL[r.level] || ''}: ${r.verdict}`.trim(), r.what];
  for (const [k, v] of r.facts) lines.push(`- ${k}: ${v}`);
  for (const f of r.flags) lines.push(`- ${f.level === 'danger' ? '⚠ ' : ''}${f.text}`);
  for (const a of r.advice) lines.push(`- ${a}`);
  lines.push('Checked in the FYNX owner workspace. Nothing was signed or sent.');
  return lines.join('\n');
}

// ---------- who signed this? ----------
export const SIG = /^0x([0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/;

export function checkSignature({ message = '', signature = '', address = '' } = {}, ctx = {}) {
  const known = ctx.known instanceof Map ? ctx.known : knownAddresses(ctx);
  const msg = String(message ?? ''), sig = String(signature ?? '').trim(), claim = String(address ?? '').trim();
  if (!msg.trim()) return { ok: false, error: 'Paste the exact message that was signed, including line breaks.' };
  if (msg.length > MAX_INPUT) return { ok: false, error: `The message is too long (at most ${MAX_INPUT.toLocaleString('en-US')} characters).` };
  if (looksSecret(msg)) return { ok: false, secret: true, error: 'That looks like a recovery phrase or private key. Never ask anyone for it. Nothing was saved.' };
  if (!SIG.test(sig)) return { ok: false, error: 'A signature is 0x followed by 130 hex characters (or 128 for a short signature).' };
  if (claim && !lower(claim)) return { ok: false, error: 'The claimed address must be a full 0x address of 40 characters, or left empty.' };
  const attempts = [];
  const td = /^\s*\{/.test(msg) ? parseJson(msg) : undefined;
  if (td && td.types && td.primaryType && td.message) {
    const types = { ...td.types }; delete types.EIP712Domain;
    try { attempts.push({ signer: verifyTypedData(td.domain || {}, types, td.message, sig), how: 'typed data (EIP-712)' }); } catch { /* not typed */ }
  }
  try { attempts.push({ signer: verifyMessage(msg, sig), how: 'a message (personal_sign)' }); } catch { /* bad signature */ }
  if (/^0x([0-9a-fA-F]{2})+$/.test(msg.trim())) { try { attempts.push({ signer: verifyMessage(getBytes(msg.trim()), sig), how: 'hex bytes' }); } catch { /* bad */ } }
  if (!attempts.length) return { ok: false, error: 'This signature is not valid for any message. Check you copied all of it.' };
  const want = lower(claim);
  const hit = want ? attempts.find(a => a.signer.toLowerCase() === want) : null;
  const best = hit || attempts[0];
  const signer = getAddress(best.signer), name = known.get(signer.toLowerCase());
  const res = { ok: true, signer, how: best.how, label: name?.label || '', claimed: want ? getAddress(want) : '', matches: want ? Boolean(hit) : null };
  res.headline = want
    ? (hit ? `Signed by ${shortAddr(signer)} — the address claimed. Whoever sent this controls that wallet.` : `NOT signed by the claimed address. It was signed by ${shortAddr(signer)}.`)
    : `Signed by ${signer}${name ? ` (${name.label})` : ''}.`;
  res.notes = [];
  if (want && !hit) res.notes.push('Either the message was changed (even one space or line break), or someone else signed it. Do not treat the claimed wallet as theirs.', 'A smart-contract wallet (for example a Safe or a Coinbase smart wallet) signs differently: FYNX cannot check those offline, so ask for a signature from a regular wallet or check it on the block explorer.');
  if (hit || !want) res.notes.push('A valid signature proves control of the wallet at the time of signing. Ask for a fresh message with today’s date so an old signature cannot be reused.');
  return res;
}

// Ready message for a customer to sign, so support can confirm they control an address. No secrets, no links.
export function proofMessage({ address = '', reference = '', date = new Date().toISOString().slice(0, 10) } = {}) {
  const a = lower(address);
  const ref = String(reference || '').replace(/[^\w\- #]/g, '').slice(0, 40).trim();
  return [`I confirm that I control the wallet ${a ? getAddress(a) : '[your wallet address]'}.`, `FYNX support request${ref ? ` ${ref}` : ''}, ${date}.`, 'This signature does not approve any payment.'].join('\n');
}
