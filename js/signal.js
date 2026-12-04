// Talking to the hub server on the church PC (server/hub-server.mjs), when the
// app was opened from it. The server only passes short messages between the
// hub page and each phone so they can link up; the voice goes directly
// between them. When the app comes from GitHub Pages there is no server, and
// pairing falls back to QR codes.

let serverInfo; // undefined = not checked yet, null = no server

export async function hubServer() {
  if (serverInfo !== undefined) return serverInfo;
  serverInfo = null;
  if (location.protocol === 'file:' || /github\.io$/.test(location.hostname)) return null;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 2500);
    const res = await fetch('signal/info', { cache: 'no-store', signal: ctl.signal });
    clearTimeout(t);
    if (res.ok) serverInfo = await res.json();
  } catch {}
  return serverInfo;
}

// Listens for messages addressed to `id`. onMessage(from, msg); onEvent(evt)
// for server notices such as { t: 'hubOnline' }.
export function openSignal(id, { onMessage, onEvent }) {
  let es = null;
  let closed = false;
  const connect = () => {
    if (closed) return;
    es = new EventSource(`signal/events?id=${encodeURIComponent(id)}`);
    es.onmessage = (e) => {
      let data;
      try { data = JSON.parse(e.data); } catch { return; }
      if (data.from !== undefined && data.msg) onMessage(data.from, data.msg);
      else if (onEvent) onEvent(data);
    };
    es.onerror = () => {
      if (onEvent) onEvent({ t: 'serverLost' });
      // EventSource retries by itself while the server is reachable.
      if (es.readyState === EventSource.CLOSED) { es = null; setTimeout(connect, 2000); }
    };
  };
  connect();
  return {
    async send(to, msg) {
      try {
        const res = await fetch(`signal/send?from=${encodeURIComponent(id)}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to, msg }), cache: 'no-store',
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    close() { closed = true; if (es) es.close(); },
  };
}
