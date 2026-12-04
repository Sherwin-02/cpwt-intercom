#!/usr/bin/env node
// CPWT Crew Intercom: hub server for the church PC.
//
// Run it with:  node server/hub-server.mjs
// It needs nothing but Node.js (18 or newer) and no internet.
//
// - https://<this PC>:8443/  the intercom app for phones (secure, so the mic works)
// - http://<this PC>:8080/   phone setup page: install the certificate once
// - http://localhost:8080/#hub  the hub, opened in Chrome on this PC
//
// It also introduces each phone to the hub page, so nobody scans anything.
// The voice still goes directly between each phone and the hub page.
import { createServer as createHttps } from 'node:https';
import { createServer as createHttp } from 'node:http';
import { readFile } from 'node:fs/promises';
import { networkInterfaces, hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureCerts } from './certs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]));
const HTTPS_PORT = Number(args.https || process.env.HTTPS_PORT || 8443);
const HTTP_PORT = Number(args.http || process.env.HTTP_PORT || 8080);
const CERT_DIR = args.certs || path.join(root, 'server', 'certs');

function lanAddresses() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  // Private wifi ranges first (192.168, 10, 172.16-31).
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b));
}

const ips = args.ip ? [args.ip] : lanAddresses();
const host = hostname().toLowerCase().replace(/[^a-z0-9-]/g, '');
const tls = ensureCerts(CERT_DIR, { ips, hosts: host ? [`${host}.local`] : [] });

// ---------------------------------------------------------------- signalling

// Each open page listens on /signal/events?id=... (server-sent events) and
// sends with POST /signal/send. The hub page uses the id "hub".
const clients = new Map(); // id -> response

function push(id, data) {
  const res = clients.get(id);
  if (!res) return false;
  res.write(`data: ${JSON.stringify(data)}\n\n`);
  return true;
}

function broadcast(data, except) {
  for (const id of clients.keys()) if (id !== except) push(id, data);
}

function events(req, res, url) {
  const id = (url.searchParams.get('id') || '').slice(0, 64);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) { res.writeHead(400); res.end(); return; }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write(`retry: 2000\n\n`);
  const old = clients.get(id);
  if (old) old.end();
  clients.set(id, res);
  push(id, { t: 'hello', hubOnline: clients.has('hub') });
  if (id === 'hub') { broadcast({ t: 'hubOnline' }, 'hub'); log('Hub page connected'); }
  const keep = setInterval(() => res.write(': keep-alive\n\n'), 15000);
  req.on('close', () => {
    clearInterval(keep);
    if (clients.get(id) === res) {
      clients.delete(id);
      if (id === 'hub') { broadcast({ t: 'hubOffline' }); log('Hub page closed'); }
    }
  });
}

function send(req, res, url) {
  const from = url.searchParams.get('from') || '';
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
  req.on('end', () => {
    try {
      const { to, msg } = JSON.parse(body);
      const ok = push(String(to), { from, msg });
      res.writeHead(ok ? 204 : 404, { 'cache-control': 'no-store' });
      res.end();
    } catch {
      res.writeHead(400); res.end();
    }
  });
}

function info(res) {
  json(res, { ips, host: host ? `${host}.local` : null, https: HTTPS_PORT, http: HTTP_PORT, hubOnline: clients.has('hub') });
}

// ---------------------------------------------------------------- files

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
};
const SERVED = /^\/(index\.html|sw\.js|manifest\.webmanifest|(css|js|vendor|assets|icons)\/[A-Za-z0-9._-]+)$/;

