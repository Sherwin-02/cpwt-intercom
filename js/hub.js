// Hub mode: runs in Chrome on the church PC (or a spare phone or iPad). Every
// crew phone links straight to it over the wifi. The hub builds one voice mix
// per listener with Web Audio and relays quick calls and the connected list.
import { createHostOffer, createStandby, qrSvg, startScanner, PAIR_PREFIX, ANSWER_PREFIX } from './pairing.js';
import { ROLES, EVERYONE, roleName, roleColor, call as callInfo } from './roles.js';
import { audioContext, resumeAudio } from './sound.js';
import { $, el, openSheet, closeSheet, keepAwake, load, save } from './ui.js';
import { hubServer, openSignal } from './signal.js';

const GONE_AFTER_MS = 60000;

// Everyone who has paired with this hub since the page opened, by phone id.
// { id, name, role, link, standby, state, talking, to, since,
//   input (GainNode), dest (MediaStreamDestination), source, sink, routes: Map(listenerId -> GainNode) }
const members = new Map();
const calls = new Map(); // call id -> { id, kind, from, to, at, acks: [] }
const log = [];
let callSeq = 0;
let monitor = null; // GainNode: lets the hub PC listen in
let rosterTimer = null;

// ---------------------------------------------------------------- audio graph

function setupMemberAudio(m) {
  if (m.input) return;
  const ctx = audioContext();
  m.input = ctx.createGain();
  m.dest = ctx.createMediaStreamDestination();
  m.routes = new Map();
  m.input.connect(monitor);
  for (const other of members.values()) {
    if (other === m || !other.input) continue;
    connectRoute(m, other);
    connectRoute(other, m);
  }
}

// Voice from `from` into `to`'s mix, off until `from` talks to them.
function connectRoute(from, to) {
  const g = audioContext().createGain();
  g.gain.value = 0;
  from.input.connect(g).connect(to.dest);
  from.routes.set(to.id, g);
}

function hears(listener, talker) {
  if (listener === talker || !talker.talking || talker.state !== 'open') return false;
  return talker.to === EVERYONE || talker.to === listener.role;
}

function updateRoutes() {
  const ctx = audioContext();
  for (const talker of members.values()) {
    if (!talker.routes) continue;
    for (const listener of members.values()) {
      const g = talker.routes.get(listener.id);
      if (!g) continue;
      const want = hears(listener, talker) ? 1 : 0;
      if (g.gain.value !== want) g.gain.setTargetAtTime(want, ctx.currentTime, 0.01);
    }
  }
}

// The phone's voice arrives on this track.
function attachVoice(m, track) {
  const ctx = audioContext();
  if (m.source) { try { m.source.disconnect(); } catch {} }
  const stream = new MediaStream([track]);
  m.source = ctx.createMediaStreamSource(stream);
  m.source.connect(m.input);
  // Chrome only feeds a remote WebRTC track into Web Audio while it is also
  // attached to a media element, so keep a muted one playing.
  if (!m.sink) { m.sink = new Audio(); m.sink.muted = true; }
  m.sink.srcObject = stream;
  m.sink.play().catch(() => {});
}

// Pairing only set up a data channel. Add the audio both ways over it.
async function startAudio(m, link) {
  setupMemberAudio(m);
  const pc = link.pc;
  if (link.audio) return;
  const track = m.dest.stream.getAudioTracks()[0];
  link.audio = pc.addTransceiver(track, { direction: 'sendrecv', streams: [m.dest.stream] });
  await pc.setLocalDescription(await pc.createOffer());
  link.send({ t: 'offer', sdp: pc.localDescription.sdp });
}

async function acceptAnswer(m, link, sdp) {
  try {
    await link.pc.setRemoteDescription({ type: 'answer', sdp });
    if (link.audio && link === m.link) attachVoice(m, link.audio.receiver.track);
  } catch (err) {
    console.warn('Audio answer rejected', err);
  }
}

// ---------------------------------------------------------------- links

