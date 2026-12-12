// Transaction check (Crypto tools → "What did this transaction do?"): read-only facts about ONE transaction that is
// already on a network, turned into plain words: what left and arrived in your wallet, which permissions it gave or
// removed, whether it upgraded a wallet to a "smart account", and what looks wrong.
//
// Why: Track says whether a transaction confirmed; it does not say what it did. When the owner, or a pilot customer,
// says "something happened to my wallet" or "I signed something and now my tokens are gone", the first question is
// what that transaction actually changed. Drainer scams leave the same marks every time: an unlimited approval or an
// "all your NFTs" permission to an unknown address, tokens taken out by a transaction someone else sent, an EIP-7702
// upgrade to an unknown contract, a zero-value "transfer" from a look-alike address (address poisoning).
//
// Pure helpers: the network is reached only through the `request` function the page passes in (the connected
// wallet's read calls: eth_getTransactionByHash, eth_getTransactionReceipt, eth_call for token symbols). Nothing
// here signs, sends, approves, revokes or saves anything.
import { Interface, getAddress, id as topicOf, verifyAuthorization } from 'ethers';
import { looksSecret } from './launch-tracker.js';
import { decodeText, decodeUint, unitsText, advertises, oddCharacters, claimedTicker, SELECTORS } from './token-check.js';
import { knownAddresses, explainRequest, readUniversal, readRouterSwaps, ROUTER02_CALLS, summarizeV4, decodeV3Path, UNLIMITED_FROM, PERMIT2, MAX_INPUT, UR_SENDER, UR_SELF, UR_BALANCE } from './sign-check.js';
import { isLookalike } from './address-check.js';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY = /^0x[0-9a-fA-F]{1,64}$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
const ZERO = '0x0000000000000000000000000000000000000000';

// Event signatures, worked out from their standard definitions (ERC-20, ERC-721, ERC-1155, WETH, Uniswap Permit2).
export const TOPICS = Object.freeze({
  transfer: topicOf('Transfer(address,address,uint256)'),
  approval: topicOf('Approval(address,address,uint256)'),
  approvalForAll: topicOf('ApprovalForAll(address,address,bool)'),
  transferSingle: topicOf('TransferSingle(address,address,address,uint256,uint256)'),
  transferBatch: topicOf('TransferBatch(address,address,address,uint256[],uint256[])'),
  deposit: topicOf('Deposit(address,uint256)'),
  withdrawal: topicOf('Withdrawal(address,uint256)'),
  permit2Approval: topicOf('Approval(address,address,address,uint160,uint48)'),
  permit2Lockdown: topicOf('Lockdown(address,address,address)'),
});
export const LEVELS = Object.freeze({ danger: 'Act now', caution: 'Check carefully', safe: 'Looks as expected', info: 'Nothing alarming found' });
// Limits that keep one odd transaction from flooding the page or the network connection.
export const MAX_LOGS = 300;
export const MAX_TOKENS = 8;
export const MAX_LINES = 40;
// A received amount of an unknown token at or below this many whole units, sent by a transaction you did not send,
// is the "dust" pattern of address poisoning. Zero is the clearest case.
const DUST_WHOLE = 1n;

