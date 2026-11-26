/**
 * Minimal WebAuthn (passkeys) implementation — zero dependencies.
 *
 * Scope: attestation 'none' + assertion verification for ES256 (ECDSA
 * P-256/SHA-256) and RS256 credentials, which covers every modern
 * phone/platform authenticator. Biometric data never leaves the
 * device — the server stores only the credential's public key.
 *
 * Security notes:
 *  - Every verification checks rpIdHash, UP flag, challenge, type and
 *    origin before touching the signature.
 *  - The signed payload is authenticatorData || SHA-256(clientDataJSON)
 *    per the WebAuthn spec; signatures verify via node:crypto.
 *  - Synced passkeys (iCloud/Google Passwords) report signCount 0 —
 *    clone detection only applies when both sides are non-zero.
 */
import { createHash, createPublicKey, verify as cryptoVerify, randomBytes } from 'node:crypto';

// ---------- base64url ----------

export const b64url = (buf) => Buffer.from(buf).toString('base64url');
export const fromB64url = (s) => Buffer.from(String(s || ''), 'base64url');

const sha256 = (buf) => createHash('sha256').update(buf).digest();

// ---------- minimal CBOR decoder ----------
// Handles major types 0-7 sufficiently for attestationObject maps and
// COSE key maps. Returns plain JS: numbers, strings, Buffers, arrays,
// objects (map keys stringified), null for tags/simple values.

function readHead(buf, pos) {
  const ib = buf[pos];
  const major = ib >> 5;
  const ai = ib & 0x1f;
  pos += 1;
  let val;
  if (ai < 24) val = ai;
  else if (ai === 24) { val = buf[pos]; pos += 1; }
  else if (ai === 25) { val = buf.readUInt16BE(pos); pos += 2; }
  else if (ai === 26) { val = buf.readUInt32BE(pos); pos += 4; }
  else if (ai === 27) { val = Number(buf.readBigUInt64BE(pos)); pos += 8; }
  else throw new Error('cbor: indefinite length not supported');
  return { major, val, pos };
}

function decodeCBOR(buf, pos = 0) {
  const { major, val, pos: p } = readHead(buf, pos);
  let next = p;
  switch (major) {
    case 0: return { value: val, next };
    case 1: return { value: -1 - val, next };
    case 2: { // bytes
      const end = p + val;
      return { value: Buffer.from(buf.subarray(p, end)), next: end };
    }
    case 3: { // text
      return { value: buf.subarray(p, p + val).toString('utf8'), next: p + val };
    }
    case 4: { // array
      const arr = [];
      for (let i = 0; i < val; i++) {
        const r = decodeCBOR(buf, next);
        arr.push(r.value); next = r.next;
      }
      return { value: arr, next };
    }
    case 5: { // map
      const obj = {};
      for (let i = 0; i < val; i++) {
        const rk = decodeCBOR(buf, next); next = rk.next;
        const rv = decodeCBOR(buf, next); next = rv.next;
        obj[String(rk.value)] = rv.value;
      }
      return { value: obj, next };
    }
    case 6: { // tag — skip tag number, decode inner
      const inner = decodeCBOR(buf, next);
      return { value: inner.value, next: inner.next };
    }
    case 7: { // simple/float
      if (val === 20) return { value: false, next };
      if (val === 21) return { value: true, next };
      if (val === 22 || val === 23) return { value: null, next };
      if (val === 25) return { value: buf.readFloatBE(next), next: next + 4 };
      if (val === 26) return { value: buf.readDoubleBE(next), next: next + 8 };
      if (val === 27) return { value: buf.readBigUInt64BE(next), next: next + 8 };
      if (val === 31) return { value: null, next };
      return { value: val, next };
    }
    default: throw new Error('cbor: bad major type');
  }
}

export function decodeOne(buf) {
  const r = decodeCBOR(buf, 0);
  return r.value;
}

// ---------- authenticatorData ----------

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

export function parseAuthData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37) throw new Error('authenticatorData too short');
  const flags = buf[32];
  const out = {
    rpIdHash: buf.subarray(0, 32),
    flags,
    signCount: buf.readUInt32BE(33),
    userPresent: !!(flags & FLAG_UP),
    userVerified: !!(flags & FLAG_UV),
    credentialId: null,
    coseKey: null
  };
  let pos = 37;
  if (flags & FLAG_AT) {
    if (buf.length < pos + 18) throw new Error('attested credential data truncated');
    pos += 16; // aaguid
    const credLen = buf.readUInt16BE(pos); pos += 2;
    if (buf.length < pos + credLen) throw new Error('credential id truncated');
    out.credentialId = Buffer.from(buf.subarray(pos, pos + credLen));
    pos += credLen;
    // COSE key occupies the remainder of authenticatorData
    out.coseKey = decodeOne(buf.subarray(pos));
  }
  return out;
}

