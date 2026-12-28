// node --test rpcreach.test.mjs
// Every endpoint here is a local mock. Expected results are derived from the
// mock's rules below, not from the script.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { keccak256, bloomHas, classifyError } from './rpcreach.mjs';

const SCRIPT = fileURLToPath(new URL('./rpcreach.mjs', import.meta.url));
const TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'; // the script's Base token
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
// logsBloom holding TOKEN and TRANSFER, built with viem's keccak256 outside this repo.
const BLOOM = '0x00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000008000000000000000000080000000000000000000000800000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';
const NO_BLOOM = '0x' + '0'.repeat(512);
const TIP = 20_000_020;
const HEAD = TIP - 20;
// A year of 2-second blocks: the year row lands where the block's timestamp is 365 days behind the tip's.
const YEAR = 15_768_000;
const SHALLOW = [32, 64, 128, 256];
const NEAR = [32, 64, 100, 128, 256];
const AGES = [1000, 10000, 100000, 2000000];
const ALL = [...NEAR, ...AGES, 'year'];
const MINER = '0x' + 'ab'.repeat(20);
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
// Ages up to 256 count back from a fresh tip; deeper ages from head = tip - 20.
const behind = (a) => (a === 'year' ? YEAR : NEAR.includes(a) ? a : a + 20);
const hex = (n) => '0x' + n.toString(16);
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');

// The mock chain: every block has two Transfer logs of TOKEN, whose sender and
// receiver pair repeats every 50 blocks; totalSupply at block n is 1e12 + n.
function chainLogs(n) {
  return [0, 1].map((i) => ({
    address: TOKEN.toLowerCase(), blockNumber: hex(n), blockHash: word(n), logIndex: hex(i), transactionHash: word(n * 10 + i), data: word(1),
    topics: [TRANSFER, word(1000 + ((n * 2 + i) % 100)), word(5000 + ((n * 2 + i) % 100))],
  }));
}

function standard(method, params, s) {
  if (method === 'eth_chainId') return { result: '0x2105' };
  if (method === 'eth_blockNumber') return { result: hex(s.tip()) };
  if (method === 'eth_getBlockByNumber') {
    const n = params[0] === 'latest' ? s.tip() : Number(params[0]);
    return { result: { number: hex(n), hash: word(n), miner: MINER, timestamp: hex(1_700_000_000 + 2 * n), logsBloom: s.hasLogs(n) ? BLOOM : NO_BLOOM } };
  }
  if (method === 'eth_getLogs') {
    const f = params[0];
    const out = [];
    for (let n = Number(f.fromBlock); n <= Number(f.toBlock); n++) {
      if (!s.hasLogs(n)) continue;
      for (const l of chainLogs(n)) if ((f.topics || []).every((t, i) => t == null || l.topics[i] === t)) out.push(l);
    }
    return { result: out };
  }
  if (method === 'eth_call' && params[0].to === MULTICALL3 && params[0].data === '0x0f28c97d') return { result: word(1_700_000_000 + 2 * Number(params[1])) };
  if (method === 'eth_call') return { result: word(1_000_000_000_000 + Number(params[1])) };
  if (method === 'eth_getBalance' && params[0] === MINER) return { result: hex(5_000_000 + Number(params[1])) };
  return { error: { code: -32601, message: 'method does not exist' } };
}

async function mock(handle = () => undefined, extra = {}, flight = { now: 0, max: 0 }) {
  const s = { requests: [], times: [], hasLogs: () => true, tip: () => TIP, flight, ...extra };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      flight.now++; flight.max = Math.max(flight.max, flight.now);
      const { method, params, id } = JSON.parse(body);
      s.requests.push({ method, params, path: req.url });
      s.times.push(Date.now());
      const r = (await handle(method, params, s, s.requests.length)) ?? standard(method, params, s);
      if (r.delayMs) await new Promise((ok) => setTimeout(ok, r.delayMs));
      flight.now--;
      if (res.destroyed) return;
      res.writeHead(r.http ?? 200, { 'content-type': 'application/json', ...(r.headers || {}) });
      res.end(r.raw ?? JSON.stringify({ jsonrpc: '2.0', id, ...(r.error ? { error: r.error } : { result: r.result }) }));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  s.url = `http://127.0.0.1:${server.address().port}`;
  s.host = `127.0.0.1:${server.address().port}`;
  s.close = () => { server.closeAllConnections(); return new Promise((ok) => server.close(ok)); };
  return s;
}

function run(args) {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => ok({ code, out, err, json: (() => { try { return JSON.parse(out); } catch { return null; } })() }));
  });
}

const fast = ['--gap', '0', '--timeout', '1'];
const row = (rep, age) => rep.depth.find((r) => r.age === age);
const statuses = (cells) => cells.map((c) => c.status);
const width = (rep, w) => rep.widths.rows.find((r) => r.width === w);

