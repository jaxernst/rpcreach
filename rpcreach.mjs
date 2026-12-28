#!/usr/bin/env node
// rpcreach: what an EVM JSON-RPC endpoint really serves.
//
//   node rpcreach.mjs <endpoint-url> [--chain <id>] [--json] [--compare <second-url>]
//                     [--repeat 1-3] [--address <erc20>] [--gap <ms>] [--timeout <s>]
//
// It asks how far back the endpoint serves logs and state, and how wide an
// eth_getLogs range it accepts near the tip, then prints what came back.
// Requests go one at a time, only to the URLs you give, and stop at a fixed
// maximum. Only the host of a URL is ever printed. Nothing is written to disk.
// METHOD.md says exactly what is asked and what the answers don't prove.

import { pathToFileURL } from 'node:url';

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TOTAL_SUPPLY = '0x18160ddd';
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const BLOCK_TIME_CALL = '0x0f28c97d'; // getCurrentBlockTimestamp()
// A busy token on six chains. Any other chain works with --address, or without it for state only.
const TOKENS = {
  1: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  10: '0x4200000000000000000000000000000000000006',
  56: '0x55d398326f99059fF775485246999027B3197955',
  137: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
  8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  42161: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
};
const NEAR = [32, 64, 100, 128, 256]; // counted from a fresh tip; logs only at 100
const DEEP = [1000, 10000, 100000, 2000000]; // counted from head
const WIDTHS = [10, 100, 1000, 5000, 10000];
const BETWEEN = [20, 50, 200, 500, 1024, 2000, 3000, 8000];
const NARROW_READS = 2;
const HEAD_MARGIN = 20;
const HEADER_TRIES = 2;
const YEAR = 365 * 86400;
const YEAR_CLOSE = 3 * 86400;
const YEAR_READS = 8;
const MAX_REQUESTS = 90;
const MAX_BYTES = 5_000_000;
const MAX_WAIT_S = 60;
const THROTTLE_STOP = 3;

// Wording that means throttled, and wording that means refused. Anything else is
// unknown. "Unavailable" alone is not a refusal: an endpoint that is down says it too.
// A block past the endpoint's own tip may simply not exist there yet, so that is unknown.
const BEYOND = /beyond (?:the )?(?:current )?(?:head|latest|tip)|invalid block range params|future block/i;
const RATE = /\b429\b|too many|\brate|usage limit|request limit|\b1015\b|quota|capacity/i;
const HISTORY = new RegExp([
  'archive|missing trie|recent|prune|unknown state|histor|older|(?:header|block) not found',
  '(?:state|block|header|data|logs) (?:[^.]{0,40} )?(?:not available|unavailable)',
].join('|'), 'i');
const REFUSAL = new RegExp([
  HISTORY.source,
  'not supported|unsupported|not whitelisted|does not exist|method not found|method (?:[^.]{0,40} )?(?:not available|unavailable)',
  'method\\b[^.]{0,60}\\bnot allowed',
  'not (?:available|included|enabled|offered) (?:on|in|with|under) (?:your|this|the|our) (?:[^.]{0,20} )?(?:plan|tier|subscription)',
  'block range|range (?:is )?too|range limit|too many blocks|max(?:imum)? (?:block )?range',
  'exceed(?:s|ed)? (?:the )?(?:max|maximum|allowed|block)|(?:at most|up to|more than|over|limited to)(?: a)? [\\d,]+ blocks',
  'returned more than|too large|too wide|limited to [^.]{0,30}blocks?|max(?:imum)? [^.]{0,40}blocks',
].join('|'), 'i');

// ---------- keccak-256 and log blooms ----------

const M64 = (1n << 64n) - 1n;
const rol = (v, n) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & M64);

function keccakF(s) {
  let r = 1;
  for (let round = 0; round < 24; round++) {
    const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rol(c[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) s[x + y] ^= d;
    }
    let x = 1, y = 0, cur = s[1];
    for (let t = 0; t < 24; t++) {
      [x, y] = [y, (2 * x + 3 * y) % 5];
      const next = s[x + 5 * y];
      s[x + 5 * y] = rol(cur, ((t + 1) * (t + 2) / 2) % 64);
      cur = next;
    }
    for (let y = 0; y < 25; y += 5) {
      const row = s.slice(y, y + 5);
      for (let x = 0; x < 5; x++) s[x + y] = row[x] ^ (~row[(x + 1) % 5] & M64 & row[(x + 2) % 5]);
    }
    for (let j = 0; j < 7; j++) {
      r = ((r << 1) ^ ((r >> 7) * 0x71)) % 256;
      if (r & 2) s[0] ^= 1n << BigInt((1 << j) - 1);
    }
  }
}

export function keccak256(bytes) {
  const rate = 136, s = Array(25).fill(0n);
  const p = new Uint8Array((Math.floor(bytes.length / rate) + 1) * rate);
  p.set(bytes);
  p[bytes.length] ^= 0x01;
  p[p.length - 1] ^= 0x80;
  for (let off = 0; off < p.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let v = 0n;
      for (let b = 7; b >= 0; b--) v = (v << 8n) | BigInt(p[off + i * 8 + b]);
      s[i] ^= v;
    }
    keccakF(s);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) out[i * 8 + b] = Number((s[i] >> BigInt(8 * b)) & 0xffn);
  return out;
}