// COSE key -> JWK. Supports EC2 (ES256/ES384/EdDSA not needed) and RSA.
export function coseToJwk(cose) {
  if (!cose || typeof cose !== 'object') throw new Error('bad COSE key');
  const kty = cose['1'];
  if (kty === 2) { // EC2
    const crv = cose['-1'];
    const crvName = crv === 1 ? 'P-256' : crv === 2 ? 'P-384' : crv === 3 ? 'P-521' : null;
    if (!crvName) throw new Error('unsupported EC curve');
    return { kty: 'EC', crv: crvName, x: b64url(cose['-2']), y: b64url(cose['-3']) };
  }
  if (kty === 3) { // RSA
    const eRaw = cose['-2'];
    // COSE says bstr, but tolerate integer encodings: convert to minimal
    // big-endian bytes so JWK e (base64url of bytes) is always correct
    let eBuf = Buffer.isBuffer(eRaw) ? eRaw : null;
    if (!eBuf && Number.isInteger(eRaw) && eRaw > 0) {
      const hex = eRaw.toString(16);
      eBuf = Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
    }
    if (!eBuf) throw new Error('bad RSA exponent');
    return { kty: 'RSA', n: b64url(cose['-1']), e: b64url(eBuf) };
  }
  if (kty === 1) { // OKP (Ed25519)
    return { kty: 'OKP', crv: cose['-1'] === 6 ? 'Ed25519' : null, x: b64url(cose['-2']) };
  }
  throw new Error('unsupported key type');
}

const ALG_NAMES = { '-7': 'ES256', '-257': 'RS256', '-37': 'PS256', '-8': 'EdDSA' };
export function coseAlgName(cose) {
  return ALG_NAMES[String(cose?.['3'])] || null;
}

// ---------- clientDataJSON ----------

export function verifyClientData(clientDataJSON, { type, challenge, expectedHost }) {
  let cd;
  try { cd = JSON.parse(clientDataJSON.toString('utf8')); }
  catch { throw new Error('bad clientDataJSON'); }
  if (cd.type !== type) throw new Error('clientData type mismatch');
  if (cd.challenge !== challenge) throw new Error('challenge mismatch');
  // compare host, not full origin — the scheme seen by the origin server
  // behind a tunnel is unreliable (TLS terminates at Cloudflare), while
  // the browser always reports the real https origin. Host binding still
  // prevents cross-origin phishing.
  let cdHost = null;
  try { cdHost = new URL(cd.origin).host; } catch { /* fall through */ }
  if (cdHost !== expectedHost) throw new Error('origin mismatch');
  return cd;
}

export function expectedRpId(req) {
  const host = String(req.headers.host || '').split(':')[0];
  return host || null;
}

export function expectedOrigin(req, secure) {
  const host = req.headers.host;
  if (!host) return null;
  return `${secure ? 'https' : 'http'}://${host}`;
}

// ---------- publicKey options ----------

export function registrationOptions({ rpId, rpName, userName, userDisplayName, excludeCreds = [], challenge }) {
  return {
    rp: { id: rpId, name: rpName },
    user: {
      id: b64url(randomBytes(16)),
      name: userName,
      displayName: userDisplayName || userName
    },
    challenge,
    pubKeyCredParams: [
      { type: 'public-key', alg: -7 },   // ES256 — what phones use
      { type: 'public-key', alg: -257 }  // RS256 — platform authenticators
    ],
    timeout: 60000,
    attestation: 'none',
    authenticatorSelection: {
      residentKey: 'required',       // discoverable credential — passkey, not device-bound key
      userVerification: 'preferred'  // biometric when available, device PIN fallback
      // no authenticatorAttachment — allow platform (fingerprint/face/PIN),
      // roaming (USB/NFC security keys), and hybrid (phone via QR) so Linux
      // desktops and key-less machines can still enroll a passkey
    },
    excludeCredentials: excludeCreds.map((c) => ({
      type: 'public-key',
      id: c.id,
      ...(c.transports ? { transports: String(c.transports).split(',').filter(Boolean) } : {})
    }))
  };
}

