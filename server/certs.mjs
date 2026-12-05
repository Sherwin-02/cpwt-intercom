// Certificates for the hub server, made with Node alone (no OpenSSL needed on
// the church PC).
//
// - A small "CPWT Intercom Hub" authority is made once. Each phone trusts it
//   once (the setup page explains how), and never again.
// - The server certificate is signed by it for this PC's current wifi
//   addresses. If the address changes it is simply made again; phones keep
//   trusting it because they trust the authority, not the address.
import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, randomBytes, createHash, X509Certificate } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------- tiny DER writer

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));
const ctx = (n, body, constructed = true) => tlv((constructed ? 0xa0 : 0x80) | n, body);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const octets = (b) => tlv(0x04, b);
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const bits = (b, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), b]));

function int(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

function oid(str) {
  const p = str.split('.').map(Number);
  const out = [40 * p[0] + p[1]];
  for (const n of p.slice(2)) {
    const enc = [n & 0x7f];
    let v = Math.floor(n / 128);
    while (v > 0) { enc.unshift((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    out.push(...enc);
  }
  return tlv(0x06, Buffer.from(out));
}

function time(d) {
  const pad = (n) => String(n).padStart(2, '0');
  const s = `${pad(d.getUTCFullYear() % 100)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return tlv(d.getUTCFullYear() < 2050 ? 0x17 : 0x18, Buffer.from(d.getUTCFullYear() < 2050 ? s : String(d.getUTCFullYear()).slice(0, 2) + s, 'ascii'));
}

const name = (cn) => seq(
  set(seq(oid('2.5.4.10'), utf8('Citipointe West Tamil'))),
  set(seq(oid('2.5.4.3'), utf8(cn))));

const ext = (id, critical, value) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));
const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));

function keyId(spki) {
  // SHA-1 of the public key bits, as certificate tools usually do.
  return createHash('sha1').update(spki).digest();
}

function certificate({ subject, issuer, spki, signKey, days, extensions }) {
  const now = Date.now();
  const tbs = seq(
    ctx(0, int(Buffer.from([2]))),
    int(Buffer.concat([Buffer.from([0x01]), randomBytes(15)])),
    ECDSA_SHA256,
    name(issuer),
    seq(time(new Date(now - 86400000)), time(new Date(now + days * 86400000))),
    name(subject),
    spki,
    ctx(3, seq(...extensions)));
  const sig = sign('sha256', tbs, { key: signKey, dsaEncoding: 'der' });
  return seq(tbs, ECDSA_SHA256, bits(sig));
}

const pem = (der, label) => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

function ipBytes(ip) {
  return Buffer.from(ip.split('.').map(Number));
}

// ---------------------------------------------------------------- public

const CA_NAME = 'CPWT Intercom Hub';

export function ensureCerts(dir, { ips = [], hosts = [] } = {}) {
  mkdirSync(dir, { recursive: true });
  const f = (n) => path.join(dir, n);

  // The authority: made once, kept.
  if (!existsSync(f('ca.key')) || !existsSync(f('ca.crt'))) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const der = certificate({
      subject: CA_NAME, issuer: CA_NAME, spki, signKey: privateKey, days: 3650,
      extensions: [
        ext('2.5.29.19', true, seq(bool(true), int(Buffer.from([0])))), // CA, no sub-authorities
        ext('2.5.29.15', true, bits(Buffer.from([0x06]), 1)), // keyCertSign, cRLSign
        ext('2.5.29.14', false, octets(keyId(spki))),
      ],
    });
    writeFileSync(f('ca.key'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    writeFileSync(f('ca.crt'), pem(der, 'CERTIFICATE'));
  }
  const caKey = createPrivateKey(readFileSync(f('ca.key')));
  const caPem = readFileSync(f('ca.crt'), 'utf8');
  const caSpki = createPublicKey(caKey).export({ type: 'spki', format: 'der' });

  // The server certificate: made again when the addresses change or it is
  // close to expiring. 800 days keeps within Apple's limit.
  const want = [...new Set(['localhost', ...hosts])].sort().join(',') + '|' + [...new Set(['127.0.0.1', ...ips])].sort().join(',');
  let fresh = false;
  try {
    const meta = JSON.parse(readFileSync(f('server.json'), 'utf8'));
    const cert = new X509Certificate(readFileSync(f('server.crt')));
    fresh = meta.names === want && new Date(cert.validTo).getTime() > Date.now() + 30 * 86400000 && cert.verify(createPublicKey(caKey));
  } catch {}
  if (!fresh) {
    const [hostPart, ipPart] = want.split('|');
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const san = seq(
      ...hostPart.split(',').filter(Boolean).map((h) => ctx(2, Buffer.from(h, 'ascii'), false)),
      ...ipPart.split(',').filter(Boolean).map((ip) => ctx(7, ipBytes(ip), false)));
    const der = certificate({
      subject: ipPart.split(',').find((ip) => ip !== '127.0.0.1') || 'localhost', issuer: CA_NAME, spki, signKey: caKey, days: 800,
      extensions: [
        ext('2.5.29.19', true, seq()),
        ext('2.5.29.15', true, bits(Buffer.from([0x80]), 7)), // digitalSignature
        ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))), // serverAuth
        ext('2.5.29.17', false, san),
        ext('2.5.29.14', false, octets(keyId(spki))),
        ext('2.5.29.35', false, seq(ctx(0, keyId(caSpki), false))),
      ],
    });
    writeFileSync(f('server.key'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    writeFileSync(f('server.crt'), pem(der, 'CERTIFICATE') + caPem);
    writeFileSync(f('server.json'), JSON.stringify({ names: want }));
  }
  return {
    key: readFileSync(f('server.key')),
    cert: readFileSync(f('server.crt')),
    caPem,
    caDer: Buffer.from(caPem.replace(/-----[^-]+-----|\s/g, ''), 'base64'),
  };
}