test('keccak-256 and bloom match known vectors', () => {
  const k = (s) => '0x' + Buffer.from(keccak256(Buffer.from(s))).toString('hex');
  assert.equal(k(''), '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(k('Transfer(address,address,uint256)'), TRANSFER);
  assert.equal(k('a'.repeat(200)), '0x96ea54061def936c4be90b518992fdc6f12f535068a256229aca54267b4d084d');
  assert.equal(bloomHas(BLOOM, TOKEN), true);
  assert.equal(bloomHas(BLOOM, TRANSFER), true);
  assert.equal(bloomHas(BLOOM, '0xdAC17F958D2ee523a2206206994597C13D831ec7'), false);
  assert.equal(bloomHas(NO_BLOOM, TOKEN), false);
});

test('a full archive endpoint is served everywhere, one request at a time, within the stated maximum', async () => {
  const m = await mock();
  const text = await run([m.url, '--chain', '8453', ...fast]);
  const { json: rep, err } = await run([m.url, '--json', ...fast]);
  await m.close();
  assert.match(text.out, /at most 90 requests, one at a time/);
  assert.match(err, /at most 90 requests/, 'JSON mode states the plan on stderr');
  assert.deepEqual(rep.depth.map((r) => r.age), ALL);
  assert.deepEqual(rep.depth.map((r) => r.block), ALL.map((a) => TIP - behind(a)));
  assert.deepEqual(rep.depth.map((r) => r.distance), ALL.map(behind));
  assert.deepEqual(rep.depth.map((r) => r.seconds), ALL.map((a) => 2 * behind(a)), 'two seconds a block in the mock, measured from the tip');
  for (const a of SHALLOW) assert.deepEqual([row(rep, a).logs, statuses(row(rep, a).state)], [[], ['served']]);
  for (const r of rep.depth.filter((r) => !SHALLOW.includes(r.age))) {
    const tries = r.age === 100 ? 1 : 3;
    assert.deepEqual(statuses(r.logs), Array(tries).fill('served'));
    assert.deepEqual(r.logs.map((l) => l.count), Array(tries).fill(2));
    assert.deepEqual(statuses(r.state), Array(tries).fill('served'));
  }
  assert.deepEqual(rep.widths.rows.map((r) => [r.width, r.status, r.count]), [[10, 'served', 1], [100, 'served', 2], [1000, 'served', 20], [5000, 'served', 100], [10000, 'served', 200]]);
  assert.deepEqual([rep.widths.widestServed, rep.widths.firstRefused], [10000, null]);
  assert.match(text.out, /widest served: 10,000 blocks; no tested width was refused/);
  assert.match(text.out, /\n- old state \(eth_call\): served every time, back to a year\.\n- old logs \(eth_getLogs, one block\): served every time, back to a year\.\n/);
  assert.match(text.out, /\ntime +behind tip +asked +block +logs in that block +state\n/);
  assert.match(text.out, /\n365 days +15,768,000 +a year +4,232,020 +served 3 of 3/);
  assert.match(text.out, /\n3 min +100 +100 +19,999,920 +served \(2 logs\)/);
  // The pair seen at block 19,999,991 recurs every 50 blocks; range ends at head 20,000,000.
  assert.deepEqual(rep.widths.rows.map((r) => [r.covers, r.oldest.block, r.oldest.behindTip, r.oldest.seconds]), [
    [18, 19_999_991, 29, 58], [198, 19_999_941, 79, 158], [1998, 19_999_041, 979, 1958], [9998, 19_995_041, 4979, 9958], [19998, 19_990_041, 9979, 19958]]);
  assert.match(text.out, /\n≈33 min +1,000 +served \(20 logs\) +979 behind tip, ≈33 min/);
  assert.equal(rep.sent, m.requests.length / 2);
  assert.ok(rep.sent <= rep.max && rep.max === 90);
  assert.equal(m.flight.max, 1);
  assert.match(text.out, /served 3 of 3 \(2 logs\)/);
});

test('history and range refusals are reported with their exact code and message, and the range ladder stops', async () => {
  const m = await mock((method, params) => {
    if (method === 'eth_call' && TIP - Number(params[1]) > 1500) return { error: { code: -32000, message: `missing trie node at block ${Number(params[1])}` } };
    if (method === 'eth_getLogs') {
      const f = params[0];
      if (TIP - Number(f.fromBlock) > 15000) return { error: { code: 4444, message: 'pruned history unavailable' } };
      if (Number(f.toBlock) - Number(f.fromBlock) + 1 > 1000) return { http: 400, error: { code: -32602, message: 'block range too large, max 1000 blocks' } };
    }
  });
  const { json: rep, out } = await run([m.url, '--json', ...fast]);
  const text = await run([m.url, ...fast]);
  await m.close();
  for (const a of [100, 1000, 10000]) assert.ok(row(rep, a).logs.every((l) => l.status === 'served'), `logs ${a}`);
  for (const a of [100000, 2000000, 'year']) assert.deepEqual(row(rep, a).logs.map((l) => [l.status, l.code, l.message]), Array(3).fill(['refused', 4444, 'pruned history unavailable']));
  for (const a of [100, 1000]) assert.ok(row(rep, a).state.every((s) => s.status === 'served'), `state ${a}`);
  for (const a of [10000, 100000, 2000000, 'year']) assert.deepEqual(row(rep, a).state.map((s) => [s.status, s.code, s.message]), Array(3).fill(['refused', -32000, `missing trie node at block ${TIP - behind(a)}`]));
  const notes = text.out.split('\n').filter((l) => /^\[\d+\] -32000 missing trie node/.test(l));
  assert.deepEqual(notes, [`[${notes[0].slice(1, 2)}] -32000 missing trie node at block ${TIP - behind(10000)}`], 'one footnote for wording that differs only by block, with a real example');
  assert.deepEqual(rep.widths.rows.map((r) => [r.width, r.status]), [[10, 'served'], [100, 'served'], [1000, 'served'], [1024, 'refused'], [2000, 'refused'], [5000, 'refused'], [10000, 'not read']]);
  assert.deepEqual([rep.widths.widestServed, rep.widths.firstRefused], [1000, 1024]);
  assert.equal(width(rep, 5000).message, 'block range too large, max 1000 blocks');
  assert.ok(out.length > 0);
  assert.match(text.out, /-32602 block range too large, max 1000 blocks/);
  assert.match(text.out, /\n- old state \(eth_call\): served back to 1,000 blocks \(34 min\)\. At 10,000 blocks \(5\.6 h\): refused 3 of 3 \[\d\]\.\n/);
  assert.match(text.out, /\n- old logs \(eth_getLogs, one block\): served back to 10,000 blocks \(5\.6 h\)\. At 100,000 blocks \(2 days\): refused 3 of 3 \[\d\]\.\n/);
  assert.match(text.out, /refused 3 of 3 \[\d\]/);
});

test('empty and short log answers are never served', async () => {
  const m = await mock((method, params) => {
    if (method !== 'eth_getLogs') return;
    const f = params[0];
    if (TIP - Number(f.fromBlock) > 50000) return { result: [] };
    if (Number(f.toBlock) - Number(f.fromBlock) + 1 === 10000) {
      return standard(method, [{ ...f, fromBlock: hex(Number(f.toBlock) - 999) }], { hasLogs: () => true, tip: () => TIP });
    }
  }, { hasLogs: (n) => n !== HEAD - 1000 });
  const { json: rep } = await run([m.url, '--json', ...fast]);
  await m.close();
  assert.deepEqual([row(rep, 1000).block, row(rep, 1000).logsBlock], [HEAD - 1000, HEAD - 1001], 'logs step past a block whose bloom has no match');
  assert.ok(row(rep, 1000).logs.every((l) => l.status === 'served' && l.count === 2));
  for (const a of [100000, 2000000, 'year']) {
    assert.deepEqual(statuses(row(rep, a).logs), ['empty', 'empty', 'empty']);
    assert.match(row(rep, a).logs[0].message, /header bloom says/);
  }
  assert.deepEqual(rep.widths.rows.map((r) => r.status), ['served', 'served', 'served', 'served', 'empty']);
  assert.deepEqual([rep.widths.widestServed, rep.widths.firstRefused], [5000, null]);
  assert.equal(width(rep, 10000).message, 'missing 80 of 100 logs the 5000-block range returned');
});

test('rate limits are throttled, never refused; Retry-After is honoured and three in a row stop the run', async () => {
  const m = await mock((method, params, s, n) => {
    if (n > 10) return { http: 429, headers: { 'retry-after': '1' }, error: { code: -32005, message: 'Too Many Requests' } };
  });
  const { json: rep } = await run([m.url, '--json', ...fast]);
  await m.close();
  assert.equal(m.requests.length, 13);
  assert.equal(rep.sent, 13);
  assert.match(rep.stopped, /3 throttled answers in a row/);
  assert.ok(m.times[11] - m.times[10] >= 950 && m.times[12] - m.times[11] >= 950, 'waited for Retry-After');
  const cells = rep.depth.flatMap((r) => [...r.logs, ...r.state]);
  assert.ok(cells.some((c) => c.status === 'throttled'));
  assert.ok(cells.every((c) => ['served', 'throttled', 'not read'].includes(c.status)));
  assert.ok(!cells.some((c) => c.status === 'refused'));

  const long = await mock((method, params, s, n) => {
    if (n === 5) return { http: 429, headers: { 'retry-after': '120' }, error: { code: 429, message: 'slow down' } };
  });
  const r2 = await run([long.url, '--json', ...fast]);
  await long.close();
  assert.equal(long.requests.length, 5);
  assert.match(r2.json.stopped, /asked to wait 120 s/);
});

test('slow, malformed and unexplained answers are failed (unknown), not refusals', async () => {
  const at = (a) => hex(TIP - behind(a));
  const m = await mock((method, params) => {
    if (method === 'eth_call' && params[1] === at(100000)) return { delayMs: 2500 };
    if (method === 'eth_call' && params[1] === at(10000)) return { raw: '<html>gateway</html>' };
    if (method === 'eth_call' && params[1] === at(2000000)) return { result: '0x' };
    if (method === 'eth_call' && params[1] === at(1000)) return { error: { code: -32603, message: 'internal error' } };
    if (method === 'eth_call' && params[1] === at('year')) return { error: { code: -32005, message: 'limit exceeded' } };
    if (method === 'eth_call' && params[1] === at(64)) return { error: { code: -32000, message: 'header not found' } };
    if (method === 'eth_getLogs' && params[0].fromBlock === at(1000) && params[0].toBlock === at(1000)) return { result: null };
    if (method === 'eth_getLogs' && params[0].fromBlock === at(2000000)) return { result: [{ ...chainLogs(HEAD - 2000000)[0], address: '0x' + '1'.repeat(40) }] };
    if (method === 'eth_getLogs' && params[0].fromBlock === at('year')) return { error: { code: -32000, message: 'header not found' } };
  });
  const { json: rep } = await run([m.url, '--json', '--repeat', '1', ...fast]);
  await m.close();
  const st = (a) => [row(rep, a).state[0].status, row(rep, a).state[0].message];
  assert.deepEqual(st(100000), ['failed', 'no answer within 1 s']);
  assert.equal(st(10000)[0], 'failed');
  assert.match(st(10000)[1], /not a JSON-RPC answer/);
  assert.equal(st(2000000)[0], 'failed');
  assert.deepEqual(st(1000), ['failed', 'internal error']);
  assert.deepEqual(st('year'), ['failed', 'limit exceeded']);
  assert.deepEqual([...st(64), row(rep, 64).state[0].hint], ['failed', 'header not found', 'near the tip this may only mean the machine is behind']);
  assert.equal(row(rep, 1000).logs[0].status, 'failed');
  assert.equal(row(rep, 2000000).logs[0].status, 'failed');
  assert.deepEqual([row(rep, 'year').logs[0].status, row(rep, 'year').logs[0].message], ['refused', 'header not found'], 'far from the tip it is a history refusal');
  assert.equal(row(rep, 100).state[0].status, 'served');
});

test('a wrong chain stops before any history is read', async () => {
  const m = await mock((method) => (method === 'eth_chainId' ? { result: '0x1' } : undefined));
  const r = await run([m.url, '--chain', '8453', ...fast]);
  await m.close();
  assert.equal(r.code, 2);
  assert.match(r.err, /says it is chain 1, not 8453/);
  assert.equal(m.requests.length, 1);
});

test('a redirect is not followed', async () => {
  const other = await mock();
  const m = await mock(() => ({ http: 302, headers: { location: other.url }, raw: '' }));
  const r = await run([m.url, ...fast]);
  await m.close(); await other.close();
  assert.equal(r.code, 1);
  assert.match(r.err, /redirect/);
  assert.equal(other.requests.length, 0);
});

test('a key in the URL never appears in output, even when the endpoint echoes it', async () => {
  const KEY = 'Sk3yAbCdEf0123456789xyz', QKEY = 'QwErTy987654321';
  const m = await mock((method, params, s) => {
    const full = `${s.url}/v2/${KEY}?apikey=${QKEY}`;
    if (method === 'eth_call') return { error: { code: -32000, message: `missing trie node; request to ${full} key ${KEY.slice(0, 12)}...` } };
    if (method === 'eth_getLogs') return { http: 403, error: { code: -32602, message: `Archive requests need a token of your own. See https://www.example.com/tokens (key ${QKEY})` } };
  });
  const url = `${m.url}/v2/${KEY}?apikey=${QKEY}`;
  const outs = [await run([url, ...fast]), await run([url, '--json', ...fast])];
  await m.close();
  const closed = await mock();
  await closed.close();
  const dead = await run([`${closed.url}/v2/${KEY}`, ...fast]);
  for (const r of [...outs, dead]) {
    const all = r.out + r.err;
    for (const bad of [KEY, QKEY, KEY.slice(0, 12), '/v2/', 'apikey']) assert.ok(!all.includes(bad), `leaked ${bad}`);
  }
  assert.ok(m.requests.every((q) => q.path === `/v2/${KEY}?apikey=${QKEY}`), 'the key is still sent to the endpoint itself');
  assert.match(outs[0].out, new RegExp(m.host.replace('.', '\\.')));
  assert.match(outs[0].out, /Archive requests need a token of your own\. See https:\/\/www\.example\.com\/tokens \(key \[hidden\]\)/);
  assert.match(outs[0].out, /missing trie node; request to 127\.0\.0\.1:\d+\/\[hidden\] key \[hidden\]\.\.\./);
  assert.match(dead.err, /ECONNREFUSED/);
});

test('repeats on a rotating fleet show as counts', async () => {
  let calls = 0;
  const m = await mock((method, params) => {
    if (method === 'eth_call' && params[1] === hex(HEAD - 10000)) {
      calls++;
      if (calls === 2) return { error: { code: -32000, message: 'missing trie node' } };
    }
  });
  const { json: rep } = await run([m.url, '--json', ...fast]);
  calls = 0;
  const text = await run([m.url, ...fast]);
  await m.close();
  assert.deepEqual(statuses(row(rep, 10000).state), ['served', 'refused', 'served']);
  assert.match(text.out, /served 2 of 3; refused 1 of 3 \[\d\]/);
  assert.match(text.out, /\n- old state .*served back to 1,000 blocks \(34 min\)\. At 10,000 blocks \(5\.6 h\): served 2 of 3; refused 1 of 3 \[\d\]\. Some older reads were served, so check the table\.\n/);
});

test('a second endpoint can agree or differ, read one request at a time', async () => {
  const flight = { now: 0, max: 0 };
  const a = await mock(undefined, {}, flight);
  const b = await mock((method, params) => {
    if (method === 'eth_call' && params[1] === hex(HEAD - 100000)) return { result: word(7) };
  }, {}, flight);
  const { json: rep, out } = await run([a.url, '--compare', b.url, '--json', ...fast]);
  await a.close(); await b.close();
  assert.ok(out.length);
  assert.equal(flight.max, 1);
  for (const r of rep.depth) {
    const state = r.age === 100000 ? 'differs' : 'agrees';
    assert.deepEqual(r.agree, SHALLOW.includes(r.age) ? { state } : { header: 'agrees', logs: 'agrees', state });
  }
  assert.ok(rep.widths.rows.every((r) => r.agree === 'agrees'));
  assert.equal(rep.compare.sent, b.requests.length);
  assert.ok(rep.compare.sent <= rep.compare.max && rep.compare.max === 30);
});

test('small range tests report the observed widths', async () => {
  const capped = (cap) => mock((method, params) => {
    if (method !== 'eth_getLogs') return;
    const f = params[0];
    if (Number(f.toBlock) - Number(f.fromBlock) + 1 > cap) return { error: { code: -32600, message: `eth_getLogs is limited to a ${cap} block range` } };
  });
  const a = await capped(100);
  const r100 = (await run([a.url, '--json', ...fast])).json;
  await a.close();
  assert.deepEqual(r100.widths.rows.map((r) => [r.width, r.status]), [[10, 'served'], [100, 'served'], [200, 'refused'], [500, 'refused'], [1000, 'refused'], [5000, 'not read'], [10000, 'not read']]);
  assert.deepEqual([r100.widths.widestServed, r100.widths.firstRefused], [100, 200]);
  const b = await capped(200);
  const t200 = await run([b.url, ...fast]);
  await b.close();
  assert.match(t200.out, /widest served: 200 blocks; narrowest refused: 500 blocks \[\d\]\./);
});

test('a refusal can quote a limit below a width that served', async (t) => {
  const endpoint = await mock((method, params) => {
    if (method !== 'eth_getLogs') return;
    const { fromBlock, toBlock } = params[0];
    if (Number(toBlock) - Number(fromBlock) + 1 > 200) {
      return { error: { code: -32602, message: 'This plan limits log queries to a 75 block range' } };
    }
  });
  t.after(() => endpoint.close());
  const { out } = await run([endpoint.url, ...fast]);
  assert.match(out, /widest served: 200 blocks; narrowest refused: 500 blocks \[\d\]\.$/m);
  assert.match(out, /This plan limits log queries to a 75 block range/);
  assert.doesNotMatch(out, /The cap is/);
});

test('a short state window shows in blocks and in time', async () => {
  const m = await mock((method, params) => {
    if (method === 'eth_call' && TIP - Number(params[1]) > 126) return { error: { code: -32000, message: 'missing trie node' } };
  });
  const { json: rep } = await run([m.url, '--json', '--repeat', '1', ...fast]);
  const text = await run([m.url, '--repeat', '1', ...fast]);
  await m.close();
  assert.deepEqual([32, 64, 100, 128, 256].map((a) => row(rep, a).state[0].status), ['served', 'served', 'served', 'refused', 'refused'], '100 is 100 behind a fresh tip');
  assert.equal(row(rep, 128).seconds, 256);
  assert.match(text.out, /\n≈4 min +128 +128 +19,999,892 +- +refused \[1\]/);
});

test('any chain works: state without a contract, logs only with --address', async () => {
  const sepolia = (method) => (method === 'eth_chainId' ? { result: '0xaa36a7' } : undefined);
  const m = await mock(sepolia);
  const { json: rep } = await run([m.url, '--json', '--repeat', '1', ...fast]);
  const text = await run([m.url, '--repeat', '1', ...fast]);
  const keyless = m.requests.slice();
  const withAddr = (await run([m.url, '--json', '--repeat', '1', '--address', TOKEN, ...fast])).json;
  await m.close();
  assert.equal(rep.chain, 11155111);
  assert.equal(rep.token, null);
  assert.deepEqual(rep.depth.map((r) => r.age), ALL);
  for (const r of rep.depth) {
    assert.deepEqual(r.logs, []);
    assert.equal(r.block, TIP - behind(r.age));
    assert.deepEqual(r.state.map((s) => [s.status, s.value]), [['served', hex(5_000_000 + r.block)]]);
  }
  assert.ok(keyless.every((q) => q.method !== 'eth_getLogs' && q.method !== 'eth_call'));
  assert.match(rep.widths.skipped, /pass --address/);
  assert.match(text.out, /logs are not checked/);
  assert.match(text.out, /eth_getLogs range: no contract on chain 11155111 to check logs against; pass --address/);
  assert.ok(withAddr.depth.filter((r) => !SHALLOW.includes(r.age)).every((r) => r.logs[0].status === 'served'));
  assert.equal(withAddr.widths.widestServed, 10000);
});

test('an endpoint that is down or lagging is unknown; a history or range refusal is refused', () => {
  const status = (message, http = 200, code = -32000) => classifyError({ code, message }, http).status;
  for (const m of ['Service temporarily unavailable', 'service unavailable', 'upstream not available', 'backend unavailable, try again', 'internal error'])
    assert.equal(status(m, 503), 'failed', m);
  for (const m of ['missing trie node abc', 'historical state 0xabc is not available', 'required historical state unavailable (reexec=128)',
    'state is not available', 'Archive requests need a token of your own', 'block range is too large', 'exceeds max block range 10000', 'eth_getLogs is limited to 100 blocks'])
    assert.equal(status(m), 'refused', m);
  for (const m of ['Too Many Requests', '25/second request limit reached', 'Monthly capacity limit exceeded'])
    assert.equal(status(m), 'throttled', m);
});

test('a key in the hostname never appears in output', async () => {
  const key = '0123456789abcdef0123456789abcdef';
  const out = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, `http://${key}.rpc.invalid/`, '--timeout', '5']);
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('close', () => resolve(text));
  });
  assert.ok(!out.includes(key.slice(0, 8)), out);
  assert.ok(out.includes('[hidden].rpc.invalid'), out);
});

