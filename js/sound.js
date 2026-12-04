// Short tones played straight from Web Audio: the talk click, quick-call
// tones and the earbud test tone. One AudioContext for the whole page, started
// from a tap (iOS only plays audio after one).

let ctx = null;
let out = null; // master for incoming voice
let fx = null; // tones and clicks (still heard when incoming is muted)

export function audioContext() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC({ latencyHint: 'interactive' });
    out = ctx.createGain();
    out.connect(ctx.destination);
    fx = ctx.createGain();
    fx.gain.value = 0.6;
    fx.connect(ctx.destination);
  }
  return ctx;
}

export async function resumeAudio() {
  const c = audioContext();
  if (c.state !== 'running') { try { await c.resume(); } catch {} }
  return c.state === 'running';
}

export function voiceOut() {
  audioContext();
  return out;
}

export function setVoiceVolume(v, muted) {
  audioContext();
  out.gain.setTargetAtTime(muted ? 0 : v, ctx.currentTime, 0.02);
}

function beep(freq, start, dur, level = 0.35, type = 'sine') {
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = type;
  o.frequency.value = freq;
  g.gain.setValueAtTime(0, start);
  g.gain.linearRampToValueAtTime(level, start + 0.006);
  g.gain.setValueAtTime(level, start + Math.max(0.006, dur - 0.02));
  g.gain.linearRampToValueAtTime(0, start + dur);
  o.connect(g).connect(fx);
  o.start(start);
  o.stop(start + dur + 0.02);
}

// The short click in the earbud when the mic opens (up) or closes (down).
export function click(on) {
  if (!ctx || ctx.state !== 'running') return;
  const t = ctx.currentTime + 0.005;
  beep(on ? 1400 : 900, t, 0.035, 0.25, 'triangle');
}

export function playTone(freqs) {
  if (!ctx || ctx.state !== 'running') return;
  let t = ctx.currentTime + 0.01;
  for (const f of freqs) { beep(f, t, 0.13, 0.4); t += 0.17; }
}

export function testTone() {
  playTone([523, 659, 784]);
}
