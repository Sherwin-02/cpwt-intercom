// Phone mode: one portrait screen, usable one-handed in the dark. Hold Talk to
// talk, tap a role chip to talk to one role, send quick calls, see who's on.
import { createRemoteAnswer, remoteIdentity, standbyAnswer, reconnectToStandby, qrSvg, startScanner, PAIR_PREFIX } from './pairing.js';
import { ROLES, EVERYONE, CALLS, role as roleInfo, roleName, roleColor, call as callInfo, TARGET_TIMEOUT_MS } from './roles.js';
import { audioContext, resumeAudio, voiceOut, setVoiceVolume, click, playTone, testTone } from './sound.js';
import { $, el, openSheet, closeSheet, keepAwake, load, save } from './ui.js';
import { hubServer, openSignal } from './signal.js';

const PROFILE_KEY = 'cpwt.intercom.profile';
const PAIRING_KEY = 'cpwt.intercom.pairing';
const SETTINGS_KEY = 'cpwt.intercom.settings';
const NIGHT_AFTER_MS = 30000;
const WHATSAPP_AFTER_MS = 20000;

let profile = load(PROFILE_KEY, null); // { name, role }
let settings = { volume: 0.9, muted: false, night: true, ...load(SETTINGS_KEY, {}) };
let identity = null;
let pairing = load(PAIRING_KEY, null); // { offer: standby offer to reconnect to }
let link = null;
let myId = null;
let mic = null; // MediaStreamTrack
let voice = null; // { source, sink }
let roster = [];
let target = EVERYONE;
let targetTimer = null;
let talking = false;
let lastMsgAt = 0;
let lostSince = 0;
let reconnecting = false;
let retryTimer = null;
let attempt = 0;
let incoming = []; // quick calls waiting for an acknowledgement
let lastSent = null; // { id, kind, to, n, acks }
let lastTouch = Date.now();
let started = false;
// Hub server mode (app opened from the church PC): phones join by themselves.
let server = null;
let signal = null;
let hubOnline = false;
let joinTimer = null;

// ---------------------------------------------------------------- talk

function setTalking(on) {
  if (on === talking) return;
  if (on && (!link || link.state !== 'open')) { flashStatus('Not connected to the hub'); return; }
  talking = on;
  if (mic) mic.enabled = on;
  click(on);
  if (link) link.send({ t: 'talk', on, to: target });
  if (!on) {
    // Back to Everyone after a direct call, so nobody gets stuck on a private channel.
    setTarget(EVERYONE);
  } else {
    clearTimeout(targetTimer);
  }
  render();
}

function setTarget(to) {
  target = to;
  clearTimeout(targetTimer);
  if (to !== EVERYONE) targetTimer = setTimeout(() => { if (!talking) { target = EVERYONE; render(); } }, TARGET_TIMEOUT_MS);
  render();
}