const hexBytes = (h) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));

export function bloomHas(bloomHex, itemHex) {
  if (!/^0x[0-9a-f]{512}$/i.test(bloomHex || '')) return null;
  const bloom = hexBytes(bloomHex), h = keccak256(hexBytes(itemHex));
  return [0, 2, 4].every((i) => {
    const bit = ((h[i] << 8) | h[i + 1]) & 2047;
    return (bloom[255 - (bit >> 3)] & (1 << (bit & 7))) !== 0;
  });
}

// The chance that a bloom with this many bits set falsely matches both the
// token address and the Transfer topic: each item sets 3 bits.
export function bloomFalseMatch(bloomHex) {
  if (!/^0x[0-9a-f]{512}$/i.test(bloomHex || '')) return null;
  let bits = 0;
  for (const b of hexBytes(bloomHex)) for (let v = b; v; v &= v - 1) bits++;
  return { bits, chance: (bits / 2048) ** 6 };
}
const UNSURE_CHANCE = 0.01;

// ---------- keeping URLs out of output ----------

const secrets = [];
const endpointHosts = new Set();

function guard(u) {
  endpointHosts.add(u.host.toLowerCase());
  // Some providers put the key in the hostname.
  for (const label of u.hostname.split('.')) if (label.length >= 16 && /\d/.test(label)) secrets.push(label.toLowerCase());
  let raw = u.username + ' ' + u.password + ' ' + u.pathname + ' ' + u.search + ' ' + u.hash;
  try { raw += ' ' + decodeURIComponent(raw); } catch {}
  for (const piece of raw.match(/[A-Za-z0-9_-]{6,}/g) || []) {
    if (piece.length >= 12 || (piece.length >= 8 && /\d/.test(piece))) secrets.push(piece.toLowerCase());
  }
}

export function redact(text) {
  return String(text)
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>\\]+/gi, (m) => {
      try {
        const u = new URL(m);
        if (endpointHosts.has(u.host.toLowerCase())) return u.host + (m.length > u.origin.length + 1 ? '/[hidden]' : '');
      } catch {}
      return m;
    })
    .replace(/[A-Za-z0-9_-]{6,}/g, (run) => {
      const r = run.toLowerCase();
      return secrets.some((s) => s.includes(r) || r.includes(s)) ? '[hidden]' : run;
    });
}

const print = (s) => process.stdout.write(redact(s) + '\n');
const fail = (s, code) => { process.stderr.write(redact(s) + '\n'); process.exit(code); };

// ---------- one request at a time ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function endpoint(url, max, opts) {
  let u;
  try { u = new URL(url); } catch { fail('Not a URL. Pass the endpoint as https://…', 2); }
  if (!/^https?:$/.test(u.protocol)) fail('Only http and https endpoints.', 2);
  guard(u);
  return { url: u.href, host: u.host, max, sent: 0, throttledInRow: 0, stopped: null, waitUntil: 0, ...opts };
}

async function readCapped(res) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > MAX_BYTES) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function retryAfterSeconds(h) {
  if (!h) return null;
  if (/^\d+(\.\d+)?$/.test(h.trim())) return Number(h);
  const t = Date.parse(h);
  return Number.isNaN(t) ? null : Math.max(0, (t - Date.now()) / 1000);
}

export function classifyError(err, http) {
  const code = typeof err?.code === 'number' || typeof err?.code === 'string' ? err.code : null;
  const message = typeof err?.message === 'string' ? err.message : JSON.stringify(err);
  const data = err?.data === undefined ? '' : ' ' + (typeof err.data === 'string' ? err.data : JSON.stringify(err.data));
  const words = message + data;
  // Range or history wording wins over HTTP 429; rate wording or a bare 429 is throttled.
  const status = BEYOND.test(words) ? 'failed'
    : REFUSAL.test(words) ? 'refused'
    : RATE.test(`${code} ${words}`) || http === 429 ? 'throttled'
    : 'failed';
  const out = { status, http, code, message: words.slice(0, 400) };
  if (BEYOND.test(words)) out.hint = 'the endpoint may not have this block yet';
  return out;
}

