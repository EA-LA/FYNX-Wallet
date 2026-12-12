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
import { Interface, AbiCoder, getAddress, verifyMessage, verifyTypedData, toUtf8String, getBytes, TypedDataEncoder } from 'ethers';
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

// Uniswap SwapRouter02 (the router FYNX's own swap uses, also used by many apps): function layouts from Uniswap
// swap-router-contracts (IV3SwapRouter, IV2SwapRouter, IPeripheryPaymentsExtended, IMulticallExtended).
const ROUTER02 = [
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params)',
  'function exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum) params)',
  'function exactOutputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountOut,uint256 amountInMaximum,uint160 sqrtPriceLimitX96) params)',
  'function exactOutput((bytes path,address recipient,uint256 amountOut,uint256 amountInMaximum) params)',
  'function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,address[] path,address to)',
  'function swapTokensForExactTokens(uint256 amountOut,uint256 amountInMax,address[] path,address to)',
  'function multicall(uint256 deadline,bytes[] data)',
  'function multicall(bytes32 previousBlockhash,bytes[] data)',
  'function multicall(bytes[] data)',
  'function unwrapWETH9(uint256 amountMinimum,address recipient)',
  'function unwrapWETH9(uint256 amountMinimum)',
  'function sweepToken(address token,uint256 amountMinimum,address recipient)',
  'function sweepToken(address token,uint256 amountMinimum)',
  'function refundETH()',
  'function wrapETH(uint256 value)',
];
export const ROUTER02_CALLS = Object.freeze([...ROUTER02]);
const ROUTER02_NAMES = new Set(['exactInputSingle', 'exactInput', 'exactOutputSingle', 'exactOutput', 'swapExactTokensForTokens', 'swapTokensForExactTokens', 'multicall', 'unwrapWETH9', 'sweepToken', 'refundETH', 'wrapETH']);
const SR = new Interface(ROUTER02);

const ERC = new Interface([
  ...ROUTER02,
  'function transfer(address to,uint256 amount)',
  'function approve(address spender,uint256 amount)',
  'function transferFrom(address from,address to,uint256 amount)',
  'function increaseAllowance(address spender,uint256 addedValue)',
  'function setApprovalForAll(address operator,bool approved)',
  'function safeTransferFrom(address from,address to,uint256 tokenId)',
  'function safeTransferFrom(address from,address to,uint256 tokenId,bytes data)',
  'function permit(address owner,address spender,uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s)',
  'function approve(address token,address spender,uint160 amount,uint48 expiration)',
  // Uniswap Universal Router (what the Uniswap app and many wallets send for a swap).
  'function execute(bytes commands,bytes[] inputs,uint256 deadline)',
  'function execute(bytes commands,bytes[] inputs)',
  // Permit2's own functions: removing permissions, cancelling signatures, using a permission.
  'function lockdown((address token,address spender)[] approvals)',
  'function invalidateNonces(address token,address spender,uint48 newNonce)',
  'function invalidateUnorderedNonces(uint256 wordPos,uint256 mask)',
  'function transferFrom(address from,address to,uint160 amount,address token)',
]);

// Official Uniswap Universal Router addresses on the networks FYNX knows, from Uniswap's v4 deployments page
// (developers.uniswap.org/docs/protocols/v4/deployments, read 2026-12-05). Older router versions are not listed, so
// they show as "not a router FYNX knows" — a caution, never a block.
export const UNIVERSAL_ROUTERS = Object.freeze({
  1: { name: 'Ethereum', routers: { '2.0': '0x66a9893cc07d91d95644aedd05d03f95e1dba8af', '2.1.1': '0x4c82d1fbfe28c977cbb58d8c7ff8fcf9f70a2cca', '2.1.2': '0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85' } },
  8453: { name: 'Base', routers: { '2.0': '0x6ff5693b99212da76ad316178a184ab56d299b43', '2.1.1': '0xfdf682f51fe81aa4898f0ae2163d8a55c127fbc7', '2.1.2': '0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40' } },
  11155111: { name: 'Ethereum Sepolia', routers: { '2.0': '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b', '2.1.1': '0x7dfd4f31be6814d2906bde155c3e1b146eac1468', '2.1.2': '0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3' } },
  84532: { name: 'Base Sepolia', routers: { '2.0': '0x492e6456d9528771018deb9e87ef7750ef184104', '2.1.2': '0x8702463e73f74d0b6765aBceb314Ef07aCb92650' } },
});
// Universal Router conventions: recipient 0x…01 = whoever sends the transaction, 0x…02 = the router itself (held
// for the next step); an amount of 2^255 = "everything the router holds at that point"; token 0x0 = ETH.
export const UR_SENDER = '0x0000000000000000000000000000000000000001';
export const UR_SELF = '0x0000000000000000000000000000000000000002';
export const UR_BALANCE = 1n << 255n;
// Fees above this many basis points (1 bp = 0.01%) are called out as higher than usual.
export const HIGH_FEE_BIPS = 100n;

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
  for (const [id, { name, routers }] of Object.entries(UNIVERSAL_ROUTERS)) {
    for (const [version, address] of Object.entries(routers)) {
      const k = lower(address);
      if (k && !map.has(k)) map.set(k, { label: `the Uniswap Universal Router ${version} (${name})`, kind: 'uniswap', chainId: Number(id) });
    }
  }
  return map;
}

// Decimals the owner typed for a token FYNX does not know (Signature check → "Token decimals"), or null.
export function cleanDecimals(value) {
  const s = String(value ?? '').trim();
  if (!s) return null;
  if (!/^\d{1,2}$/.test(s) || Number(s) > 36) return undefined;
  return Number(s);
}
let typedDecimals = null;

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
  if (lower(token) === ZERO) return `${unitsText(units, 18)} ETH`;
  if (typedDecimals !== null && token) return `${unitsText(units, typedDecimals)} of the token at ${shortAddr(checksum(token))} (using the ${typedDecimals} decimals you entered)`;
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
    if (['token', 'fynx', 'uniswap', 'permit2'].includes(rcpt.kind)) { flag(r, 'danger', 'The recipient is a contract, not a person: tokens sent there are usually lost.'); raise(r, 'danger'); }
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
  // Uniswap SwapRouter02 calls (the kind FYNX's Step 4 builds, and bundles of several swaps from other apps).
  if (ROUTER02_NAMES.has(name)) return explainRouter02(name, sig, a, data, to, value, target, known, now);
  if (name === 'execute') return explainUniversal(a, to, value, target, ctx, now);
  if (name === 'lockdown' || name === 'invalidateNonces' || name === 'invalidateUnorderedNonces' || sig === 'transferFrom(address,address,uint160,address)') return explainPermit2Call(name, sig, a, to, target, known);
  return RESULT('transaction', 'caution', 'A contract action', `Calls ${sig} on ${target.text}.`);
}