function stateOf(m) {
  if (m.link && m.link.state === 'open') return 'open';
  if (m.link && m.link.state === 'reconnecting') return 'reconnecting';
  if (Date.now() - (m.lostAt || 0) < GONE_AFTER_MS && m.standby) return 'reconnecting';
  return 'gone';
}

function refresh() {
  let changed = false;
  for (const m of members.values()) {
    const s = stateOf(m);
    if (s !== m.state) {
      m.state = s;
      if (s !== 'open') m.talking = false;
      changed = true;
    }
  }
  if (changed) { updateRoutes(); scheduleRoster(); }
}

function rosterData() {
  return [...members.values()].map((m) => ({ id: m.id, name: m.name, role: m.role, state: m.state, talking: m.talking, to: m.to }));
}

function scheduleRoster() {
  if (rosterTimer) return;
  rosterTimer = setTimeout(() => {
    rosterTimer = null;
    const roster = rosterData();
    for (const m of members.values()) if (m.link) m.link.send({ t: 'roster', members: roster });
    renderMembers();
  }, 20);
}

function watchLink(link) {
  link.addEventListener('message', (e) => onMessage(link, e.detail));
  link.addEventListener('state', () => {
    const m = link.rid && members.get(link.rid);
    if (m && m.link === link && link.state === 'closed') m.lostAt = Date.now();
    refresh();
  });
}

function onMessage(link, msg) {
  if (msg.t === 'hello') { hello(link, msg); return; }
  const m = link.rid && members.get(link.rid);
  if (!m || m.link !== link) {
    if (msg.t === 'standbyAnswer' && m) armStandby(m, link, msg);
    return;
  }
  if (msg.t === 'answer') acceptAnswer(m, link, msg.sdp);
  else if (msg.t === 'standbyAnswer') armStandby(m, link, msg);
  else if (msg.t === 'talk') {
    m.talking = !!msg.on;
    if (msg.on) m.to = validTarget(msg.to);
    updateRoutes();
    scheduleRoster();
  } else if (msg.t === 'profile') {
    applyProfile(m, msg);
    updateRoutes();
    scheduleRoster();
  } else if (msg.t === 'call') sendCall(m, msg.kind, validTarget(msg.to));
  else if (msg.t === 'ack') ackCall(m, msg.id);
  else if (msg.t === 'bye') {
    forgetMember(m, false);
  }
}

function validTarget(to) {
  return ROLES.some((r) => r.id === to) ? to : EVERYONE;
}

function applyProfile(m, msg) {
  if (typeof msg.name === 'string') m.name = msg.name.slice(0, 40).trim() || 'Crew';
  if (ROLES.some((r) => r.id === msg.role)) m.role = msg.role;
}

// A phone said who it is. This link becomes its live link, the audio is
// added, and a standby is prepared so it can come back without scanning.
async function hello(link, msg) {
  const rid = typeof msg.rid === 'string' && msg.rid ? msg.rid : 'p' + Math.random().toString(36).slice(2, 10);
  let m = members.get(rid);
  if (!m) {
    m = { id: rid, name: 'Crew', role: 'backstage', link: null, standby: null, state: 'open', talking: false, to: EVERYONE, since: Date.now() };
    members.set(rid, m);
  }
  applyProfile(m, msg);
  if (m.link && m.link !== link) m.link.close();
  m.link = link;
  m.talking = false;
  m.to = EVERYONE;
  link.rid = rid;
  refresh();
  scheduleRoster();
  link.send({ t: 'welcome', id: rid });
  for (const c of calls.values()) {
    // Calls this phone missed while it was away, from the last minute.
    if (Date.now() - c.at < 60000 && c.pending && c.pending.has(rid)) link.send(callMessage(c));
  }
  try { await startAudio(m, link); } catch (err) { console.warn('Could not add audio', err); }
  if (msg.reconnect === false) return;
  try {
    const sb = await createStandby();
    if (m.link !== link || link.state === 'closed') { sb.link.close(); return; }
    if (m.standby) m.standby.link.close();
    m.standby = sb;
    sb.link.addEventListener('state', (e) => {
      if (e.detail !== 'open') return;
      if (m.standby === sb) m.standby = null;
      watchLink(sb.link);
    });
    link.send({ t: 'standby', sdp: sb.offer });
  } catch (err) {
    console.warn('Could not prepare a standby link', err);
  }
}