const lower = a => (typeof a === 'string' && ADDRESS.test(a) ? a.toLowerCase() : null);
const checksum = a => { try { return getAddress(String(a).toLowerCase()); } catch { return String(a || ''); } };
export const shortAddr = a => (lower(a) ? (c => `${c.slice(0, 6)}…${c.slice(-4)}`)(checksum(a)) : '');
const big = v => (typeof v === 'string' && QUANTITY.test(v) ? BigInt(v) : null);
const num = v => { const b = big(v); return b !== null && b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : null; };
const topicAddress = t => (typeof t === 'string' && WORD.test(t) && /^0x0{24}/i.test(t) ? `0x${t.slice(26).toLowerCase()}` : null);
const words = data => (typeof data === 'string' && DATA.test(data) ? (data.slice(2).match(/.{64}/g) || []).map(w => BigInt(`0x${w}`)) : []);
const plural = (n, word, many = `${word}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? word : many}`;

// What the owner pasted: a transaction ID (0x + 64 hex) or a block-explorer link to one (…/tx/0x…).
// Returns { hash } | { error } | { secret: true } | { empty: true }.
export function parseTxInput(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { empty: true };
  if (looksSecret(text)) return { secret: true };
  if (text.length > 400) return { error: 'That is too long for a transaction ID. Paste just the ID (0x and 64 characters) or its block-explorer link.' };
  const hashes = [...new Set((text.match(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g) || []).map(h => h.toLowerCase()))];
  if (hashes.length === 1) return { hash: hashes[0] };
  if (hashes.length > 1) return { error: 'That has more than one transaction ID in it. Paste only one.' };
  if (/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/.test(text)) return { error: 'That is a wallet or contract address (0x and 40 characters), not a transaction. Token check reads token addresses; paste a transaction ID (0x and 64 characters) here.' };
  return { error: 'Paste a transaction ID: 0x followed by 64 letters and numbers, or the transaction’s page link from the block explorer.' };
}

// ---- The function the transaction called ----
// Standard functions FYNX can name by their 4-byte selector (worked out from these definitions, so the names are exact).
// Anything else is shown as its selector, with a pointer to the block explorer. What a named function really does
// still depends on the contract: the receipt lines below are what actually happened.
const CALLS = new Interface([
  'function transfer(address to,uint256 amount)',
  'function approve(address spender,uint256 amount)',
  'function transferFrom(address from,address to,uint256 amount)',
  'function increaseAllowance(address spender,uint256 addedValue)',
  'function decreaseAllowance(address spender,uint256 subtractedValue)',
  'function setApprovalForAll(address operator,bool approved)',
  'function safeTransferFrom(address from,address to,uint256 tokenId)',
  'function safeTransferFrom(address from,address to,uint256 tokenId,bytes data)',
  'function safeTransferFrom(address from,address to,uint256 id,uint256 amount,bytes data)',
  'function safeBatchTransferFrom(address from,address to,uint256[] ids,uint256[] amounts,bytes data)',
  'function permit(address owner,address spender,uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s)',
  'function deposit()',
  'function withdraw(uint256 amount)',
  'function approve(address token,address spender,uint160 amount,uint48 expiration)',
  'function lockdown((address token,address spender)[] approvals)',
  'function invalidateNonces(address token,address spender,uint48 newNonce)',
  'function transferFrom(address from,address to,uint160 amount,address token)',
  ...ROUTER02_CALLS,
  'function execute(bytes commands,bytes[] inputs,uint256 deadline)',
  'function execute(bytes commands,bytes[] inputs)',
]);
const PLAIN = Object.freeze({
  'transfer(address,uint256)': 'send tokens',
  'approve(address,uint256)': 'give or change a spending permission',
  'transferFrom(address,address,uint256)': 'move tokens using a permission given earlier',
  'increaseAllowance(address,uint256)': 'raise a spending permission',
  'decreaseAllowance(address,uint256)': 'lower a spending permission',
  'setApprovalForAll(address,bool)': 'give or remove control of a whole collection',
  'safeTransferFrom(address,address,uint256)': 'send a collectible (NFT)',
  'safeTransferFrom(address,address,uint256,bytes)': 'send a collectible (NFT)',
  'safeTransferFrom(address,address,uint256,uint256,bytes)': 'send collection items',
  'safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)': 'send several collection items',
  'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)': 'turn a signed permit into a spending permission',
  'deposit()': 'deposit ETH (on WETH: wrap ETH)',
  'withdraw(uint256)': 'withdraw (on WETH: unwrap to ETH)',
  'approve(address,address,uint160,uint48)': 'give a Permit2 spending permission',
  'lockdown((address,address)[])': 'remove Permit2 permissions',
  'invalidateNonces(address,address,uint48)': 'cancel unused Permit2 signatures',
  'transferFrom(address,address,uint160,address)': 'move tokens using a Permit2 permission',
  'exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))': 'swap on Uniswap',
  'multicall(uint256,bytes[])': 'run several steps (a Uniswap swap)',
  'multicall(bytes[])': 'run several steps in one',
  'multicall(bytes32,bytes[])': 'run several steps in one',
  'exactInput((bytes,address,uint256,uint256))': 'swap on Uniswap through one or more pools',
  'exactOutputSingle((address,address,uint24,address,uint256,uint256,uint160))': 'swap on Uniswap for an exact amount',
  'exactOutput((bytes,address,uint256,uint256))': 'swap on Uniswap for an exact amount, through one or more pools',
  'swapExactTokensForTokens(uint256,uint256,address[],address)': 'swap on Uniswap v2 pools',
  'swapTokensForExactTokens(uint256,uint256,address[],address)': 'swap on Uniswap v2 pools for an exact amount',
  'unwrapWETH9(uint256,address)': 'unwrap WETH to ETH',
  'unwrapWETH9(uint256)': 'unwrap WETH to ETH',
  'sweepToken(address,uint256,address)': 'pay out what the router holds of a token',
  'sweepToken(address,uint256)': 'pay out what the router holds of a token',
  'refundETH()': 'return leftover ETH',
  'wrapETH(uint256)': 'wrap ETH inside the router',
  'execute(bytes,bytes[],uint256)': 'run Uniswap Universal Router steps (a swap)',
  'execute(bytes,bytes[])': 'run Uniswap Universal Router steps (a swap)',
});
const SIGNATURES = (() => { const m = new Map(); CALLS.forEachFunction(f => { if (!m.has(f.selector)) m.set(f.selector, f.format('sighash')); }); return m; })();
// Characters of call data kept from the transaction (the same limit as Signature check's box).
export const MAX_CALL = MAX_INPUT;

// { kind: 'none' | 'create' | 'named' | 'unknown', selector, signature, plain, text } for the "Function called" row.
export function describeCall(facts = {}) {
  if (!facts.to) return { kind: 'create', selector: null, signature: '', plain: 'create a contract', text: 'None: it created a new contract' };
  const sel = typeof facts.selector === 'string' && /^0x[0-9a-f]{8}$/.test(facts.selector) ? facts.selector : null;
  if (!sel) return { kind: 'none', selector: null, signature: '', plain: 'send ETH', text: facts.value > 0n ? 'None: a plain ETH payment' : 'None: no contract function' };
  const signature = SIGNATURES.get(sel);
  if (signature) return { kind: 'named', selector: sel, signature, plain: PLAIN[signature] || '', text: `${signature.split('(')[0]}: ${PLAIN[signature] || 'a standard function'}` };
  return { kind: 'unknown', selector: sel, signature: '', plain: '', text: `${sel}: a function FYNX cannot name (the block explorer may show its name)` };
}

// "What you asked for": the call read with Signature check's reader, only for a transaction the wallet being looked at
// sent itself (its words are written from the sender's side). Deadline rows are dropped: a swap's "must happen before"
// says nothing once the transaction is in a block. Returns null when there is nothing readable to add.
export function requestOf(facts = {}, network = {}, ctx = {}) {
  if (!facts.found || !facts.to || typeof facts.input !== 'string' || facts.input.length < 10) return null;
  const own = lower(ctx.own);
  if (!own || facts.from !== own) return null;
  const tx = { to: facts.to, data: facts.input, value: `0x${(facts.value ?? 0n).toString(16)}`, chainId: Number(facts.chainId) || undefined };
  let r;
  try { r = explainRequest(JSON.stringify(tx), { own, saved: ctx.saved || [], chainId: facts.chainId }, facts.checkedAt || Date.now()); } catch { return null; }
  if (!r || r.kind !== 'transaction' || /cannot read/i.test(r.verdict)) return null;
  const facts2 = r.facts.filter(([k]) => !/^(Must happen before|Network)$/.test(k)).slice(0, 12);
  const notes = r.flags.filter(f => f.level === 'danger' || f.level === 'caution').map(f => ({ level: f.level, text: f.text })).slice(0, 6);
  return { verdict: r.verdict, what: r.what, facts: facts2, notes };
}

// ---- "Did it happen as asked?" ----
// For a confirmed transaction the wallet sent itself, the call is compared with what the receipt recorded. A genuine
// token records every transfer and approval it makes; a genuine Uniswap router stops the whole swap rather than pay
// less than the minimum. So an approve with no Approval record, tokens sent somewhere other than asked, or a swap that
// paid out less than its minimum points to a fake or broken contract (or a token that takes a fee on every transfer).
// Returns [{ level, text }] (empty when there is nothing FYNX can compare). Pure: reads only facts and decoded events.
function decodeCall(input) {
  try { return CALLS.parseTransaction({ data: input }); } catch { return null; }
}
const sum = list => list.reduce((t, e) => t + (e.amount ?? 0n), 0n);
export function compareRequest(facts = {}, events = [], network = {}, ctx = {}) {
  const own = lower(ctx.own);
  if (!facts.found || facts.status !== 'success' || !facts.to || !own || facts.from !== own) return [];
  if (typeof facts.input !== 'string' || facts.input.length < 10) return [];
  const call = decodeCall(facts.input);
  if (!call) return [];
  const n = ctx.namer || namer(ctx);
  const tokens = facts.tokens || {}, contract = facts.to, sig = call.signature, a = call.args;
  const amt = (amount, token) => amountOf({ standard: 'erc20', amount, token }, tokens, network);
  const out = [];
  const add = (level, text, token = null) => out.push(token ? { level, text, token } : { level, text });
  const unrecorded = what => add('caution', `The contract recorded no ${what}. A genuine token records every one, so this contract may be fake or broken: check it in Token check and look in Spending permissions for what is really allowed.`, contract);

  if (sig === 'transfer(address,uint256)') {
    const to = lower(a.to), asked = a.amount;
    const fromMe = events.filter(e => e.kind === 'transfer' && e.standard === 'erc20' && e.token === contract && e.from === own && e.to !== own);
    if (!fromMe.length) { unrecorded('transfer out of your wallet'); return out; }
    const arrived = sum(fromMe.filter(e => e.to === to)), left = sum(fromMe);
    const elsewhere = fromMe.filter(e => e.to !== to);
    if (elsewhere.length && !n.mine(elsewhere[0].to)) add('danger', `Tokens went to ${n.name(elsewhere[0].to)} although you asked to send them to ${n.name(to)}. A token that redirects transfers is not safe to hold.`);
    if (left > asked) add('danger', `More left your wallet than you asked: ${amt(left, contract)} instead of ${amt(asked, contract)}.`);
    else if (arrived === asked) add('safe', `Happened as asked: ${amt(asked, contract)} went to ${n.name(to)}.`);
    else if (arrived < asked) add('caution', `${amt(arrived, contract)} reached ${n.name(to)}, not the ${amt(asked, contract)} you asked to send. The token kept or redirected the difference (some tokens take a fee on every transfer).`, contract);
    return out;
  }
  if (sig === 'approve(address,uint256)' || sig === 'increaseAllowance(address,uint256)' || sig === 'decreaseAllowance(address,uint256)') {
    const spender = lower(a[0]), asked = a[1];
    const mine = events.filter(e => e.kind === 'approval' && e.token === contract && e.owner === own && (e.standard === 'erc20' || e.standard === 'nft'));
    if (!mine.length) { unrecorded('spending permission'); return out; }
    const other = mine.find(e => e.spender !== spender);
    if (other) { add('danger', `The permission went to ${n.name(other.spender)}, not to ${n.name(spender)} as you asked. Remove it in Spending permissions now.`); return out; }
    const e = mine[mine.length - 1];
    if (e.standard === 'nft') { add('safe', `Happened as asked: ${n.name(spender)} may move NFT #${shortId(e.tokenId)} of ${shortAddr(contract)}.`); return out; }
    if (sig !== 'approve(address,uint256)') add('safe', `The permission for ${n.name(spender)} changed as asked; it now stands at ${e.amount === 0n ? 'nothing' : allowanceText(e, tokens, network)}.`);
    else if (e.amount === asked) add('safe', asked === 0n ? `Happened as asked: ${n.name(spender)} can no longer spend ${tokenLabel(contract, tokens, network)}.` : `Happened as asked: ${n.name(spender)} may spend ${allowanceText(e, tokens, network)}.`);
    else if (asked >= UNLIMITED_FROM && e.amount >= UNLIMITED_FROM) add('safe', `Happened as asked: ${n.name(spender)} may spend ${allowanceText(e, tokens, network)}.`);
    else add('caution', `The permission recorded is ${e.amount === 0n ? 'nothing' : allowanceText(e, tokens, network)}, not the ${asked >= UNLIMITED_FROM ? 'unlimited amount' : amt(asked, contract)} you asked for. Check it in Spending permissions.`);
    return out;
  }
  if (sig === 'setApprovalForAll(address,bool)') {
    const operator = lower(a.operator);
    const mine = events.filter(e => e.kind === 'approvalForAll' && e.token === contract && e.owner === own);
    if (!mine.length) { add('caution', 'The collection recorded no change of control. A genuine collection records every one: open Spending permissions or the block explorer to see what is really allowed.'); return out; }
    const e = mine[mine.length - 1];
    if (e.operator !== operator) add('danger', `Control of the collection went to ${n.name(e.operator)}, not to ${n.name(operator)} as you asked.`);
    else if (e.approved !== a.approved) add('caution', `The collection recorded the opposite of what you asked: control ${e.approved ? 'given to' : 'removed from'} ${n.name(operator)}.`);
    else add('safe', `Happened as asked: ${n.name(operator)} ${a.approved ? 'now controls' : 'no longer controls'} the collection ${shortAddr(contract)}.`);
    return out;
  }
  if (sig === 'approve(address,address,uint160,uint48)') {
    const token = lower(a.token), spender = lower(a.spender);
    const e = events.find(x => x.kind === 'approval' && x.standard === 'permit2' && x.owner === own && x.token === token);
    if (contract !== PERMIT2 || !e) { add('caution', contract !== PERMIT2 ? 'This looks like a Permit2 approval, but it was sent to a contract that is not Permit2, so nothing was recorded where Permit2 permissions live. Check Spending permissions.' : 'Permit2 recorded no permission. Check Spending permissions.'); return out; }
    if (e.spender !== spender) add('danger', `The Permit2 permission went to ${n.name(e.spender)}, not to ${n.name(spender)}.`);
    else if (e.amount !== a.amount) add('caution', `Permit2 recorded ${allowanceText(e, tokens, network) || 'nothing'}, not the amount you asked for.`);
    else add('safe', `Happened as asked: ${n.name(spender)} may spend ${allowanceText(e, tokens, network) || 'nothing'} through Permit2.`);
    return out;
  }
  const weth = lower(network.weth);
  if (sig === 'deposit()' && weth && contract === weth && facts.value > 0n) {
    const got = sum(events.filter(e => e.kind === 'wrap' && e.token === weth && e.owner === own));
    if (got === facts.value) add('safe', `Happened as asked: ${amt(got, weth)} for the ${ethText(facts.value, !!network.testnet)} you wrapped.`);
    else add('danger', `WETH recorded ${amt(got, weth)} for the ${ethText(facts.value, !!network.testnet)} you sent. The official WETH always gives back exactly the same amount.`);
    return out;
  }
  if (sig === 'withdraw(uint256)' && weth && contract === weth) {
    const back = sum(events.filter(e => e.kind === 'unwrap' && e.token === weth && e.owner === own));
    if (back === a[0]) add('safe', `Happened as asked: ${amt(back, weth)} turned back into ETH (the ETH arrives as an internal transfer, shown on the block explorer).`);
    else add('caution', `WETH recorded ${amt(back, weth)} unwrapped, not the ${amt(a[0], weth)} you asked for.`);
    return out;
  }
  const swap = swapAsked(call, facts, own);
  for (const s of swap ? [].concat(swap) : []) compareSwap(s, facts, events, network, n, add);
  return out;
}

const ROUTER02_SWAP_CALLS = new Set(['multicall', 'exactInputSingle', 'exactInput', 'exactOutputSingle', 'exactOutput', 'swapExactTokensForTokens', 'swapTokensForExactTokens']);
// The swap the call asked for: { tokenIn, maxIn, tokenOut ('eth' for ETH paid out), min, recipient }.
function swapAsked(call, facts, own) {
  const sig = call.signature, a = call.args;
  const resolve = r => { const k = lower(r); return k === UR_SENDER ? own : k; };
  if (ROUTER02_SWAP_CALLS.has(call.name)) {
    // SwapRouter02 (FYNX's own swap, or a bundle of several swaps from another app): one comparison per payout. The
    // amount paid in is checked once, and only when every swap pays with the same token.
    const b = readRouterSwaps(call.name === 'multicall' ? [...a.data] : [facts.input], facts.to);
    if (!b.swaps || !b.payouts.length) return null;
    const single = b.paidIn.length === 1 ? b.paidIn[0] : null;
    const list = b.payouts.filter(o => o.to).map((o, i) => ({ router: 'fynx', tokenIn: i === 0 && single ? single.token : null, maxIn: i === 0 && single && !(facts.value > 0n) ? single.amount : null, tokenOut: o.token, min: o.min, recipient: resolve(o.to) }));
    return list.length ? list : null;
  }
  if (sig.startsWith('execute(')) {
    let steps; try { steps = readUniversal(a.commands, [...a.inputs]); } catch { return null; }
    let last = null, first = null;
    for (const s of steps) {
      const x = s.args;
      if (['v3-in', 'v3-out', 'v2-in', 'v2-out'].includes(s.kind)) {
        let path;
        if (s.kind.startsWith('v3')) { const p = decodeV3Path(x[3]); if (!p) return null; path = s.kind === 'v3-out' ? [...p.tokens].reverse() : p.tokens; } else path = [...x[3]];
        const exactIn = s.kind.endsWith('-in');
        if (!first && x[4]) first = { tokenIn: lower(path[0]), maxIn: exactIn ? (x[1] === UR_BALANCE ? null : x[1]) : x[2] };
        last = { tokenOut: lower(path[path.length - 1]), min: exactIn ? x[2] : x[1], recipient: lower(x[0]) };
      } else if (s.kind === 'v4') {
        // Uniswap v4: tokens are paid in (SETTLE) and out (TAKE) by the pool manager; ETH is paid out as plain ETH.
        if (!s.actions) return null;
        const v = summarizeV4(s.actions);
        if (v.other.length || !v.output || v.elsewhere.some(t => t.amount > 0n)) return null;
        const paid = v.paidIn.find(p => p.token !== ZERO);
        if (!first && paid) first = { tokenIn: paid.token, maxIn: paid.amount > 0n && paid.amount < UR_BALANCE ? paid.amount : null };
        last = { tokenOut: v.output.token === ZERO ? 'eth-native' : v.output.token, min: v.output.min, recipient: v.output.to };
      } else if (s.kind === 'unwrap' && last) last = { tokenOut: 'eth', min: x[1] > last.min ? x[1] : last.min, recipient: lower(x[0]) };
      else if (s.kind === 'sweep' && last && lower(x[0]) === (last.tokenOut === 'eth-native' ? ZERO : last.tokenOut)) last = { tokenOut: last.tokenOut, min: x[2] > last.min ? x[2] : last.min, recipient: lower(x[1]) };
      else if (s.kind === 'other' || s.kind === 'unreadable') return null;
    }
    if (!last || last.recipient === UR_SELF) return null;
    return { router: 'universal', tokenIn: first?.tokenIn || null, maxIn: facts.value > 0n ? null : first?.maxIn ?? null, ...last, recipient: resolve(last.recipient) };
  }
  return null;
}

function compareSwap(swap, facts, events, network, n, add) {
  const tokens = facts.tokens || {};
  const amt = (amount, token) => amountOf({ standard: 'erc20', amount, token }, tokens, network);
  const weth = lower(network.weth);
  const known = n.isKnown(facts.to);
  if (swap.tokenIn && swap.maxIn !== null && swap.maxIn !== undefined) {
    const paid = sum(events.filter(e => e.kind === 'transfer' && e.standard === 'erc20' && e.token === swap.tokenIn && e.from === n.ownAddress));
    if (paid > swap.maxIn) add('danger', `More left your wallet than the swap allowed: ${amt(paid, swap.tokenIn)} instead of at most ${amt(swap.maxIn, swap.tokenIn)}.`);
  }
  if (swap.tokenOut === 'eth-native') {
    // A Uniswap v4 pool pays ETH out directly: an internal transfer the receipt does not show, and no WETH involved.
    const eth = `${unitsText(swap.min, 18) || '0'} ${network.testnet ? 'test ETH' : 'ETH'}`;
    const where = swap.recipient === n.ownAddress ? 'your wallet' : n.name(swap.recipient);
    add(swap.min === 0n ? 'caution' : 'info', `The Uniswap v4 pool pays ETH out directly${swap.min === 0n ? ', and the swap had no minimum, so it was allowed to pay nothing' : `, at least ${eth}`}, to ${where}. Plain ETH payments made by a contract are not in the receipt: check the block explorer’s “internal transactions” tab to see the amount.`);
    return;
  }
  if (swap.tokenOut === 'eth') {
    // ETH paid out by a router is an internal transfer the receipt does not show; the WETH it unwrapped is.
    const unwrapped = weth ? sum(events.filter(e => e.kind === 'unwrap' && e.token === weth)) : 0n;
    const eth = `${unitsText(swap.min, 18) || '0'} ${network.testnet ? 'test ETH' : 'ETH'}`;
    if (!unwrapped) add('caution', `The swap should have paid out at least ${eth}, but the receipt shows no WETH being turned into ETH. Check the block explorer’s “internal transactions” tab to see whether any ETH arrived.`);
    else if (unwrapped < swap.min) add('danger', `The router turned only ${unitsText(unwrapped, 18)} WETH into ETH, less than the minimum of ${eth}. A genuine Uniswap router stops the swap instead, so this router is not genuine.`);
    else add('safe', `The router turned ${unitsText(unwrapped, 18)} WETH into ETH for you, at least the ${eth} asked for. The ETH itself arrives as an internal transfer (block explorer → “internal transactions”).`);
    return;
  }
  const got = sum(events.filter(e => e.kind === 'transfer' && e.standard === 'erc20' && e.token === swap.tokenOut && e.to === swap.recipient));
  const where = swap.recipient === n.ownAddress ? 'your wallet' : n.name(swap.recipient);
  if (got >= swap.min && got > 0n) add('safe', `Happened as asked: ${amt(got, swap.tokenOut)} arrived in ${where}, at least the ${amt(swap.min, swap.tokenOut)} asked for.`);
  else if (got === 0n && swap.min === 0n) add('caution', `Nothing of ${tokenLabel(swap.tokenOut, tokens, network)} arrived in ${where}, and the swap had no minimum, so the router was allowed to pay nothing.`);
  else if (!known || pinnedToken(swap.tokenOut, network)) add('danger', `Only ${amt(got, swap.tokenOut)} arrived in ${where}, less than the minimum of ${amt(swap.min, swap.tokenOut)}. A genuine Uniswap router stops the whole swap instead, so ${known ? 'this token' : 'this router'} is not genuine.`);
  else add('caution', `Only ${amt(got, swap.tokenOut)} arrived in ${where}, less than the minimum of ${amt(swap.min, swap.tokenOut)}. The router checks the minimum before paying out, so ${tokenLabel(swap.tokenOut, tokens, network)} probably takes a fee on every transfer: check it in Token check.`, swap.tokenOut);
}

// ---- Reading ----
// The transaction and its receipt are read once; then the symbol and decimals of up to MAX_TOKENS token contracts
// that moved or were approved (USDC and WETH come from the contracts FYNX pins, without asking).
export async function readTransaction(request, hash, network = {}, { now = Date.now() } = {}) {
  if (!HASH.test(String(hash || ''))) throw new Error('Paste a transaction ID first.');
  if (!Number.isSafeInteger(Number(network.id)) || !network.name) throw new Error('Connect your wallet on a supported network first.');
  const h = hash.toLowerCase();
  const [tx, receipt] = await Promise.all([
    request({ method: 'eth_getTransactionByHash', params: [h] }),
    request({ method: 'eth_getTransactionReceipt', params: [h] }).catch(() => null),
  ]);
  const base = { hash: h, chainId: Number(network.id), checkedAt: now };
  if (!tx) return { ...base, found: false };
  if (typeof tx !== 'object' || String(tx.hash || '').toLowerCase() !== h || !lower(tx.from)) throw new Error('The network gave an unreadable answer. Try again in a moment.');
  const facts = {
    ...base, found: true,
    from: lower(tx.from), to: lower(tx.to), value: big(tx.value) ?? 0n, nonce: num(tx.nonce),
    type: num(tx.type) ?? 0,
    selector: typeof tx.input === 'string' && /^0x[0-9a-fA-F]{8}/.test(tx.input) ? tx.input.slice(0, 10).toLowerCase() : null,
    input: typeof tx.input === 'string' && DATA.test(tx.input) && tx.input.length <= MAX_CALL ? tx.input.toLowerCase() : null,
    authorizations: readAuthorizations(tx.authorizationList),
    status: 'pending', block: null, fee: null, logs: [], logsCut: false, tokens: {},
  };
  if (receipt && receipt.blockNumber) {
    if (String(receipt.transactionHash || '').toLowerCase() !== h || !['0x0', '0x1'].includes(receipt.status)) throw new Error('The network gave an unreadable answer. Try again in a moment.');
    facts.status = receipt.status === '0x1' ? 'success' : 'failed';
    facts.block = num(receipt.blockNumber);
    const gasUsed = big(receipt.gasUsed), price = big(receipt.effectiveGasPrice) ?? big(tx.gasPrice), l1 = big(receipt.l1Fee);
    facts.fee = gasUsed !== null && price !== null ? gasUsed * price + (l1 ?? 0n) : null;
    const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
    facts.logsCut = logs.length > MAX_LOGS;
    facts.logs = logs.slice(0, MAX_LOGS).map(cleanLog).filter(Boolean);
    if (facts.to === null && lower(receipt.contractAddress)) facts.created = lower(receipt.contractAddress);
  }
  facts.tokens = await readTokens(request, tokenAddresses(facts.logs), network);
  return facts;
}

function cleanLog(log) {
  const address = lower(log?.address);
  const topics = Array.isArray(log?.topics) ? log.topics.filter(t => typeof t === 'string' && WORD.test(t)).map(t => t.toLowerCase()) : [];
  if (!address || !topics.length || topics.length !== (log.topics || []).length || topics.length > 4) return null;
  const data = typeof log.data === 'string' && DATA.test(log.data) && log.data.length <= 2 + 64 * 64 ? log.data.toLowerCase() : '0x';
  return { address, topics, data };
}

// EIP-7702 (type 4) transactions carry signed authorizations: "my wallet now runs the code at this address". The
// signing wallet (the "authority") is recovered from each signature; it is often not the one sending the transaction.
function readAuthorizations(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 10).map(a => {
    const address = lower(a?.address);
    const chainId = big(a?.chainId), nonce = big(a?.nonce);
    if (!address || chainId === null || nonce === null) return null;
    let authority = null;
    try {
      const yParity = num(a.yParity ?? a.v);
      authority = lower(verifyAuthorization({ address: checksum(address), chainId, nonce }, { r: a.r, s: a.s, yParity: yParity === 27 || yParity === 28 ? yParity - 27 : yParity }));
    } catch { authority = null; }
    return { address, chainId: Number(chainId), authority };
  }).filter(Boolean);
}