// ---------- Permit2's own functions ----------
function explainPermit2Call(name, sig, a, to, target, known) {
  let r;
  if (name === 'lockdown') {
    const pairs = [...a.approvals];
    r = RESULT('transaction', 'safe', 'Removes Permit2 permissions', `Takes away ${pairs.length} Permit2 permission(s) at once: the spender(s) below can no longer take these tokens.`);
    for (const p of pairs.slice(0, 10)) r.facts.push(['Token', who(p.token, known).text], ['Spender loses access', who(p.spender, known).text]);
    if (pairs.length > 10) r.facts.push(['And', `${pairs.length - 10} more`]);
    r.advice.push('This is a safe clean-up. Afterwards, check Spending permissions: Permit2 itself may still hold a normal approval for the token, which is expected.');
  } else if (name === 'invalidateNonces') {
    r = RESULT('transaction', 'safe', 'Cancels unused Permit2 signatures', `Any Permit2 permission you signed earlier for ${who(a.token, known).text} and spender ${who(a.spender, known).text} that has not been used yet stops working.`);
    r.facts.push(['Token', who(a.token, known).text], ['Spender', who(a.spender, known).text]);
  } else if (name === 'invalidateUnorderedNonces') {
    r = RESULT('transaction', 'safe', 'Cancels one-time Permit2 signatures', 'Cancels one-time Permit2 transfer signatures you made earlier and that nobody has used yet. It moves nothing.');
  } else {
    const from = who(a.from, known), rcpt = who(a.to, known);
    r = RESULT('transaction', 'caution', 'Moves tokens using a Permit2 permission', `Moves ${amountText(a.amount, a.token)} from ${from.text} to ${rcpt.text}, using a Permit2 permission given earlier.`);
    r.facts.push(['Token', who(a.token, known).text], ['From', from.text], ['To', rcpt.text], ['Amount', amountText(a.amount, a.token)]);
    if (from.kind === 'own' && !rcpt.known) { flag(r, 'danger', 'It takes tokens out of your wallet to an unknown address.'); raise(r, 'danger'); }
  }
  r.facts.unshift(['Contract', target.text]);
  if (lower(to) && lower(to) !== PERMIT2) { flag(r, 'caution', 'These are Permit2 functions, but the contract is not Permit2. Make sure the app is the one you opened.'); raise(r, 'caution'); }
  return r;
}

// ---------- Uniswap Universal Router ----------
const T = { addr: 'address', u: 'uint256', bytes: 'bytes', bool: 'bool' };
const SWAP = [T.addr, T.u, T.u, T.bytes, T.bool];
const UR_COMMANDS = {
  0x00: ['v3-in', SWAP], 0x01: ['v3-out', SWAP],
  0x02: ['permit2-take', [T.addr, T.addr, T.u]],
  0x03: ['permit2-batch', ['((address token,uint160 amount,uint48 expiration,uint48 nonce)[] details,address spender,uint256 sigDeadline)', T.bytes]],
  0x04: ['sweep', [T.addr, T.addr, T.u]], 0x05: ['transfer', [T.addr, T.addr, T.u]], 0x06: ['fee', [T.addr, T.addr, T.u]],
  0x08: ['v2-in', [T.addr, T.u, T.u, 'address[]', T.bool]], 0x09: ['v2-out', [T.addr, T.u, T.u, 'address[]', T.bool]],
  0x0a: ['permit2-permit', ['((address token,uint160 amount,uint48 expiration,uint48 nonce) details,address spender,uint256 sigDeadline)', T.bytes]],
  0x0b: ['wrap', [T.addr, T.u]], 0x0c: ['unwrap', [T.addr, T.u]],
  0x0d: ['permit2-take-batch', ['(address from,address to,uint160 amount,address token)[]']],
  0x0e: ['balance-check', [T.addr, T.addr, T.u]],
  0x10: ['v4', null],
};
const UR_OTHER = { 0x11: 'a Uniswap v3 position permission', 0x12: 'a Uniswap v3 position change', 0x13: 'creating a Uniswap v4 pool', 0x14: 'a Uniswap v4 position change' };

// Uniswap v3 path: token (20 bytes), then fee (3 bytes) + token (20 bytes) per hop.
export function decodeV3Path(hex) {
  const h = String(hex || '').replace(/^0x/, '').toLowerCase();
  if (h.length < 40 || (h.length - 40) % 46 !== 0) return null;
  const tokens = [`0x${h.slice(0, 40)}`], fees = [];
  for (let i = 40; i < h.length; i += 46) { fees.push(parseInt(h.slice(i, i + 6), 16)); tokens.push(`0x${h.slice(i + 6, i + 46)}`); }
  return { tokens, fees };
}

const tokenName = t => (lower(t) === ZERO ? 'ETH' : tokenInfo(t)?.symbol || shortAddr(checksum(t)));
const feeText = f => `${(f / 10000).toLocaleString('en-US', { maximumFractionDigits: 4 })}% pool`;

