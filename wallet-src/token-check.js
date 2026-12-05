// Token check (Crypto tools → "Is this token real?"): read-only facts about any token contract on the network the
// owner's wallet is on, turned into a plain-language verdict for the owner and for pilot support.
//
// Why: scammers "airdrop" free tokens into wallets. Some copy a real name (a token called "USDC" that is not Circle's
// USDC), some carry a website in their name ("Claim at usdc-reward.com"), and some hide look-alike letters (Cyrillic
// "USDС"). Opening that website or approving that token is how wallets get drained. This check reads the token's own
// answers and compares the address with the official contracts FYNX uses (firebase-wallet/functions/networks.js).
//
// Pure helpers: the network is reached only through the `request` function the page passes in (the connected
// wallet's read calls: eth_getCode, eth_call, eth_getStorageAt). Nothing here signs, sends, approves or saves
// anything. A read check cannot prove that a token can be sold ("honeypots" block selling), and the advice says so.
import { getAddress } from 'ethers';
import { looksSecret } from './launch-tracker.js';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const QUANTITY = /^0x[0-9a-fA-F]*$/;
const ZERO_WORD = /^0x0*$/;
// EIP-1967: the storage slot where an upgradeable ("proxy") contract keeps the address of the code it runs.
export const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
export const SELECTORS = Object.freeze({ name: '0x06fdde03', symbol: '0x95d89b41', decimals: '0x313ce567', totalSupply: '0x18160ddd', balanceOf: '0x70a08231' });
export const MAX_TEXT = 120;
export const MAX_DECIMALS = 36;
export const LEVELS = Object.freeze({ danger: 'Do not trust this token', caution: 'Check carefully', safe: 'Looks as expected', info: 'No warning signs found' });

// Names big enough that scammers copy them. Only USDC and WETH have an official address FYNX can compare with (the
// pinned contracts); for the others the result says to compare with the issuer's own website.
const FAMOUS = ['USDC', 'USDT', 'DAI', 'WBTC', 'CBBTC', 'CBETH', 'EURC', 'PYUSD', 'USDS', 'USDE', 'STETH', 'WSTETH', 'UNI', 'LINK', 'AAVE', 'ARB', 'OP', 'SHIB', 'PEPE', 'BTC'];
const FAMOUS_NAMES = { USDCOIN: 'USDC', TETHER: 'USDT', TETHERUSD: 'USDT', WRAPPEDETHER: 'WETH', WRAPPEDBITCOIN: 'WBTC', BITCOIN: 'BTC', ETHEREUM: 'ETH', ETHER: 'ETH' };
// Letters from other alphabets that look like Latin ones, as scam tokens use them ("USDС" with a Cyrillic С).
const CONFUSABLE = {
  'а': 'a', 'в': 'b', 'е': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'ѕ': 's', 'і': 'i', 'ј': 'j', 'ԁ': 'd', 'ԛ': 'q', 'ԝ': 'w',
  'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'У': 'Y', 'Х': 'X', 'Ѕ': 'S', 'І': 'I', 'Ј': 'J', 'Ԁ': 'D', 'Ԛ': 'Q', 'Ԝ': 'W',
  'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X', 'ο': 'o', 'ν': 'v', 'ι': 'i', 'α': 'a',
  'Ꮪ': 'S', 'Ꭰ': 'D', 'Ꮯ': 'C', 'Ꭼ': 'E', 'Ꭲ': 'T', 'Ꮃ': 'W', 'ⅰ': 'i', 'Ⅰ': 'I', 'Ⅴ': 'V', 'Ⅹ': 'X', 'Ⅽ': 'C', 'Ⅾ': 'D', 'Ⅿ': 'M', '０': '0', '₮': 'T', 'Ð': 'D', 'Ŝ': 'S', 'Ǔ': 'U', 'Ü': 'U', 'Ú': 'U', 'Û': 'U', 'Ù': 'U',
};
// A website, a messaging handle or a "claim your reward" call to action in a token's name: the airdrop-scam pattern.
const WEB = /(https?:\/\/|www\.|t\.me\/|\b[a-z0-9-]{2,}\s*(?:\.|\[\.\]|\(\.\)|\s+dot\s+)\s*(?:com|io|org|net|xyz|app|finance|site|top|vip|live|claims?|gift|fun|pro|cc|me|co|link|click|online|network|exchange|info|biz|world|website|space|cash|money|pw|ws|tk|ml|ga|gq|cf|in|us|so|to|ai|gg|lol|fi)\b)/i;
const CALL = /\b(claim|claims|reward|rewards|visit|airdrop|bonus|voucher|gift|redeem|giveaway|eligible|activate|swap\s+at|free)\b/i;