// Token contracts worth naming: those that emitted transfers or approvals (Permit2 approvals name their token in a topic).
export function tokenAddresses(logs = []) {
  const out = [];
  const add = a => { const k = lower(a); if (k && !out.includes(k)) out.push(k); };
  for (const l of logs) {
    const t0 = l.topics[0];
    if (t0 === TOPICS.transfer || t0 === TOPICS.approval || t0 === TOPICS.deposit || t0 === TOPICS.withdrawal) add(l.address);
    else if (t0 === TOPICS.permit2Approval && lower(l.address) === PERMIT2) add(topicAddress(l.topics[2]));
  }
  return out;
}

export function pinnedToken(address, network = {}) {
  const k = lower(address);
  if (k && k === lower(network.usdc)) return { symbol: 'USDC', decimals: 6, official: true };
  if (k && k === lower(network.weth)) return { symbol: 'WETH', decimals: 18, official: true };
  return null;
}

async function readTokens(request, addresses, network) {
  const tokens = {};
  const ask = addresses.filter(a => !pinnedToken(a, network)).slice(0, MAX_TOKENS);
  for (const a of addresses) { const p = pinnedToken(a, network); if (p) tokens[a] = p; }
  const call = (to, data) => request({ method: 'eth_call', params: [{ to, data }, 'latest'] }).catch(() => null);
  const answers = await Promise.all(ask.map(a => Promise.all([call(a, SELECTORS.symbol), call(a, SELECTORS.decimals)])));
  ask.forEach((a, i) => {
    const [symbol, decimals] = answers[i];
    const dec = decodeUint(decimals, 255n);
    tokens[a] = { symbol: decodeText(symbol), decimals: dec !== null && dec <= 36n ? Number(dec) : null, official: false };
  });
  return tokens;
}