async function rpc(ep, method, params) {
  if (ep.stopped) return { status: 'not read', message: ep.stopped };
  if (ep.sent >= ep.max) return { status: 'not read', message: `request limit of ${ep.max} reached` };
  const wait = Math.max(ep.sent ? ep.gap : 0, ep.waitUntil - Date.now());
  if (wait > 0) await sleep(wait);
  ep.sent++;
  let res, body;
  try {
    res = await fetch(ep.url, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ep.sent, method, params }),
      signal: AbortSignal.timeout(ep.timeout * 1000),
    });
    body = await readCapped(res);
  } catch (e) {
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    return { status: 'failed', message: timedOut ? `no answer within ${ep.timeout} s` : `network: ${e?.cause?.code || e?.cause?.errors?.[0]?.code || e?.cause?.message || e?.message}` };
  }
  const ra = retryAfterSeconds(res.headers.get('retry-after'));
  if (ra !== null) {
    if (ra > MAX_WAIT_S) ep.stopped = `asked to wait ${Math.round(ra)} s; stopped`;
    else ep.waitUntil = Date.now() + ra * 1000;
  }
  let out;
  if (body === null) out = { status: 'failed', http: res.status, message: `answer over ${MAX_BYTES / 1e6} MB, not read` };
  else if (res.status >= 300 && res.status < 400) out = { status: 'failed', http: res.status, message: `redirect (HTTP ${res.status}), not followed` };
  else {
    let json;
    try { json = JSON.parse(body); } catch {}
    const obj = json && typeof json === 'object' && !Array.isArray(json) ? json : null;
    if (obj && obj.error != null) out = classifyError(obj.error, res.status);
    else if (obj && 'result' in obj && res.status < 300) out = { status: 'ok', result: obj.result };
    else {
      // Not JSON-RPC: read whatever message the body carries, whatever the status.
      const quoted = body.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      const text = typeof obj?.message === 'string' ? obj.message
        : quoted ? quoted[1] : body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      out = classifyError({ code: obj?.code ?? null, message: text }, res.status);
      if (out.status === 'failed' && !out.hint) out.message = `HTTP ${res.status}, not a JSON-RPC answer: ${text}`;
    }
  }
  ep.throttledInRow = out.status === 'throttled' ? ep.throttledInRow + 1 : 0;
  if (ep.throttledInRow >= THROTTLE_STOP) ep.stopped = `stopped after ${THROTTLE_STOP} throttled answers in a row`;
  return out;
}

// ---------- reads ----------

const hex = (n) => '0x' + n.toString(16);
const isQty = (v) => typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v);
const logKey = (l) => `${l.blockHash}:${l.logIndex}`;
const ZERO = '0x' + '0'.repeat(40);

// Every timestamp the endpoint gives is kept, to place other blocks in time.
async function readHeader(ctx, ep, block) {
  const r = await rpc(ep, 'eth_getBlockByNumber', [block === 'latest' ? block : hex(block), false]);
  if (r.status !== 'ok') return r;
  const b = r.result;
  if (!b || typeof b !== 'object' || !isQty(b.number) || (block !== 'latest' && Number(b.number) !== block) || typeof b.hash !== 'string')
    return { status: 'failed', message: 'block header of the wrong shape' };
  const h = { status: 'ok', number: Number(b.number), hash: b.hash, bloom: b.logsBloom, miner: typeof b.miner === 'string' ? b.miner : ZERO, ts: isQty(b.timestamp) ? Number(b.timestamp) : null };
  if (ep === ctx.ep && h.ts != null) ctx.times.set(h.number, h.ts);
  return h;
}

async function readTip(ctx) {
  const t = await readHeader(ctx, ctx.ep, 'latest');
  if (t.status === 'ok') ctx.tip = t;
  return t;
}

// A timestamp for any block between two the endpoint has given; null outside them.
function timeAt(ctx, block) {
  if (ctx.times.has(block)) return { ts: ctx.times.get(block), exact: true };
  let lo = null, hi = null;
  for (const [b, ts] of ctx.times) {
    if (b < block && (!lo || b > lo.b)) lo = { b, ts };
    if (b > block && (!hi || b < hi.b)) hi = { b, ts };
  }
  if (!lo || !hi) return null;
  return { ts: lo.ts + ((block - lo.b) * (hi.ts - lo.ts)) / (hi.b - lo.b), exact: false };
}

function place(ctx, row, tip) {
  row.distance = tip.number - row.block;
  const t = timeAt(ctx, row.block);
  if (t && tip.ts != null) { row.seconds = Math.round(tip.ts - t.ts); if (!t.exact) row.estimated = true; }
}

function checkLogs(r, filter, from, to, blockHash) {
  if (r.status !== 'ok') return r;
  if (!Array.isArray(r.result)) return { status: 'failed', message: `logs answer is not a list: ${JSON.stringify(r.result).slice(0, 60)}` };
  const addr = filter.address.toLowerCase();
  const ok = r.result.every((l) => l && typeof l === 'object'
    && String(l.address).toLowerCase() === addr && isQty(l.blockNumber) && isQty(l.logIndex)
    && Number(l.blockNumber) >= from && Number(l.blockNumber) <= to
    && Array.isArray(l.topics) && (filter.topics || []).every((t, i) => t == null || String(l.topics[i]).toLowerCase() === t.toLowerCase())
    && (!blockHash || l.blockHash === blockHash));
  if (!ok) return { status: 'failed', message: 'logs answer does not match the request' };
  return { status: r.result.length ? 'served' : 'empty', logs: r.result, count: r.result.length };
}

// With a token, its totalSupply(); without one, the balance of the latest block's fee recipient.
const stateCall = (ctx, block) => (ctx.token
  ? ['eth_call', [{ to: ctx.token, data: TOTAL_SUPPLY }, hex(block)]]
  : ['eth_getBalance', [ctx.who, hex(block)]]);

function checkState(r, ctx) {
  if (r.status !== 'ok') return r;
  const ok = typeof r.result === 'string' && (ctx.token ? /^0x[0-9a-f]{64}$/i : /^0x[0-9a-f]+$/i).test(r.result);
  if (!ok) return { status: 'failed', message: `state answer of the wrong shape: ${JSON.stringify(r.result).slice(0, 80)}` };
  return { status: 'served', value: r.result.toLowerCase() };
}

