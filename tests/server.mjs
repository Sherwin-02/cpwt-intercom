// Hub server test: runs server/hub-server.mjs, checks its certificate, then a
// hub page and two phones join through it with no scanning, including after
// the hub page and a phone reload.
// Usage: NODE_PATH=$(npm root -g) node tests/server.mjs
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import https from 'node:https';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const check = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const HTTPS = 20000 + Math.floor(Math.random() * 20000);
const HTTP = HTTPS + 1;
const certDir = await mkdtemp(path.join(tmpdir(), 'intercom-certs-'));
const srv = spawn(process.execPath, [path.join(root, 'server/hub-server.mjs'), `--https=${HTTPS}`, `--http=${HTTP}`, `--certs=${certDir}`, '--ip=127.0.0.1'], { stdio: ['ignore', 'pipe', 'inherit'] });
let srvOut = '';
srv.stdout.on('data', (d) => { srvOut += d; if (process.env.DEBUG) process.stdout.write(d); });
for (let i = 0; i < 50 && !srvOut.includes('Keep this window open'); i++) await wait(100);
check(srvOut.includes(`https://127.0.0.1:${HTTPS}/`), 'server starts and prints the phone address');

function get(url, opts = {}) {
  return new Promise((resolve, reject) => {
    (url.startsWith('https') ? https : http).get(url, opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

// The certificate chain is trusted once the hub's authority is trusted.
const caDer = (await get(`http://127.0.0.1:${HTTP}/cpwt-intercom-hub.crt`)).body;
const caPem = `-----BEGIN CERTIFICATE-----\n${caDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
check(caDer.length > 200 && caDer[0] === 0x30, `certificate download works (${caDer.length} bytes)`);
let trusted = false;
try { trusted = (await get(`https://127.0.0.1:${HTTPS}/`, { ca: caPem })).status === 200; } catch (err) { console.log('   ', err.message); }
check(trusted, 'https page is trusted with the hub certificate installed');
let untrusted = false;
try { await get(`https://127.0.0.1:${HTTPS}/`); } catch { untrusted = true; }
check(untrusted, 'https page is refused without the certificate (as a phone would before setup)');
const setup = (await get(`http://127.0.0.1:${HTTP}/setup?role=lighting`)).body.toString();
check(setup.includes('Certificate Trust Settings') && setup.includes(`https://127.0.0.1:${HTTPS}/#role=lighting`), 'setup page explains the iPhone steps and links to the app with the role');
check((await get(`https://127.0.0.1:${HTTPS}/server/certs.mjs`, { ca: caPem })).status === 404, 'server files and keys are not served');

// ---------------------------------------------------------------- browsers
const browser = await chromium.launch({
  args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const errors = [];
async function page(viewport) {
  const ctx = await browser.newContext({ viewport, ignoreHTTPSErrors: true, permissions: ['microphone', 'camera'] });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  if (process.env.DEBUG) p.on('console', (m) => console.log('  console:', m.text()));
  return p;
}

const hubUrl = `http://localhost:${HTTP}/#hub`;
const hub = await page({ width: 1280, height: 800 });
async function startHub(reload = false) {
  if (reload) await hub.reload(); else await hub.goto(hubUrl);
  await hub.click('#chooseHub');
  await hub.waitForFunction(() => window.intercomHub && window.intercomHub.server, null, { timeout: 10000 });
}
await startHub();
check(await hub.isVisible('#hubDesk'), 'hub page finds the server and shows Desk QR codes');

async function phone(name, roleId) {
  const p = await page({ width: 390, height: 844 });
  await p.goto(`https://127.0.0.1:${HTTPS}/#role=${roleId}`);
  await p.waitForSelector('#profileScreen:not([hidden])');
  await p.fill('#nameIn', name);
  await p.click('#profileGo');
  await p.click('#startGo');
  return p;
}
const linked = (p) => p.waitForFunction(() => window.intercomPhone && window.intercomPhone.link && window.intercomPhone.link.state === 'open', null, { timeout: 20000 }).then(() => true, () => false);

const sam = await phone('Sam', 'sound');
check(await linked(sam), 'Sam joins the hub with no scanning');
const lee = await phone('Lee', 'lighting');
check(await linked(lee), 'Lee joins the hub with no scanning');
const openCount = () => hub.evaluate(() => window.intercomHub.members.filter((m) => m.state === 'open').length);
await hub.waitForFunction(() => window.intercomHub.members.filter((m) => m.state === 'open').length === 2, null, { timeout: 10000 }).catch(() => {});
check(await openCount() === 2, 'hub shows 2 phones connected');

async function level(p, ms = 1600) {
  return p.evaluate(async (ms) => {
    let peak = 0;
    const end = performance.now() + ms;
    while (performance.now() < end) { peak = Math.max(peak, window.intercomPhone.voiceLevel()); await new Promise((r) => setTimeout(r, 20)); }
    return peak;
  }, ms);
}
async function voiceCheck(label) {
  await wait(1200);
  await sam.evaluate(() => window.intercomPhone.setTalking(true));
  const l = await level(lee);
  await sam.evaluate(() => window.intercomPhone.setTalking(false));
  check(l > 0.02, `${label} (Lee level ${l.toFixed(3)})`);
}
await voiceCheck('Lee hears Sam');

// Hub page reloads: phones come back by themselves.
hub.once('dialog', (d) => d.accept());
await startHub(true);
const back = (await linked(sam)) && (await linked(lee));
await hub.waitForFunction(() => window.intercomHub.members.filter((m) => m.state === 'open').length === 2, null, { timeout: 25000 }).catch(() => {});
check(back && await openCount() === 2, `phones rejoin by themselves after the hub page reloads (${await openCount()} connected)`);
await voiceCheck('voice works after the hub reload');

// A phone reloads (like reopening the app): name and role are remembered.
await lee.reload();
await lee.waitForSelector('#startScreen:not([hidden])');
check((await lee.textContent('#startWho')) === 'Lee · Lighting', 'reopened phone remembers name and role');
await lee.click('#startGo');
check(await linked(lee), 'reopened phone rejoins with one tap');
await voiceCheck('voice works after the phone reopens');

// Desk QR codes.
await hub.click('#hubDesk');
await hub.waitForFunction(() => document.querySelectorAll('.desk-card .qr-box svg').length === 6, null, { timeout: 5000 }).catch(() => {});
const decoded = await hub.evaluate(async () => {
  if (!window.jsQR) await new Promise((r) => { const s = document.createElement('script'); s.src = 'vendor/jsQR.js'; s.onload = r; document.head.append(s); });
  const svg = document.querySelectorAll('.desk-card .qr-box svg')[2];
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.outerHTML);
  await img.decode();
  const c = document.createElement('canvas');
  c.width = 600; c.height = 600;
  const g = c.getContext('2d');
  g.imageSmoothingEnabled = false;
  g.drawImage(img, 0, 0, 600, 600);
  const code = window.jsQR(g.getImageData(0, 0, 600, 600).data, 600, 600);
  return code ? code.data : null;
});
check(decoded === `http://127.0.0.1:${HTTP}/?role=lighting`, `desk QR for Lighting opens the setup page with the role (${decoded})`);
if (process.env.SHOTS) {
  await hub.screenshot({ path: path.join(process.env.SHOTS, 'desk-codes.png') });
  await hub.emulateMedia({ media: 'print' });
  await hub.screenshot({ path: path.join(process.env.SHOTS, 'desk-codes-print.png'), fullPage: true });
}

check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
await browser.close();
srv.kill();
await rm(certDir, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
