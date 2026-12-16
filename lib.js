'use strict';
/* Small, plain helpers: hex, ABI pieces, keccak, signing, the hash of an account operation (EntryPoint v0.6) and the raw transaction. No network here. */
const { secp256k1 } = require('@noble/curves/secp256k1');
const { keccak_256 } = require('@noble/hashes/sha3');

const strip = (h) => String(h == null ? '' : h).replace(/^0x/i, '');
const low = (s) => String(s == null ? '' : s).toLowerCase();
const h2b = (h) => { h = strip(h); if (h.length % 2) h = '0' + h; return Uint8Array.from(Buffer.from(h, 'hex')); };
const b2h = (b) => Buffer.from(b).toString('hex');
const keccak = (x) => keccak_256(typeof x === 'string' ? h2b(x) : x);
const kHex = (x) => b2h(keccak(x));
const W = (n) => BigInt(n).toString(16).padStart(64, '0');
const padHex = (h) => h + '0'.repeat((64 - (h.length % 64)) % 64);
const addrW = (a) => '0'.repeat(24) + low(strip(a));
const asciiHex = (s) => { let o = ''; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c > 127) throw new Error('ascii'); o += c.toString(16).padStart(2, '0'); } return o; };
const hexAscii = (h) => { let o = ''; for (let i = 0; i + 1 < h.length; i += 2) o += String.fromCharCode(parseInt(h.substr(i, 2), 16)); return o; };
const encStr = (s) => { const h = asciiHex(s); return W(h.length / 2) + padHex(h); };
const sel4 = (s) => kHex(Buffer.from(s, 'utf8')).slice(0, 8);

const SEL_ACCEPT = 'd97fa560', SEL_EXEC = 'b61d27f6';        // acceptOrder(uint256,string,string) and the account's execute(address,uint256,bytes)
function encAccept(id, enc, key) { const a = encStr(enc), b = encStr(key); return '0x' + SEL_ACCEPT + W(id) + W(0x60) + W(0x60 + a.length / 2) + a + b; }
function encExec(to, inner) { const h = strip(inner); return '0x' + SEL_EXEC + '0'.repeat(24) + low(strip(to)) + W(0) + W(0x60) + W(h.length / 2) + padHex(h); }
function decStrAt(a, off) { const len = parseInt(a.substr(off * 2, 64), 16); if (!(len >= 0 && len < 4000)) throw new Error('len'); return hexAscii(a.substr(off * 2 + 64, len * 2)); }
function decAccept(callData) {
  try {
    const h = low(strip(callData));
    if (h.slice(0, 8) !== SEL_EXEC) return null;
    const off = parseInt(h.substr(8 + 128, 64), 16), base = 8 + off * 2;
    const len = parseInt(h.substr(base, 64), 16), inner = h.substr(base + 64, len * 2);
    if (inner.slice(0, 8) !== SEL_ACCEPT) return null;
    const a = inner.slice(8);
    return { id: parseInt(a.substr(0, 64), 16), enc: decStrAt(a, parseInt(a.substr(64, 64), 16)), key: decStrAt(a, parseInt(a.substr(128, 64), 16)), to: '0x' + h.substr(8 + 24, 40) };
  } catch (e) { return null; }
}

/* ----- the account operation (EntryPoint v0.6) ----- */
const tail = (h) => W(h.length / 2) + padHex(h);
function opTuple(op) {                       // the tuple as the EntryPoint reads it
  const ti = tail(strip(op.initCode)), tc = tail(strip(op.callData)), tp = tail(strip(op.paymasterAndData)), ts = tail(strip(op.signature));
  const oI = 11 * 32, oC = oI + ti.length / 2, oP = oC + tc.length / 2, oS = oP + tp.length / 2;
  return addrW(op.sender) + strip(op.nonce).padStart(64, '0') + W(oI) + W(oC) + W(BigInt(op.callGasLimit)) + W(BigInt(op.verificationGasLimit)) + W(BigInt(op.preVerificationGas)) +
    W(BigInt(op.maxFeePerGas)) + W(BigInt(op.maxPriorityFeePerGas)) + W(oP) + W(oS) + ti + tc + tp + ts;
}
function encHandleOps(op, benef) { return '0x1fad948c' + W(64) + addrW(benef) + W(1) + W(32) + opTuple(op); }          // handleOps([op], beneficiary)
function encSimulate(op) { return '0x' + sel4('simulateValidation((address,uint256,bytes,bytes,uint256,uint256,uint256,uint256,uint256,bytes,bytes))') + W(32) + opTuple(op); }
function userOpHash(op, entry, chain) {      // getUserOpHash of EntryPoint v0.6, worked out here (no network)
  const packed = addrW(op.sender) + strip(op.nonce).padStart(64, '0') + kHex(strip(op.initCode)) + kHex(strip(op.callData)) + W(BigInt(op.callGasLimit)) + W(BigInt(op.verificationGasLimit)) +
    W(BigInt(op.preVerificationGas)) + W(BigInt(op.maxFeePerGas)) + W(BigInt(op.maxPriorityFeePerGas)) + kHex(strip(op.paymasterAndData));
  return '0x' + kHex(kHex(packed) + addrW(entry) + W(chain));
}