// ---------- Uniswap SwapRouter02 bundles (multicall) ----------
// Reads the steps of a SwapRouter02 call (one call, or the list inside multicall) and follows the tokens through them.
// Router conventions (swap-router-contracts Constants.sol and V3SwapRouter.sol): recipient 0x…01 = the sender,
// 0x…02 = the router itself (held for a later step); a v3 swap to 0x0 also leaves the tokens in the router; an exact-in
// amount of 0 (CONTRACT_BALANCE) spends everything the router holds of the input token; ETH sent with the call pays
// for WETH inputs. Returns { steps, swaps, paidIn: [{ token, amount, atMost }], payouts: [{ token ('eth' for ETH),
// min, to }], left: [{ token, amount }], refund, wrap, unknown }. Pure.
export function readRouterSwaps(datas, router = null) {
  const self = lower(router);
  const place = (address, v3) => { const k = lower(address); if (!k) return null; return k === UR_SELF || k === self || (v3 && k === ZERO) ? 'router' : k; };
  const steps = [];
  let unknown = 0;
  for (const d of Array.isArray(datas) ? datas : []) {
    let p = null;
    try { p = SR.parseTransaction({ data: d }); } catch { p = null; }
    if (!p || p.name === 'multicall') { unknown += 1; continue; }
    const a = p.args;
    if (p.name === 'exactInputSingle' || p.name === 'exactOutputSingle') {
      const x = a.params, exactIn = p.name === 'exactInputSingle';
      steps.push({ kind: 'swap', pools: 'v3', exactIn, route: [lower(x.tokenIn), lower(x.tokenOut)], fees: [Number(x.fee)], amount: exactIn ? x.amountIn : x.amountOut, limit: exactIn ? x.amountOutMinimum : x.amountInMaximum, to: place(x.recipient, true) });
    } else if (p.name === 'exactInput' || p.name === 'exactOutput') {
      const x = a.params, exactIn = p.name === 'exactInput', path = decodeV3Path(x.path);
      if (!path) { unknown += 1; continue; }
      // exactOutput's path is written backwards: the token you get comes first.
      const route = exactIn ? path.tokens : [...path.tokens].reverse(), fees = exactIn ? path.fees : [...path.fees].reverse();
      steps.push({ kind: 'swap', pools: 'v3', exactIn, route, fees, amount: exactIn ? x.amountIn : x.amountOut, limit: exactIn ? x.amountOutMinimum : x.amountInMaximum, to: place(x.recipient, true) });
    } else if (p.name === 'swapExactTokensForTokens' || p.name === 'swapTokensForExactTokens') {
      const exactIn = p.name === 'swapExactTokensForTokens', route = [...a.path].map(lower);
      if (route.length < 2 || route.some(t => !t)) { unknown += 1; continue; }
      steps.push({ kind: 'swap', pools: 'v2', exactIn, route, fees: null, amount: exactIn ? a.amountIn : a.amountOut, limit: exactIn ? a.amountOutMin : a.amountInMax, to: place(a.to, false) });
    } else if (p.name === 'unwrapWETH9') steps.push({ kind: 'unwrap', min: a.amountMinimum, to: a.length > 1 ? place(a.recipient, false) : UR_SENDER });
    else if (p.name === 'sweepToken') steps.push({ kind: 'sweep', token: lower(a.token), min: a.amountMinimum, to: a.length > 2 ? place(a.recipient, false) : UR_SENDER });
    else if (p.name === 'refundETH') steps.push({ kind: 'refund' });
    else if (p.name === 'wrapETH') steps.push({ kind: 'wrap', amount: a.value });
    else unknown += 1;
  }
  const held = new Map(), paid = new Map(), payouts = [];
  let refund = false, wrap = 0n, swaps = 0;
  const isWeth = t => tokenInfo(t)?.symbol === 'WETH';
  const pay = (token, min, to) => {
    const same = payouts.find(o => o.token === token && o.to === to);
    if (same) same.min += min; else payouts.push({ token, min, to });
  };
  for (const s of steps) {
    if (s.kind === 'swap') {
      swaps += 1;
      const tin = s.route[0], tout = s.route[s.route.length - 1];
      if (s.exactIn && s.amount === 0n) held.delete(tin);
      else {
        const before = paid.get(tin) || { token: tin, amount: 0n, atMost: false };
        paid.set(tin, { token: tin, amount: before.amount + (s.exactIn ? s.amount : s.limit), atMost: before.atMost || !s.exactIn });
      }
      const out = s.exactIn ? s.limit : s.amount;
      if (s.to === 'router') held.set(tout, (held.get(tout) || 0n) + out);
      else pay(tout, out, s.to);
    } else if (s.kind === 'unwrap') {
      let token = [...held.keys()].find(isWeth);
      if (!token && held.size === 1) token = [...held.keys()][0];
      const inRouter = token ? held.get(token) : 0n;
      if (token) held.delete(token);
      pay('eth', s.min > inRouter ? s.min : inRouter, s.to === 'router' ? null : s.to);
    } else if (s.kind === 'sweep') {
      const inRouter = held.get(s.token) || 0n;
      held.delete(s.token);
      pay(s.token, s.min > inRouter ? s.min : inRouter, s.to === 'router' ? null : s.to);
    } else if (s.kind === 'refund') refund = true;
    else if (s.kind === 'wrap') wrap += s.amount;
  }
  return { steps, swaps, paidIn: [...paid.values()], payouts, left: [...held].map(([token, amount]) => ({ token, amount })), refund, wrap, unknown };
}

// One line per swap step for the facts list: route, pools and the amounts the step itself fixes.
function routerStepText(s) {
  const route = s.route.map(tokenName).join(' → ');
  const pools = s.pools === 'v2' ? 'Uniswap v2 pools' : s.fees.map(feeText).join(', ');
  const tin = s.route[0], tout = s.route[s.route.length - 1];
  const amounts = s.exactIn
    ? `${s.amount === 0n ? `everything the router holds of ${tokenName(tin)}` : amountText(s.amount, tin)} in, at least ${amountText(s.limit, tout)} out`
    : `exactly ${amountText(s.amount, tout)} out, at most ${amountText(s.limit, tin)} in`;
  return `${route} (${pools}): ${amounts}${s.to === 'router' ? ', kept by the router for the next step' : ''}`;
}