const lower = a => (typeof a === 'string' && ADDRESS.test(a) ? a.toLowerCase() : null);
const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
const checksum = a => { try { return getAddress(String(a).toLowerCase()); } catch { return String(a || ''); } };
export const shortAddr = a => { const c = lower(a) ? checksum(a) : ''; return c ? `${c.slice(0, 6)}…${c.slice(-4)}` : ''; };

// What the owner pasted: an address, or a block-explorer link (…/token/0x…, …/address/0x…, …?a=0x…).
// Returns { address } | { error } | { secret: true } | { empty: true }.
export function parseTokenInput(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { empty: true };
  if (looksSecret(text)) return { secret: true };
  if (text.length > 400) return { error: 'That is too long for a token address. Paste just the address (0x…) or the token’s explorer link.' };
  const found = text.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) || [];
  const unique = [...new Set(found.map(a => a.toLowerCase()))];
  if (!unique.length) return { error: /0x[0-9a-fA-F]{60,}/.test(text) ? 'That looks like a transaction ID (66 characters). Paste the token’s contract address (0x and 40 characters) instead; Track explains transactions.' : 'Paste a token contract address: 0x followed by 40 letters and numbers, or the token’s page link from the block explorer.' };
  if (unique.length > 1) return { error: 'That has more than one address in it. Paste only the token’s contract address.' };
  const address = found.find(a => a.toLowerCase() === unique[0]);
  // Mixed case carries a checksum (EIP-55): a wrong one usually means a mistyped character.
  const mixed = /[a-f]/.test(address.slice(2)) && /[A-F]/.test(address.slice(2));
  let checksumOk = true;
  if (mixed) { try { checksumOk = getAddress(address) === address; } catch { checksumOk = false; } }
  return { address: unique[0], checksumOk };
}

// ---- Decoding the token's answers ----
// A string answer is normally ABI-encoded (offset, length, bytes). Some old tokens answer a fixed 32-byte value with
// trailing zeros instead. Anything unreadable gives null; control characters are kept visible as "�" so hidden
// tricks are not silently dropped.
export function decodeText(hex) {
  if (typeof hex !== 'string' || !QUANTITY.test(hex) || hex.length < 66 || hex.length % 2) return null;
  const body = hex.slice(2);
  const bytesFrom = h => { const out = new Uint8Array(h.length / 2); for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16); return out; };
  let bytes = null;
  if (body.length >= 128) {
    const offset = Number.parseInt(body.slice(0, 64), 16);
    if (offset === 32 && body.length >= 128) {
      const len = Number.parseInt(body.slice(64, 128), 16);
      if (Number.isSafeInteger(len) && len <= 1024 && body.length >= 128 + len * 2) bytes = bytesFrom(body.slice(128, 128 + len * 2));
    }
  }
  if (!bytes && body.length === 64) { let h = body; while (h.endsWith('00')) h = h.slice(0, -2); bytes = bytesFrom(h); }
  if (!bytes) return null;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  text = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '�').replace(/\s+/g, ' ').trim();
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}
export function decodeUint(hex, max = 2n ** 256n - 1n) {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(hex)) return null;
  const v = BigInt(hex);
  return v > max ? null : v;
}
// Exact token amount without rounding: 1500000n with 6 decimals → "1.5". Very long numbers are shortened.
export function unitsText(units, decimals) {
  if (typeof units !== 'bigint' || units < 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) return '';
  const base = 10n ** BigInt(decimals), whole = units / base;
  let frac = decimals ? (units % base).toString().padStart(decimals, '0').replace(/0+$/, '') : '';
  if (whole > 0n && frac.length > 6) frac = frac.slice(0, 6);
  const w = whole.toString();
  const wholeText = w.length > 21 ? `${w.slice(0, 3)}… (${w.length} digits)` : whole.toLocaleString('en-US');
  return `${wholeText}${frac && w.length <= 21 ? `.${frac}` : ''}`;
}

