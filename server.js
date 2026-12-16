'use strict';
/*
  P2 SERVER - Stage 2 (listener + accepter for ONE account)
  - Listens to every P2P.me order and who accepts it (as in stage 1), and measures how fast this machine reaches Base.
  - If SK, ACCOUNT and RELAY are set, it also accepts the SEND orders of that one account (see accepter.js). Without LIVE=1 it only does a dry run.
  - It never touches the payment ("slide to confirm"). The only secret it holds is SK (the server key), and only from the host's secret settings.
  Open the web address of this program on your phone to see the report. "Copy report" copies it as text.
*/
const http = require('http');
const WebSocket = require('ws');
const { createAccepter } = require('./accepter');

const DIAMOND = (process.env.DIAMOND || '0x4cad6eC90e65baBec9335cAd728DDC610c316368').toLowerCase();
const E1 = '0x558fb0ef', E2 = '0x724b4a73';                         // announcement of an order / an order accepted (first 4 bytes of the event id)
const BLK_MS = 200;
const PORT = Number(process.env.PORT || 8080);
const WS_URLS = (process.env.WS_URLS || 'wss://base-rpc.publicnode.com,wss://base.gateway.tenderly.co').split(',').map((s) => s.trim()).filter(Boolean);
const TARGETS = (process.env.TARGETS || 'Base sequencer=https://mainnet-sequencer.base.org,Base public=https://mainnet.base.org,publicnode=https://base-rpc.publicnode.com').split(',').map((s) => { const i = s.indexOf('='); return { n: s.slice(0, i).trim(), u: s.slice(i + 1).trim(), ms: [], cold: null, err: 0, last: '' }; }).filter((t) => t.n && t.u);
const MINE = {}; (process.env.MINE || '').split(',').forEach((s) => { const i = s.indexOf(':'); if (i > 0) MINE[s.slice(0, i).trim().toLowerCase()] = s.slice(i + 1).trim(); });   // optional: 0xaddress:Name,...
const NAMES = {}; (process.env.NAMES || '').split(',').forEach((s) => { const i = s.indexOf(':'); if (i > 0) NAMES[s.slice(0, i).trim().toLowerCase()] = s.slice(i + 1).trim(); });   // optional names for rivals
const KEEP_ORDERS = 400;
const ENV = process.env, num = (v, d) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) ? n : d; };
const pairs = (v, d) => String(v || d).split(',').map((s) => { const i = s.indexOf('='); return i > 0 ? { n: s.slice(0, i).trim(), u: s.slice(i + 1).trim() } : null; }).filter((x) => x && x.u);
const ACC = createAccepter({
  chain: num(ENV.CHAIN_ID, 8453), entry: ENV.ENTRY || undefined, diamond: ENV.DIAMOND || undefined, vault: ENV.VAULT || undefined, pm: ENV.PM || undefined,
  account: ENV.ACCOUNT || '', sk: ENV.SK || '', relay: (ENV.RELAY || '').trim(), live: ENV.LIVE === '1',
  minUsdc: num(ENV.MIN_USDC, 0), maxUsdc: num(ENV.MAX_USDC, 60), hourLimit: num(ENV.HOUR_LIMIT, 8), dayLimit: num(ENV.DAY_LIMIT, 30),
  tipWei: BigInt(Math.round(Math.max(0.001, Math.min(1, num(ENV.TIP_GWEI, 0.01))) * 1e9)),      // never above 1 gwei, whatever is typed
  fixedPriceWei: ENV.GAS_PRICE_WEI ? BigInt(ENV.GAS_PRICE_WEI) : undefined,                 // leave empty: the price is read from the network (only for tests)
  readUrls: String(ENV.READ_URLS || 'https://mainnet.base.org,https://base-rpc.publicnode.com,https://1rpc.io/base').split(',').map((x) => x.trim()).filter(Boolean),
  sendUrls: pairs(ENV.SEND_URLS, 'Base sequencer=https://mainnet-sequencer.base.org,Base public=https://mainnet.base.org,publicnode=https://base-rpc.publicnode.com')
});
const SECRET = String(ENV.SK || '').replace(/^0x/i, '').toLowerCase();
const scrub = (t) => { let o = String(t); if (SECRET.length >= 32) o = o.split(SECRET).join('[secret]'); return o; };
const T_START = Date.now();