async function armStandby(m, link, msg) {
  if (!m.standby || m.standby.offer !== msg.offer) return;
  try {
    await m.standby.arm(msg.sdp);
    link.send({ t: 'armed', offer: msg.offer });
  } catch (err) {
    console.warn('Standby answer rejected', err);
  }
}

function forgetMember(m, tell = true) {
  if (tell && m.link) m.link.send({ t: 'forget' });
  setTimeout(() => {
    if (m.link) m.link.close();
    if (m.standby) m.standby.link.close();
  }, 150);
  if (m.source) { try { m.source.disconnect(); } catch {} }
  if (m.input) { try { m.input.disconnect(); } catch {} }
  if (m.sink) m.sink.srcObject = null;
  for (const other of members.values()) {
    const g = other.routes && other.routes.get(m.id);
    if (g) { try { g.disconnect(); } catch {} other.routes.delete(m.id); }
  }
  members.delete(m.id);
  scheduleRoster();
}

// ---------------------------------------------------------------- quick calls

function callMessage(c) {
  return { t: 'call', id: c.id, kind: c.kind, to: c.to, from: { id: c.from.id, name: c.from.name, role: c.from.role } };
}

function sendCall(from, kind, to) {
  if (!callInfo(kind)) return;
  const c = { id: `${Date.now().toString(36)}-${++callSeq}`, kind, to, from: { id: from.id, name: from.name, role: from.role }, at: Date.now(), acks: [], pending: new Set() };
  calls.set(c.id, c);
  if (calls.size > 50) calls.delete(calls.keys().next().value);
  let n = 0;
  for (const m of members.values()) {
    if (m === from || (to !== EVERYONE && m.role !== to)) continue;
    c.pending.add(m.id);
    if (m.link && m.link.send(callMessage(c))) n++;
  }
  if (from.link) from.link.send({ t: 'callSent', id: c.id, kind, to, n: c.pending.size });
  addLog(c);
}

function ackCall(m, id) {
  const c = calls.get(id);
  if (!c || c.acks.some((a) => a.id === m.id)) return;
  c.pending.delete(m.id);
  c.acks.push({ id: m.id, name: m.name, role: m.role });
  const sender = members.get(c.from.id);
  if (sender && sender.link) sender.link.send({ t: 'acks', id: c.id, by: c.acks.map(({ name, role }) => ({ name, role })) });
  renderLog();
}

function addLog(c) {
  log.unshift(c);
  if (log.length > 30) log.pop();
  renderLog();
}

// ---------------------------------------------------------------- screen

function dot(state) {
  return el('span', { class: `dot ${state}`, title: state === 'open' ? 'Connected' : state === 'reconnecting' ? 'Reconnecting' : 'Gone' });
}

function renderMembers() {
  const box = $('#hubMembers');
  if (!box) return;
  const list = [...members.values()].sort((a, b) => ROLES.findIndex((r) => r.id === a.role) - ROLES.findIndex((r) => r.id === b.role) || a.since - b.since);
  const open = list.filter((m) => m.state === 'open').length;
  $('#hubCount').textContent = open === 1 ? '1 phone connected' : `${open} phones connected`;
  if (!list.length) {
    box.replaceChildren(el('div', { class: 'empty' }, 'No phones yet. Tap ', el('b', {}, 'Add a phone'), ' and scan the code with each crew phone.'));
    return;
  }
  box.replaceChildren(...list.map((m) => el('div', { class: `member ${m.state}${m.talking ? ' talking' : ''}`, style: { '--role': roleColor(m.role) } },
    el('div', { class: 'member-top' }, dot(m.state), el('span', { class: 'member-name' }, m.name)),
    el('div', { class: 'member-role' }, roleName(m.role)),
    el('div', { class: 'member-talk' }, m.talking ? (m.to === EVERYONE ? 'Talking' : `Talking → ${roleName(m.to)}`) : m.state === 'open' ? '' : m.state === 'reconnecting' ? 'Reconnecting…' : 'Gone'),
    m.state === 'gone' ? el('button', { class: 'btn small', type: 'button', onclick: () => forgetMember(m) }, 'Remove') : null)));
}