function explainRouter02(name, sig, a, data, to, value, target, known, now) {
  const inner = name === 'multicall' ? [...a.data] : [data];
  const b = readRouterSwaps(inner, to);
  if (!b.swaps) return explainUnknownMulticall(to, value, target, now, a, name);
  const ethFor = token => value > 0n && tokenInfo(token)?.symbol === 'WETH';
  const pays = b.paidIn.map(p => `${p.atMost ? 'at most ' : ''}${ethFor(p.token) ? `${unitsText(p.amount, 18)} ETH` : amountText(p.amount, p.token)}`);
  const gets = b.payouts.map(o => (o.token === 'eth' ? `${unitsText(o.min, 18)} ETH` : amountText(o.min, o.token)));
  const rcpts = b.payouts.map(o => (o.to ? urWho(o.to, known) : { text: 'the router itself (nobody takes it out)', known: false, kind: 'router' }));
  const sameRcpt = rcpts.length && rcpts.every(r => r.text === rcpts[0].text);
  const routerOk = target.kind === 'fynx';
  const mine = r => r.kind === 'own' || r.kind === 'self';
  const several = b.swaps > 1;
  const paidTo = !rcpts.length ? 'with nothing paid out' : sameRcpt ? `paid to ${rcpts[0].text}` : 'paid to different addresses (below)';
  const what = `${several ? `${b.swaps} swaps in one transaction: ` : ''}Swaps ${pays.join(' and ') || 'tokens the router already holds'} for at least ${gets.join(' and ') || 'nothing'}, ${paidTo}.`;
  const r = RESULT('transaction', routerOk && rcpts.length && rcpts.every(mine) && !b.unknown ? 'safe' : 'caution', several ? `${b.swaps} swaps in one` : 'A swap', what);
  r.facts.push(['Router', target.text], ['You pay', pays.join(' and ') || 'nothing new'], ['You get at least', gets.join(' and ') || 'nothing']);
  if (sameRcpt) r.facts.push(['Paid to', rcpts[0].text]);
  else rcpts.forEach((x, i) => r.facts.push([`Paid to (${gets[i]})`, x.text]));
  const swapSteps = b.steps.filter(s => s.kind === 'swap');
  if (several || swapSteps.some(s => s.route.length > 2 || !s.exactIn || s.pools === 'v2')) swapSteps.forEach((s, i) => r.facts.push([several ? `Step ${i + 1}` : 'Route', routerStepText(s)]));
  if (b.refund) r.facts.push(['Leftover ETH', 'returned to you at the end']);
  if (sig === 'multicall(uint256,bytes[])') r.facts.push(['Must happen before', untilText(a.deadline, now).text]);
  const note = (level, text) => { flag(r, level, text); raise(r, level); };
  if (!routerOk) flag(r, 'caution', 'The router is not the one FYNX uses. Make sure the app is the one you opened.');
  if (!rcpts.length) note('danger', 'Nothing is paid out: the swapped tokens stay in the router, where anyone can take them.');
  if (rcpts.some(x => !x.known)) note('danger', 'The swapped tokens go to an address that is not yours.');
  else if (rcpts.some(x => !mine(x))) flag(r, 'caution', 'The swapped tokens do not go to your connected wallet.');
  if (b.payouts.some(o => o.min === 0n)) note('danger', 'There is no minimum: you could receive almost nothing. FYNX always sets one.');
  if (b.left.length && rcpts.length) note('caution', `${b.left.map(l => tokenName(l.token)).join(' and ')} from an earlier step stay${b.left.length === 1 ? 's' : ''} in the router afterwards, where anyone can take ${b.left.length === 1 ? 'it' : 'them'}.`);
  if (value > 0n && !b.refund) {
    if (swapSteps.some(s => !s.exactIn && ethFor(s.route[0]))) note('caution', `You send ${unitsText(value, 18)} ETH, but the swap may need less and no step returns the rest (“refund ETH”): the leftover would stay in the router.`);
    else if (!b.paidIn.some(p => ethFor(p.token)) && !b.wrap) note('caution', `You send ${unitsText(value, 18)} ETH with it, but no step pays with ETH: it would stay in the router.`);
  }
  if (b.unknown) note('caution', `It also does ${b.unknown} other thing(s) FYNX cannot read.`);
  return r;
}

function urWho(address, known) {
  const k = lower(address);
  if (k === UR_SENDER) return { text: 'you (the wallet that sends this transaction)', known: true, kind: 'self' };
  if (k === UR_SELF) return { text: 'the router itself, for the next step', known: true, kind: 'router' };
  return who(address, known);
}
const urAmount = (units, token, what = 'what the router holds at that point') => (units === UR_BALANCE ? `everything (${what})` : amountText(units, token));

// ---------- Uniswap v4 (Universal Router command V4_SWAP) ----------
// The V4_SWAP input is abi.encode(bytes actions, bytes[] params): one byte per action, one encoded parameter set
// each. Action numbers and parameter layouts from Uniswap v4-periphery (src/libraries/Actions.sol and
// src/interfaces/IV4Router.sol). Recipients and amounts use the same conventions as the Universal Router: 0x…01 = the
// sender, 0x…02 = the router; amount 0 = "whatever is owed at that point" (OPEN_DELTA), 2^255 = the router's balance.
const V4_KEY = '(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)';
const V4_PATH = '(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[]';
const V4_ACTIONS = {
  0x06: ['in-single', [`(${V4_KEY} poolKey,bool zeroForOne,uint128 amountIn,uint128 amountOutMinimum,bytes hookData)`]],
  0x07: ['in', [`(address currencyIn,${V4_PATH} path,uint128 amountIn,uint128 amountOutMinimum)`]],
  0x08: ['out-single', [`(${V4_KEY} poolKey,bool zeroForOne,uint128 amountOut,uint128 amountInMaximum,bytes hookData)`]],
  0x09: ['out', [`(address currencyOut,${V4_PATH} path,uint128 amountOut,uint128 amountInMaximum)`]],
  0x0b: ['settle', [T.addr, T.u, T.bool]], 0x0c: ['settle-all', [T.addr, T.u]],
  0x0e: ['take', [T.addr, T.addr, T.u]], 0x0f: ['take-all', [T.addr, T.u]], 0x10: ['take-portion', [T.addr, T.addr, T.u]],
  0x11: ['take-pair', [T.addr, T.addr, T.addr]], 0x12: ['close', [T.addr]], 0x13: ['clear-or-take', [T.addr, T.u]],
  0x14: ['sweep', [T.addr, T.addr]], 0x15: ['wrap', [T.u]], 0x16: ['unwrap', [T.u]],
};
const V4_OTHER = { 0x00: 'adding to a liquidity position', 0x01: 'removing from a liquidity position', 0x02: 'opening a liquidity position', 0x03: 'closing a liquidity position', 0x04: 'adding to a liquidity position', 0x05: 'opening a liquidity position', 0x0a: 'a donation to a pool', 0x0d: 'paying two tokens at once (liquidity)', 0x17: 'minting pool-manager claim tokens', 0x18: 'burning pool-manager claim tokens' };
// Pools whose fee is set by their hook have this flag instead of a fee (v4-core LPFeeLibrary.DYNAMIC_FEE_FLAG).
export const V4_DYNAMIC_FEE = 0x800000;