const low = (s) => String(s || '').toLowerCase();
const med = (a) => { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
const pct = (a, p) => { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(b.length * p))]; };
const short = (a) => (a ? a.slice(0, 6) + '..' + a.slice(-4) : '-');
const nm = (a) => { const k = low(a); return (MINE[k] ? MINE[k] + ' (yours)' : NAMES[k] || short(a)); };
const hexN = (x) => { try { const n = parseInt(x, 16); return Number.isFinite(n) ? n : null; } catch (e) { return null; } };
const word = (d, i) => parseInt(d.substr(i * 64, 64) || '0', 16);
const fmt = (n, u) => (n == null ? '-' : Math.round(n) + (u || ' ms'));
const hhmm = (t) => new Date(t).toISOString().slice(11, 19) + ' UTC';

/* ---------- state ---------- */
const ORD = new Map();                       // id -> { id, kind, usdc, annBn, t1, seen:{src:t}, e2:{bn,by,t,src} }
const FEEDS = WS_URLS.map((u) => ({ u, host: (u.match(/^wss?:\/\/([^\/]+)/) || [0, u])[1], status: 'connecting', connects: 0, errors: 0, msgs: 0, last: 0, e1: 0, first: 0, behind: [], head: 0, lastErr: '' }));
const BLK = { n: 0, t: 0 };
const WHERE = { text: 'not asked yet' };

function ingest(src, r) {
  if (!r || r.removed || !Array.isArray(r.topics) || r.topics.length !== 3) return;
  if (low(r.address) !== DIAMOND) return;
  const t0 = low(r.topics[0]).slice(0, 10), id = parseInt(r.topics[1], 16), bn = hexN(r.blockNumber), now = Date.now();
  if (!(id > 0 && id < 1e9 && bn > 0)) return;
  const who = '0x' + low(r.topics[2]).slice(-40);
  if (t0 === E1) {
    let o = ORD.get(id);
    if (!o) {
      const d = String(r.data || '').replace(/^0x/, ''), w14 = d.length >= 15 * 64 ? word(d, 14) : -1;
      o = { id, kind: w14 === 1 || w14 === 2 ? 'Send' : w14 === 0 ? 'Receive' : '?', usdc: word(d, 2) / 1e6, annBn: bn, t1: now, seen: {}, e2: null, to: who };
      ORD.set(id, o);
      if (ORD.size > KEEP_ORDERS) ORD.delete(ORD.keys().next().value);
    }
    if (o.seen[src.host] == null) { o.seen[src.host] = now; src.e1++; }
    if (ACC.on && !o.mine && who === low(ENV.ACCOUNT)) {                  // the announcement for the account this server works for: the first feed that brings it starts the accept
      o.mine = true;
      let age = null; try { const bt = r.blockTimestamp ? parseInt(r.blockTimestamp, 16) : 0; if (bt > 1.6e9 && bt < 4e9) age = now - bt * 1000; } catch (e) {}
      ACC.onOrder({ id, kind: o.kind, usdc: o.usdc, to: who, annBn: bn }, { src: src.host, age });
    }
  } else if (t0 === E2) {
    const o = ORD.get(id);
    if (o && !o.e2) o.e2 = { bn, by: who, t: now, src: src.host };
    if (ACC.on) ACC.onAccepted(id, who, bn);
  }
}

/* ---------- feeds (WebSocket) ---------- */
function startFeed(f) {
  let ws, ping, backoff = 1000;
  const open = () => {
    f.status = 'connecting';
    try { ws = new WebSocket(f.u, { handshakeTimeout: 10000 }); } catch (e) { f.lastErr = String(e.message || e); return retry(); }
    ws.on('open', () => {
      f.status = 'LIVE'; f.connects++; backoff = 1000;
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: ['logs', { address: DIAMOND }] }));
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_subscribe', params: ['newHeads'] }));
      clearInterval(ping); ping = setInterval(() => { try { ws.ping(); } catch (e) {} }, 20000);
    });
    ws.on('message', (buf) => {
      f.msgs++; f.last = Date.now();
      let j; try { j = JSON.parse(buf.toString()); } catch (e) { return; }
      if (j && j.error) { f.lastErr = JSON.stringify(j.error).slice(0, 120); return; }
      const p = j && j.params && j.params.result; if (!p) return;
      if (p.topics) ingest(f, p);
      else if (p.number) { const n = hexN(p.number); if (n) { f.head = n; if (n > BLK.n) { BLK.n = n; BLK.t = Date.now(); } } }
    });
    ws.on('error', (e) => { f.errors++; f.lastErr = String(e && e.message || e).slice(0, 120); });
    ws.on('close', () => { f.status = 'reconnecting'; clearInterval(ping); retry(); });
  };
  const retry = () => { setTimeout(open, backoff); backoff = Math.min(30000, backoff * 2); };
  open();
}