function setupTalkButton() {
  const btn = $('#talkBtn');
  let pointer = null;
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (pointer !== null) return;
    pointer = e.pointerId;
    try { btn.setPointerCapture(e.pointerId); } catch {}
    setTalking(true);
  });
  const end = (e) => {
    if (pointer === null || (e && e.pointerId !== pointer)) return;
    pointer = null;
    setTalking(false);
  };
  btn.addEventListener('pointerup', end);
  btn.addEventListener('pointercancel', end);
  btn.addEventListener('lostpointercapture', end);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  // Space bar on a keyboard, for testing on a computer.
  document.addEventListener('keydown', (e) => { if (e.code === 'Space' && !e.repeat && e.target === document.body) { e.preventDefault(); setTalking(true); } });
  document.addEventListener('keyup', (e) => { if (e.code === 'Space') setTalking(false); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') { pointer = null; setTalking(false); } });
}

// ---------------------------------------------------------------- quick calls

function sendCall(kind) {
  if (!link || !link.send({ t: 'call', kind, to: target })) { flashStatus('Not connected to the hub'); return; }
  lastSent = { kind, to: target, n: null, acks: [], id: null };
  setTarget(EVERYONE);
  render();
}

function showIncoming(c) {
  if (incoming.some((x) => x.id === c.id)) return;
  incoming.push(c);
  const info = callInfo(c.kind);
  if (info) playTone(info.tone);
  try { navigator.vibrate && navigator.vibrate(c.kind === 'help' ? [200, 100, 200, 100, 200] : [200]); } catch {}
  wake();
  renderIncoming();
}

function ackIncoming() {
  const c = incoming.shift();
  if (c && link) link.send({ t: 'ack', id: c.id });
  renderIncoming();
}

function renderIncoming() {
  const box = $('#incoming');
  const c = incoming[0];
  if (!c) { box.hidden = true; return; }
  const info = callInfo(c.kind) || { label: c.kind, color: '#F2B78E', ink: '#2A0810' };
  box.style.background = info.color;
  box.style.color = info.ink;
  $('#incomingLabel').textContent = info.label;
  $('#incomingFrom').textContent = `from ${roleName(c.from.role)} (${c.from.name})`;
  $('#incomingTo').textContent = c.to === EVERYONE ? 'to everyone' : `to ${roleName(c.to)}`;
  $('#incomingMore').textContent = incoming.length > 1 ? `${incoming.length - 1} more after this` : '';
  box.hidden = false;
}

// ---------------------------------------------------------------- screen

let statusFlash = null;
function flashStatus(text) {
  statusFlash = { text, until: Date.now() + 2500 };
  render();
  setTimeout(render, 2600);
}

function heardTalkers() {
  return roster.filter((m) => m.id !== myId && m.talking && m.state === 'open' && (m.to === EVERYONE || (profile && m.to === profile.role)));
}

function render() {
  if (!started) return;
  const me = profile || { name: '', role: 'backstage' };
  // Who is talking bar
  const bar = $('#talkBar');
  const talkers = heardTalkers();
  if (talkers.length) {
    const t = talkers[0];
    const direct = t.to !== EVERYONE;
    const names = talkers.map((x) => roleName(x.role));
    bar.textContent = direct && talkers.length === 1 ? `${roleName(t.role)} → you` : `${[...new Set(names)].join(' + ')} ${talkers.length > 1 ? 'are' : 'is'} talking`;
    bar.style.background = roleColor(t.role);
    bar.classList.add('on');
  } else {
    bar.textContent = 'Quiet';
    bar.style.background = '';
    bar.classList.remove('on');
  }

  // Connection line
  const conn = $('#connLine');
  const open = link && link.state === 'open';
  let text;
  let bad = false;
  if (statusFlash && statusFlash.until > Date.now()) { text = statusFlash.text; bad = true; }
  else if (open) {
    const n = roster.filter((m) => m.state === 'open').length;
    text = `Connected · ${n} on`;
  } else if (lostSince && Date.now() - lostSince > WHATSAPP_AFTER_MS) { text = 'Hub lost. Switch to the WhatsApp call'; bad = true; }
  else if (server && !hubOnline) { text = 'Waiting for the hub to start…'; bad = true; }
  else if (server) { text = lostSince ? 'Hub lost, reconnecting…' : 'Joining the hub…'; bad = true; }
  else if (pairing && pairing.offer) { text = 'Hub lost, reconnecting…'; bad = true; }
  else { text = 'Not connected'; bad = true; }
  conn.textContent = text;
  conn.classList.toggle('bad', bad);
  $('#meLine').textContent = `${me.name} · ${roleName(me.role)}`;
  $('#meLine').style.color = roleColor(me.role);
  $('#joinBtn').hidden = !!server || !!open || reconnecting && attempt <= 3;

  // Role chips
  for (const chip of document.querySelectorAll('#chips .chip')) {
    const on = chip.dataset.role === target;
    chip.classList.toggle('on', on);
    chip.setAttribute('aria-pressed', String(on));
  }

  // Talk button
  const btn = $('#talkBtn');
  btn.classList.toggle('talking', talking);
  btn.classList.toggle('direct', target !== EVERYONE);
  btn.style.setProperty('--target', target === EVERYONE ? '#F2B78E' : roleColor(target));
  $('#talkLabel').textContent = talking ? (target === EVERYONE ? 'Talking to everyone' : `Talking to ${roleName(target)}`) : (target === EVERYONE ? 'Hold to talk' : `Talk to ${roleName(target)}`);
  $('#talkSub').textContent = talking ? 'Release to stop' : (target === EVERYONE ? 'to everyone' : 'Hold to talk · back to everyone after');
  btn.disabled = !open;

  // Last quick call sent
  const sent = $('#sentLine');
  if (lastSent) {
    const info = callInfo(lastSent.kind);
    const who = lastSent.acks.length ? '✓ ' + lastSent.acks.map((a) => a.name).join(', ') : lastSent.n === 0 ? 'Nobody to receive it' : 'Waiting for acknowledgement…';
    sent.textContent = `${info ? info.label : ''} → ${roleName(lastSent.to)} · ${who}`;
  } else sent.textContent = '';
}

function renderPanel() {
  const list = el('div', { class: 'panel' });
  const fill = () => {
    const sorted = [...roster].sort((a, b) => ROLES.findIndex((r) => r.id === a.role) - ROLES.findIndex((r) => r.id === b.role));
    list.replaceChildren(...(sorted.length ? sorted.map((m) => el('div', { class: `panel-row ${m.state}${m.talking ? ' talking' : ''}`, style: { '--role': roleColor(m.role) } },
      el('span', { class: `dot ${m.state}` }),
      el('span', { class: 'panel-name' }, m.name + (m.id === myId ? ' (you)' : '')),
      el('span', { class: 'panel-role' }, roleName(m.role)),
      el('span', { class: 'panel-talk' }, m.talking ? (m.to === EVERYONE ? 'talking' : `→ ${roleName(m.to)}`) : ''))) : [el('div', { class: 'muted' }, 'Nobody connected yet.')]));
  };
  fill();
  return { node: list, fill };
}

let panel = null;
function openPanel() {
  panel = renderPanel();
  openSheet('Connected', panel.node, { onClose: () => { panel = null; } });
}

function openSettings() {
  const vol = el('input', { type: 'range', min: 0, max: 100, value: Math.round(settings.volume * 100), class: 'slider', 'aria-label': 'Listen volume' });
  vol.addEventListener('input', () => { settings.volume = vol.value / 100; applySettings(); });
  const toggle = (key, label, hint) => {
    const b = el('button', { class: 'btn toggle', type: 'button', 'aria-pressed': String(!!settings[key]) }, label);
    b.addEventListener('click', () => { settings[key] = !settings[key]; b.setAttribute('aria-pressed', String(settings[key])); applySettings(); });
    return el('div', { class: 'set-row' }, b, el('div', { class: 'muted' }, hint));
  };
  const nameIn = el('input', { type: 'text', class: 'text-in', value: profile.name, maxlength: 40, autocomplete: 'off', 'aria-label': 'Your name' });
  const roleBox = el('div', { class: 'role-pick' }, ROLES.map((r) => el('button', { type: 'button', class: 'chip', 'data-role': r.id, 'aria-pressed': String(r.id === profile.role), style: { '--role': r.color } }, r.name)));
  roleBox.addEventListener('click', (e) => {
    const b = e.target.closest('[data-role]');
    if (!b) return;
    for (const x of roleBox.children) x.setAttribute('aria-pressed', String(x === b));
  });
  const saveBtn = el('button', { class: 'btn primary', type: 'button' }, 'Save name and role');
  saveBtn.addEventListener('click', () => {
    const picked = roleBox.querySelector('[aria-pressed="true"]');
    profile = { name: nameIn.value.trim().slice(0, 40) || profile.name, role: picked ? picked.dataset.role : profile.role };
    save(PROFILE_KEY, profile);
    if (link) link.send({ t: 'profile', ...profile });
    closeSheet();
    render();
  });
  const device = el('div', { class: 'muted' }, mic ? `Mic: ${mic.label || 'default'}` : 'Mic: not started');
  openSheet('Settings', el('div', { class: 'settings' },
    el('label', { class: 'set-label' }, 'Listen volume'), vol,
    toggle('muted', 'Mute incoming', 'Quick calls still flash and beep while muted.'),
    toggle('night', 'Night screen', 'Dims to just the Talk button after 30 seconds untouched. Tap to wake.'),
    el('button', { class: 'btn', type: 'button', onclick: () => testTone() }, 'Play test tone'),
    device,
    el('hr'),
    el('label', { class: 'set-label' }, 'Your name'), nameIn,
    el('label', { class: 'set-label' }, 'Your role'), roleBox,
    saveBtn,
    el('hr'),
    server
      ? el('button', { class: 'btn', type: 'button', onclick: () => { closeSheet(); rejoin(); } }, 'Rejoin the hub')
      : el('button', { class: 'btn', type: 'button', onclick: () => { closeSheet(); joinScreen(); } }, 'Pair with the hub again'),
    el('p', { class: 'muted' }, 'If the intercom or the wifi fails, switch to the WhatsApp group call.')));
}

function applySettings() {
  save(SETTINGS_KEY, settings);
  setVoiceVolume(settings.volume, settings.muted);
  $('#muteBadge').hidden = !settings.muted;
}

// Night screen: near-black with just the talking bar and Talk button.
function wake() {
  lastTouch = Date.now();
  document.body.classList.remove('night');
}

function nightTick() {
  const sleepy = settings.night && started && link && link.state === 'open' && !talking && !incoming.length && !document.querySelector('#sheet:not([hidden])');
  if (sleepy && Date.now() - lastTouch > NIGHT_AFTER_MS) document.body.classList.add('night');
}

// ---------------------------------------------------------------- link

function useLink(l) {
  if (link && link !== l) link.close();
  link = l;
  l.addEventListener('message', (e) => {
    if (l !== link) return;
    lastMsgAt = performance.now();
    onMessage(l, e.detail);
  });
  l.addEventListener('state', (e) => {
    if (l !== link) return;
    const s = e.detail;
    if (s === 'open') {
      reconnecting = false;
      attempt = 0;
      lostSince = 0;
      clearTimeout(retryTimer);
      lastMsgAt = performance.now();
      l.send({ t: 'hello', rid: identity && identity.id, reconnect: !server && !!(identity && identity.cert), name: profile.name, role: profile.role });
      showMain();
    } else if (s === 'reconnecting') {
      if (!lostSince) lostSince = Date.now();
      setTalkingOff();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => { if (l === link && l.state !== 'open') reconnect(); }, 4000);
    } else if (s === 'closed') {
      if (!lostSince) lostSince = Date.now();
      setTalkingOff();
      if (!reconnecting) reconnect();
    }
    render();
  });
}