// Reads one V4_SWAP input into actions: [{ kind, code, args }] (kind 'other' or 'unreadable' when FYNX cannot read
// it). Returns null when the input itself is not a v4 action list.
export function readV4(inputHex) {
  let actions, params;
  try { [actions, params] = AbiCoder.defaultAbiCoder().decode(['bytes', 'bytes[]'], inputHex ?? '0x'); } catch { return null; }
  const codes = getBytes(actions);
  if (!codes.length || codes.length !== params.length) return null;
  const coder = AbiCoder.defaultAbiCoder();
  return [...codes].map((code, i) => {
    const def = V4_ACTIONS[code];
    if (!def) return { kind: 'other', code, what: V4_OTHER[code] || null };
    try { return { kind: def[0], code, args: coder.decode(def[1], params[i]) }; } catch { return { kind: 'unreadable', code }; }
  });
}

// Pure summary of v4 actions: the swaps (route, pools, hooks, amounts), what is paid in, what is taken out and to
// whom, fees, and the output the swaps produce with its guaranteed minimum after any fee taken from it.
export function summarizeV4(actions) {
  const swaps = [], settles = [], takes = [], portions = [], sweeps = [], clears = [], other = [];
  let unwrap = false;
  for (const a of actions || []) {
    const x = a.args;
    if (a.kind === 'in-single' || a.kind === 'out-single') {
      const p = x[0], k = p.poolKey, zf = p.zeroForOne;
      const [tin, tout] = zf ? [k.currency0, k.currency1] : [k.currency1, k.currency0];
      const exactIn = a.kind === 'in-single';
      swaps.push({ exactIn, route: [lower(tin), lower(tout)], fees: [Number(k.fee)], hooks: [lower(k.hooks)], amount: exactIn ? p.amountIn : p.amountOut, limit: exactIn ? p.amountOutMinimum : p.amountInMaximum });
    } else if (a.kind === 'in' || a.kind === 'out') {
      const p = x[0], path = [...p.path], exactIn = a.kind === 'in';
      if (!path.length) { other.push({ code: a.code, what: 'a swap with an empty route' }); continue; }
      const mids = path.map(h => lower(h.intermediateCurrency));
      const route = exactIn ? [lower(p.currencyIn), ...mids] : [...mids, lower(p.currencyOut)];
      swaps.push({ exactIn, route, fees: path.map(h => Number(h.fee)), hooks: path.map(h => lower(h.hooks)), amount: exactIn ? p.amountIn : p.amountOut, limit: exactIn ? p.amountOutMinimum : p.amountInMaximum });
    } else if (a.kind === 'settle') settles.push({ token: lower(x[0]), amount: x[1], user: x[2], all: false });
    else if (a.kind === 'settle-all') settles.push({ token: lower(x[0]), amount: x[1], user: true, all: true });
    else if (a.kind === 'take') takes.push({ token: lower(x[0]), to: lower(x[1]), amount: x[2], all: false });
    else if (a.kind === 'take-all') takes.push({ token: lower(x[0]), to: UR_SENDER, amount: x[1], all: true });
    else if (a.kind === 'take-pair') { takes.push({ token: lower(x[0]), to: lower(x[2]), amount: 0n, all: false }, { token: lower(x[1]), to: lower(x[2]), amount: 0n, all: false }); }
    else if (a.kind === 'take-portion') portions.push({ token: lower(x[0]), to: lower(x[1]), bips: x[2] });
    else if (a.kind === 'sweep') sweeps.push({ token: lower(x[0]), to: lower(x[1]) });
    else if (a.kind === 'clear-or-take') clears.push({ token: lower(x[0]), max: x[1] });
    else if (a.kind === 'unwrap') unwrap = true;
    else if (a.kind === 'wrap' || a.kind === 'close') { /* router-internal bookkeeping */ }
    else other.push({ code: a.code, what: a.kind === 'unreadable' ? null : a.what });
  }
  // What the swaps produce: the minimum each one guarantees, per token. An exact-in swap whose amount is 0 spends the
  // whole output of an earlier swap (a hop), so that output is not paid out.
  const produced = new Map();
  for (const s of swaps) {
    const tin = s.route[0], tout = s.route[s.route.length - 1];
    if (s.exactIn && s.amount === 0n && produced.has(tin)) produced.delete(tin);
    produced.set(tout, (produced.get(tout) || 0n) + (s.exactIn ? s.limit : s.amount));
  }
  let output = null;
  for (const [token, swapMin] of produced) {
    const take = takes.find(t => t.token === token);
    if (!take) continue;
    const fee = portions.filter(p => p.token === token).reduce((t, p) => t + p.bips, 0n);
    let min = fee > 0n ? swapMin - (swapMin * fee + 9999n) / 10000n : swapMin;
    if (min < 0n) min = 0n;
    if (take.amount > min && take.amount < UR_BALANCE) min = take.amount;
    output = { token, min, to: take.to, take };
    break;
  }
  // A v4 UNWRAP turns WETH the router took into ETH for the next Universal Router step (usually a sweep to you).
  if (output && unwrap && output.to === UR_SELF && tokenInfo(output.token)?.symbol === 'WETH') output = { ...output, token: ZERO };
  // Paid into the pool: by the wallet (through Permit2, or ETH sent with the transaction) or by the router.
  const first = swaps[0] || null;
  const paidIn = settles.filter(s => s.user).map(s => {
    const swap = swaps.find(w => w.route[0] === s.token);
    const exact = swap && swap.exactIn && swap.amount > 0n && (s.amount === 0n || s.amount === swap.amount);
    return { token: s.token, amount: exact ? swap.amount : (s.amount === 0n && swap && !swap.exactIn ? swap.limit : s.amount), atMost: !exact };
  });
  const elsewhere = takes.filter(t => !output || t !== output.take).filter(t => t.token !== output?.token || t.to !== output?.to);
  return { swaps, settles, takes, portions, sweeps, clears, other, unwrap, output, paidIn, elsewhere, first };
}

