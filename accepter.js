'use strict';
/*
  ACCEPTER - Stage 2 (accepts ONE account's Send orders; never touches payment)

  What it does, in order, when an order is announced for the account:
    1. checks every limit (switches in the owner's contract, size limits, hourly/daily limits, is it ready),
    2. builds the accept (account.execute -> acceptOrder), paid by the fee contract with one of the owner's approvals,
    3. signs it with the SERVER KEY (a limited key the account allows to call the order contract only),
    4. sends it as a normal transaction from the server's own address (which is also the key's address) to several Base addresses at once.
  What it can NOT do: the "slide to confirm" (payment) is not part of this program. The server key cannot move money:
  the account lets it call the order contract only (checked on the chain), and this code only ever builds acceptOrder.
  Without LIVE=1 nothing is sent: it builds, signs and asks the chain "would this work?" and writes the answer in the report.
*/
const http = require('http');
const https = require('https');
const L = require('./lib');

const ZERO_ADDR = '0x' + '0'.repeat(40);
const HALF = 2n ** 63n;
const T_UOE = '0x' + L.kHex(Buffer.from('UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)'));
const T_REV = '0x' + L.kHex(Buffer.from('UserOperationRevertReason(bytes32,address,uint256,bytes)'));
const SEL = {
  policyFor: L.sel4('policyFor(address)'), approvals: L.sel4('approvals(address)'), registry: L.sel4('registry()'), cfg: L.sel4('cfg(address)'),
  maxCost: L.sel4('maxCostPerOp()'), balanceOf: '70a08231', getPerm: L.sel4('getPermissionsForSigner(address)')
};
const med = (a) => { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
const fmt = (n, u) => (n == null || !Number.isFinite(n) ? '-' : Math.round(n * 10) / 10 + (u || ' ms'));
const eth = (wei) => { const n = Number(wei) / 1e18; return n === 0 ? '0' : n >= 0.001 ? n.toFixed(5) : n.toPrecision(3); };
const hhmmss = (t) => new Date(t).toISOString().slice(11, 19);
const short = (a) => (a ? String(a).slice(0, 6) + '..' + String(a).slice(-4) : '-');
const hr = () => Number(process.hrtime.bigint()) / 1e6;

/* ---------- one small web client with connections that stay open ---------- */
const AG = {};
function agentFor(u) {
  const x = new URL(u), k = x.protocol + '//' + x.host;
  if (!AG[k]) AG[k] = new (x.protocol === 'https:' ? https : http).Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 8, timeout: 15000 });
  return AG[k];
}
function post(u, body, timeout) {
  return new Promise((resolve) => {
    const t0 = hr();
    let done = false; const fin = (o) => { if (!done) { done = true; o.ms = hr() - t0; resolve(o); } };
    try {
      const x = new URL(u), mod = x.protocol === 'https:' ? https : http;
      const req = mod.request({ method: 'POST', hostname: x.hostname, port: x.port || (x.protocol === 'https:' ? 443 : 80), path: x.pathname + x.search, agent: agentFor(u), headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: timeout || 4000 }, (res) => {
        const ch = []; res.on('data', (c) => ch.push(c)); res.on('end', () => fin({ status: res.statusCode, text: Buffer.concat(ch).toString('utf8') }));
        res.on('error', (e) => fin({ status: 0, text: 'error ' + String(e && e.message || e).slice(0, 60) }));
      });
      req.on('timeout', () => { fin({ status: 0, text: 'timeout' }); try { req.destroy(); } catch (e) {} });
      req.on('error', (e) => fin({ status: 0, text: 'error ' + String(e && e.message || e).slice(0, 60) }));
      req.setNoDelay(true); req.end(body);
    } catch (e) { fin({ status: 0, text: 'error ' + String(e && e.message || e).slice(0, 60) }); }
  });
}
let RID = 1;
async function rpc(u, method, params, timeout) {          // one JSON-RPC call; throws with .rpc and .data when the node answers with an error
  const r = await post(u, JSON.stringify({ jsonrpc: '2.0', id: RID++, method, params }), timeout);
  let j; try { j = JSON.parse(r.text); } catch (e) { const er = new Error('no readable answer (' + (r.status || r.text) + ')'); er.net = true; throw er; }
  if (Array.isArray(j)) j = j[0];
  if (j && j.error) { const er = new Error(String(j.error.message || 'error').slice(0, 160)); er.rpc = true; const d = j.error.data; er.data = typeof d === 'string' ? d : (d && typeof d.data === 'string' ? d.data : ''); throw er; }
  if (!j || !('result' in j)) { const er = new Error('empty answer'); er.net = true; throw er; }
  return j.result;
}