function setTalkingOff() {
  if (!talking) return;
  talking = false;
  if (mic) mic.enabled = false;
  render();
}

async function onMessage(l, m) {
  if (m.t === 'welcome') { myId = m.id; }
  else if (m.t === 'roster') {
    roster = Array.isArray(m.members) ? m.members : [];
    if (panel) panel.fill();
    render();
  } else if (m.t === 'offer') await acceptAudioOffer(l, m.sdp);
  else if (m.t === 'call') { if (m.from && m.from.id !== myId) showIncoming(m); }
  else if (m.t === 'callSent') {
    if (lastSent && !lastSent.id && lastSent.kind === m.kind) { lastSent.id = m.id; lastSent.n = m.n; render(); }
  } else if (m.t === 'acks') {
    if (lastSent && lastSent.id === m.id) { lastSent.acks = m.by || []; render(); }
  } else if (m.t === 'standby') prepareStandby(l, m.sdp);
  else if (m.t === 'armed') { pairing = { offer: m.offer }; save(PAIRING_KEY, pairing); }
  else if (m.t === 'forget') forget('The hub removed this phone. Pair again to rejoin.');
}

// The hub adds the audio after pairing: its mix for us comes in, our mic goes out.
async function acceptAudioOffer(l, sdp) {
  const pc = l.pc;
  try {
    await pc.setRemoteDescription({ type: 'offer', sdp });
    const tr = pc.getTransceivers().find((t) => t.receiver.track && t.receiver.track.kind === 'audio');
    if (tr) {
      tr.direction = 'sendrecv';
      if (mic) await tr.sender.replaceTrack(mic);
      playVoice(tr.receiver.track);
    }
    await pc.setLocalDescription(await pc.createAnswer());
    l.send({ t: 'answer', sdp: pc.localDescription.sdp });
  } catch (err) {
    console.warn('Could not set up audio', err);
  }
}