export function authenticationOptions({ rpId, rpName, challenge }) {
  return {
    rpId,
    challenge,
    timeout: 60000,
    userVerification: 'preferred'
    // no allowCredentials — discoverable credentials let the device show
    // every passkey registered for this site (true passwordless UX)
  };
}

// ---------- verification ----------

export function verifyRegistration({ attestationObject, clientDataJSON, challenge, expectedHost, rpId }) {
  const attObj = decodeOne(fromB64url(attestationObject));
  if (!attObj || typeof attObj !== 'object') throw new Error('bad attestationObject');
  const authData = attObj.authData;
  if (!Buffer.isBuffer(authData)) throw new Error('missing authData');

  const parsed = parseAuthData(authData);
  if (b64url(parsed.rpIdHash) !== b64url(sha256(rpId))) throw new Error('rpIdHash mismatch');
  if (!parsed.userPresent) throw new Error('user not present');
  if (!(parsed.flags & FLAG_AT) || !parsed.credentialId || !parsed.coseKey) {
    throw new Error('not an attestation response');
  }

  verifyClientData(fromB64url(clientDataJSON), { type: 'webauthn.create', challenge, expectedHost });

  const jwk = coseToJwk(parsed.coseKey);
  const alg = coseAlgName(parsed.coseKey);
  if (!alg) throw new Error('unsupported credential algorithm');

  return {
    credentialId: b64url(parsed.credentialId),
    publicKeyJwk: jwk,
    alg,
    signCount: parsed.signCount
  };
}

export function verifyAuthentication({ credentialId, authenticatorData, clientDataJSON, signature, storedJwk, storedAlg, storedSignCount, challenge, expectedHost, rpId }) {
  const authData = fromB64url(authenticatorData);
  const sig = fromB64url(signature);
  const parsed = parseAuthData(authData);

  if (b64url(parsed.rpIdHash) !== b64url(sha256(rpId))) throw new Error('rpIdHash mismatch');
  if (!parsed.userPresent) throw new Error('user not present');

  verifyClientData(fromB64url(clientDataJSON), { type: 'webauthn.get', challenge, expectedHost });

  // clone detection: synced passkeys always report 0 — only enforce
  // monotonic counters when both sides are non-zero
  const newCount = parsed.signCount;
  if (storedSignCount > 0 && newCount > 0 && newCount <= storedSignCount) {
    throw new Error('possible cloned authenticator');
  }

  const keyObj = createPublicKey({ key: storedJwk, format: 'jwk' });
  const signedData = Buffer.concat([authData, sha256(fromB64url(clientDataJSON))]);
  const alg = storedAlg || 'ES256';
  const nodeAlg = alg === 'RS256' || alg === 'PS256' ? 'RSA-SHA256' : 'sha256';
  let ok;
  if (alg === 'EdDSA') {
    ok = cryptoVerify(null, signedData, keyObj, sig);
  } else if (alg.startsWith('ES')) {
    // spec says IEEE-P1363 raw r||s, but tolerate DER-encoded signatures
    // from quirky authenticators — try raw first, then DER
    ok = cryptoVerify(nodeAlg, signedData, { key: keyObj, dsaEncoding: 'ieee-p1363' }, sig)
      || cryptoVerify(nodeAlg, signedData, { key: keyObj, dsaEncoding: 'der' }, sig);
  } else {
    ok = cryptoVerify(nodeAlg, signedData, keyObj, sig);
  }
  if (!ok) {
    const e = new Error('signature verification failed');
    e.debug = { sigLen: sig.length, authLen: authData.length, alg, signCount: parsed.signCount };
    throw e;
  }

  return { newSignCount: Math.max(newCount, storedSignCount) };
}

// ---------- challenge store (in-memory, 5 min TTL) ----------

const pending = new Map();
export function newChallenge() {
  const c = b64url(randomBytes(32));
  pending.set(c, Date.now() + 5 * 60_000);
  if (pending.size > 500) {
    const t = Date.now();
    for (const [k, exp] of pending) if (exp < t) pending.delete(k);
  }
  return c;
}
export function consumeChallenge(c) {
  const exp = pending.get(c);
  pending.delete(c);
  // return the challenge string itself on success — callers pass it to
  // verifyClientData which compares it against clientDataJSON.challenge
  return exp && exp > Date.now() ? c : null;
}