// Reads everything once through the connected wallet. Only the contract code is required; every other answer is
// optional and a failure leaves it as null ("did not answer").
export async function readToken(request, address, network = {}, { owner = null, now = Date.now() } = {}) {
  const a = lower(address);
  if (!a) throw new Error('Paste a token contract address first.');
  if (!Number.isSafeInteger(Number(network.id)) || !network.name) throw new Error('Connect your wallet on a supported network first.');
  const me = lower(owner);
  const call = data => request({ method: 'eth_call', params: [{ to: a, data }, 'latest'] }).catch(() => null);
  const [code, name, symbol, decimals, supply, balance, slot] = await Promise.all([
    request({ method: 'eth_getCode', params: [a, 'latest'] }),
    call(SELECTORS.name), call(SELECTORS.symbol), call(SELECTORS.decimals), call(SELECTORS.totalSupply),
    me ? call(`${SELECTORS.balanceOf}${me.slice(2).padStart(64, '0')}`) : Promise.resolve(null),
    request({ method: 'eth_getStorageAt', params: [a, IMPLEMENTATION_SLOT, 'latest'] }).catch(() => null),
  ]);
  if (typeof code !== 'string' || !QUANTITY.test(code)) throw new Error('The network gave an unreadable answer. Try again in a moment.');
  const hasCode = !ZERO_WORD.test(code);
  const dec = decodeUint(decimals, 255n);
  const impl = typeof slot === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(slot) && !ZERO_WORD.test(slot) ? `0x${slot.slice(2).padStart(64, '0').slice(24)}` : null;
  return {
    address: a, chainId: Number(network.id), checkedAt: now, owner: me,
    hasCode, delegated: /^0xef0100[0-9a-fA-F]{40}$/.test(code),
    name: hasCode ? decodeText(name) : null, symbol: hasCode ? decodeText(symbol) : null,
    decimals: hasCode && dec !== null ? Number(dec) : null,
    supply: hasCode ? decodeUint(supply) : null,
    balance: hasCode && me ? decodeUint(balance) : null,
    implementation: hasCode && impl && !/^0x0{40}$/.test(impl) ? impl : null,
  };
}