function playVoice(track) {
  const stream = new MediaStream([track]);
  if (voice) { try { voice.source.disconnect(); } catch {} }
  const source = audioContext().createMediaStreamSource(stream);
  source.connect(voiceOut());
  // Chrome only feeds a remote track into Web Audio while a media element plays it.
  const sink = (voice && voice.sink) || new Audio();
  sink.muted = true;
  sink.srcObject = stream;
  sink.play().catch(() => {});
  voice = { source, sink };
}

async function prepareStandby(l, offerSdp) {
  if (!identity || !identity.cert) return;
  try {
    const sdp = await standbyAnswer(offerSdp, identity);
    l.send({ t: 'standbyAnswer', offer: offerSdp, sdp });
  } catch (err) {
    console.warn('Could not prepare reconnect', err);
  }
}

// ---------------------------------------------------------------- hub server

// Ask the hub page (through the server) to link up with this phone.
function requestJoin() {
  clearTimeout(joinTimer);
  if (!signal || !started || (link && link.state === 'open')) return;
  if (hubOnline) signal.send('hub', { t: 'join', name: profile.name, role: profile.role });
  // Try again if nothing has linked up in a few seconds.
  joinTimer = setTimeout(requestJoin, hubOnline ? 6000 : 3000);
}

function rejoin() {
  if (link) { const l = link; link = null; l.close(); }
  lostSince = 0;
  requestJoin();
  render();
}