// Near the tip, "header not found" may only mean that machine is behind.
const nearTip = (r) => (r.status === 'refused' && /header not found/i.test(r.message)
  ? { ...r, status: 'failed', hint: 'near the tip this may only mean the machine is behind' } : r);

function emptyMeaning(expect, header) {
  const f = bloomFalseMatch(header.bloom);
  if (!f) return { status: 'unclear', message: "can't tell whether logs exist here: the block header has no usable bloom" };
  if (!expect) return { status: 'unclear', message: "no logs to test with: the block's header bloom says it has none of this token's Transfer logs" };
  if (f.chance > UNSURE_CHANCE) return { status: 'unclear', message: `can't tell whether logs exist here: the header bloom has ${f.bits} of 2048 bits set, so it matches by chance ${(f.chance * 100).toFixed(1)}% of the time` };
  return { status: 'empty', message: "the block's header bloom says it has this token's Transfer logs" };
}

// Logs for one block, stepping to an older block when the bloom shows no Transfer of the token.
async function readBlockLogs(ctx, row, tries, first) {
  const { ep, token } = ctx;
  let block = row.block, header = first ?? null, expect = null;
  for (let k = 0; k < HEADER_TRIES && row.block - k > 0; k++) {
    block = row.block - k;
    if (!(k === 0 && header)) header = await readHeader(ctx, ep, block);
    if (header.status !== 'ok') break;
    expect = bloomHas(header.bloom, token) && bloomHas(header.bloom, TRANSFER);
    if (expect) break;
  }
  const hash = header.status === 'ok' ? header.hash : null;
  row.header = hash ? 'served' : header.status;
  if (block !== row.block) row.logsBlock = block;
  const filter = { fromBlock: hex(block), toBlock: hex(block), address: token };
  for (let i = 0; i < tries; i++) {
    const l = checkLogs(await rpc(ep, 'eth_getLogs', [filter]), filter, block, block, hash);
    row.logs.push(l.status === 'empty' ? (hash ? emptyMeaning(expect, header) : { status: 'unclear', message: "can't tell whether logs exist here: the block header was not served" }) : l);
  }
  if (ctx.cmp) {
    const ch = await readHeader(ctx, ctx.cmp, block);
    row.agree.header = hash && ch.status === 'ok' ? (ch.hash === hash ? 'agrees' : 'differs') : "can't compare";
    row.agree.logs = agreeLogs(row.logs.find((x) => x.status === 'served'), checkLogs(await rpc(ctx.cmp, 'eth_getLogs', [filter]), filter, block, block, null));
  }
  for (const l of row.logs) delete l.logs;
}

// Near rows: each state try counts back from a tip read just before it. A refused
// first try is repeated, since machines behind one endpoint can keep different windows.
async function readNear(ctx, age) {
  const row = { age, label: fmt(age), logs: [], state: [], agree: ctx.cmp ? {} : undefined };
  for (let i = 0; i < ctx.repeat; i++) {
    const tip = await readTip(ctx);
    if (tip.status !== 'ok') { row.state.push({ ...tip, message: `latest block: ${tip.message}` }); break; }
    const block = tip.number - age;
    row.state.push(nearTip(checkState(await rpc(ctx.ep, ...stateCall(ctx, block)), ctx)));
    if (i === 0) { row.block = block; row.tip = tip; }
    if (row.state[0].status !== 'refused') break;
  }
  if (row.block == null) return row;
  if (ctx.cmp) row.agree.state = agreeState(row.state.find((x) => x.status === 'served'), checkState(await rpc(ctx.cmp, ...stateCall(ctx, row.block)), ctx));
  if (age === 100 && ctx.token) await readBlockLogs(ctx, row, 1);
  return row;
}

async function readDeep(ctx, block, age, label, first) {
  const row = { age, label, block, logs: [], state: [], agree: ctx.cmp ? {} : undefined, tip: ctx.tip };
  if (ctx.token) await readBlockLogs(ctx, row, ctx.repeat, first);
  else if (!first) await readHeader(ctx, ctx.ep, block);
  for (let i = 0; i < ctx.repeat; i++) row.state.push(checkState(await rpc(ctx.ep, ...stateCall(ctx, block)), ctx));
  if (ctx.cmp) row.agree.state = agreeState(row.state.find((x) => x.status === 'served'), checkState(await rpc(ctx.cmp, ...stateCall(ctx, block)), ctx));
  return row;
}

// A block's time from its header or, where old headers are refused, from
// Multicall3's getCurrentBlockTimestamp() run at that block.
async function blockTime(ctx, block, left, seen) {
  const h = await readHeader(ctx, ctx.ep, block);
  if (h.status === 'ok' && h.ts != null) return { ts: h.ts, header: h };
  seen.header = h;
  if (left() <= 0 || ctx.ep.stopped) return null;
  const r = await rpc(ctx.ep, 'eth_call', [{ to: MULTICALL3, data: BLOCK_TIME_CALL }, hex(block)]);
  const ts = r.status === 'ok' && /^0x[0-9a-f]{64}$/i.test(r.result) ? Number(r.result) : 0;
  // "0x" or zero: no contract at that block yet, so the time is unknown.
  if (!ts) { seen.state = r.status === 'ok' ? { status: 'empty' } : r; return null; }
  ctx.times.set(block, ts);
  return { ts, header: h, byState: true };
}