// Reads the router's command list into plain steps, then sums it up: what you pay, what you get at least and where it
// goes, fees taken, permissions included. Pure; never rounds amounts.
export function readUniversal(commandsHex, inputs) {
  const bytes = String(commandsHex || '').replace(/^0x/, '');
  const coder = AbiCoder.defaultAbiCoder();
  const steps = [];
  for (let i = 0; i < bytes.length / 2; i++) {
    const raw = parseInt(bytes.slice(i * 2, i * 2 + 2), 16), type = raw & 0x3f, mayFail = Boolean(raw & 0x80);
    const def = UR_COMMANDS[type];
    if (!def) { steps.push({ kind: 'other', code: type, mayFail, what: UR_OTHER[type] || null }); continue; }
    if (!def[1]) { const actions = readV4(inputs[i]); steps.push(actions ? { kind: def[0], code: type, mayFail, actions } : { kind: 'v4', code: type, mayFail, actions: null }); continue; }
    try { steps.push({ kind: def[0], code: type, mayFail, args: coder.decode(def[1], inputs[i] ?? '0x') }); }
    catch { steps.push({ kind: 'unreadable', code: type, mayFail }); }
  }
  return steps;
}

const v4Fee = f => (f === V4_DYNAMIC_FEE ? 'fee set by the pool’s hook' : feeText(f));
// One plain line per v4 action, in order.
function v4Lines(actions, known) {
  const name = t => tokenName(t);
  return actions.map(a => {
    const x = a.args;
    switch (a.kind) {
      case 'in-single': case 'out-single': case 'in': case 'out': {
        const w = summarizeV4([a]).swaps[0];
        if (!w) return 'A swap with an empty route';
        const tin = w.route[0], tout = w.route[w.route.length - 1];
        const hooked = w.hooks.some(h => h && h !== ZERO) ? ', pool with a hook' : '';
        const route = `${w.route.map(name).join(' → ')} (v4, ${w.fees.map(v4Fee).join(', ')}${hooked})`;
        const pay = w.exactIn ? (w.amount === 0n ? 'everything the step before produced' : amountText(w.amount, tin)) : `at most ${amountText(w.limit, tin)}`;
        const get = w.exactIn ? `at least ${amountText(w.limit, tout)}` : `exactly ${amountText(w.amount, tout)}`;
        return `Swap ${route}: pay ${pay}, get ${get}`;
      }
      case 'settle-all': return lower(x[0]) === ZERO ? `Pay the ETH for the swap from the ETH sent with it (at most ${amountText(x[1], ZERO)})` : `Pay at most ${amountText(x[1], x[0])} from your wallet (through Permit2)`;
      case 'settle': {
        const amt = x[1] === 0n ? `what the swap needs of ${name(x[0])}` : x[1] === UR_BALANCE ? `all the ${name(x[0])} the router holds` : amountText(x[1], x[0]);
        return x[2] && lower(x[0]) !== ZERO ? `Pay ${amt} from your wallet (through Permit2)` : `Pay ${amt} from what the router holds`;
      }
      case 'take-all': return `Send the ${name(x[0])} to you — at least ${amountText(x[1], x[0])}`;
      case 'take': return `Send ${x[2] === 0n ? `all the ${name(x[0])} owed` : amountText(x[2], x[0])} to ${urWho(x[1], known).text}`;
      case 'take-pair': return `Send all the ${name(x[0])} and ${name(x[1])} owed to ${urWho(x[2], known).text}`;
      case 'take-portion': return `Fee: ${(Number(x[2]) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}% of the ${name(x[0])} to ${urWho(x[1], known).text}`;
      case 'sweep': return `Send what is left of ${name(x[0])} to ${urWho(x[1], known).text}`;
      case 'clear-or-take': return `Give up the ${name(x[0])} if it is ${amountText(x[1], x[0])} or less; otherwise send it to you`;
      case 'close': return `Settle up ${name(x[0])} (pay or collect what is owed)`;
      case 'wrap': return `Turn ${x[0] === 0n || x[0] === UR_BALANCE ? 'the router’s ETH' : amountText(x[0], ZERO)} into WETH`;
      case 'unwrap': return `Turn ${x[0] === 0n || x[0] === UR_BALANCE ? 'the router’s WETH' : `${unitsText(x[0], 18)} WETH`} back into ETH`;
      case 'unreadable': return `Action ${a.code} with data FYNX cannot read`;
      default: return `Action ${a.code}${a.what ? `: ${a.what}` : ''} (not part of a swap; not read by FYNX)`;
    }
  });
}