// ---- Decoding the receipt ----
// Each event: { kind, token, from, to, amount, tokenId, spender, operator, approved, expiration, standard }.
export function decodeEvents(logs = []) {
  const out = [];
  for (const l of logs) {
    const [t0, t1, t2, t3] = l.topics;
    const w = words(l.data);
    if (t0 === TOPICS.transfer && l.topics.length === 3 && w.length === 1) out.push({ kind: 'transfer', standard: 'erc20', token: l.address, from: topicAddress(t1), to: topicAddress(t2), amount: w[0] });
    else if (t0 === TOPICS.transfer && l.topics.length === 4) out.push({ kind: 'transfer', standard: 'nft', token: l.address, from: topicAddress(t1), to: topicAddress(t2), tokenId: BigInt(t3), amount: 1n });
    else if (t0 === TOPICS.approval && l.topics.length === 3 && w.length === 1) out.push({ kind: 'approval', standard: 'erc20', token: l.address, owner: topicAddress(t1), spender: topicAddress(t2), amount: w[0] });
    else if (t0 === TOPICS.approval && l.topics.length === 4) out.push({ kind: 'approval', standard: 'nft', token: l.address, owner: topicAddress(t1), spender: topicAddress(t2), tokenId: BigInt(t3) });
    else if (t0 === TOPICS.approvalForAll && l.topics.length === 3 && w.length === 1) out.push({ kind: 'approvalForAll', token: l.address, owner: topicAddress(t1), operator: topicAddress(t2), approved: w[0] !== 0n });
    else if (t0 === TOPICS.transferSingle && l.topics.length === 4 && w.length === 2) out.push({ kind: 'transfer', standard: 'erc1155', token: l.address, operator: topicAddress(t1), from: topicAddress(t2), to: topicAddress(t3), tokenId: w[0], amount: w[1] });
    else if (t0 === TOPICS.transferBatch && l.topics.length === 4) out.push({ kind: 'transfer', standard: 'erc1155-batch', token: l.address, operator: topicAddress(t1), from: topicAddress(t2), to: topicAddress(t3), amount: null });
    else if (t0 === TOPICS.deposit && l.topics.length === 2 && w.length === 1) out.push({ kind: 'wrap', token: l.address, owner: topicAddress(t1), amount: w[0] });
    else if (t0 === TOPICS.withdrawal && l.topics.length === 2 && w.length === 1) out.push({ kind: 'unwrap', token: l.address, owner: topicAddress(t1), amount: w[0] });
    else if (t0 === TOPICS.permit2Approval && lower(l.address) === PERMIT2 && l.topics.length === 4 && w.length === 2) out.push({ kind: 'approval', standard: 'permit2', token: topicAddress(t2), owner: topicAddress(t1), spender: topicAddress(t3), amount: w[0], expiration: Number(w[1] > 2n ** 48n ? 0n : w[1]) });
    else if (t0 === TOPICS.permit2Lockdown && lower(l.address) === PERMIT2 && l.topics.length === 4) out.push({ kind: 'approval', standard: 'permit2', token: topicAddress(t2), owner: topicAddress(t1), spender: topicAddress(t3), amount: 0n, expiration: 0 });
  }
  return out.filter(e => (e.token || e.kind === 'wrap' || e.kind === 'unwrap'));
}