const said = (r) => [r.status, r.code, r.message].filter((x) => x != null).join(' ');

// Interpolation search for the block whose timestamp is a year before the tip's.
// A guess older than the oldest known time never goes below halfway to the newest
// block known to give no time, since recent block times can overshoot the chain's start.
async function findYear(ctx) {
  const target = ctx.tip.ts - YEAR, start = ctx.ep.sent;
  const left = () => YEAR_READS - (ctx.ep.sent - start);
  const seen = {};
  let best = null, noTime = 0;
  while (left() > 0 && !ctx.ep.stopped) {
    const pts = [...ctx.times].map(([b, ts]) => ({ b, ts })).sort((x, y) => x.b - y.b);
    const lo = pts.filter((p) => p.ts <= target).at(-1), hi = pts.find((p) => p.ts > target);
    if (!hi || pts.length < 2) return { why: 'block times unknown' };
    if (lo && hi.b - lo.b <= 1) break;
    let guess;
    if (lo) guess = lo.b + ((target - lo.ts) * (hi.b - lo.b)) / (hi.ts - lo.ts);
    else guess = Math.max(pts[0].b - ((pts[0].ts - target) * (pts[1].b - pts[0].b)) / (pts[1].ts - pts[0].ts), (noTime + pts[0].b) / 2);
    guess = Math.min(Math.max(Math.round(guess), noTime + 1, lo ? lo.b + 1 : 1), hi.b - 1);
    const t = await blockTime(ctx, guess, left, seen);
    if (!t) { noTime = Math.max(noTime, guess); continue; }
    if (!best || Math.abs(t.ts - target) < Math.abs(best.ts - target)) best = { ...t, block: guess };
    if (Math.abs(t.ts - target) <= YEAR_CLOSE) break;
    if (guess === 1 && t.ts > target) return { why: 'the chain is younger than a year' };
  }
  if (ctx.ep.stopped) return { why: ctx.ep.stopped };
  if (best && best.ts <= target + YEAR_CLOSE) return best;
  const head = seen.header, state = seen.state;
  if (head && state) {
    const tail = "so a year back couldn't be placed; logs weren't tried there";
    if (head.status === 'refused' && state.status === 'refused') return { why: `the endpoint refuses old headers and old state, ${tail} (header: ${said(head)}; state: ${said(state)})` };
    if (state.status === 'empty') return { why: `the endpoint refuses old headers and Multicall3 had no code yet at block ${fmt(noTime)}, ${tail} (header: ${said(head)})` };
    return { why: `no time for block ${fmt(noTime)}, ${tail} (header: ${said(head)}; state: ${said(state)})` };
  }
  const oldest = Math.min(...ctx.times.keys());
  return { why: `the oldest block reached, ${fmt(oldest)}, is ${duration(ctx.tip.ts - ctx.times.get(oldest))} old; the chain may be younger than a year` };
}

function agreeLogs(a, b) {
  if (!a || !b || b.status !== 'served') return "can't compare";
  const norm = (ls) => JSON.stringify(ls.map((l) => [logKey(l), l.transactionHash, l.data, l.topics]).sort());
  return norm(a.logs) === norm(b.logs) ? 'agrees' : 'differs';
}

function agreeState(a, b) {
  if (!a || !b || b.status !== 'served') return "can't compare";
  return a.value === b.value ? 'agrees' : 'differs';
}

