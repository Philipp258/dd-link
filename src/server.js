// The open door: one WebSocket per device, and files by PUT. Without a key every request gets the same empty 401.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { WebSocketServer } from 'ws';
import { findDevice, exchange, whatWas } from './keys.js';

const MB = 1024 * 1024;
export const NET = { pingMs: 20_000, silentMs: 45_000, helloMs: 10_000, maxFrame: 4 * MB, maxFile: 90 * 1000 * 1000, maxFiles: 5000 * MB, maxOpen: 1000 };

/** faults (only the stand-in has them): {onPage(device) -> null | {code, after}, onFrame(device, frame) -> null | {answer} | {ignore}, mute() -> plays dead}. */
export function createServer({ core, store, filesDir, name = 'Agent', open = null, net = {}, faults = null, log = () => {}, trace = () => {} }) {
  const N = { ...NET, ...net };
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(filesDir)) if (f.endsWith('.part')) fs.rmSync(path.join(filesDir, f), { force: true });
  const live = new Map(); // device id -> ws
  let closing = false;
  const send = (ws, f) => {
    if (ws.readyState !== 1 || faults?.mute()) return;
    // One that takes nothing more is as good as gone; it gets everything again when it is back.
    if (ws.bufferedAmount > 32 * MB) return ws.terminate();
    trace('→', ws.device.id, f);
    ws.send(JSON.stringify(f));
  };
  core.wire((d, f) => live.has(d) && send(live.get(d), f), (d) => live.has(d));

  const server = http.createServer({ maxHeaderSize: 8192, connectionsCheckingInterval: 5000 }, (req, res) => void onRequest(req, res));
  server.headersTimeout = 10_000;
  server.requestTimeout = 15 * 60_000; // a big file on a slow line
  server.keepAliveTimeout = 5000;
  server.maxConnections = N.maxOpen;
  const wss = new WebSocketServer({ noServer: true, maxPayload: N.maxFrame, perMessageDeflate: false, autoPong: !faults });

  const deviceOf = (req) => {
    const m = /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(req.headers.authorization || '');
    const d = (m && findDevice(store, m[1])) || null;
    if (m && !d) strange(req, m[1]);
    return d;
  };
  /** Someone with a key that opens nothing: for the owner to see. Written at most every few seconds, however many come. */
  const refused = store.getKv('refused', {});
  let noted = 0;
  function strange(req, key) {
    const what = whatWas(store, key);
    const from = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').at(-1).trim().replace(/[^0-9a-fA-F.:]/g, '').slice(0, 45);
    const r = (refused[what] ||= { count: 0 });
    Object.assign(r, { count: r.count + 1, last: Date.now(), from });
    if (Date.now() - (r.said || 0) > 60_000) (r.said = Date.now()), log('stranger', `a connection with ${what} was refused (from ${from || 'nowhere known'}, ${r.count} so far)`);
    if (Date.now() - noted > 5000) (noted = Date.now()), store.setKv('refused', refused);
  }
  const pathOf = (req) => req.url.split('?')[0];

  async function onRequest(req, res) {
    const end = (code, body = '') => {
      if (res.headersSent) return;
      // The rest of a refused upload is not waited for.
      const h = code >= 400 ? { Connection: 'close' } : {};
      res.writeHead(code, { ...h, 'Content-Length': Buffer.byteLength(body), ...(body ? { 'Content-Type': 'text/plain; charset=utf-8' } : {}) });
      res.end(body);
    };
    req.on('error', () => {});
    res.on('error', () => {});
    try {
      if (closing) return end(503);
      const device = deviceOf(req);
      if (!device) return end(401);
      const m = /\/v1\/files\/([A-Za-z0-9_-]{8,64})$/.exec(pathOf(req));
      if (!m) return end(404, 'There is nothing here.');
      if (req.method === 'GET') return await givePage(device, m[1], res, end);
      if (req.method !== 'PUT') return end(405, 'Files are put here with PUT, pages of meetings read with GET.');
      await takeFile(device, m[1], req, end);
    } catch (ex) {
      log('error', `a request failed: ${ex.message}`);
      end(500, 'The service could not do this.');
    }
  }

  /** The page of a meeting, for the device whose meeting it is. What the app put here itself is not given out again. */
  async function givePage(device, id, res, end) {
    const fault = faults?.onPage(device.id);
    if (fault?.after) await new Promise((ok) => setTimeout(ok, fault.after));
    if (fault?.code) return end(fault.code, 'The stand-in was asked not to give the page.');
    const p = !closing && store.get('select html from pages where file=? and device=?', id, device.id);
    if (closing) return end(503);
    if (!p) return end(404, 'There is no such page, or a newer one took its place.');
    const body = Buffer.from(p.html);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
  }

  async function takeFile(device, id, req, end) {
    const file = path.join(filesDir, id);
    const owner = file + '.of';
    if (fs.existsSync(file)) return fs.existsSync(owner) && fs.readFileSync(owner, 'utf8') === String(device.id) ? (req.resume(), end(201)) : end(409, 'This id is taken.');
    if (Number(req.headers['content-length']) > N.maxFile) return end(413, 'The file is over 90 MB.');
    const used = fs.readdirSync(filesDir).reduce((s, f) => s + (fs.statSync(path.join(filesDir, f), { throwIfNoEntry: false })?.size || 0), 0);
    if (used + (Number(req.headers['content-length']) || 0) > N.maxFiles) {
      log('error', 'the folder for files is full; a file was refused');
      return end(507, 'There is no room for files left on the service.');
    }
    const part = `${file}.${process.hrtime.bigint()}.part`;
    let size = 0;
    const count = new Transform({
      transform(c, _e, cb) {
        size += c.length;
        cb(size > N.maxFile ? Object.assign(new Error('too big'), { big: true }) : null, c);
      },
    });
    try {
      await pipeline(req, count, fs.createWriteStream(part, { mode: 0o600, flush: true }));
      fs.writeFileSync(owner, String(device.id), { mode: 0o600, flush: true });
      fs.renameSync(part, file);
      const d = fs.openSync(filesDir, 'r');
      fs.fsyncSync(d); // the name, too, is on the disk
      fs.closeSync(d);
    } catch (ex) {
      fs.rmSync(part, { force: true });
      if (ex.big) return end(413, 'The file is over 90 MB.');
      if (ex.code === 'ERR_STREAM_PREMATURE_CLOSE' || ex.code === 'ECONNRESET') return; // cut: it is sent again
      throw ex;
    }
    log('file', `${id} from device ${device.id} (${size} bytes)`);
    end(201);
  }
  const fileThere = (device) => (id) => {
    const owner = path.join(filesDir, id + '.of');
    return fs.existsSync(path.join(filesDir, id)) && fs.existsSync(owner) && fs.readFileSync(owner, 'utf8') === String(device);
  };

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const no = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (closing) return no('503 Service Unavailable');
    const device = deviceOf(req);
    if (!device) return no('401 Unauthorized');
    if (!pathOf(req).endsWith('/v1/ws')) return no('404 Not Found');
    wss.handleUpgrade(req, socket, head, (ws) => connected(ws, device));
  });

  function connected(ws, device) {
    ws.device = device;
    ws.last = Date.now();
    ws.on('error', () => {}); // its close follows
    ws.on('pong', () => (ws.last = Date.now()));
    ws.on('ping', (data) => {
      ws.last = Date.now();
      if (faults && !faults.mute()) ws.pong(data); // otherwise ws does it by itself
    });
    const patience = setTimeout(() => ws.close(4408, 'no hello'), N.helloMs);
    ws.on('close', (code) => {
      clearTimeout(patience);
      if (closing || live.get(device.id) !== ws) return;
      live.delete(device.id);
      log('app', `device ${device.id} is gone (${code})`);
      core.connection(device.id, false);
    });
    ws.on('message', (raw, binary) => {
      if (closing) return; // without `got` it comes again
      ws.last = Date.now();
      let f = null;
      try {
        f = binary ? null : JSON.parse(raw.toString());
      } catch {}
      trace('←', device.id, f ?? '(not JSON)');
      if (!live.has(device.id) || live.get(device.id) !== ws) {
        if (ws.greeted) return; // replaced by a newer one: what it still says comes again there
        return hello(ws, f, patience);
      }
      const fault = faults && f && faults.onFrame(device.id, f, ws);
      if (fault) return void (fault.answer && send(ws, fault.answer));
      const answer = core.frame(device.id, f, { fileThere: fileThere(device.id) });
      if (answer) {
        if (answer.t === 'refused') log('refused', `${answer.id} from device ${device.id}: ${answer.why}`);
        send(ws, answer);
      }
    });
  }

  function hello(ws, f, patience) {
    const { device } = ws;
    const out = (why, code) => (send(ws, { t: 'refused', id: null, why, again: false }), ws.close(code, 'refused'));
    if (!f || f.t !== 'hello') return out('The first frame has to be hello.', 4400);
    if (f.v !== 1) return out(`This service speaks version 1, the app version ${String(f.v).slice(0, 10)}. One of the two needs an update.`, 4400);
    clearTimeout(patience);
    const s = (x) => (typeof x === 'string' ? x.slice(0, 100) : null);
    if (!store.get('select seen from devices where id=?', device.id).seen) core.arrived(device.id, s(f.device) || device.name, device.name);
    store.run('update devices set seen=?, app=?, version=?, shown=? where id=?', Date.now(), s(f.app), s(f.version), s(f.device), device.id);
    const known = f.box === device.box;
    const after = Number.isSafeInteger(f.after) && f.after >= 0 ? f.after : 0;
    // The app knows more than this service (its data came from a backup): numbers must never go backwards.
    if (known) store.run('update devices set past=max(past,?), n=max(n,?) where id=?', after, after, device.id);
    const { n } = store.get('select n from devices where id=?', device.id);
    ws.greeted = true;
    const old = live.get(device.id);
    live.set(device.id, ws);
    if (old) old.close(4409, 'another connection with this key'), setTimeout(() => old.terminate(), 5000).unref();
    log('app', `device ${device.id} is here (${s(f.app)} ${s(f.version)})${known ? '' : ', begins anew'}`);
    core.connection(device.id, true);
    // The key goes on the disk first, then out; the trace of the stand-in is the only place that ever shows one.
    const key = device.invitation ? { key: exchange(store, device.id) } : {};
    send(ws, { t: 'welcome', v: 1, box: device.box, n, name, open, accepts: core.accepts(), ...key });
    if (known) for (const i of core.since(device.id, after)) send(ws, i);
    for (const x of core.states(device.id)) send(ws, x);
  }

  let beats = 0;
  const every = Math.min(1000, N.pingMs);
  const beat = setInterval(() => {
    beats++;
    for (const ws of wss.clients) {
      if (faults?.mute()) continue;
      if (Date.now() - ws.last > N.silentMs) ws.terminate();
      else if (beats % Math.round(N.pingMs / every) === 0 && ws.readyState === 1) ws.ping();
      // A key taken back ends its connection, too.
      if (store.get('select revoked from devices where id=?', ws.device.id)?.revoked) ws.terminate();
    }
  }, every);

  /** Files go after 14 days, like everything else. */
  function tidyFiles() {
    for (const f of fs.readdirSync(filesDir)) {
      const p = path.join(filesDir, f);
      const st = fs.statSync(p, { throwIfNoEntry: false });
      if (st && Date.now() - st.mtimeMs > 14 * 24 * 3600_000) fs.rmSync(p, { force: true });
    }
  }
  tidyFiles();
  const daily = setInterval(tidyFiles, 6 * 3600_000);

  return {
    server,
    live,
    cut: () => wss.clients.forEach((ws) => ws.terminate()),
    listen: (port, host = '127.0.0.1') => new Promise((ok, no) => server.once('error', no).listen(port, host, () => (server.off('error', no), ok(server.address().port)))),
    close: () =>
      new Promise((ok) => {
        closing = true;
        if (Object.keys(refused).length) store.setKv('refused', refused);
        clearInterval(beat);
        clearInterval(daily);
        for (const ws of wss.clients) ws.close(1012, 'restarting');
        setTimeout(() => wss.clients.forEach((ws) => ws.terminate()), 200).unref();
        server.close(ok);
        server.closeAllConnections();
      }),
  };
}