// Modelled on real refusals, reworded so they quote no provider. The
// expected label was decided from each message alone.
const SAVED = [
  ['refused', 400, 27, 'Unknown state. The first state here is 1'],
  ['refused', 400, 35, 'a range over 100 blocks is not supported without a paid plan'],
  ['refused', 200, -32000, 'method not available'],
  ['refused', 403, -32602, 'Archive requests need a token of your own. See https://www.example.com/tokens'],
  ['refused', 200, -32005, 'Log response is over the size limit. The maximum number of blocks per request is 1000'],
  ['refused', 200, -32601, 'only recent blocks are served here (the last 1024). Sign up at example.com for archive access.'],
  ['refused', 200, -32001, 'Block range too large: your plan allows 50 blocks at most. Upgrade at https://example.com/plans for more.'],
  ['refused', 200, -32601, 'Method not available on your plan: eth_getBlockReceipts. Upgrade at https://example.com/plans for every method.'],
  ['refused', 200, -32002, 'without a key, only recent blocks are served; block 123456789 is older than the 10000 allowed'],
  ['refused', 403, -32601, 'rpc method is not whitelisted'],
  ['refused', 400, -32602, 'block range is greater than the 2000 allowed'],
  ['refused', 200, -32000, 'exceeds the maximum block range of 50000'],
  ['refused', 400, -32600, 'eth_getLogs requests may cover up to a 10 block range. This block range would work: [0x100, 0x109]'],
  ['refused', 200, -32602, 'invalid argument 0: block range exceeds maximum 500'],
  ['refused', 400, -32602, { message: 'query exceeds block range limit', data: 'ask for a smaller block range; the getLogs span is capped here' }],
  ['refused', 200, -32602, { message: 'invalid params', data: 'Block range too large: 9000 blocks at most without a key. Try [0x100, 0x2427], or use a key for more.' }],
  ['refused', 200, -32602, 'eth_getLogs is limited to a range of 0 to 50 blocks'],
  ['refused', 200, -32602, 'this request exceeds the allowed range or size; make it narrower'],
  ['refused', 200, -32600, 'Method eth_getBlockReceipts not allowed'],
  ['refused', 200, -32000, 'historical state b08f82326a37f747aa1e213b0889b393628496029ec7ec3521198c86c736e251 is not available'],
  ['refused', 200, -32000, 'missing trie node c4f2da333527659c550cd57f4c6782689ce12cc50123caeb8565f65f7359a5dc (path ) state 0x1234567890abcdef1234567890abcdef is not available, not found'],
  ['refused', 200, -32000, 'requested logs are not available on this plan'],
  ['refused', 403, -32000, 'debug calls are not included in your current plan'],
  ['throttled', 429, -32005, 'Rate limit exceeded. See https://example.com/plans for a bigger plan'],
  ['throttled', 429, -32029, 'Too Many Requests. Use an API key or write to us for a higher rate limit'],
  ['throttled', 429, -32011, 'request limit reached'],
  ['throttled', 429, -32000, 'This request was rate-limited because public traffic is high. A free account or a paid plan gets more throughput'],
  ['throttled', 200, -32001, 'You have reached the usage limit for this plan. Upgrade here to go on: https://www.example.com/#plans'],
  ['throttled', 429, -32005, 'Rate limit exceeded on this public endpoint. Make a free account at https://example.com for a private one.'],
  ['failed', 200, -32005, 'limit exceeded'],
  ['failed', 200, -32602, 'block range extends beyond current head block'],
  ['failed', 200, -32000, 'invalid block range params'],
  ['failed', 200, -32000, 'block 25619480 is beyond the latest block 25619470 of this node, retry later'],
];