async function readWidths(ctx) {
  const { ep, cmp, token, head } = ctx;
  if (!token) return { skipped: `no contract on chain ${ctx.chain} to check logs against; pass --address with a busy ERC-20`, rows: [] };
  const seedFilter = { fromBlock: hex(head - 9), toBlock: hex(head), address: token, topics: [TRANSFER] };
  const seedR = checkLogs(await rpc(ep, 'eth_getLogs', [seedFilter]), seedFilter, head - 9, head, null);
  const seed = seedR.status === 'served' ? seedR.logs.find((l) => l.topics.length >= 3) : null;
  if (!seed) {
    const why = seedR.status === 'served' || seedR.status === 'empty' ? 'no Transfer log with a sender and receiver in the last 10 blocks' : `the 10-block read was ${seedR.status}`;
    return { skipped: `not read; ${why} to check against`, rows: [] };
  }
  const topics = [TRANSFER, seed.topics[1], seed.topics[2]];
  const readWidth = async (w) => {
    const filter = { fromBlock: hex(head - w + 1), toBlock: hex(head), address: token, topics };
    const row = { width: w, ...nearTip(checkLogs(await rpc(ep, 'eth_getLogs', [filter]), filter, head - w + 1, head, null)) };
    if (row.status === 'refused' && HISTORY.test(row.message)) row.history = true;
    if (cmp) row.agree = agreeLogs(row.status === 'served' ? row : null, checkLogs(await rpc(cmp, 'eth_getLogs', [filter]), filter, head - w + 1, head, null));
    return row;
  };
  const rows = [];
  let lo = null, hi = null;
  for (const w of WIDTHS) {
    if (hi) { rows.push({ width: w, status: 'not read', message: 'a narrower range was refused' }); continue; }
    const row = await readWidth(w);
    rows.push(row);
    if (row.status === 'served') lo = w;
    if (row.status === 'refused') hi = row;
  }
  for (let i = 0; lo && hi && !hi.history && i < NARROW_READS; i++) {
    const between = BETWEEN.filter((w) => w > lo && w < hi.width);
    if (!between.length) break;
    const row = await readWidth(between[Math.floor(between.length / 2)]);
    rows.push(row);
    if (row.status === 'served') lo = row.width;
    else if (row.status === 'refused') hi = row;
    else break;
  }
  rows.sort((a, b) => a.width - b.width);
  crossCheck(rows, head, seed);
  const tipTs = ctx.tip.ts, endTs = timeAt(ctx, head)?.ts;
  for (const r of rows) {
    const start = timeAt(ctx, head - r.width + 1);
    if (start && endTs != null) r.covers = Math.round(endTs - start.ts);
    if (r.logs?.length) {
      const oldest = Math.min(...r.logs.map((l) => Number(l.blockNumber)));
      const t = timeAt(ctx, oldest);
      r.oldest = { block: oldest, behindTip: ctx.tip.number - oldest, seconds: t && tipTs != null ? Math.round(tipTs - t.ts) : undefined };
    }
    delete r.logs;
  }
  const served = rows.filter((r) => r.status === 'served').map((r) => r.width);
  const refused = rows.filter((r) => r.status === 'refused');
  return {
    seed: { block: Number(seed.blockNumber), topics },
    widestServed: served.length ? Math.max(...served) : null,
    firstRefused: refused.length ? refused[0].width : null,
    stoppedByHistory: refused[0]?.history || undefined,
    rows,
  };
}

// Every range ends at the same block, so each one holds every narrower one.
function crossCheck(rows, head, seed) {
  const read = rows.filter((r) => r.logs);
  for (const r of read) {
    if (!r.logs.some((l) => logKey(l) === logKey(seed))) { r.status = 'empty'; r.message = 'missing the log found in the last 10 blocks'; }
  }
  for (const wide of read) for (const narrow of read) {
    if (narrow.width >= wide.width) continue;
    const inWide = new Set(wide.logs.filter((l) => Number(l.blockNumber) > head - narrow.width).map(logKey));
    const inNarrow = new Set(narrow.logs.map(logKey));
    const lackWide = [...inNarrow].filter((k) => !inWide.has(k)).length;
    const lackNarrow = [...inWide].filter((k) => !inNarrow.has(k)).length;
    if (lackWide) { wide.status = 'empty'; wide.message = `missing ${lackWide} of ${inNarrow.size} logs the ${narrow.width}-block range returned`; }
    if (lackNarrow) { narrow.status = 'empty'; narrow.message = `missing ${lackNarrow} logs the ${wide.width}-block range returned for the same blocks`; }
  }
}

// ---------- output ----------

const fmt = (n) => n.toLocaleString('en-US');

export function duration(s, estimated) {
  if (s == null) return 'unknown';
  const t = s < 120 ? `${Math.round(s)} s` : s < 7200 ? `${Math.round(s / 60)} min` : s < 172800 ? `${(s / 3600).toFixed(1)} h` : `${fmt(Math.round(s / 86400))} days`;
  return (estimated ? '≈' : '') + t;
}

// Messages that differ only in block numbers or hashes share one footnote.
const sameWords = (why) => why.replace(/0x[0-9a-f]{8,}|\d{5,}/gi, '#');

function cellText(results, notes) {
  if (!results.length) return '-';
  const groups = new Map();
  for (const r of results) {
    const why = r.status === 'served' ? (r.count !== undefined ? `${r.count} log${r.count === 1 ? '' : 's'}` : '') : [r.code, r.message, r.hint && `(${r.hint})`].filter((x) => x != null && x !== '').join(' ');
    const key = r.status + '\u0000' + sameWords(why);
    groups.set(key, { status: r.status, why, n: (groups.get(key)?.n || 0) + 1 });
  }
  return [...groups.values()].map((g) => {
    let s = g.status + (results.length > 1 ? ` ${g.n} of ${results.length}` : '');
    if (g.why && g.status === 'served') s += ` (${g.why})`;
    else if (g.why) {
      const k = sameWords(g.why);
      if (!notes.has(k)) notes.set(k, { n: notes.size + 1, text: g.why });
      s += ` [${notes.get(k).n}]`;
    }
    return s;
  }).join('; ');
}

const pad = (s, n) => (s.length >= n ? s + '  ' : s + ' '.repeat(n - s.length));

// One line on how far back a kind of read was served without a gap, and what came next.
function depthLine(name, rows, key, notes) {
  const read = rows.filter((r) => r[key].length);
  if (!read.length) return null;
  const at = (r) => (r.age === 'year' ? 'a year' : `${r.label} blocks` + (r.seconds == null ? '' : ` (${duration(r.seconds, r.estimated)})`));
  const served = (r) => r[key].every((x) => x.status === 'served');
  const i = read.findIndex((r) => !served(r));
  if (i < 0) return `${name}: served every time, back to ${at(read.at(-1))}.`;
  const next = `At ${at(read[i])}: ${cellText(read[i][key], notes)}`;
  const later = read.slice(i + 1).some((r) => r[key].some((x) => x.status === 'served')) ? ' Some older reads were served, so check the table.' : '';
  return `${name}: ${i ? `served back to ${at(read[i - 1])}. ` : ''}${next}.${later}`;
}