/* ---------- network check (like: curl eth_chainId x 20) ---------- */
async function oneCall(u) {
  const t = process.hrtime.bigint();
  const res = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', signal: AbortSignal.timeout(8000) });
  await res.arrayBuffer();
  return { ms: Number(process.hrtime.bigint() - t) / 1e6, code: res.status };
}
async function netCheck() {
  for (const t of TARGETS) {
    const ms = [];
    try {
      for (let i = 0; i < 21; i++) {
        const r = await oneCall(t.u);
        t.last = 'http ' + r.code;
        if (i === 0) t.cold = r.ms; else ms.push(r.ms);
        await new Promise((ok) => setTimeout(ok, 120));
      }
      t.err = 0;
    } catch (e) { t.err++; t.last = String(e && e.message || e).slice(0, 80); }
    if (ms.length) t.ms = ms;
  }
}
async function whereAmI() {
  try { const r = await fetch('https://ipinfo.io/json', { signal: AbortSignal.timeout(6000) }); const j = await r.json(); WHERE.text = [j.city, j.region, j.country].filter(Boolean).join(', ') + (j.org ? ' (' + j.org + ')' : ''); }
  catch (e) { WHERE.text = 'could not ask (' + String(e && e.message || e).slice(0, 60) + ')'; }
}