async function answerHub(offerText) {
  if (link && link.state === 'open') return;
  try {
    const res = await createRemoteAnswer(offerText, identity);
    useLink(res.link);
    await signal.send('hub', { t: 'answer', answer: res.answerText });
  } catch (err) {
    console.warn('Could not answer the hub', err);
  }
}

function startSignal() {
  const id = (identity && identity.id) || 'p' + Math.random().toString(36).slice(2, 12);
  signal = openSignal(id, {
    onMessage: (from, msg) => {
      if (from !== 'hub') return;
      if (msg.t === 'offer') answerHub(msg.offer);
    },
    onEvent: (e) => {
      if (e.t === 'hello') { hubOnline = !!e.hubOnline; requestJoin(); }
      else if (e.t === 'hubOnline') { hubOnline = true; requestJoin(); }
      else if (e.t === 'hubOffline') hubOnline = false;
      render();
    },
  });
}

function forget(text) {
  if (server) { rejoin(); return; }
  pairing = null;
  save(PAIRING_KEY, null);
  clearTimeout(retryTimer);
  reconnecting = false;
  if (link) { const l = link; link = null; l.close(); }
  roster = [];
  joinScreen(text);
}

// Reconnect to the hub's waiting standby. No codes to scan.
async function reconnect() {
  clearTimeout(retryTimer);
  if (server) {
    // A link that has gone quiet is dead even if it still says open.
    if (link && link.state === 'open' && performance.now() - lastMsgAt > 6000) { const l = link; link = null; l.close(); }
    if (!lostSince) lostSince = Date.now();
    reconnecting = true;
    clearTimeout(joinTimer);
    joinTimer = setTimeout(requestJoin, 800);
    render();
    return;
  }
  if (!pairing || !pairing.offer || !identity || !identity.cert) {
    if (link) { const l = link; link = null; l.close(); }
    reconnecting = false;
    joinScreen('Lost the hub. Pair again to rejoin.');
    return;
  }
  if (document.visibilityState === 'hidden') { reconnecting = false; return; }
  reconnecting = true;
  attempt++;
  if (!lostSince) lostSince = Date.now();
  render();
  let l = null;
  try {
    l = await reconnectToStandby(pairing.offer, identity);
    useLink(l);
  } catch (err) {
    console.warn('Reconnect failed', err);
  }
  const t0 = performance.now();
  const check = () => {
    if (!l || l !== link) { if (!l) reconnect(); return; }
    if (l.state === 'open') return;
    const busy = l.pc && (l.pc.connectionState === 'connecting' || l.pc.connectionState === 'connected');
    if (busy && performance.now() - t0 < 15000) { retryTimer = setTimeout(check, 1000); return; }
    reconnect();
  };
  retryTimer = setTimeout(check, attempt > 3 ? 5000 : 3000);
}

// ---------------------------------------------------------------- joining

function show(id) {
  for (const s of document.querySelectorAll('.phone-screen')) s.hidden = s.id !== id;
}