function renderText(rep) {
  const notes = new Map();
  print(`${rep.host}  chain ${rep.chain}  tip ${fmt(rep.tip)}  ${rep.at}`);
  const cmp = rep.compare ? `; ${rep.compare.host}: ${rep.compare.sent} of at most ${rep.compare.max}` : '';
  print(`requests: ${rep.sent} of at most ${rep.max}${cmp}${rep.stopped ? `; ${rep.stopped}` : ''}`);
  print(`state read: ${rep.token ? `totalSupply() of ${rep.token}` : `balance of ${rep.stateAddress}, the latest block's fee recipient (no contract given, so logs are not checked)`}`);
  print('');
  print(`history, one block at a time. Up to 256 blocks counts from a tip read just before; older ages count from ${HEAD_MARGIN} blocks behind the tip. ≈ marks an estimate.`);
  print(pad('time', 12) + pad('behind tip', 13) + pad('asked', 12) + pad('block', 14) + pad('logs in that block', 34) + 'state' + (rep.compare ? '      second endpoint' : ''));
  for (const r of rep.depth) {
    const state = cellText(r.state, notes) + (r.sameAsRecent ? ' (same value as at 100 blocks)' : '');
    const where = r.block == null ? ['-', '-', '-'] : [duration(r.seconds, r.estimated), fmt(r.distance), fmt(r.block)];
    let line = pad(where[0], 12) + pad(where[1], 13) + pad(r.label, 12) + pad(where[2], 14) + pad(cellText(r.logs, notes), 34) + state;
    if (r.agree) line += '      ' + Object.entries(r.agree).map(([k, v]) => `${k} ${v}`).join(', ');
    print(line);
    if (r.timeFrom) print(' '.repeat(51) + "(time from Multicall3's getCurrentBlockTimestamp() at this block; the endpoint refused its header)");
    if (r.logsBlock) print(' '.repeat(51) + `(logs read at block ${fmt(r.logsBlock)}, the nearest with the token's Transfer in its bloom)`);
  }
  for (const s of rep.skipped) print(pad('', 12) + pad('', 13) + pad(s.label, 12) + s.why);
  print('');
  const w = rep.widths;
  let range = null;
  if (!w.rows.length) print(`eth_getLogs range: ${w.skipped}`);
  else {
    print(`eth_getLogs range, ending at head ${fmt(rep.head)} (filter: one sender and receiver of the token, seen at block ${fmt(w.seed.block)})`);
    print(pad('covers', 12) + pad('blocks', 13) + pad('answer', 34) + 'oldest log returned');
    for (const r of w.rows) {
      const old = r.oldest ? `${fmt(r.oldest.behindTip)} behind tip, ${duration(r.oldest.seconds, true)}` : '';
      print(pad(duration(r.covers, true), 12) + pad(fmt(r.width), 13) + pad(cellText([r], notes), 34) + old + (r.agree ? `      second endpoint ${r.agree}` : ''));
    }
    const served = w.widestServed ? fmt(w.widestServed) : null;
    if (w.stoppedByHistory) range = `stopped by the history limit; no range cap seen up to ${served ?? 'the first width'} blocks.`;
    else if (served && w.firstRefused) range = `widest served: ${served} blocks; narrowest refused: ${fmt(w.firstRefused)} blocks ${cellText([w.rows.find((r) => r.width === w.firstRefused)], notes).replace(/^refused /, '')}.`;
    else range = served ? `widest served: ${served} blocks; no tested width was refused.` : 'no range was served.';
  }
  const short = [
    depthLine(rep.token ? 'old state (eth_call)' : 'old state (eth_getBalance)', rep.depth, 'state', notes),
    depthLine('old logs (eth_getLogs, one block)', rep.depth, 'logs', notes),
    range && `log range (eth_getLogs, ending near the tip): ${range}`,
  ].filter(Boolean);
  print('');
  print('In short');
  for (const line of short) print(`- ${line}`);
  if (notes.size) {
    print('');
    print("The endpoint's own words, and other notes");
    for (const { n, text } of notes.values()) print(`[${n}] ${text}`);
  }
  print('');
  print('served = an answer of the right shape, not proof it is correct. See METHOD.md.');
}

// ---------- main ----------

function parseArgs(argv) {
  const o = { repeat: 3, gap: 500, timeout: 10, json: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) fail(`${a} needs a value`, 2); return argv[++i]; };
    if (a === '--json') o.json = true;
    else if (a === '--chain') o.chain = Number(val());
    else if (a === '--compare') o.compare = val();
    else if (a === '--repeat') o.repeat = Number(val());
    else if (a === '--address') o.address = val();
    else if (a === '--gap') o.gap = Number(val());
    else if (a === '--timeout') o.timeout = Number(val());
    else if (a === '-h' || a === '--help') o.help = true;
    else rest.push(a);
  }
  o.url = rest[0];
  return o;
}