// ---- Naming addresses and tokens ----
function namer({ own = null, saved = [] } = {}) {
  const known = knownAddresses({ own, saved });
  const mine = new Set([lower(own), ...(Array.isArray(saved) ? saved : []).map(s => lower(s?.address || s?.key))].filter(Boolean));
  const trusted = [...known.keys()];
  const name = a => {
    const k = lower(a);
    if (!k) return 'an unreadable address';
    if (k === ZERO) return 'nobody (the zero address)';
    const hit = known.get(k);
    return hit ? (hit.kind === 'own' ? `your wallet (${shortAddr(k)})` : `${shortAddr(k)} — ${hit.label}`) : shortAddr(k);
  };
  const isKnown = a => { const k = lower(a); return !!k && (k === ZERO || known.has(k)); };
  const lookalikeOf = a => { const k = lower(a); if (!k || known.has(k)) return null; const hit = trusted.find(t => isLookalike(k, t)); return hit ? name(hit) : null; };
  return { name, isKnown, mine: a => mine.has(lower(a)), lookalikeOf, ownAddress: lower(own) };
}

export function tokenLabel(address, tokens = {}, network = {}) {
  const k = lower(address);
  const t = (k && (tokens[k] || pinnedToken(k, network))) || null;
  if (t?.official) return network.testnet ? `test ${t.symbol}` : t.symbol;
  const sym = t?.symbol ? String(t.symbol).replace(/\s+/g, ' ').slice(0, 24) : '';
  return sym ? `“${sym}” (token ${shortAddr(k)})` : `the token at ${shortAddr(k)}`;
}
function amountOf(e, tokens, network) {
  if (e.standard === 'nft') return `NFT #${shortId(e.tokenId)} of ${tokenLabel(e.token, tokens, network)}`;
  if (e.standard === 'erc1155') return `${e.amount.toLocaleString('en-US')} × item #${shortId(e.tokenId)} of the collection ${shortAddr(e.token)}`;
  if (e.standard === 'erc1155-batch') return `several items of the collection ${shortAddr(e.token)}`;
  const t = tokens[lower(e.token)] || pinnedToken(e.token, network);
  const label = tokenLabel(e.token, tokens, network);
  if (typeof t?.decimals === 'number') return `${unitsText(e.amount, t.decimals)} ${label}`;
  return `${e.amount.toLocaleString('en-US')} units of ${label} (its decimals did not answer)`;
}
const shortId = id => { const s = id.toString(); return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s; };
const allowanceText = (e, tokens, network) => (e.amount >= UNLIMITED_FROM ? `any amount of ${tokenLabel(e.token, tokens, network)} (no limit)` : e.amount === 0n ? null : amountOf(e, tokens, network));
const ethText = (wei, testnet) => `${unitsText(wei, 18) || '0'} ${testnet ? 'test ETH' : 'ETH'}`;