test('reworded refusals get the labels read from their messages', () => {
  for (const [want, httpStatus, code, msg] of SAVED) {
    const err = typeof msg === 'string' ? { code, message: msg } : { code, ...msg };
    assert.equal(classifyError(err, httpStatus).status, want, JSON.stringify(msg));
  }
});

test('a refusal sent as HTTP 429 in a plain body is a refusal, keeps its text, and does not stop the run', async () => {
  const m = await mock((method, params) => {
    if (method !== 'eth_getLogs') return;
    const f = params[0];
    if (Number(f.toBlock) - Number(f.fromBlock) + 1 > 100) return { http: 429, raw: '{"code":8, "message":"public eth_getLogs is limited to 100 blocks", "details":[]' };
  });
  const { json: rep } = await run([m.url, '--json', ...fast]);
  const plain = await mock((method) => {
    if (method === 'eth_getBlockReceipts' || method === 'eth_call') return { http: 401, raw: 'Only core evm requests are allowed.' };
    if (method === 'eth_getLogs') return { http: 429, raw: 'error code: 1015\n' };
  });
  const r2 = (await run([plain.url, '--json', '--repeat', '1', ...fast])).json;
  await m.close(); await plain.close();
  assert.deepEqual(rep.widths.rows.map((r) => [r.width, r.status]), [[10, 'served'], [100, 'served'], [200, 'refused'], [500, 'refused'], [1000, 'refused'], [5000, 'not read'], [10000, 'not read']]);
  assert.equal(width(rep, 1000).message, 'public eth_getLogs is limited to 100 blocks');
  assert.equal(rep.stopped, undefined);
  assert.deepEqual([row(r2, 100).state[0].status, row(r2, 100).state[0].message], ['failed', 'HTTP 401, not a JSON-RPC answer: Only core evm requests are allowed.'], 'unexplained, so unknown, with its text');
  assert.equal(row(r2, 100).logs[0].status, 'throttled');
  assert.match(row(r2, 100).logs[0].message, /error code: 1015/);
});