function profileScreen(next) {
  const params = new URLSearchParams(location.hash.slice(1));
  const preset = ROLES.some((r) => r.id === params.get('role')) ? params.get('role') : profile && profile.role;
  show('profileScreen');
  const nameIn = $('#nameIn');
  nameIn.value = profile ? profile.name : '';
  const box = $('#rolePick');
  let picked = preset || null;
  box.replaceChildren(...ROLES.map((r) => el('button', { type: 'button', class: 'chip', 'data-role': r.id, 'aria-pressed': String(r.id === picked), style: { '--role': r.color } }, r.name)));
  box.onclick = (e) => {
    const b = e.target.closest('[data-role]');
    if (!b) return;
    picked = b.dataset.role;
    for (const x of box.children) x.setAttribute('aria-pressed', String(x === b));
  };
  $('#profileGo').onclick = () => {
    const name = nameIn.value.trim().slice(0, 40);
    if (!name) { $('#profileMsg').textContent = 'Type your name first.'; nameIn.focus(); return; }
    if (!picked) { $('#profileMsg').textContent = 'Pick your role.'; return; }
    profile = { name, role: picked };
    save(PROFILE_KEY, profile);
    next();
  };
}

// iOS only plays audio and opens the mic after a tap.
function tapToStart(next) {
  show('startScreen');
  $('#startWho').textContent = `${profile.name} · ${roleName(profile.role)}`;
  $('#startGo').onclick = async () => {
    $('#startMsg').textContent = 'Starting…';
    await resumeAudio();
    applySettings();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }, video: false });
      mic = stream.getAudioTracks()[0];
      mic.enabled = false;
    } catch (err) {
      $('#startMsg').textContent = 'The microphone is blocked. Allow microphone access for this app in Settings, then tap again. You can still listen.';
      console.warn(err);
    }
    testTone();
    started = true;
    next();
  };
}

function joinScreen(note = '') {
  show('joinScreen');
  $('#joinNote').textContent = note;
  $('#joinQr').replaceChildren();
  $('#joinAnswer').hidden = true;
  $('#joinStart').hidden = false;
  $('#joinPasteBox').hidden = true;
}

async function scanHubCode() {
  const video = $('#joinVideo');
  $('#joinScan').hidden = false;
  $('#joinStart').hidden = true;
  let stop = null;
  $('#joinScanCancel').onclick = () => { if (stop) stop(); $('#joinScan').hidden = true; $('#joinStart').hidden = false; };
  try {
    stop = await startScanner(video, async (text) => {
      const at = text.indexOf(PAIR_PREFIX);
      if (at < 0) return false;
      $('#joinScan').hidden = true;
      await pairWith(text.slice(at + PAIR_PREFIX.length));
      return true;
    }, { facingMode: 'environment' });
  } catch {
    $('#joinScan').hidden = true;
    $('#joinStart').hidden = false;
    $('#joinNote').textContent = 'The camera isn\'t available. Scan the hub\'s code with the Camera app instead, or paste the hub\'s link below.';
    $('#joinPasteBox').hidden = false;
  }
}

async function pairWith(code) {
  $('#joinStart').hidden = true;
  $('#joinNote').textContent = 'Getting ready…';
  try {
    const res = await createRemoteAnswer(code, identity);
    pairing = { offer: null };
    save(PAIRING_KEY, pairing);
    useLink(res.link);
    $('#joinQr').innerHTML = await qrSvg(res.answerText);
    $('#joinQr').dataset.code = res.answerText;
    $('#joinAnswer').hidden = false;
    $('#joinNote').textContent = 'Now hold this code up to the hub\'s camera.';
    $('#joinSend').onclick = async () => {
      try {
        if (navigator.share) { await navigator.share({ text: res.answerText }); return; }
      } catch {}
      try { await navigator.clipboard.writeText(res.answerText); $('#joinNote').textContent = 'Code copied. Paste it on the hub.'; } catch {
        $('#joinNote').textContent = res.answerText;
      }
    };
  } catch (err) {
    console.error(err);
    $('#joinStart').hidden = false;
    $('#joinNote').textContent = 'That hub code has expired. Tap Add a phone on the hub and scan the new code.';
  }
}

function showMain() {
  show('mainScreen');
  // The pairing code and desk role are used up now; a reload shouldn't ask again.
  if (location.hash.startsWith(PAIR_PREFIX) || location.hash.includes('role=')) history.replaceState(null, '', location.pathname + location.search);
  render();
}