// ---- The explanation ----
// facts from readTransaction; network from networks.js; ctx: { own: connected address, saved: [{ address, label }],
// acks: optional { 'chainId:wallet:contract': day } from wallet-health.js for upgrades the owner set up themselves }.
// Returns { level, verdict, what, you: [{ dir: 'out' | 'in' | 'fee', text }], events: [{ level, text }],
//           facts: [[label, value]], advice: [text], actions: [ 'emergency' | 'permissions' | 'token' | 'track' ],
//           token: first unfamiliar token address (for Token check), explorer }.
export function explainTransaction(facts, network = {}, ctx = {}) {
  if (!facts) return null;
  const where = network.name || 'this network', testnet = !!network.testnet;
  const explorer = network.explorer ? `${network.explorer}/tx/${facts.hash}` : '';
  const n = namer(ctx);
  const own = n.ownAddress;
  const out = (level, verdict, what, extra = {}) => ({ level, verdict, what, you: [], events: [], facts: [], advice: [], actions: [], token: null, explorer, call: null, request: null, ...extra });

  if (!facts.found) {
    return out('caution', `Not found on ${where}`, `No transaction with this ID is known to ${where} through your wallet’s connection.`, {
      facts: [['Network', where], ['Transaction', `${facts.hash.slice(0, 10)}…${facts.hash.slice(-6)}`]],
      advice: ['Check that your wallet is on the network where the transaction was sent: the same ID means nothing on another network.', 'If it was sent moments ago, wait a minute and check again. If it never appears, it was not broadcast or was replaced (Track can find replacements of transactions sent from this page).'],
    });
  }

  const tokens = facts.tokens || {};
  const events = decodeEvents(facts.logs || []);
  const sentByYou = !!own && facts.from === own;
  const lines = [], you = [], advice = [], actions = new Set();
  let danger = 0, caution = 0, safe = 0, firstUnknownToken = null;
  const flag = (level, text) => { if (lines.length < MAX_LINES) lines.push({ level, text }); if (level === 'danger') danger++; else if (level === 'caution') caution++; else if (level === 'safe') safe++; };
  const noteToken = a => {
    const k = lower(a); if (!k || pinnedToken(k, network) || firstUnknownToken) return;
    firstUnknownToken = k;
  };

  // The transaction itself.
  const pending = facts.status === 'pending', failed = facts.status === 'failed';
  const factsRows = [['Network', where], ['Status', pending ? 'Waiting to be included' : failed ? 'Failed: nothing it tried to do happened, but the fee was paid' : `Confirmed in block ${facts.block?.toLocaleString('en-US') ?? '?'}`], ['Sent by', n.name(facts.from)]];
  if (facts.to) factsRows.push(['Sent to', n.name(facts.to)]);
  else if (facts.created) factsRows.push(['Created contract', shortAddr(facts.created)]);
  const call = describeCall(facts);
  if (facts.to) factsRows.push(['Function called', call.text]);
  if (facts.value > 0n) factsRows.push(['ETH sent with it', ethText(facts.value, testnet)]);
  if (facts.fee !== null && facts.fee !== undefined) factsRows.push(['Network fee paid', `${ethText(facts.fee, testnet)} (paid by the sender)`]);
  if (facts.nonce !== null && facts.nonce !== undefined) factsRows.push(['Sender’s transaction number', String(facts.nonce)]);
  if (facts.type === 4) factsRows.push(['Kind', 'Smart-account upgrade (EIP-7702)']);

  // Your wallet's side.
  if (sentByYou) {
    if (facts.value > 0n && !failed) you.push({ dir: 'out', text: `${ethText(facts.value, testnet)} to ${n.name(facts.to)}` });
    if (facts.fee) you.push({ dir: 'fee', text: `${ethText(facts.fee, testnet)} network fee` });
  } else if (own && facts.to === own && facts.value > 0n && !failed) you.push({ dir: 'in', text: `${ethText(facts.value, testnet)} from ${n.name(facts.from)}` });

  if (pending) flag('info', 'This transaction is still waiting to be included, so it has not changed anything yet. Check again once it confirms; Track can speed up or cancel one sent from this page.');
  if (failed) {
    flag('caution', `It failed on-chain: no tokens moved and no permission changed, but ${sentByYou ? 'you' : 'the sender'} still paid the network fee.`);
    advice.push('A failed transaction is usually harmless. Common reasons: the price moved past the slippage limit, not enough balance, or the permission (approval) was missing.');
  }

  // EIP-7702 upgrades.
  for (const a of facts.authorizations || []) {
    const removing = a.address === ZERO;
    const whose = a.authority ? (a.authority === own ? 'your wallet' : n.name(a.authority)) : 'a wallet (signature unreadable)';
    const acked = a.authority && ctx.acks && ctx.acks[`${facts.chainId}:${a.authority}:${a.address}`];
    if (failed) continue;
    if (removing) flag(a.authority === own ? 'safe' : 'info', `${whose[0].toUpperCase()}${whose.slice(1)} removed its smart-account upgrade: it is a plain wallet again.`);
    else if (a.authority === own && !acked) { flag('danger', `Your wallet was upgraded to run the code at ${n.name(a.address)} (EIP-7702 smart account). If you did not switch this on yourself in your wallet app, that contract now controls everything in this wallet.`); actions.add('emergency'); actions.add('health'); }
    else if (a.authority === own) flag('info', `Your wallet runs the smart-account code at ${n.name(a.address)}; you confirmed in Wallet health that you set this up yourself.`);
    else if (a.authority && n.mine(a.authority)) { flag('danger', `Your saved wallet ${n.name(a.authority)} was upgraded to run the code at ${n.name(a.address)} (EIP-7702). If you did not do this, treat that wallet as taken over.`); actions.add('emergency'); }
    else flag('info', `${whose[0].toUpperCase()}${whose.slice(1)} was upgraded to run the code at ${n.name(a.address)} (EIP-7702 smart account).`);
  }

  if (!failed) {
    // Moves of tokens, from your side first.
    let movedOutByOthers = false, dustFromLookalike = false, poisoned = null, scamIn = false, unknownIn = 0;
    for (const e of events) {
      if (e.kind === 'transfer') {
        const what = amountOf(e, tokens, network);
        const fromMe = !!own && e.from === own, toMe = !!own && e.to === own;
        if (fromMe && !toMe && e.standard === 'erc20' && e.amount === 0n && !sentByYou) {
          // A zero "transfer" out of your wallet that someone else's transaction recorded: nothing moved, but your
          // history now shows a send to their look-alike address.
          poisoned = poisoned || (n.lookalikeOf(e.to) ? `${shortAddr(e.to)}, which looks like ${n.lookalikeOf(e.to)}` : shortAddr(e.to));
        } else if (fromMe && !toMe) {
          you.push({ dir: 'out', text: `${what} to ${n.name(e.to)}` });
          if (!sentByYou && !n.mine(e.to)) movedOutByOthers = true;
          const look = n.lookalikeOf(e.to);
          if (look) { flag('danger', `${what} went to ${shortAddr(e.to)}, which looks like ${look} but is a different address (address poisoning).`); actions.add('emergency'); }
          if (e.standard !== 'erc20' || !pinnedToken(e.token, network)) noteToken(e.token);
        } else if (toMe && !fromMe) {
          you.push({ dir: 'in', text: `${what} from ${n.name(e.from)}` });
          const t = tokens[lower(e.token)];
          if (e.standard === 'erc20' && !pinnedToken(e.token, network)) {
            unknownIn++; noteToken(e.token);
            if (t?.symbol && (advertises(t.symbol) || oddCharacters(t.symbol).lookalike)) { scamIn = true; flag('danger', `You received ${tokenLabel(e.token, tokens, network)}: its name advertises a website or hides look-alike letters. That is how airdrop scams start. Do not visit any website in its name and do not approve or swap it.`); }
            else if (t?.symbol && claimedTicker(t.symbol, '')) flag('caution', `You received a token named ${tokenLabel(e.token, tokens, network)}, but it is not the official contract FYNX uses on ${where}. Copies of famous tokens are a common scam: check it in Token check.`);
          }
          if (e.standard === 'erc20' && !sentByYou) {
            const dec = (t || pinnedToken(e.token, network))?.decimals;
            const dust = e.amount === 0n || (typeof dec === 'number' && e.amount <= DUST_WHOLE * 10n ** BigInt(dec) / 1000n);
            const look = n.lookalikeOf(e.from);
            if (dust && look) dustFromLookalike = look;
          }
        } else if (e.from && e.to) {
          // A move between two other addresses (a swap pool, a router), only listed when it is short.
          if (events.length <= 12) flag('info', `${what} moved from ${n.name(e.from)} to ${n.name(e.to)}.`);
        }
      } else if (e.kind === 'approval' && e.standard !== 'nft') {
        const mine = !!own && e.owner === own;
        const allow = allowanceText(e, tokens, network);
        const label = e.standard === 'permit2' ? 'through Permit2' : '';
        if (allow === null) { flag(mine ? 'safe' : 'info', `${mine ? 'Your wallet' : n.name(e.owner)} removed the permission for ${n.name(e.spender)} to spend ${tokenLabel(e.token, tokens, network)}${label ? ` ${label}` : ''}.`); continue; }
        if (!mine) { if (events.length <= 12) flag('info', `${n.name(e.owner)} let ${n.name(e.spender)} spend ${allow}${label ? ` ${label}` : ''}.`); continue; }
        // Approvals inside a swap through the FYNX router or the Universal Router are routine; a spender you do not
        // know is the drainer pattern, worst when unlimited.
        const unlimited = e.amount >= UNLIMITED_FROM;
        const expiry = e.standard === 'permit2' && e.expiration ? ` until ${new Date(e.expiration * 1000).toISOString().slice(0, 10)}` : '';
        if (!sentByYou) {
          // Set by a transaction someone else sent: a permission your wallet signed as a message (permit), or what is
          // left of an earlier permission after it was used.
          const by = 'set by a transaction someone else sent: either a permission you signed as a message, or what is left of an earlier one';
          if (n.isKnown(e.spender)) flag('info', `${n.name(e.spender)} can spend ${allow} from your wallet${label ? ` ${label}` : ''}${expiry} (${by}).`);
          else { flag(unlimited ? 'danger' : 'caution', `${n.name(e.spender)} can spend ${allow} from your wallet${label ? ` ${label}` : ''}${expiry} (${by}). FYNX does not know this address.`); actions.add('permissions'); if (unlimited) actions.add('emergency'); }
        } else if (n.isKnown(e.spender)) flag(unlimited ? 'caution' : 'info', `Your wallet let ${n.name(e.spender)} spend ${allow}${label ? ` ${label}` : ''}${expiry}.${unlimited ? ' An unlimited permission stays until you remove it.' : ''}`);
        else { flag(unlimited ? 'danger' : 'caution', `Your wallet let ${n.name(e.spender)} spend ${allow}${label ? ` ${label}` : ''}${expiry}. FYNX does not know this address.${unlimited ? ' With no limit it can take every one of these tokens at any time, without asking again.' : ''}`); actions.add('permissions'); if (unlimited) actions.add('emergency'); }
        noteToken(e.token);
      } else if (e.kind === 'approval' && e.standard === 'nft') {
        if (own && e.owner === own && e.spender && e.spender !== ZERO) { flag(n.isKnown(e.spender) ? 'info' : 'caution', `Your wallet let ${n.name(e.spender)} move NFT #${shortId(e.tokenId)} of ${shortAddr(e.token)}.`); }
      } else if (e.kind === 'approvalForAll') {
        if (!own || e.owner !== own) { if (events.length <= 12) flag('info', `${n.name(e.owner)} ${e.approved ? 'gave' : 'removed'} ${n.name(e.operator)} control of every item in the collection ${shortAddr(e.token)}.`); continue; }
        if (!e.approved) flag('safe', `Your wallet removed ${n.name(e.operator)}’s control of the collection ${shortAddr(e.token)}.`);
        else { flag(n.isKnown(e.operator) ? 'caution' : 'danger', `Your wallet gave ${n.name(e.operator)} control of EVERY item in the collection ${shortAddr(e.token)} (“approve all”), now and in the future.${n.isKnown(e.operator) ? '' : ' This is the most common NFT drainer request.'}`); actions.add('emergency'); }
      } else if (e.kind === 'wrap' && own && e.owner === own) you.push({ dir: 'in', text: `${amountOf({ ...e, standard: 'erc20' }, tokens, network)} (wrapped from ETH)` });
      else if (e.kind === 'unwrap' && own && e.owner === own) you.push({ dir: 'out', text: `${amountOf({ ...e, standard: 'erc20' }, tokens, network)} (unwrapped to ETH)` });
    }
    if (movedOutByOthers) {
      flag('danger', 'Tokens left your wallet in a transaction someone else sent. That only works with a permission (approval) your wallet gave earlier: if you did not arrange this, a drainer is using it.');
      actions.add('emergency'); actions.add('permissions');
    }
    if (dustFromLookalike) {
      flag('danger', `A tiny or zero “transfer” arrived from an address that looks like ${dustFromLookalike}. This is address poisoning: it puts a look-alike in your history so you copy it next time. Never copy addresses from your history; use your saved wallets.`);
    }
    if (poisoned) {
      flag('danger', `Someone else’s transaction recorded a zero “transfer” from your wallet to ${poisoned}. Nothing left your wallet, but your history now shows that address as if you had sent to it (address poisoning). Never copy addresses from your history; use your saved wallets.`);
    }
    if (unknownIn && !scamIn) flag('caution', `You received ${plural(unknownIn, 'token')} FYNX does not know. Unasked-for tokens are often bait: check ${unknownIn === 1 ? 'it' : 'them'} in Token check before doing anything with ${unknownIn === 1 ? 'it' : 'them'}.`);
    if (facts.logsCut) flag('caution', `This transaction has more than ${MAX_LOGS} events; only the first ${MAX_LOGS} were read. Open it on the block explorer for the rest.`);
  }

  // What you asked for, and whether the receipt shows it happened that way.
  const request = requestOf(facts, network, ctx);
  if (request) {
    request.heading = pending ? 'What it asks for' : failed ? 'What it tried to do' : 'What you asked for';
    request.checks = compareRequest(facts, events, network, { ...ctx, namer: n });
    for (const c of request.checks) {
      if (c.level === 'danger') { danger++; actions.add('emergency'); actions.add('permissions'); }
      else if (c.level === 'caution') caution++;
      if (c.token && !firstUnknownToken && !pinnedToken(c.token, network)) firstUnknownToken = c.token;
    }
    if (request.checks.some(c => c.level === 'danger')) advice.push('What happened is not what you asked for. Treat the contract as hostile: do not use it again, and remove any permission it has in Spending permissions.');
  }
  if (!own) advice.push('Connect your wallet to see what this transaction did to it; without it the check lists what moved between addresses.');
  if (own && !sentByYou && !you.length && !lines.some(l => /your wallet/i.test(l.text))) advice.push('This transaction did not touch your connected wallet. If it was a customer’s, the lines above say what moved between their addresses.');
  if (!failed && !pending) advice.push('ETH that a contract passes on inside a transaction (for example a swap paying out ETH) does not appear in the receipt; the block explorer’s “internal transactions” tab shows it.');
  if (actions.has('emergency')) advice.unshift('Open your emergency plan now: move what is left to a wallet that never signed anything for this site, then remove the permissions (Spending permissions). Never share a recovery phrase with anyone offering to help.');
  else if (actions.has('permissions')) advice.unshift('Open Spending permissions to see what is still allowed and remove anything you do not use.');
  if (firstUnknownToken) actions.add('token');
  if (pending) actions.add('track');

  const level = danger ? 'danger' : failed || caution ? 'caution' : pending ? 'info' : safe || you.length ? 'safe' : 'info';
  const verdict = danger ? `${plural(danger, 'thing')} ${danger === 1 ? 'needs' : 'need'} you now`
    : failed ? 'Failed: only the fee was spent'
      : pending ? 'Waiting: nothing changed yet'
        : caution ? `${plural(caution, 'thing')} worth a look`
          : you.length ? 'Nothing unusual for your wallet' : 'Nothing alarming found';
  const what = summaryLine({ facts, own, sentByYou, you, events, failed, pending, where, n });
  if (facts.to && typeof facts.input === 'string' && facts.input.length >= 10 && !facts.example) actions.add('signcheck');
  return { level, verdict, what, you, events: lines, facts: factsRows, advice, actions: [...actions], token: firstUnknownToken, explorer, call, request };
}