// ---- Looking at the name ----
// Plain comparable form: compatibility forms folded (fullwidth "ＵＳＤＣ" → "USDC"), invisible characters removed,
// look-alike letters mapped to Latin, then only A–Z and 0–9 kept, upper case.
export function plainName(text) {
  const s = String(text ?? '').normalize('NFKC').replace(/[\p{Cf}\p{Mn}]/gu, '');
  return [...s].map(ch => CONFUSABLE[ch] ?? ch).join('').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
// Characters that are not plain ASCII letters, digits, spaces or common punctuation: other alphabets, invisible
// characters, symbols. Normal for some honest tokens (emoji, other languages), but also how copies hide.
export function oddCharacters(text) {
  const s = String(text ?? '');
  const odd = [...s].filter(ch => !/[\x20-\x7e]/.test(ch));
  const invisible = [...s].filter(ch => /[\p{Cf}​-‏⁠-⁤﻿­]/u.test(ch) || ch === '�');
  const lookalike = odd.filter(ch => CONFUSABLE[ch] || CONFUSABLE[ch.normalize('NFKC')] || /[！-～]/.test(ch));
  return { odd: odd.length, invisible: invisible.length, lookalike: lookalike.length };
}
// Which famous token a name or symbol claims to be, if any: "USDC", "USDT", … or null.
export function claimedTicker(symbol, name) {
  const sym = plainName(symbol), nam = plainName(name);
  for (const t of ['WETH', 'ETH', ...FAMOUS]) if (sym === t) return t;
  if (FAMOUS_NAMES[nam]) return FAMOUS_NAMES[nam];
  return null;
}
// A ticker hidden inside a longer symbol ("USDC.e", "aUSDC", "USDCx", "WETH2"): named like it, but a different token.
function nearTicker(symbol, name) {
  const sym = plainName(symbol), nam = plainName(name);
  for (const t of ['USDC', 'USDT', 'WETH', 'WBTC', 'EURC', 'PYUSD', 'DAI']) if ((sym.includes(t) && sym !== t) || (t.length >= 4 && nam.includes(t) && sym !== t)) return t;
  return null;
}
export function advertises(text) {
  const s = String(text ?? '').normalize('NFKC');
  return WEB.test(s) || CALL.test(s);
}

// ---- The verdict ----
// facts from readToken; network from networks.js; known: [{ address, label }] (connected wallet, saved wallets).
// Returns { level, verdict, what, facts: [[label, value]], flags: [{ level, text }], advice: [text], official }.
export function tokenVerdict(facts, network = {}, { known = [] } = {}) {
  if (!facts) return null;
  const where = network.name || 'this network';
  const usdc = lower(network.usdc), weth = lower(network.weth);
  const explorer = network.explorer ? `${network.explorer}/token/${checksum(facts.address)}` : '';
  const flags = [], advice = [];
  const flag = (level, text) => flags.push({ level, text });
  const display = [facts.name, facts.symbol ? `(${facts.symbol})` : ''].filter(Boolean).join(' ');
  const out = (level, verdict, what, extra = {}) => ({ level, verdict, what, flags, advice, facts: factRows(facts, network), explorer, official: null, ...extra });

  const mine = (known || []).find(k => lower(k?.address) === facts.address);
  if (!facts.hasCode) {
    advice.push('Check that your wallet is on the network where you saw the token. The same address can be a token on one network and empty on another.');
    advice.push('If someone sent you this address as “the token to add”, do not add it.');
    return out('caution', `No token at this address on ${where}`, mine
      ? `${shortAddr(facts.address)} is ${mine.label || 'a wallet you know'}: a wallet, not a token contract.`
      : `${shortAddr(facts.address)} has no contract code on ${where}${facts.delegated ? '' : ', so it is a plain wallet address or nothing at all'}. A token is always a contract.`);
  }

  // Official contracts FYNX uses on this network.
  if (usdc && facts.address === usdc) {
    advice.push('This is the USDC FYNX shows in Balances and uses for transfers.');
    if (facts.implementation) flag('info', 'Circle can upgrade this contract (it is an upgradeable proxy) and can block wallets. That is how official USDC works.');
    return out('safe', `The real USDC on ${where}`, `This address is Circle’s official USDC on ${where}, the same contract FYNX pins for balances and transfers.`, { official: 'USDC' });
  }
  if (weth && facts.address === weth) {
    advice.push('Wrapped ETH is ETH in token form, used by swaps. FYNX’s swap uses this contract.');
    return out('safe', `The real Wrapped ETH (WETH) on ${where}`, `This address is the official WETH contract on ${where}, the one FYNX’s swap uses.`, { official: 'WETH' });
  }

  let danger = false, caution = false;
  const both = `${facts.name || ''} ${facts.symbol || ''}`;
  const claim = claimedTicker(facts.symbol, facts.name);
  const odd = oddCharacters(both);

  if (claim === 'ETH') {
    danger = true;
    flag('danger', `It calls itself ${facts.symbol || facts.name}, but ETH is not a token: it is the network’s own coin, held directly in your wallet. A token named ETH is always a copy.`);
  } else if (claim === 'USDC') {
    danger = true;
    flag('danger', usdc
      ? `It calls itself USDC, but it is not the real USDC on ${where}. Circle’s USDC here is ${checksum(usdc)}.`
      : `It calls itself USDC, but FYNX does not use USDC on ${where}; compare the address with circle.com before trusting it.`);
  } else if (claim === 'WETH') {
    if (weth) { danger = true; flag('danger', `It calls itself WETH, but it is not the official Wrapped ETH on ${where} (${checksum(weth)}).`); }
    else { caution = true; flag('caution', `It calls itself WETH. FYNX has no official WETH address for ${where} to compare with; check the address on the block explorer’s verified token list.`); }
  } else if (claim) {
    caution = true;
    flag('caution', `It calls itself ${claim}. FYNX does not hold the official ${claim} address for ${where}, so compare this address with the one on the issuer’s own website before trusting it. Copies of famous tokens are common.`);
  } else {
    const near = nearTicker(facts.symbol, facts.name);
    if (near) {
      caution = true;
      flag('caution', `Its name looks like ${near} but it is a different token${near === 'USDC' && usdc ? ` (the real USDC on ${where} is ${shortAddr(usdc)})` : ''}. It may be a bridged or wrapped version, or a copy made to confuse you.`);
    }
  }
  if (odd.lookalike || odd.invisible) {
    if (claim || nearTicker(facts.symbol, facts.name)) danger = true; else caution = true;
    flag(claim ? 'danger' : 'caution', `Its name uses ${odd.lookalike ? `${plural(odd.lookalike, 'look-alike letter')} from another alphabet` : ''}${odd.lookalike && odd.invisible ? ' and ' : ''}${odd.invisible ? `${plural(odd.invisible, 'invisible character')}` : ''}. Honest tokens rarely do this; copies do it so the name looks right.`);
  }
  if (advertises(both)) {
    danger = true;
    flag('danger', 'Its name advertises a website or a reward to claim. This is the classic airdrop scam: the website asks you to connect your wallet and sign, and that empties it. Do not visit it.');
  }
  if (!facts.symbol && !facts.name) { caution = true; flag('caution', 'It does not answer with a name or symbol, so it is not a normal token (or not a token at all).'); }
  if (facts.decimals === null) { caution = true; flag('caution', 'It does not say how many decimals it uses, so amounts cannot be shown reliably.'); }
  else if (facts.decimals > MAX_DECIMALS) { caution = true; flag('caution', `It says it uses ${facts.decimals} decimals, which no normal token does.`); }
  if (facts.supply === null) { caution = true; flag('caution', 'It did not report its total supply. This check is incomplete.'); }
  else if (facts.supply === 0n) { caution = true; flag('caution', 'Its total supply is zero.'); }
  if (facts.implementation) flag('info', `It is upgradeable: whoever controls it can change how it works at any time (current code ${shortAddr(facts.implementation)}). Many real tokens do this too, but it means trust in the issuer.`);
  if (typeof facts.balance === 'bigint' && facts.balance > 0n) flag('info', `Your wallet holds ${unitsText(facts.balance, facts.decimals ?? 0) || facts.balance.toString()} of it${facts.decimals === null ? ' (raw units)' : ''}. Tokens can be sent to anyone without asking, so holding it says nothing about whether it is real.`);

  if (danger) {
    advice.push('Do not visit any website in its name, and do not try to sell, swap or “claim” it: that is where the wallet-draining request comes from.');
    advice.push('Do not approve it or sign anything for it. If you already did, paste the request into Signature check and remove the permission in Spending permissions.');
    advice.push('Leave it in the wallet and hide it in your wallet app. It cannot take anything by itself sitting there.');
    return out('danger', 'This looks like a fake or scam token', `${display || shortAddr(facts.address)} at ${shortAddr(facts.address)} on ${where} shows the signs of a copied or scam token.`);
  }
  advice.push('Holding a token you did not ask for is harmless. The risk starts when you visit its website, approve it or try to sell it.');
  advice.push('A read-only check cannot prove a token can be sold: some tokens let you buy but block selling. Only trade tokens you came to on purpose, from the issuer’s own website.');
  if (caution) return out('caution', 'Some things need checking', `${display || 'This token'} at ${shortAddr(facts.address)} on ${where} is not a token FYNX knows, and some answers are unusual.`);
  return out('info', 'No warning signs found', `${display || 'This token'} at ${shortAddr(facts.address)} on ${where} answers like a normal token. FYNX does not know it, so this is not a sign that it is valuable or safe to trade.`);
}

function factRows(facts, network) {
  const rows = [['Network', network.name || String(facts.chainId)], ['Contract', checksum(facts.address)]];
  if (!facts.hasCode) return rows;
  rows.push(['Name', facts.name ?? 'did not answer'], ['Symbol', facts.symbol ?? 'did not answer'], ['Decimals', facts.decimals === null ? 'did not answer' : String(facts.decimals)]);
  rows.push(['Total supply', facts.supply === null ? 'did not answer' : unitsText(facts.supply, facts.decimals ?? 0) || facts.supply.toString()]);
  if (facts.owner) rows.push(['Your wallet holds', facts.balance === null ? 'did not answer' : unitsText(facts.balance, facts.decimals ?? 0) || facts.balance.toString()]);
  rows.push(['Upgradeable', facts.implementation ? `Yes (code at ${shortAddr(facts.implementation)})` : 'No sign of it']);
  return rows;
}

// Plain text for "Copy result": the short addresses and fixed words only.
export function tokenText(result, facts, network = {}) {
  if (!result || !facts) return '';
  const when = new Date(facts.checkedAt).toISOString().slice(0, 16).replace('T', ' ');
  const mark = { danger: '✗', caution: '!', info: 'i', safe: '✓' };
  return [
    `FYNX token check · ${network.name || 'network'} · ${shortAddr(facts.address)} · ${when} UTC`,
    `Result: ${LEVELS[result.level]}. ${result.verdict}.`,
    result.what,
    ...result.flags.map(f => `${mark[f.level] || '-'} ${f.text}`),
    ...result.advice.map(a => `- ${a}`),
    result.explorer ? `Explorer: ${result.explorer}` : '',
    'Read-only check from the owner workspace. Nothing was signed or sent.',
  ].filter(Boolean).join('\n');
}

// A made-up scam token for "See an example" (no network read; the page labels it as an example).
export function exampleFacts(network = {}, now = Date.now()) {
  return {
    address: '0x5ca1ab1e0000000000000000000000000000dead', chainId: Number(network.id) || 84532, checkedAt: now, owner: null,
    hasCode: true, delegated: false, name: 'USDС Reward - claim at usdc-bonus.xyz', symbol: 'USDС',
    decimals: 6, supply: 1_000_000_000_000_000n, balance: null, implementation: null,
  };
}