function setupMain() {
  const chips = $('#chips');
  chips.replaceChildren(
    el('button', { type: 'button', class: 'chip all', 'data-role': EVERYONE, style: { '--role': '#F2B78E' } }, 'Everyone'),
    ...ROLES.map((r) => el('button', { type: 'button', class: 'chip', 'data-role': r.id, style: { '--role': r.color } }, r.short || r.name)));
  chips.addEventListener('click', (e) => {
    const b = e.target.closest('[data-role]');
    if (b) setTarget(b.dataset.role === target ? EVERYONE : b.dataset.role);
  });
  const calls = $('#calls');
  calls.replaceChildren(...CALLS.map((c) => el('button', { type: 'button', class: 'call-btn', 'data-call': c.id, style: { '--call': c.color, '--ink': c.ink } }, c.label)));
  calls.addEventListener('click', (e) => {
    const b = e.target.closest('[data-call]');
    if (!b) return;
    b.classList.add('pressed');
    setTimeout(() => b.classList.remove('pressed'), 150);
    sendCall(b.dataset.call);
  });
  $('#incoming').addEventListener('click', ackIncoming);
  $('#panelBtn').addEventListener('click', openPanel);
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#joinBtn').addEventListener('click', () => joinScreen());
  $('#joinScanBtn').addEventListener('click', scanHubCode);
  $('#joinPasteBtn').addEventListener('click', () => { $('#joinPasteBox').hidden = !$('#joinPasteBox').hidden; });
  $('#joinPasteGo').addEventListener('click', () => {
    const text = $('#joinPasteIn').value.trim();
    const at = text.indexOf(PAIR_PREFIX);
    if (at < 0) { $('#joinNote').textContent = 'That isn\'t a hub link. It contains #pair='; return; }
    $('#joinPasteBox').hidden = true;
    pairWith(text.slice(at + PAIR_PREFIX.length));
  });
  setupTalkButton();
  // Any touch wakes the night screen; a touch that wakes it does nothing else
  // unless it lands on the Talk button.
  document.addEventListener('pointerdown', (e) => {
    const wasNight = document.body.classList.contains('night');
    wake();
    if (wasNight && !e.target.closest('#talkBtn')) { e.preventDefault(); e.stopPropagation(); }
  }, true);
}

export async function startPhone() {
  document.body.classList.add('phone-mode');
  $('#phone').hidden = false;
  setupMain();
  applySettings();
  keepAwake();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    // Back from a locked screen or another app: reconnect straight away.
    if ((server || (pairing && pairing.offer)) && (!link || link.state !== 'open' || performance.now() - lastMsgAt > 2500)) { attempt = 0; reconnect(); }
    if (audioContext().state !== 'running') resumeAudio();
  });
  setInterval(() => {
    nightTick();
    if (link && link.state === 'open' && performance.now() - lastMsgAt > 4000) {
      if (!lostSince) lostSince = Date.now();
      if (!reconnecting && performance.now() - lastMsgAt > 6000) reconnect();
    }
    render();
  }, 1000);

  try { identity = await remoteIdentity(); } catch { identity = null; }
  server = await hubServer();
  window.intercomPhone = {
    get server() { return server; },
    get link() { return link; }, get roster() { return roster; }, get target() { return target; },
    get talking() { return talking; }, get pairing() { return pairing; }, get incoming() { return incoming; }, get lastSent() { return lastSent; },
    setTalking, setTarget, sendCall, ackIncoming, reconnect: () => { attempt = 0; return reconnect(); },
    voiceLevel,
  };

  const code = location.hash.startsWith(PAIR_PREFIX) ? location.hash.slice(PAIR_PREFIX.length) : null;
  const afterStart = () => {
    if (server) { showMain(); startSignal(); }
    else if (code) { joinScreen(); pairWith(code); }
    else if (pairing && pairing.offer) { showMain(); reconnect(); }
    else joinScreen();
  };
  const begin = () => tapToStart(afterStart);
  if (!profile || !profile.name || new URLSearchParams(location.hash.slice(1)).has('role')) profileScreen(begin);
  else begin();
}

// For tests: how loud the incoming voice is right now (0..1).
let analyser = null;
function voiceLevel() {
  if (!analyser) { analyser = audioContext().createAnalyser(); analyser.fftSize = 1024; voiceOut().connect(analyser); }
  const buf = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(buf);
  let peak = 0;
  for (const v of buf) peak = Math.max(peak, Math.abs(v));
  return peak;
}