function explainUniversal(a, to, value, target, ctx, now) {
  const known = ctx.known;
  const inputs = [...a.inputs];
  const steps = readUniversal(a.commands, inputs);
  const r = RESULT('transaction', 'safe', 'A Uniswap swap', '');
  const lines = [], pays = [], gets = [], fees = [];
  let unknown = 0, swaps = 0, lastOut = null, permits = 0;
  const routerKnown = target.kind === 'uniswap';
  for (const [n, s] of steps.entries()) {
    const label = `Step ${n + 1}${s.mayFail ? ' (allowed to fail)' : ''}`;
    const x = s.args;
    if (s.kind === 'v3-in' || s.kind === 'v3-out' || s.kind === 'v2-in' || s.kind === 'v2-out') {
      swaps++;
      const v3 = s.kind.startsWith('v3'), exactIn = s.kind.endsWith('-in');
      let tokens, fees3 = [];
      if (v3) { const p = decodeV3Path(x[3]); if (!p) { lines.push([label, 'A swap whose route FYNX cannot read']); unknown++; continue; } tokens = p.tokens; fees3 = p.fees; if (!exactIn) { tokens = [...tokens].reverse(); fees3 = [...fees3].reverse(); } }
      else tokens = [...x[3]];
      const tin = tokens[0], tout = tokens[tokens.length - 1];
      const route = tokens.map(tokenName).join(' → ') + (fees3.length ? ` (${fees3.map(feeText).join(', ')})` : ' (Uniswap v2 pool)');
      const rcpt = urWho(x[0], known);
      const payText = exactIn ? urAmount(x[1], tin, 'the output of the step before') : `at most ${amountText(x[2], tin)}`;
      const getText = exactIn ? `at least ${amountText(x[2], tout)}` : `exactly ${amountText(x[1], tout)}`;
      lines.push([label, `Swap ${route}: pay ${payText}, get ${getText}, sent to ${rcpt.text}`]);
      if (x[4]) pays.push(exactIn ? urAmount(x[1], tin, 'the output of the step before') : `at most ${amountText(x[2], tin)}`);
      lastOut = { token: tout, min: exactIn ? x[2] : x[1], to: x[0], rcpt };
    } else if (s.kind === 'wrap') {
      lines.push([label, `Turn ${urAmount(x[1], ZERO, 'all the ETH sent with it')} into WETH for ${urWho(x[0], known).text}`]);
    } else if (s.kind === 'unwrap' || s.kind === 'sweep') {
      const token = s.kind === 'unwrap' ? ZERO : x[0], rcpt = urWho(s.kind === 'unwrap' ? x[0] : x[1], known), min = s.kind === 'unwrap' ? x[1] : x[2];
      lines.push([label, `${s.kind === 'unwrap' ? 'Turn WETH back into ETH and send' : `Send what is left of ${tokenName(token)}`} to ${rcpt.text} — at least ${amountText(min, token)}`]);
      if (lastOut && (s.kind === 'unwrap' ? tokenInfo(lastOut.token)?.symbol === 'WETH' : lower(token) === lower(lastOut.token))) {
        lastOut = { token, min: min > lastOut.min ? min : lastOut.min, to: s.kind === 'unwrap' ? x[0] : x[1], rcpt };
      } else if (rcpt.kind !== 'self' && !rcpt.known && min > 0n) gets.push(`${amountText(min, token)} to ${rcpt.text}`);
    } else if (s.kind === 'fee') {
      const bips = x[2], rcpt = urWho(x[1], known);
      fees.push({ bips, rcpt });
      lines.push([label, `Fee: ${(Number(bips) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}% of the ${tokenName(x[0])} to ${rcpt.text}`]);
    } else if (s.kind === 'transfer') {
      const rcpt = urWho(x[1], known);
      lines.push([label, `Pay ${urAmount(x[2], x[0])} to ${rcpt.text}`]);
      if (rcpt.kind !== 'self' && rcpt.kind !== 'own') gets.push(`${urAmount(x[2], x[0])} to ${rcpt.text}`);
    } else if (s.kind === 'permit2-permit' || s.kind === 'permit2-batch') {
      permits++;
      const [permit] = x, list = s.kind === 'permit2-batch' ? [...permit.details] : [permit.details], sp = urWho(permit.spender, known);
      for (const d of list) {
        const until = untilText(d.expiration, now), unlimited = d.amount >= UNLIMITED_FROM;
        lines.push([label, `Uses your Permit2 signature: ${sp.text} may take ${amountText(d.amount, d.token)} until ${until.text}`]);
        if (unlimited) { flag(r, 'caution', `The Permit2 permission inside has no limit on ${tokenName(d.token)}. The Uniswap app often asks for this; you can revoke it later in Spending permissions.`); raise(r, 'caution'); }
        if (until.long) { flag(r, 'caution', `The Permit2 permission for ${tokenName(d.token)} stays valid for ${LONG_DAYS} days or more.`); raise(r, 'caution'); }
      }
      if (lower(permit.spender) !== lower(to) && sp.kind !== 'uniswap') { flag(r, 'danger', 'The Permit2 permission inside goes to a different contract than the router you are calling. That is how a fake swap steals tokens.'); raise(r, 'danger'); }
    } else if (s.kind === 'permit2-take' || s.kind === 'permit2-take-batch') {
      const list = s.kind === 'permit2-take' ? [{ token: x[0], to: x[1], amount: x[2] }] : [...x[0]];
      for (const t of list) {
        const rcpt = urWho(t.to, known);
        lines.push([label, `Take ${amountText(t.amount, t.token)} from your wallet through Permit2, to ${rcpt.text}`]);
        pays.push(amountText(t.amount, t.token));
        if (rcpt.kind !== 'router' && lower(t.to) !== lower(to)) { flag(r, 'danger', `Tokens taken from your wallet go straight to ${rcpt.text}, not into the swap.`); raise(r, 'danger'); }
      }
    } else if (s.kind === 'balance-check') {
      lines.push([label, `Stop the whole transaction unless ${urWho(x[0], known).text} holds at least ${amountText(x[2], x[1])} at this point`]);
    } else if (s.kind === 'v4') {
      if (!s.actions) { swaps++; unknown++; lines.push([label, 'A Uniswap v4 swap whose steps FYNX cannot read']); continue; }
      const v = summarizeV4(s.actions);
      swaps += v.swaps.length;
      lines.push([label, `Uniswap v4: ${s.actions.length} action(s) inside`]);
      for (const [j, line] of v4Lines(s.actions, known).entries()) lines.push([`${label.replace(/ \(allowed to fail\)$/, '')}.${j + 1}`, line]);
      for (const p of v.paidIn) if (p.token !== ZERO) pays.push(`${p.atMost && p.amount > 0n ? 'at most ' : ''}${p.amount > 0n ? amountText(p.amount, p.token) : `what the swap needs of ${tokenName(p.token)}`}`);
      for (const f of v.portions) fees.push({ bips: f.bips, rcpt: urWho(f.to, known) });
      for (const h of new Set(v.swaps.flatMap(w => w.hooks).filter(h => h && h !== ZERO))) flag(r, 'info', `A pool in this swap runs extra code (a “hook”) at ${shortAddr(checksum(h))}. Anyone can write a hook and Uniswap does not check them; your minimum still protects what you get.`);
      if (v.output) lastOut = { token: v.output.token, min: v.output.min, to: v.output.to, rcpt: urWho(v.output.to, known) };
      else if (v.swaps.length) { unknown++; lines.push([label, 'Nothing in this step pays out the swapped tokens']); }
      for (const t of v.elsewhere) {
        const rcpt = urWho(t.to, known);
        if (rcpt.kind === 'self' || rcpt.kind === 'own' || rcpt.kind === 'router') continue;
        gets.push(`${t.amount > 0n && t.amount < UR_BALANCE ? amountText(t.amount, t.token) : `whatever is left of ${tokenName(t.token)}`} to ${rcpt.text}`);
      }
      for (const c of v.clears) if (v.output && c.token === v.output.token && c.max > 0n) { flag(r, 'danger', `If the swap pays out ${amountText(c.max, c.token)} or less, those tokens are given up instead of paid to you.`); raise(r, 'danger'); }
      unknown += v.other.length;
    } else {
      unknown++;
      lines.push([label, s.kind === 'unreadable' ? `Command ${s.code} with data FYNX cannot read` : `Command ${s.code}${s.what ? `: ${s.what}` : ''} (not read by FYNX)`]);
    }
  }
  if (value > 0n) pays.unshift(`${unitsText(value, 18)} ETH sent with it`);
  // Summary
  const out = lastOut;
  const outWho = out ? out.rcpt : null;
  if (!swaps) { r.verdict = 'A Uniswap router transaction'; r.what = `${steps.length} step(s) on ${target.text}, without a swap FYNX can read.`; raise(r, 'caution'); }
  else if (out) r.what = `Swaps ${pays.length ? pays.join(' + ') : 'tokens'} for at least ${amountText(out.min, out.token)}, sent to ${outWho.text}.`;
  else r.what = `A swap on ${target.text} that FYNX can only partly read.`;
  r.facts.push(['Router', target.text]);
  if (pays.length) r.facts.push(['You pay', pays.join(' + ')]);
  if (out) r.facts.push(['You get at least', amountText(out.min, out.token)], ['Paid to', outWho.text]);
  for (const f of fees) r.facts.push(['Fee taken', `${(Number(f.bips) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}% to ${f.rcpt.text}`]);
  if (a.length === 3) { const until = untilText(a.deadline, now); r.facts.push(['Must happen before', until.text]); if (until.past) { flag(r, 'caution', 'The deadline has already passed: this transaction will fail if sent now (you would still pay the network fee).'); raise(r, 'caution'); } }
  r.facts.push(...lines);
  if (!routerKnown) { flag(r, 'caution', 'This is the Universal Router format, but the contract is not one of the official Uniswap Universal Routers FYNX knows. Copies of this format are used by fake swap sites.'); raise(r, 'caution'); }
  if (out) {
    if (outWho.kind === 'router') { flag(r, 'danger', 'The swapped tokens stay in the router and nothing sends them on to you: anyone could take them.'); raise(r, 'danger'); }
    else if (!outWho.known) { flag(r, 'danger', 'The swapped tokens go to an address that is not yours.'); raise(r, 'danger'); }
    else if (outWho.kind !== 'self' && outWho.kind !== 'own') { flag(r, 'caution', 'The swapped tokens do not go to the wallet that sends the transaction.'); raise(r, 'caution'); }
    if (out.min === 0n) { flag(r, 'danger', 'There is no minimum: you could receive almost nothing. FYNX always sets one.'); raise(r, 'danger'); }
  }
  for (const g of gets) { flag(r, 'danger', `It also sends ${g}.`); raise(r, 'danger'); }
  for (const f of fees) {
    if (f.bips > HIGH_FEE_BIPS) { flag(r, f.bips > 500n ? 'danger' : 'caution', `The fee is ${(Number(f.bips) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}% — higher than the fraction of a percent apps usually take.`); raise(r, f.bips > 500n ? 'danger' : 'caution'); }
    else flag(r, 'info', 'Apps sometimes take a small fee this way. It is shown in your wallet as part of the swap.');
  }
  if (unknown) { flag(r, 'caution', `${unknown} step(s) FYNX cannot read fully. Check them in your wallet.`); raise(r, 'caution'); }
  if (permits) r.advice.push('After the swap, check Spending permissions and remove the Permit2 permission if you do not swap often.');
  r.advice.push('Compare the amounts with what the app showed you before you pressed Swap. If they differ, reject it.');
  return r;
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
    if (value > 0n && !r.facts.some(f => /ETH/.test(f[0]) || /ETH( |$)/.test(f[1]))) r.facts.push(['ETH sent with it', `${unitsText(value, 18)} ETH`]);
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
  const before = typedDecimals;
  const d = cleanDecimals(ctx.decimals);
  typedDecimals = d === undefined ? null : d;
  try { return explainRequestInner(raw, ctx, now); } finally { typedDecimals = before; }
}

