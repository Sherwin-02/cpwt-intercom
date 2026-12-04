// End-to-end test: a hub and three crew phones in headless Chromium, each in
// its own browser profile, linked over WebRTC on this machine. Chromium's fake
// microphone supplies the voice (a repeating beep), so real audio goes
// phone -> hub mix -> phone.
// Usage: NODE_PATH=$(npm root -g) node tests/intercom.mjs [--shots DIR]
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? process.argv[shotsAt + 1] : null;

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const srv = await new Promise((resolve) => {
  const s = createServer(async (req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    try { const b = await readFile(path.join(root, p)); res.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream' }); res.end(b); }
    catch { res.writeHead(404); res.end(); }
  });
  s.listen(0, () => resolve(s));
});
const base = `http://localhost:${srv.address().port}/`;

let failures = 0;
const check = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({
  args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const errors = [];
async function page(viewport, perms) {
  const ctx = await browser.newContext({ viewport, permissions: perms });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  if (process.env.DEBUG) p.on('console', (m) => console.log('  console:', m.text()));
  return p;
}

// ---------------------------------------------------------------- hub
const hub = await page({ width: 1280, height: 800 }, ['camera', 'microphone']);
await hub.goto(base + '#hub');
await hub.click('#chooseHub');
await hub.waitForSelector('#hubAdd');
check(await hub.isVisible('#hubMembers .empty'), 'hub starts with an empty connected list');
await hub.click('#hubAdd');
const nextHubCode = async (prev) => {
  await hub.waitForFunction((p) => { const b = document.querySelector('#sheet .qr-box'); return b && b.dataset.code && b.dataset.code !== p; }, prev, { timeout: 15000 });
  return hub.evaluate(() => document.querySelector('#sheet .qr-box').dataset.code);
};

// ---------------------------------------------------------------- phones
async function joinPhone(name, roleId, hubCode) {
  const p = await page({ width: 390, height: 844 }, ['microphone', 'camera']);
  await p.goto(base + '#role=' + roleId);
  await p.waitForSelector('#profileScreen:not([hidden])');
  const preset = await p.evaluate(() => document.querySelector('#rolePick [aria-pressed="true"]')?.dataset.role);
  if (name === 'Sam') check(preset === roleId, 'desk QR (#role=) preselects the role');
  await p.fill('#nameIn', name);
  await p.click('#profileGo');
  await p.click('#startGo');
  await p.waitForSelector('#joinScreen:not([hidden])');
  await p.click('#joinPasteBtn');
  await p.fill('#joinPasteIn', hubCode);
  await p.click('#joinPasteGo');
  await p.waitForFunction(() => document.querySelector('#joinQr').dataset.code, null, { timeout: 15000 });
  const answer = await p.evaluate(() => document.querySelector('#joinQr').dataset.code);
  check(answer.startsWith('CPI1:'), `${name}: phone shows its answer code (${answer.length} chars)`);
  await hub.evaluate((a) => window.intercomHub.pairWithCode(a), answer);
  await p.waitForSelector('#mainScreen:not([hidden])', { timeout: 15000 });
  return p;
}

let code = await nextHubCode('');
check(code.startsWith(base + '#pair='), `hub pairing QR is a link to this app (${code.length} chars)`);
const sam = await joinPhone('Sam', 'sound', code);
code = await nextHubCode(code);
const lee = await joinPhone('Lee', 'lighting', code);
code = await nextHubCode(code);
const bo = await joinPhone('Bo', 'backstage', code);
const phones = { Sam: sam, Lee: lee, Bo: bo };

await hub.waitForFunction(() => window.intercomHub.members.filter((m) => m.state === 'open').length === 3, null, { timeout: 10000 });
check(true, 'hub lists 3 connected phones');
check((await hub.textContent('#hubCount')) === '3 phones connected', 'hub header says 3 phones connected');
await sam.waitForFunction(() => window.intercomPhone.roster.filter((m) => m.state === 'open').length === 3, null, { timeout: 5000 }).catch(() => {});
check(await sam.evaluate(() => window.intercomPhone.roster.length) === 3, 'phones get the connected list');
await sam.waitForFunction(() => window.intercomPhone.pairing && window.intercomPhone.pairing.offer, null, { timeout: 10000 }).catch(() => {});
check(await sam.evaluate(() => !!(window.intercomPhone.pairing && window.intercomPhone.pairing.offer)), 'phone has a standby link ready for reconnecting');

// Peak incoming voice level over a window (the fake mic beeps about once a second).
async function level(p, ms = 1600) {
  return p.evaluate(async (ms) => {
    let peak = 0;
    const end = performance.now() + ms;
    while (performance.now() < end) { peak = Math.max(peak, window.intercomPhone.voiceLevel()); await new Promise((r) => setTimeout(r, 20)); }
    return peak;
  }, ms);
}
const levels = async () => Object.fromEntries(await Promise.all(Object.entries(phones).map(async ([n, p]) => [n, await level(p)])));
const fmt = (o) => Object.entries(o).map(([k, v]) => `${k} ${v.toFixed(3)}`).join(', ');

await wait(1500); // let audio negotiation settle
let l = await levels();
check(Object.values(l).every((v) => v < 0.01), `silence while nobody talks (${fmt(l)})`);

// Sam talks to everyone.
await sam.evaluate(() => window.intercomPhone.setTalking(true));
await lee.waitForFunction(() => document.querySelector('#talkBar').textContent === 'Sound is talking', null, { timeout: 5000 }).catch(() => {});
check(await lee.textContent('#talkBar') === 'Sound is talking', `Lee sees "${await lee.textContent('#talkBar')}"`);
l = await levels();
check(l.Lee > 0.02 && l.Bo > 0.02, `Lee and Bo hear Sam (${fmt(l)})`);
check(l.Sam < 0.01, 'Sam does not hear themself');
await sam.evaluate(() => window.intercomPhone.setTalking(false));
await wait(400);
l = await levels();
check(Object.values(l).every((v) => v < 0.01), `silence after Sam releases (${fmt(l)})`);

// Lee talks to Backstage only, by holding the real button.
await lee.click('#chips [data-role="backstage"]');
check(await lee.textContent('#talkLabel') === 'Talk to Backstage', 'role chip changes the button to "Talk to Backstage"');
const box = await lee.locator('#talkBtn').boundingBox();
await lee.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await lee.mouse.down();
await bo.waitForFunction(() => document.querySelector('#talkBar').textContent === 'Lighting → you', null, { timeout: 5000 }).catch(() => {});
check(await bo.textContent('#talkBar') === 'Lighting → you', `Bo sees "${await bo.textContent('#talkBar')}"`);
check(await sam.textContent('#talkBar') === 'Quiet', 'Sam does not see the direct call');
l = await levels();
check(l.Bo > 0.02 && l.Sam < 0.01, `only Bo hears Lee's direct call (${fmt(l)})`);
await lee.mouse.up();
await wait(200);
check(await lee.evaluate(() => window.intercomPhone.target) === 'all', 'target goes back to Everyone after release');

// Two at once are mixed.
await sam.evaluate(() => window.intercomPhone.setTalking(true));
await bo.evaluate(() => window.intercomPhone.setTalking(true));
await wait(400);
check((await lee.textContent('#talkBar')).includes('Sound + Backstage are talking'), `Lee sees "${await lee.textContent('#talkBar')}"`);
const routes = await hub.evaluate(() => window.intercomHub.routes());
check(routes['Sam>Lee'] > 0.5 && routes['Bo>Lee'] > 0.5 && routes['Sam>Sam'] === undefined, 'hub mixes both talkers into Lee\'s feed');
await sam.evaluate(() => window.intercomPhone.setTalking(false));
await bo.evaluate(() => window.intercomPhone.setTalking(false));

// Quick call: Go to everyone, acknowledged by Lee.
await sam.click('#calls [data-call="go"]');
await lee.waitForSelector('#incoming:not([hidden])', { timeout: 5000 });
await bo.waitForSelector('#incoming:not([hidden])', { timeout: 5000 });
check(await lee.textContent('#incomingLabel') === 'Go' && (await lee.textContent('#incomingFrom')) === 'from Sound (Sam)', 'Lee and Bo get a full-screen Go from Sound');
check(!(await sam.isVisible('#incoming')), 'the sender does not get their own call');
if (shots) { await mkdir(shots, { recursive: true }); await lee.screenshot({ path: path.join(shots, 'phone-quick-call.png') }); }
await lee.click('#incoming');
await sam.waitForFunction(() => window.intercomPhone.lastSent && window.intercomPhone.lastSent.acks.length === 1, null, { timeout: 5000 }).catch(() => {});
check((await sam.textContent('#sentLine')).includes('✓ Lee'), `Sam sees the acknowledgement: "${await sam.textContent('#sentLine')}"`);
check(!(await lee.isVisible('#incoming')), 'banner clears after acknowledging');
await bo.click('#incoming');

// Need help to one role.
await bo.click('#chips [data-role="sm"]');
await bo.click('#chips [data-role="sound"]');
await bo.click('#calls [data-call="help"]');
await sam.waitForSelector('#incoming:not([hidden])', { timeout: 5000 });
await wait(300);
check(!(await lee.isVisible('#incoming')), 'a call to Sound reaches Sound only');
await sam.click('#incoming');

// Reconnect: Lee's link drops; it comes back by itself with audio.
await lee.evaluate(() => window.intercomPhone.link.close());
await hub.waitForFunction(() => window.intercomHub.members.find((m) => m.name === 'Lee').state !== 'open', null, { timeout: 5000 }).catch(() => {});
await lee.waitForFunction(() => window.intercomPhone.link && window.intercomPhone.link.state === 'open', null, { timeout: 20000 }).catch(() => {});
check(await lee.evaluate(() => window.intercomPhone.link && window.intercomPhone.link.state === 'open'), 'Lee reconnects by itself after the link drops');
await hub.waitForFunction(() => window.intercomHub.members.filter((m) => m.state === 'open').length === 3, null, { timeout: 10000 }).catch(() => {});
check(await hub.evaluate(() => window.intercomHub.members.filter((m) => m.state === 'open').length) === 3, 'hub shows all 3 connected again');
await wait(1000);
await sam.evaluate(() => window.intercomPhone.setTalking(true));
l = await levels();
check(l.Lee > 0.02, `Lee hears Sam again after reconnecting (${fmt(l)})`);
await sam.evaluate(() => window.intercomPhone.setTalking(true));
await lee.evaluate(() => window.intercomPhone.setTalking(true));
await wait(300);
l = await levels();
check(l.Sam > 0.02, `Sam hears Lee after Lee reconnected (${fmt(l)})`);
await sam.evaluate(() => window.intercomPhone.setTalking(false));
await lee.evaluate(() => window.intercomPhone.setTalking(false));

// Mute incoming.
await bo.click('#settingsBtn');
await bo.click('.settings .btn.toggle');
await bo.click('.sheet-head .btn');
check(await bo.isVisible('#muteBadge'), 'Mute incoming shows a Muted badge');
await sam.evaluate(() => window.intercomPhone.setTalking(true));
l = await levels();
check(l.Bo < 0.01 && l.Lee > 0.02, `muted phone hears nothing (${fmt(l)})`);
await sam.evaluate(() => window.intercomPhone.setTalking(false));

if (shots) {
  await sam.evaluate(() => window.intercomPhone.setTarget('lighting'));
  await lee.evaluate(() => window.intercomPhone.setTalking(true));
  await wait(400);
  await sam.screenshot({ path: path.join(shots, 'phone-main.png') });
  await hub.screenshot({ path: path.join(shots, 'hub-pairing.png') });
  await hub.click('#sheet .sheet-head .btn');
  await hub.screenshot({ path: path.join(shots, 'hub.png') });
  await lee.evaluate(() => window.intercomPhone.setTalking(false));
}

check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
await browser.close();
srv.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