function timeText(at) {
  return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function renderLog() {
  const box = $('#hubLog');
  if (!box) return;
  if (!log.length) { box.replaceChildren(el('div', { class: 'muted' }, 'Quick calls appear here.')); return; }
  box.replaceChildren(...log.map((c) => {
    const info = callInfo(c.kind);
    return el('div', { class: 'log-row' },
      el('span', { class: 'log-tag', style: { background: info.color, color: info.ink } }, info.label),
      el('span', {}, `${c.from.name} (${roleName(c.from.role)}) → ${roleName(c.to)}`),
      el('span', { class: 'muted' }, ` ${timeText(c.at)}`),
      c.acks.length ? el('div', { class: 'log-acks' }, '✓ ' + c.acks.map((a) => a.name).join(', ')) : null);
  }));
}

// ---------------------------------------------------------------- pairing

let pairSession = 0;

export async function openPairing() {
  const session = ++pairSession;
  const qrBox = el('div', { class: 'qr-box' }, el('div', { class: 'muted' }, 'Preparing…'));
  const video = el('video', { class: 'scan-video', playsinline: true, muted: true, autoplay: true });
  const step = el('div', { class: 'pair-step', role: 'status' });
  const switchBtn = el('button', { class: 'btn', type: 'button', hidden: true }, 'Switch camera');
  const pasteBox = el('textarea', { class: 'pair-paste', rows: 3, placeholder: 'Paste the phone\'s code here (it starts with CPI1:)', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const pasteBtn = el('button', { class: 'btn primary', type: 'button' }, 'Connect');
  const pasteMsg = el('div', { class: 'muted' });
  const msg = el('div', { class: 'pair-msg', role: 'status' });
  const body = el('div', { class: 'pair' },
    el('div', { class: 'pair-cols' },
      el('div', {},
        el('div', { class: 'pair-num' }, '1'),
        el('p', {}, 'On the phone, open the Intercom app and tap ', el('b', {}, 'Scan hub code'), ' (or scan this with the Camera app).'),
        qrBox),
      el('div', {},
        el('div', { class: 'pair-num' }, '2'),
        el('p', {}, 'The phone then shows its own code. Hold it up to this computer\'s camera.'),
        video, step,
        el('div', { class: 'btn-row' }, switchBtn),
        el('details', { class: 'pair-nocam' },
          el('summary', {}, 'No camera? Paste the code instead'),
          el('p', {}, 'On the phone, tap Send code instead and send it to this computer (AirDrop, Messages or WhatsApp). Then paste it here.'),
          pasteBox,
          el('div', { class: 'btn-row' }, pasteBtn),
          pasteMsg))),
    msg,
    el('p', { class: 'muted' }, 'Each phone only needs this once per event. After that it reconnects by itself, as long as this hub page stays open.'));

  let stopScan = null;
  let facing = load('cpwt.intercom.scanFacing', 'user');
  let pending = null;
  let done = false;
  let count = 0;

  openSheet('Add a phone', body, {
    onClose: () => {
      if (session === pairSession) pairSession++;
      if (stopScan) stopScan();
      if (pending && pending.link.state !== 'open') pending.link.close();
    },
  });

  const onCode = async (text) => {
    if (done || !text.startsWith(ANSWER_PREFIX) || !pending) return false;
    done = true;
    step.textContent = 'Code read. Connecting…';
    try {
      await pending.accept(text.slice(ANSWER_PREFIX.length));
    } catch {
      done = false;
      step.textContent = 'That code didn\'t work. Show the phone\'s code again.';
      return false;
    }
    return false; // keep the camera running for the next phone
  };
  window.intercomHub.pairWithCode = onCode; // used by automated tests

  // A fresh code for the next phone. The camera keeps running.
  const nextOffer = async () => {
    if (session !== pairSession) return;
    done = false;
    if (pending && pending.link.state !== 'open') pending.link.close();
    pending = null;
    qrBox.replaceChildren(el('div', { class: 'muted' }, 'Preparing…'));
    const offer = await createHostOffer();
    if (session !== pairSession) { offer.link.close(); return; }
    pending = offer;
    watchLink(offer.link);
    offer.link.addEventListener('state', (e) => {
      if (e.detail === 'open') {
        count++;
        msg.textContent = count === 1 ? 'Phone connected ✓ Ready for the next phone.' : `${count} phones connected ✓ Ready for the next phone.`;
        nextOffer();
      } else if (e.detail === 'closed' && done && offer === pending) {
        msg.textContent = 'Could not connect. Check both are on the church wifi, then try again.';
        nextOffer();
      }
    });
    const url = location.href.split('#')[0] + PAIR_PREFIX + offer.offerText;
    qrBox.innerHTML = await qrSvg(url);
    qrBox.dataset.code = url;
    step.textContent = stopScan ? 'Looking for the phone\'s code…' : step.textContent;
  };

  switchBtn.addEventListener('click', async () => {
    facing = facing === 'user' ? 'environment' : 'user';
    save('cpwt.intercom.scanFacing', facing);
    if (stopScan) stopScan();
    stopScan = null;
    try {
      stopScan = await startScanner(video, onCode, { facingMode: facing });
      step.textContent = 'Looking for the phone\'s code…';
    } catch {
      step.textContent = 'That camera isn\'t available.';
    }
  });

  pasteBtn.addEventListener('click', async () => {
    const text = pasteBox.value.replace(/\s+/g, '');
    const at = text.indexOf(ANSWER_PREFIX);
    if (at < 0) { pasteMsg.textContent = 'That isn\'t a phone code. It should start with CPI1:'; return; }
    if (!pending) { pasteMsg.textContent = 'Still getting ready. Try again in a moment.'; return; }
    await onCode(text.slice(at));
    pasteMsg.textContent = done ? 'Code accepted. Connecting…' : 'That code didn\'t work. It must come from the phone that scanned this hub\'s current code.';
    if (done) pasteBox.value = '';
  });

  // Camera first: once camera access is granted, browsers share real local
  // network addresses, which makes the direct link more reliable.
  step.textContent = 'Starting camera…';
  try {
    stopScan = await startScanner(video, onCode, { facingMode: facing });
    step.textContent = 'Looking for the phone\'s code…';
    try {
      const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      switchBtn.hidden = cams.length < 2;
    } catch {}
  } catch {
    step.textContent = 'No camera. Use “Paste the code instead” below.';
    body.querySelector('.pair-nocam').open = true;
  }
  try {
    await nextOffer();
  } catch (err) {
    console.error(err);
    msg.textContent = 'Could not start pairing: ' + (err.message || err);
  }
}

// ---------------------------------------------------------------- hub server

// When this page comes from the hub server on the church PC, phones ask to
// join through it and nobody scans anything.
let server = null;
let signal = null;
const joining = new Map(); // phone id -> pending offer

async function onJoin(from) {
  const old = joining.get(from);
  if (old) old.link.close();
  const m = members.get(from);
  if (m && m.link && m.link.state === 'open') m.link.close(); // the phone says it lost us
  const offer = await createHostOffer();
  joining.set(from, offer);
  watchLink(offer.link);
  offer.link.addEventListener('state', (e) => {
    if (e.detail !== 'connecting' && joining.get(from) === offer) joining.delete(from);
  });
  setTimeout(() => {
    if (offer.link.state === 'connecting') offer.link.close();
    if (joining.get(from) === offer) joining.delete(from);
  }, 20000);
  signal.send(from, { t: 'offer', offer: offer.offerText });
}

async function onAnswer(from, answer) {
  const offer = joining.get(from);
  if (!offer || typeof answer !== 'string' || !answer.startsWith(ANSWER_PREFIX)) return;
  try { await offer.accept(answer.slice(ANSWER_PREFIX.length)); } catch (err) { console.warn('Join answer rejected', err); }
}

function deskUrl(roleId) {
  const ip = server.ips[0] || location.hostname;
  return `http://${ip}:${server.http}/${roleId ? '?role=' + roleId : ''}`;
}

async function openDeskCodes() {
  const cards = [{ id: '', name: 'Any role', color: '#F2B78E' }, ...ROLES].map((r) => {
    const box = el('div', { class: 'qr-box' });
    qrSvg(deskUrl(r.id)).then((svg) => { box.innerHTML = svg; });
    return el('div', { class: 'desk-card', style: { '--role': r.color } },
      el('div', { class: 'desk-role' }, r.name),
      box,
      el('div', { class: 'desk-how' }, 'Crew Intercom: scan with the phone camera'),
      el('div', { class: 'desk-url' }, deskUrl(r.id)));
  });
  openSheet('Desk QR codes', el('div', {},
    el('p', {}, 'Print these and put one at each desk. Scanning one opens the phone setup page with that role picked. Phones that are already set up just open the Intercom app from their home screen.'),
    el('div', { class: 'btn-row' }, el('button', { class: 'btn primary', type: 'button', onclick: () => window.print() }, 'Print')),
    el('div', { class: 'desk-grid' }, cards),
    server.ips.length > 1 ? el('p', { class: 'muted' }, `This PC has more than one network address (${server.ips.join(', ')}). The codes use the first one. If phones can't reach it, start the hub server with --ip=<the church wifi address>.`) : null));
}

async function startServerMode() {
  server = await hubServer();
  if (!server) return;
  document.body.classList.add('server-mode');
  $('.hub-warn').textContent = 'Phones join by themselves when they open the Intercom app. Keep this page and the hub server window open during the event.';
  $('#hubAdd').textContent = 'Pair by QR';
  $('#hubAdd').classList.remove('primary');
  const desk = $('#hubDesk');
  desk.hidden = false;
  desk.addEventListener('click', openDeskCodes);
  signal = openSignal('hub', {
    onMessage: (from, msg) => {
      if (msg.t === 'join') onJoin(from).catch((err) => console.warn('Join failed', err));
      else if (msg.t === 'answer') onAnswer(from, msg.answer);
    },
  });
}

// ---------------------------------------------------------------- start

export async function startHub() {
  document.body.classList.add('hub-mode');
  $('#hub').hidden = false;
  await resumeAudio();
  const ctx = audioContext();
  monitor = ctx.createGain();
  monitor.gain.value = 0;
  monitor.connect(ctx.destination);
  keepAwake();

  const listenBtn = $('#hubListen');
  listenBtn.addEventListener('click', () => {
    const on = listenBtn.getAttribute('aria-pressed') !== 'true';
    listenBtn.setAttribute('aria-pressed', String(on));
    listenBtn.textContent = on ? 'Listening here' : 'Listen here';
    monitor.gain.setTargetAtTime(on ? 1 : 0, ctx.currentTime, 0.02);
  });
  $('#hubAdd').addEventListener('click', () => openPairing());
  // Closing or reloading the hub means every phone has to pair again.
  window.addEventListener('beforeunload', (e) => {
    if (members.size) { e.preventDefault(); e.returnValue = ''; }
  });

  setInterval(() => {
    refresh();
    for (const m of members.values()) if (m.link && m.link.state === 'open') m.link.send({ t: 'ping' });
  }, 1000);

  renderMembers();
  renderLog();
  await startServerMode();
}

// Used by automated tests.
window.intercomHub = {
  get members() { return rosterData(); },
  routes() {
    const out = {};
    for (const t of members.values()) for (const l of members.values()) {
      const g = t.routes && t.routes.get(l.id);
      if (g) out[`${t.name}>${l.name}`] = g.gain.value;
    }
    return out;
  },
  calls: () => [...calls.values()].map((c) => ({ id: c.id, kind: c.kind, to: c.to, from: c.from.name, acks: c.acks.map((a) => a.name) })),
  openPairing,
  get server() { return server; },
};