function json(res, data) {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function file(res, p) {
  if (p === '/') p = '/index.html';
  if (!SERVED.test(p)) { res.writeHead(404); res.end('Not found'); return; }
  try {
    const body = await readFile(path.join(root, p));
    res.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(body);
  } catch {
    res.writeHead(404); res.end('Not found');
  }
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

// The page a phone sees first (plain http, so it works before the
// certificate is trusted).
function setupPage(res, url) {
  const role = /^[a-z]+$/.test(url.searchParams.get('role') || '') ? url.searchParams.get('role') : '';
  const appUrl = `https://${ips[0] || 'localhost'}:${HTTPS_PORT}/${role ? '#role=' + role : ''}`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Intercom setup</title><style>
body{margin:0;background:#3A0B16;color:#F8EFDD;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans Tamil",Arial,sans-serif;line-height:1.45}
main{max-width:480px;margin:0 auto;padding:24px 18px 40px}h1{font-size:1.5rem}h2{font-size:1.1rem;margin-top:28px;color:#F2B78E}
a.btn{display:block;text-align:center;padding:16px;margin:12px 0;border-radius:14px;background:#B04E1C;border:1px solid #F2B78E;color:#F8EFDD;font-weight:700;text-decoration:none;font-size:1.1rem}
a.btn.alt{background:#751428}ol{padding-left:1.3em}li{margin:6px 0}b{color:#F2B78E}.muted{color:rgba(248,239,221,.65);font-size:.9rem}
</style></head><body><main>
<h1>CPWT Crew Intercom</h1>
<p>Already set up? Open the intercom:</p>
<a class="btn" href="${esc(appUrl)}">Open the intercom</a>
<p class="muted">If that shows a warning page, do the one-time setup below first.</p>
<h2>One-time setup (each phone)</h2>
<p>Phones only allow the microphone on secure pages, so each phone trusts the church hub once.</p>
<p><b>iPhone</b> (use Safari):</p>
<ol>
<li>Tap <b>Download certificate</b> below, then <b>Allow</b> and <b>Close</b>.</li>
<li>Open <b>Settings → General → VPN &amp; Device Management</b>, tap <b>CPWT Intercom Hub</b>, then <b>Install</b> (three times).</li>
<li>Open <b>Settings → General → About → Certificate Trust Settings</b> and switch on <b>CPWT Intercom Hub</b>.</li>
<li>Come back here and tap <b>Open the intercom</b>. Then <b>Share → Add to Home Screen</b>.</li>
</ol>
<p><b>Android</b> (use Chrome):</p>
<ol>
<li>Tap <b>Download certificate</b>.</li>
<li>Open <b>Settings → Security → More security settings → Encryption &amp; credentials → Install a certificate → CA certificate</b>, then <b>Install anyway</b> and pick the downloaded file. (The menu names vary a little by phone; search Settings for "certificate".)</li>
<li>Come back here and tap <b>Open the intercom</b>. Then <b>⋮ → Add to Home screen</b>.</li>
</ol>
<a class="btn alt" href="/cpwt-intercom-hub.crt">Download certificate</a>
<p class="muted">The certificate only lets this phone trust the church hub computer. It does not give anyone access to the phone.</p>
</main></body></html>`);
}

function ca(res) {
  res.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="cpwt-intercom-hub.crt"', 'cache-control': 'no-store' });
  res.end(tls.caDer);
}

function isLocal(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function handler(secure) {
  return (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    if (p === '/signal/events' && req.method === 'GET') return events(req, res, url);
    if (p === '/signal/send' && req.method === 'POST') return send(req, res, url);
    if (p === '/signal/info') return info(res);
    if (p === '/cpwt-intercom-hub.crt') return ca(res);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    // Plain http is only for this PC (localhost counts as secure) and for the
    // setup page; phones are sent to the setup page.
    if (!secure && !isLocal(req)) {
      if (p === '/' || p === '/setup') return setupPage(res, url);
      res.writeHead(302, { location: '/setup' }); res.end(); return;
    }
    if (p === '/setup') return setupPage(res, url);
    return file(res, p);
  };
}

function log(msg) {
  console.log(`${new Date().toLocaleTimeString()}  ${msg}`);
}

createHttps({ key: tls.key, cert: tls.cert }, handler(true)).listen(HTTPS_PORT, () => {
  createHttp(handler(false)).listen(HTTP_PORT, () => {
    const ip = ips[0] || '(no wifi address found)';
    console.log(`
CPWT Crew Intercom hub server is running. Keep this window open.

  On this PC, open in Chrome:   http://localhost:${HTTP_PORT}/#hub
  Phones open:                  https://${ip}:${HTTPS_PORT}/
  Phone setup (first time):     http://${ip}:${HTTP_PORT}/
${ips.length > 1 ? `\n  Other addresses on this PC: ${ips.slice(1).join(', ')}\n` : ''}
The printed desk QR codes are on the hub page (Desk QR codes).
`);
  });
});