function explainRequestInner(raw, ctx, now) {
  const text = String(raw ?? '').trim();
  const c = { chainId: ctx.chainId ?? null, known: ctx.known instanceof Map ? ctx.known : knownAddresses(ctx), decimals: ctx.decimals ?? null };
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

// "Try an example" → a made-up request of the kind fake swap sites send: a real Universal Router address on the
// chosen network, a USDC → WETH swap paid to someone else with no minimum. No price is implied (minimum is zero).
export function universalExample(chainId, now = Date.now()) {
  const id = UNIVERSAL_ROUTERS[chainId] && NETWORKS[chainId]?.weth ? Number(chainId) : 84532;
  const n = NETWORKS[id], router = UNIVERSAL_ROUTERS[id].routers['2.0'];
  const coder = AbiCoder.defaultAbiCoder();
  const path = `0x${n.usdc.slice(2)}${(500).toString(16).padStart(6, '0')}${n.weth.slice(2)}`.toLowerCase();
  const input = coder.encode(['address', 'uint256', 'uint256', 'bytes', 'bool'], ['0x000000000000000000000000000000000000dEaD', 25000000n, 0n, path, true]);
  const data = ERC.encodeFunctionData('execute(bytes,bytes[],uint256)', ['0x00', [input], BigInt(Math.floor(now / 1000) + 1200)]);
  return JSON.stringify({ to: router, data, value: '0x0', chainId: id }, null, 2);
}

// "Example: fake v4 swap" → the same trick through a Uniswap v4 pool: 25 USDC for ETH, taken from your wallet through
// Permit2, the ETH sent to someone else, no minimum. A real router address; no price is implied (minimum is zero).
export function universalV4Example(chainId, now = Date.now()) {
  const id = UNIVERSAL_ROUTERS[chainId] && NETWORKS[chainId]?.usdc ? Number(chainId) : 84532;
  const n = NETWORKS[id], router = UNIVERSAL_ROUTERS[id].routers['2.0'];
  const coder = AbiCoder.defaultAbiCoder();
  const key = { currency0: ZERO, currency1: n.usdc, fee: 500, tickSpacing: 10, hooks: ZERO };
  const swap = coder.encode([`(${V4_KEY} poolKey,bool zeroForOne,uint128 amountIn,uint128 amountOutMinimum,bytes hookData)`], [{ poolKey: key, zeroForOne: false, amountIn: 25000000n, amountOutMinimum: 0n, hookData: '0x' }]);
  const settle = coder.encode(['address', 'uint256'], [n.usdc, 25000000n]);
  const take = coder.encode(['address', 'address', 'uint256'], [ZERO, '0x000000000000000000000000000000000000dEaD', 0n]);
  const input = coder.encode(['bytes', 'bytes[]'], ['0x060c0e', [swap, settle, take]]);
  const data = ERC.encodeFunctionData('execute(bytes,bytes[],uint256)', ['0x10', [input], BigInt(Math.floor(now / 1000) + 1200)]);
  return JSON.stringify({ to: router, data, value: '0x0', chainId: id }, null, 2);
}