/* ----- keys and signatures ----- */
const PFX = Buffer.from('\x19Ethereum Signed Message:\n32', 'latin1');
function privOf(hex) {
  const h = strip(hex).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error('the key must be 64 letters/digits (0-9, a-f)');
  const n = BigInt('0x' + h); if (n <= 0n || n >= secp256k1.CURVE.n) throw new Error('the key is not valid');
  return h;
}
function addrOf(privHex) { const pub = secp256k1.getPublicKey(h2b(privOf(privHex)), false); return '0x' + b2h(keccak_256(pub.slice(1)).slice(-20)); }
function signHash(hash32, privHex) { const s = secp256k1.sign(h2b(hash32), h2b(privOf(privHex)), { lowS: true }); return { r: s.r, s: s.s, v: s.recovery }; }
function personalSign(hash32, privHex) {      // what the account checks for a normal signature: the signature of "\x19Ethereum Signed Message:\n32" + the 32-byte hash
  const hb = h2b(hash32); if (hb.length !== 32) throw new Error('hash');
  const m = new Uint8Array(PFX.length + 32); m.set(PFX); m.set(hb, PFX.length);
  const g = signHash(b2h(keccak_256(m)), privHex);
  return '0x' + g.r.toString(16).padStart(64, '0') + g.s.toString(16).padStart(64, '0') + (27 + g.v).toString(16);
}
function recoverPersonal(hash32, sig) {        // the address that signed (used by the tests and the self-check)
  const hb = h2b(hash32), m = new Uint8Array(PFX.length + 32); m.set(PFX); m.set(hb, PFX.length);
  const s = strip(sig), r = BigInt('0x' + s.slice(0, 64)), ss = BigInt('0x' + s.slice(64, 128)), v = parseInt(s.slice(128, 130), 16) - 27;
  const pub = new secp256k1.Signature(r, ss).addRecoveryBit(v).recoverPublicKey(keccak_256(m)).toRawBytes(false);
  return '0x' + b2h(keccak_256(pub.slice(1)).slice(-20));
}

/* ----- the raw transaction (EIP-1559) ----- */
const be = (n) => { n = BigInt(n); if (n === 0n) return ''; let h = n.toString(16); if (h.length % 2) h = '0' + h; return h; };
const rlpLen = (l, off) => { if (l < 56) return (off + l).toString(16).padStart(2, '0'); const lh = be(l); return (off + 55 + lh.length / 2).toString(16).padStart(2, '0') + lh; };
const rlpH = (hex) => { hex = strip(hex); if (hex.length === 2 && parseInt(hex, 16) < 0x80) return hex; return rlpLen(hex.length / 2, 0x80) + hex; };
const rlpI = (n) => rlpH(be(n));
const rlpList = (inner) => rlpLen(inner.length / 2, 0xc0) + inner;
function rawTx1559(t, privHex) {               // t = { chain, nonce, tip, maxFee, gas, to, data }
  const head = rlpI(t.chain) + rlpI(t.nonce) + rlpI(t.tip) + rlpI(t.maxFee) + rlpI(t.gas) + rlpH(low(strip(t.to))) + rlpI(0) + rlpH(strip(t.data)) + 'c0';
  const sg = signHash(kHex('02' + rlpList(head)), privHex);
  const raw = '02' + rlpList(head + rlpI(sg.v) + rlpI(sg.r) + rlpI(sg.s));
  return { raw: '0x' + raw, hash: '0x' + kHex(raw) };
}

module.exports = { strip, low, h2b, b2h, keccak, kHex, W, padHex, addrW, sel4, encAccept, encExec, decAccept, opTuple, encHandleOps, encSimulate, userOpHash, privOf, addrOf, signHash, personalSign, recoverPersonal, rawTx1559, SEL_ACCEPT, SEL_EXEC };