// Signature check's box text for "Read the call in Signature check": the transaction as a JSON request.
export function callRequestText(facts = {}) {
  if (!facts.to || typeof facts.input !== 'string' || facts.input.length < 10) return '';
  return JSON.stringify({ from: facts.from, to: facts.to, data: facts.input, value: `0x${(facts.value ?? 0n).toString(16)}`, chainId: Number(facts.chainId) || undefined }, null, 2);
}

function summaryLine({ facts, own, sentByYou, you, events, failed, pending, where, n }) {
  const outs = you.filter(m => m.dir === 'out').length, ins = you.filter(m => m.dir === 'in').length;
  const who = sentByYou ? 'You sent this transaction' : `${n.name(facts.from)[0].toUpperCase()}${n.name(facts.from).slice(1)} sent this transaction`;
  if (pending) return `${who} on ${where}. It is not confirmed yet.`;
  if (failed) return `${who} on ${where}. It failed, so only the network fee was spent.`;
  if (!own) return `${who} on ${where}. It produced ${plural(events.length, 'readable event')}.`;
  const parts = [];
  if (outs) parts.push(`${plural(outs, 'thing')} left your wallet`);
  if (ins) parts.push(`${plural(ins, 'thing')} arrived`);
  return `${who} on ${where}. ${parts.length ? `${parts.join(' and ')}.` : 'No tokens moved in or out of your wallet.'}`;
}