test('ages are measured from the true tip while the chain keeps growing', async () => {
  let m;
  const latest = [];
  m = await mock((method, params, s, n) => {
    if (method === 'eth_getBlockByNumber' && params[0] === 'latest') latest.push({ n, tip: TIP + n });
  }, { tip: () => TIP + m.requests.length });
  const { json: rep } = await run([m.url, '--json', '--repeat', '1', ...fast]);
  await m.close();
  const start = latest[0].tip;
  assert.equal(rep.tip, start);
  assert.equal(rep.head, start - 20);
  for (const a of NEAR) {
    const r = row(rep, a);
    const call = m.requests.findIndex((q) => q.method === 'eth_call' && q.params[1] === hex(r.block));
    const before = latest.find((l) => l.n === call);
    assert.ok(before, `the state read at ${a} comes right after a read of the latest block`);
    assert.equal(r.block, before.tip - a);
    assert.deepEqual([r.distance, r.seconds], [a, 2 * a]);
  }
  const lastTip = latest.at(-1).tip;
  assert.ok(lastTip > start + 4, 'the chain grew during the run');
  for (const a of AGES) {
    const r = row(rep, a);
    assert.equal(r.block, start - 20 - a);
    assert.deepEqual([r.distance, r.seconds], [lastTip - r.block, 2 * (lastTip - r.block)]);
  }
  assert.deepEqual([row(rep, 'year').block, row(rep, 'year').distance], [lastTip - YEAR, YEAR]);
});

