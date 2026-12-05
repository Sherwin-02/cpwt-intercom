# CPWT Crew Intercom

A push-to-talk intercom for the Citipointe West Tamil event crew (Sound, Lighting, AV, Backstage, Stage Manager). It runs on the church wifi with no internet, as an offline web app on GitHub Pages. The WhatsApp group call stays as the backup.

## How it fits together

- **Hub:** the church PC opens the app in Chrome and picks **Hub**. Every phone links straight to it over the wifi (WebRTC, no server, no internet). The hub mixes the voices and sends each phone its own mix. Keep the hub page open for the whole event.
- **Phones:** each crew member opens the app on their phone, picks their name and role, and taps **Tap to start** (turns on the mic and plays a test tone).

## Hub server on the church PC (recommended: no scanning)

With the small hub server running on the church PC, phones join by just opening the app. Nobody scans anything at the event, and if the hub page reloads, phones come back by themselves.

**Set up the PC once**

1. Install [Node.js](https://nodejs.org) (the LTS version) on the church PC.
2. Download this repository onto the PC (green **Code** button → **Download ZIP**, then unzip it somewhere permanent).
3. Ask whoever runs the church router to give the PC a fixed address on the wifi (a DHCP reservation). The printed desk QR codes contain that address.
4. Double-click **start-hub.bat** (Windows) or **start-hub.command** (Mac). A window opens saying the hub server is running, and Chrome opens the hub page. If Windows asks whether to allow Node.js on the network, choose **Private networks** and **Allow**.
5. On the hub page, tap **Desk QR codes** and print them.

**Set up each phone once**

Scan a desk QR code with the phone's camera. The page that opens walks through trusting the church hub's certificate (phones only allow the microphone on secure pages), then **Open the intercom** and **Add to Home Screen**. On iPhone that is: download the certificate, install it in Settings → General → VPN & Device Management, then switch it on in Settings → General → About → Certificate Trust Settings.

**On the day**

1. On the church PC, double-click **start-hub.bat** (or **start-hub.command**). Keep its window and the hub page open.
2. Each crew member opens **Intercom** from their home screen and taps **Tap to start**. That's it.

The certificate files are made the first time the server runs and kept in `server/certs/` (not in git). If the PC's address changes, the server makes a new certificate for it by itself and phones keep working, but the printed QR codes need printing again. Start it with `node server/hub-server.mjs --ip=192.168.x.x` to choose the address when the PC has more than one.

Without the hub server (for example from GitHub Pages), the app falls back to pairing each phone by QR code as described below.

## QR pairing (no hub server)

### Before the first event (while online)

1. Open the app's address on each phone in Safari (iPhone) or Chrome (Android) and **Add to Home Screen**. It is then saved for offline use.
2. Print a QR code for each desk holding the address plus the role, for example `https://sherwin-02.github.io/cpwt-intercom/#role=lighting`, so the role is already picked.

### On the day

1. On the church PC, open the app in Chrome, pick **Hub**, and tap **Add a phone**.
2. On each phone, open the app, tap **Scan hub code** and point it at the hub's code. The phone then shows its own code: hold it up to the PC's camera. No camera on the PC? Tap **Send code instead** on the phone and paste it on the hub.
3. The hub's code refreshes by itself for the next phone.

After that, a phone reconnects by itself when its screen locks, it switches apps or the wifi blips. If the hub page is closed or reloaded, every phone pairs again.

Phone checklist: Auto-Lock to Never, Do Not Disturb on, charged or on a power bank, mobile data off, one earbud in.

## The phone screen

| Control | What it does |
| --- | --- |
| Talk button (lower half) | Hold to talk to everyone, release to stop. A click in the earbud marks start and end |
| Role chips | Tap one to talk to that role only. Goes back to Everyone after release or 10 seconds |
| Top bar | Who is talking, in their role's colour. "Sound → you" for a direct call |
| Standby, Go, Mic check, Need help | Sends a quick call to everyone (or the selected role). Every receiving screen flashes with a tone (and vibrates on Android). Tap to acknowledge; the sender sees who did |
| Who's on | Everyone connected, with a dot for connected, reconnecting or gone |
| ⚙︎ | Listen volume, Mute incoming (quick calls still flash), Night screen, test tone, name and role, pair again |

Night screen: after 30 seconds untouched it dims to just the talking bar and Talk button. Tap to wake.

## Development

Plain ES modules, no build step. `sw.js` caches every file for offline use: bump `VERSION` there and `APP_VERSION` in `js/main.js` on every change, and add new files to the cache list.

- `js/pairing.js`: the WebRTC link and QR pairing, adapted from Cue Pad. Pairing sets up a data channel only, then the hub adds the audio over it.
- `js/hub.js`: Hub mode, the per-listener voice mix, quick-call relay and connected list.
- `js/phone.js`: the phone screen.
- `js/roles.js`: roles, role colours and quick calls.

- `server/hub-server.mjs`: the hub server (no dependencies). `server/certs.mjs` makes its certificates. `js/signal.js` is the app's side of it.

Tests (headless Chromium with fake mics):

```
NODE_PATH=$(npm root -g) node tests/intercom.mjs   # hub and three phones, QR pairing
NODE_PATH=$(npm root -g) node tests/server.mjs     # hub server, certificate, joining with no scanning
```

Vendored libraries are listed in `vendor/README.md`.
