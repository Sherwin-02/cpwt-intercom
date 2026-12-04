# CPWT Crew Intercom

A push-to-talk intercom for the Citipointe West Tamil event crew (Sound, Lighting, AV, Backstage, Stage Manager). It runs on the church wifi with no internet, as an offline web app on GitHub Pages. The WhatsApp group call stays as the backup.

## How it fits together

- **Hub:** the church PC opens the app in Chrome and picks **Hub**. Every phone links straight to it over the wifi (WebRTC, no server, no internet). The hub mixes the voices and sends each phone its own mix. Keep the hub page open for the whole event.
- **Phones:** each crew member opens the app on their phone, picks their name and role, and taps **Tap to start** (turns on the mic and plays a test tone).

## Before the first event (while online)

1. Open the app's address on each phone in Safari (iPhone) or Chrome (Android) and **Add to Home Screen**. It is then saved for offline use.
2. Print a QR code for each desk holding the address plus the role, for example `https://sherwin-02.github.io/cpwt-intercom/#role=lighting`, so the role is already picked.

## On the day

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

Test (a hub and three phones in headless Chromium with a fake mic):

```
NODE_PATH=$(npm root -g) node tests/intercom.mjs
```

Vendored libraries are listed in `vendor/README.md`.