// Turn on extra bits, lowest first, until the bloom has `total` bits set.
function bloomWith(total) {
  const bytes = Buffer.from(BLOOM.slice(2), 'hex');
  let set = 6;
  for (let i = 255; i >= 0 && set < total; i--) for (let b = 0; b < 8 && set < total; b++) {
    if (!(bytes[i] & (1 << b))) { bytes[i] |= 1 << b; set++; }
  }
  return '0x' + bytes.toString('hex');
}

test('an empty answer under a crowded bloom says it cannot tell', async () => {
  const { bloomFalseMatch } = await import('./rpcreach.mjs');
  assert.equal(typeof bloomFalseMatch, 'function');
  // (bits / 2048) ** 6, worked out by hand: 6 bits about 6.3e-16, 950 bits 0.996%, 951 bits 1.003%, 2048 bits 1.
  assert.deepEqual([6, 950, 951, 2048].map((n) => bloomFalseMatch(bloomWith(n)).bits), [6, 950, 951, 2048]);
  assert.ok(Math.abs(bloomFalseMatch(bloomWith(6)).chance - 6.32e-16) < 1e-17);
  assert.ok(Math.abs(bloomFalseMatch(bloomWith(950)).chance - 0.009962) < 1e-6);
  assert.ok(Math.abs(bloomFalseMatch(bloomWith(951)).chance - 0.010025) < 1e-6);
  assert.equal(bloomFalseMatch(bloomWith(2048)).chance, 1);
  const blooms = { [TIP - 100]: bloomWith(6), [HEAD - 1000]: bloomWith(950), [HEAD - 10000]: bloomWith(951), [HEAD - 100000]: bloomWith(2048) };
  const m = await mock((method, params, s) => {
    if (method === 'eth_getBlockByNumber' && blooms[Number(params[0])]) {
      const r = standard(method, params, s);
      return { result: { ...r.result, logsBloom: blooms[Number(params[0])] } };
    }
    if (method === 'eth_getLogs' && blooms[Number(params[0].fromBlock)] && params[0].fromBlock === params[0].toBlock) return { result: [] };
  });
  const { json: rep } = await run([m.url, '--json', '--repeat', '1', ...fast]);
  await m.close();
  const cell = (a) => row(rep, a).logs[0];
  assert.deepEqual([100, 1000, 10000, 100000].map((a) => cell(a).status), ['empty', 'empty', 'unclear', 'unclear']);
  assert.match(cell(1000).message, /bloom says it has this token's Transfer logs/);
  assert.match(cell(10000).message, /^can't tell whether logs exist here: the header bloom has 951 of 2048 bits set, so it matches by chance 1\.0% of the time$/);
  assert.match(cell(100000).message, /2048 of 2048 bits set, so it matches by chance 100\.0%/);
});

test('an empty answer is unclear, not missing logs, when the block has none or its bloom is unusable', async () => {
  const quiet = await mock(undefined, { hasLogs: (n) => n > HEAD - 5000 });
  const { json: a } = await run([quiet.url, '--json', ...fast]);
  await quiet.close();
  assert.deepEqual(statuses(row(a, 1000).logs), ['served', 'served', 'served']);
  assert.deepEqual(statuses(row(a, 100000).logs), ['unclear', 'unclear', 'unclear']);
  assert.match(row(a, 100000).logs[0].message, /no logs to test with/);

  const noBloom = await mock((method, params, s) => {
    if (method === 'eth_getLogs' && Number(params[0].toBlock) < HEAD - 5000) return { result: [] };
    if (method !== 'eth_getBlockByNumber' || params[0] === 'latest') return;
    const { logsBloom, ...rest } = standard(method, params, s).result;
    return { result: rest };
  });
  const { json: b } = await run([noBloom.url, '--json', ...fast]);
  await noBloom.close();
  assert.deepEqual(statuses(row(b, 1000).logs), ['served', 'served', 'served']);
  assert.deepEqual(statuses(row(b, 100000).logs), ['unclear', 'unclear', 'unclear']);
  assert.match(row(b, 100000).logs[0].message, /no usable bloom/);
});

// Block times change during the year: 2 s a block up to block 30,000,000, then 0.2 s.
// Tip 60,000,020 is 6,000,004 s past block 30,000,000, so the other 25,535,996 s of the
// year are 12,767,998 two-second blocks: block 17,232,002. Three days is 129,600 of them.
test('a year is found by timestamp, within three days, when block times change', async () => {
  const TIP2 = 60_000_020;
  const ts = (n) => 1_600_000_000 + (n <= 30_000_000 ? 2 * n : 60_000_000 + Math.floor((n - 30_000_000) / 5));
  const kinked = (method, params, s) => {
    if (method !== 'eth_getBlockByNumber') return;
    const r = standard(method, params, s);
    return { result: { ...r.result, timestamp: hex(ts(Number(r.result.number))) } };
  };
  const m = await mock(kinked, { tip: () => TIP2 });
  const { json: rep } = await run([m.url, '--json', '--repeat', '1', ...fast]);
  const text = await run([m.url, '--repeat', '1', ...fast]);
  await m.close();
  const y = row(rep, 'year');
  assert.ok(Math.abs(y.block - 17_232_002) <= 129_600, `year row at ${y.block}`);
  assert.equal(y.seconds, ts(TIP2) - ts(y.block), 'the real age is printed');
  assert.ok(Math.abs(y.seconds - 365 * 86400) <= 3 * 86400);
  const searched = m.requests.slice(0, m.requests.length / 2).filter((q) => q.method === 'eth_getBlockByNumber' && q.params[0] !== 'latest' && Number(q.params[0]) < TIP2 - 2_000_020);
  assert.ok(searched.length >= 1 && searched.length <= 8, `${searched.length} header reads to place the year`);
  assert.match(text.out, /\n36[2-8] days +[\d,]+ +a year +/);

  const young = await mock(undefined, { tip: () => 1_000_020 });
  const yr = (await run([young.url, '--json', '--repeat', '1', ...fast])).json;
  await young.close();
  assert.deepEqual(yr.skipped.map((x) => x.label), ['2,000,000', 'a year']);
  assert.equal(yr.skipped[0].why, 'older than the chain');
  assert.match(yr.skipped[1].why, /^couldn't be placed: the oldest block reached, [\d,]+, is \d+ days old; the chain may be younger than a year$/);
});

test('a range refused for history is not called a range cap and spends no narrowing reads', async () => {
  const m = await mock((method, params) => {
    const f = params[0];
    if (method === 'eth_getLogs' && f.fromBlock !== f.toBlock && Number(f.toBlock) - Number(f.fromBlock) + 1 > 5000) return { error: { code: -32000, message: 'requested logs are older than this node keeps' } };
  });
  const { json: rep } = await run([m.url, '--json', ...fast]);
  const text = await run([m.url, ...fast]);
  await m.close();
  assert.deepEqual(rep.widths.rows.map((r) => [r.width, r.status]), [[10, 'served'], [100, 'served'], [1000, 'served'], [5000, 'served'], [10000, 'refused']]);
  assert.equal(rep.widths.stoppedByHistory, true);
  assert.match(text.out, /stopped by the history limit; no range cap seen up to 5,000 blocks\./);
  assert.doesNotMatch(text.out, /real cap/);
});

test('a refused shallow state read is tried twice more, each from a fresh tip', async () => {
  let m, refusedAt128 = 0;
  let lastTip = 0;
  m = await mock((method, params, s) => {
    if (method === 'eth_getBlockByNumber' && params[0] === 'latest') lastTip = s.tip();
    if (method === 'eth_call' && lastTip - Number(params[1]) === 128 && refusedAt128++ < 2) return { error: { code: -32000, message: 'missing trie node' } };
  }, { tip: () => TIP + m.requests.length });
  const { json: rep } = await run([m.url, '--json', ...fast]);
  const calls = m.requests.map((q, i) => ({ q, i })).filter(({ q }) => q.method === 'eth_call');
  refusedAt128 = 0;
  const text = await run([m.url, ...fast]);
  await m.close();
  assert.deepEqual(statuses(row(rep, 128).state), ['refused', 'refused', 'served']);
  assert.deepEqual(statuses(row(rep, 32).state), ['served'], 'served the first time, so not repeated');
  const at128 = calls.filter(({ i, q }) => {
    const prev = m.requests[i - 1];
    return prev.method === 'eth_getBlockByNumber' && prev.params[0] === 'latest' && (TIP + i) - Number(q.params[1]) === 128;
  });
  assert.equal(at128.length, 3, 'each try counts back from the latest block read just before it');
  assert.equal(new Set(at128.map(({ q }) => q.params[1])).size, 3, 'three different blocks, as the chain grew');
  assert.match(text.out, /refused 2 of 3 \[\d\]; served 1 of 3/);
});

test('an unchanged state value is flagged only at 10,000 blocks and older', async () => {
  const m = await mock((method) => (method === 'eth_call' ? { result: word(5) } : undefined));
  const { json: rep } = await run([m.url, '--json', '--repeat', '1', ...fast]);
  const text = await run([m.url, '--repeat', '1', ...fast]);
  await m.close();
  assert.deepEqual(rep.depth.filter((r) => r.sameAsRecent).map((r) => r.age), [10000, 100000, 2000000, 'year']);
  assert.equal(text.out.split('(same value as at 100 blocks)').length - 1, 4);
});

test('a run where everything is refused stays within the stated maximum', async () => {
  const m = await mock((method) => {
    if (method === 'eth_call' || method === 'eth_getLogs') return { error: { code: -32000, message: 'missing trie node' } };
  }, { hasLogs: () => false });
  const { json: rep } = await run([m.url, '--json', ...fast]);
  await m.close();
  assert.equal(rep.sent, m.requests.length);
  assert.ok(rep.sent <= 90, `${rep.sent} requests`);
  for (const a of [32, 64, 100, 128, 256]) assert.deepEqual(statuses(row(rep, a).state), ['refused', 'refused', 'refused']);
});

// A chain whose blocks went from 2 s to 0.2 s at block `kink`, tip 60,000,020.
// Headers older than `headers` are refused; state older than `state` is refused;
// Multicall3 has code from block `multicall`.
const TIP3 = 60_000_020;
function sped({ kink, headers, state = 0, multicall = 1 }) {
  const ts = (n) => 1_600_000_000 + (n <= kink ? 2 * n : 2 * kink + (n - kink) / 5);
  const handle = (method, params, s) => {
    if (method === 'eth_getBlockByNumber') {
      const n = params[0] === 'latest' ? TIP3 : Number(params[0]);
      if (n < headers) return { error: { code: -32000, message: `pruned history unavailable, earliest available ${headers}` } };
      return { result: { ...standard(method, params, s).result, timestamp: hex(Math.floor(ts(n))) } };
    }
    if (method === 'eth_call') {
      const n = Number(params[1]);
      if (n < state) return { error: { code: -32000, message: 'missing trie node' } };
      if (params[0].to === MULTICALL3) return { result: n < multicall ? '0x' : word(Math.floor(ts(n))) };
    }
  };
  return { ts: (n) => Math.floor(ts(n)), handle };
}
const multicallReads = (m) => m.requests.filter((q) => q.method === 'eth_call' && q.params[0].to === MULTICALL3);

// Kink at 40,000,000: the last 20,000,020 blocks are 4,000,004 s, so the other
// 27,535,996 s of the year are 13,767,998 two-second blocks: block 26,232,002.
test('old headers refused but old state served: the year is placed by Multicall3 time', async () => {
  const c = sped({ kink: 40_000_000, headers: 50_000_000 });
  const m = await mock(c.handle, { tip: () => TIP3 });
  const { json: rep } = await run([m.url, '--json', ...fast]);
  const text = await run([m.url, ...fast]);
  await m.close();
  const y = row(rep, 'year');
  assert.ok(y, 'the year row is there');
  assert.ok(Math.abs(y.block - 26_232_002) <= 129_600, `year row at ${y.block}`);
  assert.equal(y.seconds, c.ts(TIP3) - c.ts(y.block));
  assert.deepEqual([y.header, y.timeFrom], ['refused', 'Multicall3']);
  assert.deepEqual(statuses(y.logs), ['served', 'served', 'served']);
  assert.deepEqual(statuses(y.state), ['served', 'served', 'served']);
  assert.ok(multicallReads(m).every((q) => Number(q.params[1]) < 50_000_000), 'Multicall3 only where the header was refused');
  assert.ok(rep.sent <= 90);
  assert.match(text.out, /\(time from Multicall3's getCurrentBlockTimestamp\(\) at this block; the endpoint refused its header\)/);
});

test('old headers and old state both refused: the year row says so and is not read as no history', async () => {
  const c = sped({ kink: 40_000_000, headers: 50_000_000, state: 50_000_000 });
  const m = await mock(c.handle, { tip: () => TIP3 });
  const { json: rep } = await run([m.url, '--json', '--repeat', '1', ...fast]);
  const text = await run([m.url, '--repeat', '1', ...fast]);
  await m.close();
  assert.equal(row(rep, 'year'), undefined);
  assert.match(rep.skipped.at(-1).why, /^couldn't be placed: the endpoint refuses old headers and old state, so a year back couldn't be placed; logs weren't tried there \(header: refused -32000 pruned history unavailable, earliest available 50000000; state: refused -32000 missing trie node\)$/);
  assert.ok(!m.requests.some((q) => q.method === 'eth_getLogs' && Number(q.params[0].fromBlock) < 50_000_000), 'no year logs read');
  assert.match(text.out, /a year +couldn't be placed: the endpoint refuses old headers and old state/);
  assert.ok(rep.sent <= 90);
});

// Kink at 50,000,000: the last 10,000,020 blocks are 2,000,004 s, so the other
// 29,535,996 s are 14,767,998 two-second blocks: block 35,232,002.
test('Multicall3 not yet deployed at an early guess: the search moves forward and still places the year', async () => {
  const c = sped({ kink: 50_000_000, headers: 50_000_000, multicall: 32_000_000 });
  const m = await mock(c.handle, { tip: () => TIP3 });
  const { json: rep } = await run([m.url, '--json', '--repeat', '1', ...fast]);
  await m.close();
  assert.ok(multicallReads(m).some((q) => Number(q.params[1]) < 32_000_000), 'one guess landed before Multicall3 existed');
  const y = row(rep, 'year');
  assert.ok(y && Math.abs(y.block - 35_232_002) <= 129_600, `year row at ${y?.block}`);
  assert.ok(y.block >= 32_000_000);
  assert.equal(y.timeFrom, 'Multicall3');
  assert.ok(Math.abs(y.seconds - 365 * 86400) <= 3 * 86400);
});

test('with everything served the usual path is unchanged: headers only, 55 requests', async () => {
  const m = await mock(undefined, { tip: () => 40_000_020 });
  const { json: rep } = await run([m.url, '--json', ...fast]);
  await m.close();
  assert.equal(multicallReads(m).length, 0);
  assert.deepEqual([row(rep, 'year').block, row(rep, 'year').distance, row(rep, 'year').timeFrom], [40_000_020 - YEAR, YEAR, undefined]);
  assert.equal(rep.sent, 55);
});
