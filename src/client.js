// A scripted app: one end of the protocol, for tests and measuring.
import crypto from 'node:crypto';
import WebSocket from 'ws';

export const newId = () => crypto.randomBytes(9).toString('base64url');
export function wsUrl(link) {
  const u = new URL(link);
  const key = u.hash.slice(1);
  return { url: `${u.protocol === 'http:' ? 'ws:' : 'wss:'}//${u.host}${u.pathname.replace(/\/$/, '')}/v1/ws`, files: `${u.origin}${u.pathname.replace(/\/$/, '')}/v1/files/`, key };
}

/** Behaves like the apps: keeps what isn't confirmed and sends it again after a drop, asks for what it missed. */
export function client(link, { device = 'scripted', reconnect = true, box = null, after = 0, app = 'mac' } = {}) {
  const { url, files, key: linkKey } = wsUrl(link);
  let key = linkKey;
  const c = { frames: [], items: [], welcome: null, n: after, box, closes: [], sent: [] };
  const waiting = new Set();
  const out = new Map(); // id -> frame without got/refused
  let ws;
  let stopped = false;
  const tell = () => waiting.forEach((w) => w());
  /** A page is fetched beside the connection: f.html once it is here, null if a newer one took its place. */
  const fetchPage = async (f) => {
    for (let i = 0; i < 5 && !stopped; i++) {
      try {
        const r = await fetch(files + f.file, { headers: { Authorization: 'Bearer ' + key } });
        (c.fetched ||= []).push(r.status);
        if (r.ok || r.status === 404) return (f.html = r.ok ? await r.text() : null), tell();
      } catch {}
      await new Promise((ok) => setTimeout(ok, 200));
    }
  };
  const open = () => {
    if (stopped) return;
    const mine = (ws = c.ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + key } }));
    let greeted = false;
    mine.on('open', () => mine.send(JSON.stringify({ t: 'hello', v: 1, app, version: '0', device, box: c.box, after: c.n })));
    mine.on('message', (raw) => {
      const f = JSON.parse(raw);
      f.arrived = Date.now();
      c.frames.push(f);
      if (f.t === 'welcome') {
        if (c.box !== f.box) (c.box = f.box), (c.n = f.n);
        c.welcome = f;
        if (f.key) c.key = key = f.key; // the link was an invitation
        greeted = c.greeted = true;
        for (const x of out.values()) mine.send(JSON.stringify(x));
      }
      if (f.n && f.t !== 'welcome') {
        if (f.n <= c.n) c.again = (c.again || 0) + 1;
        c.n = Math.max(c.n, f.n);
        c.items.push(f);
        if (f.t === 'page') fetchPage(f);
      }
      if (f.t === 'got' || (f.t === 'refused' && f.id && !f.again)) out.delete(f.id);
      tell();
    });
    mine.on('error', () => {});
    mine.on('unexpected-response', (_q, r) => (c.closes.push('HTTP ' + r.statusCode), mine.terminate(), tell()));
    mine.on('close', (code) => {
      c.closes.push(code);
      if (greeted) c.greeted = false;
      tell();
      if (reconnect && !stopped && code !== 4409) setTimeout(open, 50);
    });
  };
  c.raw = (f) => ws.send(typeof f === 'string' ? f : JSON.stringify(f));
  c.send = (f) => {
    const x = { id: newId(), at: Date.now(), ...f };
    out.set(x.id, x);
    if (c.greeted && ws.readyState === 1) ws.send(JSON.stringify(x));
    return x.id;
  };
  c.said = (text, more = {}) => c.send({ t: 'said', from: more.call ? 'call' : 'dictation', call: null, text, ...more });
  c.until = (what, ms = 10_000, name = String(what)) =>
    new Promise((ok, no) => {
      const look = () => {
        const r = what(c);
        if (r) clearTimeout(t), waiting.delete(look), ok(r);
      };
      const t = setTimeout(() => (waiting.delete(look), no(new Error(`waited ${ms} ms for ${name}; last frames: ${JSON.stringify(c.frames.slice(-5))}`))), ms);
      waiting.add(look);
      look();
    });
  c.end = (id, ms) => c.until(() => c.items.find((i) => i.to === id && (i.t === 'done' || i.t === 'failed')), ms, 'the end of ' + id);
  c.got = (id, ms) => c.until(() => c.frames.find((f) => f.t === 'got' && f.id === id), ms, 'got ' + id);
  c.text = (id) => c.items.filter((i) => i.to === id && i.t === 'say').map((i) => i.text).join(' ');
  c.cut = () => ws.terminate();
  c.close = () => ((stopped = true), ws.close());
  open();
  return c;
}