// The most each endpoint can be sent, counted before anything is sent.
function plan(r) {
  const near = 4 * 2 * r + (2 * r + HEADER_TRIES + 1);
  const deep = DEEP.length * (HEADER_TRIES + 2 * r);
  const year = YEAR_READS + (HEADER_TRIES - 1) + 2 * r;
  return { main: 2 + near + deep + year + 1 + WIDTHS.length + NARROW_READS, second: 1 + 4 + 3 + (DEEP.length + 1) * 3 + WIDTHS.length + NARROW_READS };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help || !o.url) {
    process.stdout.write('usage: node rpcreach.mjs <endpoint-url> [--chain <id>] [--json] [--compare <url>] [--repeat 1-3] [--address <erc20>]\n');
    process.exit(o.help ? 0 : 2);
  }
  if (![1, 2, 3].includes(o.repeat)) fail('--repeat is 1, 2 or 3.', 2);
  if (o.address && !/^0x[0-9a-f]{40}$/i.test(o.address)) fail('--address must be a 20-byte hex address.', 2);
  const limits = plan(o.repeat);
  if (limits.main > MAX_REQUESTS) fail('internal: plan exceeds the request ceiling', 1);
  const ep = endpoint(o.url, limits.main, { gap: o.gap, timeout: o.timeout });
  const cmp = o.compare ? endpoint(o.compare, limits.second, { gap: o.gap, timeout: o.timeout }) : null;
  if (cmp && cmp.url === ep.url) fail('--compare must be a different endpoint.', 2);
  const planLine = `Reading ${ep.host}${cmp ? ` and ${cmp.host}` : ''}: at most ${ep.max}${cmp ? ` + ${cmp.max}` : ''} requests, one at a time, ${o.gap} ms apart.`;
  if (o.json) process.stderr.write(redact(planLine) + '\n');
  else print(planLine);

  const idR = await rpc(ep, 'eth_chainId', []);
  if (idR.status !== 'ok' || !isQty(idR.result)) fail(`${ep.host}: eth_chainId gave no usable answer: ${idR.status} ${idR.message ?? JSON.stringify(idR.result)}`, 1);
  const chain = Number(idR.result);
  if (o.chain && o.chain !== chain) fail(`${ep.host} says it is chain ${chain}, not ${o.chain}. Nothing else was read.`, 2);
  if (cmp) {
    const c = await rpc(cmp, 'eth_chainId', []);
    if (c.status !== 'ok' || Number(c.result) !== chain) fail(`${cmp.host} is not chain ${chain} (${c.status} ${c.message ?? c.result}). Nothing else was read.`, 2);
  }
  const ctx = { ep, cmp, chain, repeat: o.repeat, times: new Map(), token: o.address || TOKENS[chain] || null };
  const tip = await readTip(ctx);
  if (tip.status !== 'ok') fail(`${ep.host}: the latest block gave no usable answer: ${tip.status} ${tip.message ?? ''}`, 1);
  ctx.head = tip.number - HEAD_MARGIN;
  ctx.who = tip.miner;

  const rep = { host: ep.host, chain, tip: tip.number, head: ctx.head, at: new Date().toISOString().slice(0, 16) + 'Z', token: ctx.token, depth: [], skipped: [] };
  if (!ctx.token) rep.stateAddress = ctx.who;
  for (const age of NEAR) rep.depth.push(await readNear(ctx, age));
  for (const age of DEEP) {
    if (age >= ctx.head) rep.skipped.push({ label: fmt(age), why: 'older than the chain' });
    else rep.depth.push(await readDeep(ctx, ctx.head - age, age, fmt(age)));
  }
  if (ctx.tip.ts == null) rep.skipped.push({ label: 'a year', why: "couldn't be placed: the latest block has no timestamp" });
  else {
    const y = await findYear(ctx);
    if (y.why) rep.skipped.push({ label: 'a year', why: `couldn't be placed: ${y.why}` });
    else {
      const row = await readDeep(ctx, y.block, 'year', 'a year', y.header);
      if (y.byState) row.timeFrom = 'Multicall3';
      rep.depth.push(row);
    }
  }
  for (const r of rep.depth) if (r.block != null) place(ctx, r, r.tip);
  for (const r of rep.depth) delete r.tip;
  rep.depth.sort((x, y) => (x.distance ?? Infinity) - (y.distance ?? Infinity));
  const recent = rep.depth.find((r) => r.age === 100)?.state.find((s) => s.status === 'served')?.value;
  if (ctx.token && recent) for (const r of rep.depth) if ((r.age === 'year' || r.age >= 10000) && r.state.some((s) => s.value === recent)) r.sameAsRecent = true;
  rep.widths = await readWidths(ctx);
  rep.sent = ep.sent; rep.max = ep.max;
  if (ep.stopped) rep.stopped = ep.stopped;
  if (cmp) rep.compare = { host: cmp.host, sent: cmp.sent, max: cmp.max, stopped: cmp.stopped || undefined };

  if (o.json) print(JSON.stringify(rep, null, 2));
  else renderText(rep);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => fail(`error: ${e?.message || e}`, 1));
}