function clean(o) {                                      // a setting that is not given (undefined) must keep its built-in value, not wipe it
  const r = {}, addr = ['entry', 'diamond', 'vault', 'pm'];
  Object.keys(o || {}).forEach((k) => { const v = o[k]; if (v === undefined || v === null || (v === '' && addr.includes(k))) return; r[k] = v; });
  return r;
}

function createAccepter(opt) {
  const C = Object.assign({
    chain: 8453, entry: '0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789', diamond: '0x4cad6eC90e65baBec9335cAd728DDC610c316368',
    vault: '0x31ba966e074E0619c65Ea320ACA929796EBB98A3', pm: '0x450e25f3b8dc8ced4cc4f7c0742dae4a60cf1501',
    account: '', sk: '', relay: '', live: false, minUsdc: 0, maxUsdc: 60, hourLimit: 8, dayLimit: 30,
    tipWei: 10000000n, vg: 300000n, pvg: 60000n, cgBase: 800000n, txPad: 100000n,
    readUrls: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'], sendUrls: [], refreshMs: 4000, preflightMs: 30000, readyMaxAgeMs: 40000, pauseMs: 20 * 60 * 1000, now: () => Date.now()
  }, clean(opt));
  const now = C.now;
  const A = { on: false, why: '', addr: '', acct: L.low(C.account) };
  const ST = {
    vault: null, vaultAt: 0, appr: [], reg: null, regAt: 0, regAddr: '', maxCost: null, dep: null, depAt: 0, bal: null, nonce: null, senderAt: 0, price: null, priceAt: 0,
    pre: { ok: false, why: 'not checked yet', at: 0, info: '' }, rows: [], seen: new Set(), hour: [], day: [], bad: 0, pausedUntil: 0, pauseWhy: '', lastErr: '', refreshes: 0, lastSentNonce: -1, lastSentAt: 0, perm: null
  };
  const ROW_MAX = 60;
  const log = [], note = (m) => { log.push(hhmmss(now()) + ' ' + String(m).replace(/[0-9a-fA-F]{64}/g, (x) => x.slice(0, 8) + '..').slice(0, 300)); if (log.length > 80) log.shift(); };

  try {
    if (C.sk) { A.addr = L.low(L.addrOf(C.sk)); A.on = true; }
    else A.why = 'no server key set (SK): listening only';
    if (A.on && !/^0x[0-9a-fA-F]{40}$/.test(C.account || '')) { A.on = false; A.why = 'no account set (ACCOUNT): listening only'; }
    if (A.on && !/^[0-9a-fA-F]{64,200}$/.test(C.relay || '')) { A.on = false; A.why = 'no relay key set (RELAY): listening only'; }
  } catch (e) { A.on = false; A.why = 'the server key is not valid: ' + String(e && e.message || e).slice(0, 80); }

  const readU = () => C.readUrls;
  async function rd(method, params) {                    // try the read addresses in order
    let last;
    for (const u of readU()) { try { return await rpc(u, method, params); } catch (e) { if (e && e.rpc) throw e; last = e; } }
    throw last || new Error('no read address');
  }
  const host = (u) => { try { return new URL(u).host; } catch (e) { return String(u).slice(0, 30); } };
  const GOOD = {};
  async function rdAny(method, params, label) {           // for READS only: if one address answers with an error, ask the next one; remember the one that works
    const key = label || method, urls = readU().slice();
    if (GOOD[key] && urls.includes(GOOD[key])) { urls.splice(urls.indexOf(GOOD[key]), 1); urls.unshift(GOOD[key]); }
    let first;
    for (const u of urls) {
      try { const r = await rpc(u, method, params); GOOD[key] = u; return r; }
      catch (e) { if (!first) { first = e; first.where = key + ' @ ' + host(u); } }
    }
    throw first || new Error('no read address');
  }
  const ethCall = (to, data, label) => rdAny('eth_call', [{ to, data }, 'latest'], label);
  const w32 = (hex, i) => hex.slice(2 + i * 64, 2 + (i + 1) * 64);

  /* ---------- everything the accept needs, read from the chain (every few seconds) ---------- */
  function parseApprovals(hex) {
    const out = [], h = L.strip(hex), pm = L.strip(C.pm).toLowerCase();
    for (let i = 0; i + 154 <= h.length && out.length < 24; i += 154) {
      const e = h.slice(i, i + 154), after = parseInt(e.slice(0, 12), 16), until = parseInt(e.slice(12, 24), 16);
      if (Number.isFinite(after) && Number.isFinite(until)) out.push([after, until, '0x' + pm + e.slice(12, 24) + e.slice(0, 12) + e.slice(24)]);
    }
    return out;
  }
  async function refresh() {
    if (!A.on) return;
    try {
      const acct = L.addrW(C.account);
      const [pf, ap, bal, nonce, price] = await Promise.all([
        ethCall(C.vault, '0x' + SEL.policyFor + acct, 'policyFor'), ethCall(C.vault, '0x' + SEL.approvals + acct, 'approvals'),
        rdAny('eth_getBalance', [A.addr, 'latest'], 'balance'), rdAny('eth_getTransactionCount', [A.addr, 'pending'], 'counter'), rdAny('eth_gasPrice', [], 'gasPrice')]);
      if (typeof pf !== 'string' || pf.length < 2 + 64 * 16) throw new Error('the control contract does not answer like the owner\'s contract');
      const n = (i) => BigInt('0x' + w32(pf, i));
      ST.vault = { on: n(0) === 1n, paused: n(1) === 1n, feeMinS: n(6), directMinS: n(8) };
      const len = Number(BigInt('0x' + w32(ap, 1))); ST.appr = parseApprovals('0x' + ap.slice(2 + 128, 2 + 128 + len * 2)); ST.vaultAt = now();
      ST.bal = BigInt(bal); ST.nonce = Number(BigInt(nonce)); ST.senderAt = now(); ST.price = BigInt(price); ST.priceAt = now();
      if (!ST.regAddr) { const x = await ethCall(C.pm, '0x' + SEL.registry, 'registry'); if (/^0x[0-9a-f]{64}$/.test(x) && !/^0x0+$/.test(x)) ST.regAddr = '0x' + x.slice(26); }
      if (ST.maxCost == null) { const x = await ethCall(C.pm, '0x' + SEL.maxCost, 'maxCost'); if (/^0x[0-9a-f]{64}$/.test(x)) ST.maxCost = BigInt(x); }
      if (ST.regAddr) { const y = await ethCall(ST.regAddr, '0x' + SEL.cfg + acct, 'cfg'); if (/^0x[0-9a-f]{128}$/.test(y)) { ST.reg = { stopped: BigInt('0x' + y.slice(2, 66)) !== 0n, delayMs: Number(BigInt('0x' + y.slice(66, 130))) }; ST.regAt = now(); } }
      const d = await ethCall(C.entry, '0x' + SEL.balanceOf + L.addrW(C.pm), 'deposit'); if (/^0x[0-9a-f]{64}$/.test(d)) { ST.dep = BigInt(d); ST.depAt = now(); }
      ST.refreshes++; ST.lastErr = '';
    } catch (e) { ST.lastErr = ((e && e.where) ? e.where + ': ' : '') + String(e && e.message || e).slice(0, 120); }
  }
  async function probe() {                               // asks the owner's contract from EACH read address, so a bad address shows up by name
    if (!A.on) return;
    const acct = L.addrW(C.account), out = [];
    for (const u of readU()) {
      const t0 = Date.now(); let r = '';
      try { const a = await rpc(u, 'eth_call', [{ to: C.vault, data: '0x' + SEL.policyFor + acct }, 'latest'], 6000); r = (typeof a === 'string' && a.length >= 2 + 64 * 16) ? 'switches OK' : 'switches: answer too short'; }
      catch (e) { r = 'switches ERROR: ' + String(e && e.message || e).slice(0, 70); }
      try { const b = await rpc(u, 'eth_call', [{ to: C.vault, data: '0x' + SEL.approvals + acct }, 'latest'], 6000); r += ' · approvals ' + (typeof b === 'string' && b.length >= 2 + 128 ? 'OK' : 'short answer'); }
      catch (e) { r += ' · approvals ERROR: ' + String(e && e.message || e).slice(0, 70); }
      out.push(host(u) + ': ' + r + ' (' + (Date.now() - t0) + ' ms)');
    }
    ST.probe = { at: now(), lines: out };
  }

  /* ---------- the plan of one accept ---------- */
  function pickApproval() {
    const t = Math.floor(now() / 1000); let best = null;
    for (const a of ST.appr) if (a[0] + 60 < t && a[1] - 300 > t && (!best || a[1] > best[1])) best = a;
    return best;
  }
  function plan() {
    const price = C.fixedPriceWei != null ? BigInt(C.fixedPriceWei) : (ST.price || 0n), tip = BigInt(C.tipWei);
    const mf = (price * 3n > tip * 3n ? price * 3n : tip * 3n), tipOp = tip > mf ? mf : tip;
    const cg = BigInt(C.cgBase), vg = BigInt(C.vg), pvg = BigInt(C.pvg);
    return { mf, tipOp, cg, vg, pvg, need: (cg + vg * 3n + pvg) * mf, txGas: cg + vg + pvg + BigInt(C.txPad) };
  }
  function whyNot() {                                    // '' = may send now; else the plain reason
    if (!A.on) return A.why;
    const t = now();
    if (t < ST.pausedUntil) return 'paused: ' + ST.pauseWhy;
    if (!ST.vault || t - ST.vaultAt > C.readyMaxAgeMs) return 'the owner\'s contract could not be read just now' + (ST.lastErr ? ' (' + ST.lastErr + ')' : '');
    if (ST.vault.paused) return 'switched off for everyone (owner\'s app: paused)';
    if (!ST.vault.on) return 'switched off for this account (owner\'s app)';
    if (!ST.reg || t - ST.regAt > C.readyMaxAgeMs) return 'the stop switch of the fee contract could not be read just now';
    if (ST.reg.stopped) return 'the fee contract is switched OFF for this account (owner\'s app: stopped)';
    if (!pickApproval()) return ST.appr.length ? 'no fee approval is open right now (they ran out: make new approvals in the owner\'s app)' : 'no fee approvals for this account yet';
    const p = plan();
    if (ST.maxCost == null) return 'the fee contract limit has not been read yet';
    if (p.need > ST.maxCost) return 'the fee contract limit (' + eth(ST.maxCost) + ' ETH) is below what one accept reserves (' + eth(p.need) + ' ETH)';
    if (ST.dep == null || ST.dep * 10n < p.need * 11n) return 'the fee contract deposit is too low (' + (ST.dep == null ? '?' : eth(ST.dep)) + ' ETH, about ' + eth(p.need * 11n / 10n) + ' needed)';
    if (ST.bal == null || ST.bal * 10n < p.txGas * p.mf * 11n) return 'the server address has too little ETH (' + (ST.bal == null ? '?' : eth(ST.bal)) + ' ETH, about ' + eth(p.txGas * p.mf * 11n / 10n) + ' needed): send a little ETH to ' + A.addr;
    if (!ST.pre.ok || t - ST.pre.at > C.readyMaxAgeMs) return 'the account check says: ' + ST.pre.why;
    return '';
  }
  function buildOp(id, pre) {                            // a finished, signed account operation for this order
    const p = plan(), ap = pickApproval();
    const key = require('crypto').randomBytes(24).toString('hex');
    const inner = L.encAccept(id, '', C.relay), callData = L.encExec(C.diamond, inner);
    const op = {
      sender: C.account, nonce: '0x' + key + '0'.repeat(16), initCode: '0x', callData,
      callGasLimit: '0x' + p.cg.toString(16), verificationGasLimit: '0x' + p.vg.toString(16), preVerificationGas: '0x' + p.pvg.toString(16),
      maxFeePerGas: '0x' + p.mf.toString(16), maxPriorityFeePerGas: '0x' + p.tipOp.toString(16), paymasterAndData: pre ? '0x' + L.strip(pre) : ap[2], signature: '0x' + '00'.repeat(65)
    };
    op.signature = L.personalSign(L.userOpHash(op, C.entry, C.chain), C.sk);
    return { op, inner, p };
  }
  function guard(op, id) {                               // the last look before anything is signed into a transaction: it must be exactly the accept for this order, this account, this fee contract
    const d = L.decAccept(op.callData);
    if (!d || d.id !== id || d.enc !== '' || d.key !== C.relay || L.low(d.to) !== L.low(C.diamond) || L.low(op.sender) !== L.low(C.account)) throw new Error('blocked: not the expected accept');
    if (!/^0x[0-9a-f]{194}$/.test(L.low(op.paymasterAndData)) || L.low(op.paymasterAndData).slice(0, 42) !== L.low(C.pm)) throw new Error('blocked: fee data');
  }
  function mkTx(op, nonce, p) {
    const data = L.encHandleOps(op, A.addr);
    return L.rawTx1559({ chain: C.chain, nonce, tip: BigInt(C.tipWei) > p.mf ? p.mf : BigInt(C.tipWei), maxFee: p.mf, gas: p.txGas, to: C.entry, data }, C.sk);
  }
  function nextNonce() {
    let n = ST.nonce == null ? 0 : ST.nonce;
    if (ST.lastSentNonce >= 0 && now() - ST.lastSentAt < 8000 && ST.lastSentNonce + 1 > n) n = ST.lastSentNonce + 1;
    return n;
  }

  /* ---------- the check before anything is sent: would the EntryPoint take an operation from this key? ---------- */
  function parseSim(data) {
    const h = L.low(L.strip(data || ''));
    if (h.startsWith('e0cff05f')) {                      // ValidationResult
      const b = h.slice(8), off = parseInt(b.substr(0, 64), 16) * 2;
      const wd = (i) => BigInt('0x' + b.substr(off + i * 64, 64));
      return { ok: true, preOpGas: Number(wd(0)), prefund: wd(1), sigFailed: wd(2) !== 0n, validUntil: Number(wd(4)) };
    }
    if (h.startsWith('220266b6')) {                      // FailedOp(uint256,string)
      try { const b = h.slice(8), off = parseInt(b.substr(64, 64), 16) * 2, len = parseInt(b.substr(off, 64), 16); return { ok: false, reason: L.low(Buffer.from(b.substr(off + 64, len * 2), 'hex').toString('utf8')).slice(0, 140) }; } catch (e) { return { ok: false, reason: 'FailedOp' }; }
    }
    return { ok: false, reason: h ? 'unknown answer ' + h.slice(0, 20) : 'no answer' };
  }
  async function preflight() {
    if (!A.on) return;
    const ap = pickApproval();
    if (!ap || (ST.price == null && C.fixedPriceWei == null)) { ST.pre = { ok: false, why: ap ? 'waiting for the gas price' : 'no fee approval open', at: now(), info: '' }; return; }
    try {
      const { op } = buildOp(1, null);
      const u = readU();
      let res = null, err = null;
      for (const url of u) {
        try { await rpc(url, 'eth_call', [{ from: ZERO_ADDR, to: C.entry, data: L.encSimulate(op) }, 'latest']); err = new Error('the check did not revert as expected'); break; }
        catch (e) { if (e && e.rpc) { const r1 = parseSim(e.data || (/0x[0-9a-f]{8,}/i.exec(e.message) || [''])[0]); if (r1 && (r1.ok || !/^(no answer|unknown answer)/.test(r1.reason))) { res = r1; break; } } err = e; }
      }
      if (!res) { ST.pre = { ok: false, why: 'the check could not be asked (' + String(err && err.message || err).slice(0, 80) + ')', at: now(), info: '' }; return; }
      if (!res.ok) { ST.pre = { ok: false, why: res.reason + (/aa2[0-9]|aa3[0-9]/.test(res.reason) ? '' : ''), at: now(), info: '' }; note('check refused: ' + res.reason); return; }
      if (res.sigFailed) { ST.pre = { ok: false, why: 'the account does not accept the server key\'s signature yet (the key is not registered on the account)', at: now(), info: '' }; return; }
      ST.pre = { ok: true, why: '', at: now(), info: 'verification used about ' + res.preOpGas + ' gas, reserve ' + eth(res.prefund) + ' ETH' };
    } catch (e) { ST.pre = { ok: false, why: 'check error: ' + String(e && e.message || e).slice(0, 80), at: now(), info: '' }; }
  }

  /* ---------- an order arrives ---------- */
  function onOrder(o, meta) {                            // o = { id, kind, usdc, to }; called once per order, as early as possible
    try {
      if (!A.on || L.low(o.to) !== A.acct) return;
      const t0 = hr(), wall = now();
      if (ST.seen.has(o.id)) return; ST.seen.add(o.id); if (ST.seen.size > 500) ST.seen.delete(ST.seen.values().next().value);
      const row = { id: o.id, kind: o.kind, usdc: o.usdc, annBn: o.annBn, heard: wall, age: meta && meta.age, src: meta && meta.src, st: '', mode: C.live ? 'LIVE' : 'DRY', steps: {}, sends: [], tx: '', res: '', e2: null };
      ST.rows.push(row); if (ST.rows.length > ROW_MAX) ST.rows.shift();
      if (o.kind !== 'Send') { row.st = 'skipped: not a Send order (' + o.kind + ')'; return; }
      const vmin = ST.vault ? Number(ST.vault.feeMinS >= HALF ? 1e12 : ST.vault.feeMinS) / 1e6 : 1e12, lo = Math.max(C.minUsdc, vmin);
      if (o.usdc < lo) { row.st = 'skipped: under the minimum (' + lo + ' USDC' + (vmin > C.minUsdc ? ', the fee-contract limit of the owner\'s app' : '') + ')'; return; }
      if (o.usdc > C.maxUsdc) { row.st = 'skipped: over the maximum you set (' + C.maxUsdc + ' USDC)'; return; }
      const t = now(); ST.hour = ST.hour.filter((x) => t - x < 3600000); ST.day = ST.day.filter((x) => t - x < 86400000);
      if (ST.hour.length >= C.hourLimit) { row.st = 'skipped: hourly limit (' + C.hourLimit + ')'; return; }
      if (ST.day.length >= C.dayLimit) { row.st = 'skipped: daily limit (' + C.dayLimit + ')'; return; }
      const why = whyNot(); if (why) { row.st = 'skipped: ' + why; return; }
      if (ST.accepted && ST.accepted.has(o.id)) { row.st = 'skipped: already accepted by someone'; return; }
      ST.hour.push(t); ST.day.push(t);
      const dly = ST.reg && ST.reg.delayMs >= 10 && ST.reg.delayMs <= 2000 ? ST.reg.delayMs : 0;
      const go = () => doAccept(row, o, t0, dly);
      if (dly) setTimeout(go, dly); else go();
    } catch (e) { note('order error: ' + String(e && e.message || e).slice(0, 100)); }
  }
  function doAccept(row, o, t0, dly) {
    let built;
    try {
      if (ST.accepted && ST.accepted.has(o.id)) { row.st = 'skipped: already accepted by someone'; return; }
      built = buildOp(o.id); guard(built.op, o.id);
      row.steps.build = Math.round((hr() - t0) * 10) / 10; if (dly) row.steps.delay = dly;
      const nonce = nextNonce(), tx = mkTx(built.op, nonce, built.p);
      row.steps.sign = Math.round((hr() - t0) * 10) / 10; row.tx = tx.hash; row.nonce = nonce;
      if (!C.live) { row.st = 'built (dry run: nothing sent)'; dryCheck(row, built, o); return; }
      ST.lastSentNonce = nonce; ST.lastSentAt = now(); ST.nonce = Math.max(ST.nonce || 0, nonce + 1);
      row.st = 'sent'; const ts = hr();
      const targets = C.sendUrls.length ? C.sendUrls : C.readUrls.map((u) => ({ n: u, u }));
      Promise.all(targets.map((tg) => post(tg.u, JSON.stringify({ jsonrpc: '2.0', id: RID++, method: 'eth_sendRawTransaction', params: [tx.raw] }), 4000).then((r) => {
        let msg = ''; try { const j = JSON.parse(r.text); msg = j.error ? String(j.error.message || 'error').slice(0, 70) : (j.result ? 'ok' : r.text.slice(0, 60)); } catch (e) { msg = r.status ? 'http ' + r.status : r.text.slice(0, 50); }
        row.sends.push({ n: tg.n, ms: Math.round(r.ms), at: Math.round(hr() - t0), msg });
      }))).then(() => { row.steps.sendDone = Math.round(hr() - ts); if (!row.sends.some((s) => s.msg === 'ok' || /known|already/i.test(s.msg))) { row.st = 'NOT SENT: ' + row.sends.map((s) => s.n + ': ' + s.msg).join(' | ').slice(0, 160); failed('every address refused the transaction'); } });
      track(row, o);
    } catch (e) { row.st = 'error: ' + String(e && e.message || e).slice(0, 100); failed(row.st); }
  }
  async function dryCheck(row, built, o) {                // the dry run: ask the chain whether this accept would work right now
    const t = hr();
    try {
      const est = await rd('eth_estimateGas', [{ from: C.account, to: C.diamond, data: built.inner }]).then((x) => ({ ok: true, gas: parseInt(x, 16) }), (e) => ({ ok: false, why: String(e && e.message || e).slice(0, 90) }));
      row.steps.askChain = Math.round(hr() - t);
      const hop = await rd('eth_call', [{ from: A.addr, to: C.entry, data: L.encHandleOps(built.op, A.addr), gas: '0x' + built.p.txGas.toString(16) }, 'latest']).then(() => ({ ok: true }), (e) => ({ ok: false, why: String(e && e.message || e).slice(0, 90) }));
      const inner = await rd('eth_call', [{ from: C.entry, to: C.account, data: built.op.callData, gas: '0x' + built.p.cg.toString(16) }, 'latest']).then(() => ({ ok: true }), (e) => ({ ok: false, why: String(e && e.message || e).slice(0, 90) }));
      const low = est.ok && Number(built.p.cg) < est.gas;
      row.res = 'DRY RUN: the order itself ' + (est.ok ? 'would be accepted (about ' + est.gas + ' gas)' : 'is refused by the chain now: ' + est.why) + ' · the transaction ' + (hop.ok ? 'is valid' : 'is refused: ' + hop.why) +
        ' · the accept inside the op\'s own gas limit (' + built.p.cg + '): ' + (inner.ok ? 'works' : 'FAILS: ' + inner.why) + (low ? ' · WARNING: that limit is below the estimate' : '');
      row.st = est.ok && hop.ok && inner.ok && !low ? 'dry run OK' : 'dry run: see result';
    } catch (e) { row.res = 'dry run error: ' + String(e && e.message || e).slice(0, 80); }
  }
  function failed(why) {
    ST.bad++; ST.lastBadWhy = why;
    if (ST.bad >= 4) { ST.pausedUntil = now() + C.pauseMs; ST.pauseWhy = 'stopped itself for ' + Math.round(C.pauseMs / 60000) + ' minutes after ' + ST.bad + ' technical failures in a row (last: ' + String(why).slice(0, 80) + ')'; ST.bad = 0; note('AUTO-PAUSE: ' + ST.pauseWhy); }
  }

  /* ---------- what happened to it ---------- */
  async function track(row, o) {
    for (const wait of [700, 1300, 2500, 4500]) {
      await new Promise((r) => setTimeout(r, wait));
      try {
        const rc = await rd('eth_getTransactionReceipt', [row.tx]);
        if (!rc) continue;
        row.bn = parseInt(rc.blockNumber, 16); row.gas = parseInt(rc.gasUsed, 16);
        if (rc.status !== '0x1') { row.res = 'the transaction FAILED on the chain'; row.st = 'failed'; failed('the transaction failed on the chain'); return; }
        let ok = null;
        for (const lg of rc.logs || []) {
          if (L.low(lg.topics[0]) === T_UOE) { const d = L.strip(lg.data); ok = BigInt('0x' + d.slice(64, 128)) !== 0n; row.cost = BigInt('0x' + d.slice(128, 192)); }
          if (L.low(lg.topics[0]) === T_REV) row.revert = true;
        }
        ST.bad = 0;
        row.st = ok ? 'ACCEPTED by this server' : 'lost';
        row.res = ok ? 'accepted in block ' + row.bn + (o.annBn ? ' (+' + (row.bn - o.annBn) + ')' : '') + ' · gas cost paid by the fee contract ' + (row.cost != null ? eth(row.cost) + ' ETH' : '?') : 'in block ' + row.bn + (o.annBn ? ' (+' + (row.bn - o.annBn) + ')' : '') + ' but the order was taken by someone else first';
        return;
      } catch (e) { /* try again */ }
    }
    if (!row.res) row.res = 'not seen on the chain after about 9 s';
  }
  function onAccepted(id, by, bn) {                       // from the feed: every accepted order (also used to skip orders someone else took)
    if (!ST.accepted) ST.accepted = new Set();
    ST.accepted.add(id); if (ST.accepted.size > 800) ST.accepted.delete(ST.accepted.values().next().value);
    const row = ST.rows.find((r) => r.id === id); if (row) row.e2 = { by, bn, at: now() };
  }

  /* ---------- background ---------- */
  let timers = [];
  function start() {
    if (!A.on) { note(A.why); return; }
    refresh().then(preflight); probe(); timers.push(setInterval(probe, 5 * 60 * 1000));
    timers.push(setInterval(refresh, C.refreshMs));
    timers.push(setInterval(preflight, C.preflightMs));
    // keep the connections to the send addresses warm (a cold first connection costs several hundred ms)
    const warm = () => (C.sendUrls.length ? C.sendUrls.map((t) => t.u) : []).forEach((u) => { post(u, '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', 3000); });
    timers.push(setInterval(warm, 3000)); warm();
  }
  function stop() { timers.forEach(clearInterval); timers = []; }

  /* ---------- report ---------- */
  function report() {
    const o = [], t = now();
    o.push('ACCEPTER (stage 2) · account ' + (C.account || '-') + ' · mode: ' + (!A.on ? 'OFF' : C.live ? 'LIVE (sends accepts)' : 'DRY RUN (sends nothing)'));
    if (!A.on) { o.push('  ' + A.why); return o.join('\n'); }
    const why = whyNot();
    o.push('  READY: ' + (why ? 'NO - ' + why : 'YES'));
    o.push('  server key address: ' + A.addr + ' · ETH there: ' + (ST.bal == null ? '?' : eth(ST.bal)) + ' · next counter ' + (ST.nonce == null ? '?' : ST.nonce));
    o.push('  limits: Send orders from ' + Math.max(C.minUsdc, ST.vault ? Number(ST.vault.feeMinS >= HALF ? 1e12 : ST.vault.feeMinS) / 1e6 : 0) + ' to ' + C.maxUsdc + ' USDC · at most ' + C.hourLimit + ' per hour, ' + C.dayLimit + ' per day · used now: ' + ST.hour.filter((x) => t - x < 3600000).length + ' this hour, ' + ST.day.filter((x) => t - x < 86400000).length + ' today');
    o.push('  owner\'s switches: account ' + (ST.vault ? (ST.vault.on ? 'on' : 'OFF') + (ST.vault.paused ? ', PAUSED for everyone' : '') : '?') + ' · fee contract ' + (ST.reg ? (ST.reg.stopped ? 'STOPPED' : 'on') + (ST.reg.delayMs ? ' (delay ' + ST.reg.delayMs + ' ms)' : '') : '?') + ' · approvals ' + ST.appr.length + (pickApproval() ? ' (one open, ends in ' + ((pickApproval()[1] - t / 1000) / 86400).toFixed(1) + ' days)' : ' (none open)') + ' · fee deposit ' + (ST.dep == null ? '?' : eth(ST.dep)) + ' ETH · limit per accept ' + (ST.maxCost == null ? '?' : eth(ST.maxCost)) + ' ETH');
    o.push('  account check: ' + (ST.pre.ok ? 'OK (' + ST.pre.info + ')' : 'NOT OK - ' + ST.pre.why) + (ST.pre.at ? ' · ' + Math.round((t - ST.pre.at) / 1000) + ' s ago' : ''));
    const p = plan(); o.push('  gas: tip ' + Number(C.tipWei) / 1e9 + ' gwei · max fee ' + (Number(p.mf) / 1e9).toFixed(4) + ' gwei · limits call ' + p.cg + ' / verify ' + p.vg + ' / pre ' + p.pvg + ' · reserve per accept ' + eth(p.need) + ' ETH');
    if (ST.t0 == null) ST.t0 = t;
    if (t < ST.pausedUntil) o.push('  AUTO-PAUSED until ' + hhmmss(ST.pausedUntil) + ' UTC: ' + ST.pauseWhy);
    if (ST.lastErr) o.push('  last read problem: ' + ST.lastErr);
    if (ST.probe) { o.push('  read test of the owner\'s contract, asked from each read address (' + Math.round((t - ST.probe.at) / 1000) + ' s ago):'); ST.probe.lines.forEach((l) => o.push('   ' + l)); }
    const rows = ST.rows.slice(-12);
    const sent = ST.rows.filter((r) => r.steps.sign != null);
    o.push('  orders for this account heard: ' + ST.rows.length + ' · built ' + sent.length + ' · accepted by this server ' + ST.rows.filter((r) => r.st === 'ACCEPTED by this server').length + ' · build+sign time (median) ' + fmt(med(sent.map((r) => r.steps.sign))));
    rows.forEach((r) => {
      o.push('   #' + r.id + ' · ' + r.kind + ' ' + (r.usdc != null ? r.usdc.toFixed(2) : '?') + ' USDC · ' + hhmmss(r.heard) + ' UTC' + (r.src ? ' via ' + r.src : '') + ' · ' + r.mode + ' · ' + r.st);
      if (r.steps.sign != null) o.push('      build ' + fmt(r.steps.build) + ' · ready to send ' + fmt(r.steps.sign) + (r.steps.askChain != null ? ' · chain answered in ' + r.steps.askChain + ' ms' : '') + (r.sends.length ? ' · sent: ' + r.sends.map((s) => s.n.replace(/^https?:\/\//, '').slice(0, 22) + ' ' + s.msg + ' (' + s.ms + ' ms)').join(', ') : ''));
      if (r.res) o.push('      ' + r.res);
      if (r.e2) o.push('      the chain says the order was accepted by ' + short(r.e2.by) + ' in block ' + r.e2.bn + (r.annBn ? ' (+' + (r.e2.bn - r.annBn) + ')' : ''));
    });
    if (log.length) { o.push('  notes:'); log.slice(-8).forEach((l) => o.push('   ' + l)); }
    return o.join('\n');
  }
  return { on: A.on, why: A.on ? '' : A.why, addr: A.addr, onOrder, onAccepted, start, stop, report, refresh, preflight, probe, whyNot, _st: ST, _build: buildOp, _plan: plan, cfg: C };
}

module.exports = { createAccepter, post, rpc };
