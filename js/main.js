// Entry point: pick Phone or Hub mode. A pairing link (#pair=) or a desk QR
// (#role=) always opens the phone; otherwise the last choice is remembered.
import { load, save, $ } from './ui.js';

export const APP_VERSION = '0.2.0';

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

const hash = location.hash;
const forced = hash.startsWith('#pair=') || hash.includes('role=') ? 'phone' : hash === '#hub' ? 'hub' : null;
const mode = forced || load('cpwt.intercom.mode', null);

$('#version').textContent = 'v' + APP_VERSION;
$('#logo')?.addEventListener('error', (e) => e.target.remove());

async function start(m) {
  save('cpwt.intercom.mode', m);
  $('#chooser').hidden = true;
  if (m === 'hub') (await import('./hub.js')).startHub();
  else (await import('./phone.js')).startPhone();
}

if (mode === 'phone') start('phone');
else if (mode === 'hub') {
  // The hub needs one tap so the browser lets it play audio.
  $('#chooser').hidden = false;
  $('#chooseMsg').textContent = 'This computer was the hub last time.';
  $('#choosePhone').onclick = () => start('phone');
  $('#chooseHub').onclick = () => start('hub');
} else {
  $('#chooser').hidden = false;
  $('#choosePhone').onclick = () => start('phone');
  $('#chooseHub').onclick = () => start('hub');
}