/* ---------- report ---------- */
function feedStats() {
  // for every order: who was first, and how many ms behind the first each other feed was
  for (const f of FEEDS) { f.first = 0; f.behind = []; }
  for (const o of ORD.values()) {
    const hs = Object.keys(o.seen); if (!hs.length) continue;
    const tf = Math.min.apply(null, hs.map((h) => o.seen[h]));
    for (const f of FEEDS) { const t = o.seen[f.host]; if (t == null) continue; if (t === tf) f.first++; f.behind.push(t - tf); }
  }
}
function report() {
  feedStats();
  const L = [], now = Date.now();
  L.push('P2 SERVER (stage 2) · ' + hhmm(now) + ' · running ' + Math.round((now - T_START) / 60000) + ' min · node ' + process.version);
  L.push(ACC.on ? (ENV.LIVE === '1' ? 'ACCEPTING is ON (LIVE) for one account. Payment is never touched.' : 'DRY RUN: it builds and checks accepts but sends nothing. Payment is never touched.') : 'Listening only: it sends nothing and holds no keys. (' + ACC.why + ')');
  L.push('Server place: ' + WHERE.text);
  L.push('');
  L.push('1) HOW FAST THIS SERVER REACHES BASE (a small harmless question, 20 times, warm connection; your phone: sequencer about 305 ms)');
  let best = null;
  for (const t of TARGETS) {
    if (!t.ms.length) { L.push('  ' + t.n + ': no answer yet' + (t.last ? ' (' + t.last + ')' : '')); continue; }
    const m = med(t.ms); if (/sequencer/i.test(t.n)) best = m;
    L.push('  ' + t.n + ': best ' + fmt(Math.min.apply(null, t.ms)) + ' · middle ' + fmt(m) + ' · worst ' + fmt(Math.max.apply(null, t.ms)) + ' · first (cold) ' + fmt(t.cold) + ' · ' + t.ms.length + ' answers' + (t.err ? ' · errors ' + t.err : ''));
  }
  if (best != null) L.push('  VERDICT: ' + (best <= 40 ? 'GOOD - the sequencer answers in ' + fmt(best) + ' from here. A server here can get an accept into the next block.' : best <= 100 ? 'MEDIUM - ' + fmt(best) + '. Better than a phone, but test another region before paying for a long time.' : 'POOR - ' + fmt(best) + '. Not much better than a phone. Try another region.'));
  L.push('');
  L.push('2) FEEDS (orders heard from each node)');
  for (const f of FEEDS) L.push('  ' + f.host + ': ' + f.status + ' · messages ' + f.msgs + ' · orders told ' + f.e1 + ' · first ' + f.first + ' · behind the fastest (middle) ' + fmt(med(f.behind)) + ' · connects ' + f.connects + (f.errors ? ' · errors ' + f.errors : '') + (f.lastErr ? ' · last: ' + f.lastErr : ''));
  L.push('  newest block heard: ' + (BLK.n || '-') + (BLK.t ? ' (' + Math.round((now - BLK.t) / 1000) + ' s ago)' : ''));
  L.push('');
  const all = Array.from(ORD.values()), acc = all.filter((o) => o.e2 && o.e2.bn >= o.annBn);
  const off = acc.map((o) => o.e2.bn - o.annBn), ms = acc.map((o) => o.e2.t - o.t1);
  L.push('3) HOW FAST ORDERS ARE ACCEPTED BY EVERYONE (block +1 = the very next block = 200 ms after the announcement)');
  L.push('  orders heard ' + all.length + ' · accept seen for ' + acc.length + ' · Send ' + all.filter((o) => o.kind === 'Send').length + ' · Receive ' + all.filter((o) => o.kind === 'Receive').length);
  if (acc.length) {
    const h = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }; off.forEach((k) => { h[Math.min(5, k)]++; });
    L.push('  accepted in block +0: ' + h[0] + ' · +1: ' + h[1] + ' · +2: ' + h[2] + ' · +3: ' + h[3] + ' · +4: ' + h[4] + ' · +5 or later: ' + h[5]);
    L.push('  block distance: middle +' + med(off) + ' · fastest +' + Math.min.apply(null, off) + ' · slowest +' + Math.max.apply(null, off) + ' · time between the two messages here: middle ' + fmt(med(ms)) + ' · 90% under ' + fmt(pct(ms, 0.9)));
    L.push('  share accepted in +1 (the +200 ms group): ' + Math.round(100 * h[1] / acc.length) + '%  · in +2 or +3: ' + Math.round(100 * (h[2] + h[3]) / acc.length) + '%');
    const by = new Map(); acc.forEach((o) => { const k = low(o.e2.by); let r = by.get(k); if (!r) { r = { a: o.e2.by, n: 0, off: [], usdc: 0 }; by.set(k, r); } r.n++; r.off.push(o.e2.bn - o.annBn); r.usdc += o.usdc; });
    const rows = Array.from(by.values()).sort((a, b) => b.n - a.n).slice(0, 15);
    L.push('  WHO ACCEPTS (top ' + rows.length + '):');
    rows.forEach((r) => L.push('   ' + nm(r.a).padEnd(22) + ' ' + String(r.n).padStart(3) + ' orders · middle +' + med(r.off) + ' · fastest +' + Math.min.apply(null, r.off) + ' · ' + Math.round(r.usdc) + ' USDC · in +1: ' + r.off.filter((k) => k === 1).length));
  } else L.push('  (no accepted order seen yet - leave it running)');
  L.push('');
  L.push('4) LAST 15 ORDERS (newest last)');
  all.slice(-15).forEach((o) => L.push('  ' + o.id + ' · ' + o.kind + ' · ' + o.usdc.toFixed(2) + ' USDC · block ' + o.annBn + (o.e2 ? ' · accepted by ' + nm(o.e2.by) + ' in +' + (o.e2.bn - o.annBn) + ' (' + fmt(o.e2.t - o.t1) + ' here)' : ' · not accepted yet') + ' · heard first from ' + (Object.keys(o.seen).sort((a, b) => o.seen[a] - o.seen[b])[0] || '-')));
  L.push('');
  L.push(ACC.report());
  return scrub(L.join('\n'));
}
function page() {
  const body = report().replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="20"><title>P2 server</title>' +
    '<style>body{font:14px/1.4 system-ui;margin:10px;background:#fff;color:#111}pre{white-space:pre-wrap;word-break:break-word;font:12px/1.35 ui-monospace,monospace}button{font-size:18px;padding:10px 16px;border-radius:10px;border:0;background:#1d4ed8;color:#fff}</style>' +
    '<button onclick="navigator.clipboard.writeText(document.getElementById(\'r\').innerText).then(()=>this.textContent=\'Copied\')">Copy report</button><pre id="r">' + body + '</pre>';
}

if (require.main === module) {
  http.createServer((req, res) => {
    const p = (req.url || '/').split('?')[0];
    if (p === '/health') { res.writeHead(200); return res.end('ok'); }
    if (ENV.PAGE_KEY && (req.url || '').indexOf('k=' + encodeURIComponent(ENV.PAGE_KEY)) < 0) { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('This page needs its key: add ?k=YOURKEY to the address.'); }
    if (p === '/report') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(report()); }
    if (p === '/health') { res.writeHead(200); return res.end('ok'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page());
  }).listen(PORT, '0.0.0.0', () => console.log('P2 server on port ' + PORT + ' · accepter ' + (ACC.on ? (ENV.LIVE === '1' ? 'LIVE' : 'dry run') : 'off')));
  FEEDS.forEach(startFeed); ACC.start();
  whereAmI(); netCheck(); setInterval(netCheck, 10 * 60 * 1000);
  process.on('unhandledRejection', (e) => console.log('problem (kept running):', String(e && e.message || e).slice(0, 200)));
  process.on('uncaughtException', (e) => console.log('problem (kept running):', String(e && e.message || e).slice(0, 200)));
}
module.exports = { ingest, report, ORD, FEEDS, TARGETS, ACC };