// Plain text for "Copy result": short addresses and fixed words only.
export function txText(result, facts, network = {}) {
  if (!result || !facts) return '';
  const when = new Date(facts.checkedAt).toISOString().slice(0, 16).replace('T', ' ');
  const mark = { danger: '✗', caution: '!', info: 'i', safe: '✓' };
  const dir = { out: 'Out:', in: 'In:', fee: 'Fee:' };
  return [
    `FYNX transaction check · ${network.name || 'network'} · ${facts.hash.slice(0, 10)}…${facts.hash.slice(-6)} · ${when} UTC`,
    `Result: ${LEVELS[result.level]}. ${result.verdict}.`,
    result.what,
    ...(result.you.length ? ['Your wallet:', ...result.you.map(m => `  ${dir[m.dir]} ${m.text}`)] : []),
    result.call && facts.to ? `Function called: ${result.call.text}` : '',
    ...(result.request ? [`${result.request.heading || 'What you asked for'}: ${result.request.verdict}. ${result.request.what}`] : []),
    ...(result.request?.checks?.length ? ['Did it happen as asked?', ...result.request.checks.map(f => `  ${mark[f.level] || '-'} ${f.text}`)] : []),
    ...result.events.map(f => `${mark[f.level] || '-'} ${f.text}`),
    ...result.advice.map(a => `- ${a}`),
    result.explorer ? `Explorer: ${result.explorer}` : '',
    'Read-only check from the owner workspace. Nothing was signed or sent.',
  ].filter(Boolean).join('\n');
}

// A made-up example of what a drained wallet's transaction looks like (labelled "Example" on the page; never read from
// the network): someone else's transaction takes the owner's USDC with an unlimited approval given earlier.
export function exampleTransaction(network = {}, own = null, now = Date.now()) {
  const me = lower(own) || '0x5a3c0000000000000000000000000000000fb7e9';
  const thief = '0x9e1d00000000000000000000000000000000c0de';
  const usdc = lower(network.usdc) || '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
  const pad = a => `0x${'0'.repeat(24)}${a.slice(2)}`;
  const amount = `0x${(25_000_000n).toString(16).padStart(64, '0')}`;
  const unlimited = `0x${'f'.repeat(64)}`;
  return {
    hash: `0x${'ab'.repeat(32)}`, chainId: Number(network.id) || 84532, checkedAt: now, found: true, example: true,
    from: thief, to: usdc, value: 0n, nonce: 12, type: 2, selector: '0x23b872dd', authorizations: [],
    input: CALLS.encodeFunctionData('transferFrom(address,address,uint256)', [checksum(me), checksum(thief), 25_000_000n]).toLowerCase(),
    status: 'success', block: 1234567, fee: 21000n * 1000000n, logsCut: false,
    logs: [
      { address: usdc, topics: [TOPICS.transfer, pad(me), pad(thief)], data: amount },
      { address: usdc, topics: [TOPICS.approval, pad(me), pad(thief)], data: unlimited },
    ],
    tokens: { [usdc]: { symbol: 'USDC', decimals: 6, official: true } },
  };
}
