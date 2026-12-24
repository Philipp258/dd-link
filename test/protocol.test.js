import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { up, hand, client, newId, wait, until, sink } from './help.js';

test('a call from its start to its end: got, state, pieces, done, in order', async (t) => {
  const h = hand();
  const s = await up(t, { connector: h });
  const app = client(s.device().link);
  t.after(app.close);
  await app.until(() => app.welcome);
  assert.deepEqual([app.welcome.v, app.welcome.n, app.welcome.name, app.welcome.accepts], [1, 0, 'Test', ['files', 'report']]);
  const call = newId();
  await app.got(app.send({ t: 'call', call, state: 'started' }));
  const id = app.said('What time is it?', { call });
  await until(() => h.got.length);
  h.agent.working([id]);
  h.say(id, 'It is ten.', false);
  h.say(id, 'At night.');
  await app.end(id);
  assert.deepEqual(app.items.map((i) => [i.n, i.t, i.to, i.call]), [[1, 'say', id, call], [2, 'say', id, call], [3, 'done', id, undefined]]);
  const seen = app.frames.filter((f) => f.t === 'got' || f.t === 'state').map((f) => f.what || f.t);
  assert.deepEqual(seen.slice(-3), ['got', 'delivered', 'working']);
  assert.match(h.got[0].prompt, /^What time is it\?/);
  assert.match(h.got[0].prompt, /read aloud, sentence by sentence/);
  assert.match(h.got[0].prompt, new RegExp(`\\[In a call.*\\[request: ${id}\\]$`));
});

test('the same id counts once, also after a restart; another device cannot use it', async (t) => {
  const h = hand();
  const s = await up(t, { connector: h });
  const d = s.device();
  const app = client(d.link);
  const id = app.said('once');
  await app.got(id);
  app.raw({ t: 'said', id, from: 'dictation', text: 'once' });
  await app.until(() => app.frames.filter((f) => f.t === 'got' && f.id === id).length === 2);
  const other = client(s.device('mac').link);
  other.said('mine', { id });
  assert.match((await other.until(() => other.frames.find((f) => f.t === 'refused'))).why, /taken/);
  await until(() => h.got.length === 1);
  other.close();
  app.close();
  await s.stop();
  const h2 = hand();
  const s2 = await up(t, { connector: h2, dir: s.dir });
  const app2 = client(d.link.replace(/:\d+/, ':' + s2.port), { box: app.box, after: app.n });
  t.after(app2.close);
  await app2.until(() => app2.welcome);
  app2.raw({ t: 'said', id, from: 'dictation', text: 'once' });
  await app2.got(id);
  h2.say(id, 'Answered after the restart.');
  await app2.end(id);
  assert.equal(h2.got.length, 0);
});

test('what was missed while the connection was gone comes at once, in order, once; another mailbox starts from now', async (t) => {
  const h = hand();
  const s = await up(t, { connector: h });
  const d = s.device();
  const app = client(d.link, { reconnect: false });
  const id = app.said('hello');
  await until(() => h.got.length);
  app.cut();
  await until(() => s.server.live.size === 0);
  h.say(id, 'One.', false);
  h.say(id, 'Two.');
  const back = client(d.link, { box: app.box, after: app.n });
  await back.end(id);
  assert.equal(back.text(id), 'One. Two.');
  assert.equal(back.again, undefined);
  back.close();
  const fresh = client(d.link, { box: 'some-other' });
  t.after(fresh.close);
  await fresh.until(() => fresh.welcome);
  await wait(100);
  assert.deepEqual([fresh.welcome.n, fresh.items.length], [3, 0]);
});

test('a second connection replaces the first with 4409; another version is refused with 4400', async (t) => {
  const s = await up(t);
  const d = s.device();
  const a = client(d.link);
  await a.until(() => a.welcome);
  const b = client(d.link);
  t.after(b.close);
  await b.until(() => b.welcome);
  await a.until(() => a.closes.includes(4409));
  const c = client(s.device('x').link, { reconnect: false });
  await c.until(() => c.ws.readyState === 1);
  const raw = client(s.device('y').link, { reconnect: false });
  await raw.until(() => raw.welcome);
  const { default: WebSocket } = await import('ws');
  const { url, key } = { url: `ws://127.0.0.1:${s.port}/some/path/v1/ws`, key: s.device('z').key };
  const old = new WebSocket(url, { headers: { Authorization: 'Bearer ' + key } });
  const frames = [];
  old.on('message', (m) => frames.push(JSON.parse(m)));
  old.on('open', () => old.send('{"t":"hello","v":2}'));
  const code = await new Promise((ok) => old.on('close', ok));
  assert.equal(code, 4400);
  assert.equal(frames[0].t, 'refused');
  assert.equal(frames[0].again, false);
  c.close();
  raw.close();
});

test('without a key: the same empty 401 for everything, and nothing about what this is', async (t) => {
  const s = await up(t);
  const { key } = s.device();
  const ask = (o) => new Promise((ok, no) => http.request({ port: s.port, host: '127.0.0.1', ...o }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => ok([r.statusCode, b, Object.keys(r.headers).sort().join()])); }).on('error', no).end(o.body));
  const all = await Promise.all([
    ask({ path: '/' }), ask({ path: '/v1/ws' }), ask({ path: '/v1/files/abcdefgh', method: 'PUT', body: 'x' }), ask({ path: '/v1/ws?key=' + key }),
    ask({ path: '/', headers: { Authorization: 'Bearer ' + key.slice(0, -1) + 'x' } }), ask({ path: '/', headers: { Authorization: 'Bearer ' } }), ask({ path: '/', headers: { Authorization: "Bearer ' or 1=1 --aaaaaaaaaaaa" } }),
  ]);
  for (const r of all) assert.deepEqual(r, all[0]);
  assert.deepEqual(all[0].slice(0, 2), [401, '']);
  const up401 = await new Promise((ok) => {
    const c = net.connect(s.port, '127.0.0.1', () => c.write('GET /v1/ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    let b = '';
    c.on('data', (d) => (b += d));
    c.on('close', () => ok(b));
  });
  assert.equal(up401, 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  assert.ok(!s.log.join().includes(key));
});

test('nonsense from someone with a key is refused and breaks nothing', async (t) => {
  const s = await up(t);
  const d = s.device();
  const app = client(d.link);
  t.after(app.close);
  await app.until(() => app.welcome);
  const id = () => newId();
  const bad = ['no json', '[]', '7', 'null', { t: 'said' }, { t: 'said', id: 'short', text: 'x' }, { t: 'said', id: "x'; drop table--", text: 'x' }, { t: 'said', id: id(), text: '  ' }, { t: 'dance', id: id() }, { t: 'heard', id: id(), ns: 'x' },
    { t: 'call', id: id(), call: 'c', state: 'odd' }, { t: 'call', id: id(), state: 'started' }, { t: 'said', id: id(), text: 'x', missed: [{ n: 'x' }] }, { t: 'said', id: id(), text: 'x', files: [{ file: '../../etc/passwd' }] },
    { t: 'said', id: id(), text: 'x', files: [{ file: 'notthere1' }] }, { t: 'data', id: id(), events: [] }];
  for (const f of bad) app.raw(f);
  const refused = await app.until(() => app.frames.filter((f) => f.t === 'refused').length === bad.length && app.frames.filter((f) => f.t === 'refused'), 8000, 'all refusals');
  assert.ok(refused.every((r) => r.why));
  assert.deepEqual(refused.filter((r) => r.again).length, 1); // the file may still come
  const fine = app.said('fine');
  await app.got(fine);
  app.raw({ t: 'said', id: newId(), text: 'x'.repeat(5 * 1024 * 1024) }); // over a frame's size: the connection ends, the service doesn't
  await app.until(() => app.closes.length === 1);
  await app.got(app.said('still fine'));
});

test('files: stored, named in the message, the same id again is fine, too big and foreign ones are not', async (t) => {
  const h = hand();
  const s = await up(t, { connector: h, net: { maxFile: 2_000_000 } });
  const d = s.device();
  const other = s.device('other');
  const put = (key, id, body) => fetch(`http://127.0.0.1:${s.port}/v1/files/${id}`, { method: 'PUT', headers: { Authorization: 'Bearer ' + key }, body }).then((r) => r.status);
  assert.equal(await put(d.key, 'picture-1', Buffer.alloc(1_000_000, 7)), 201);
  assert.equal(await put(d.key, 'picture-1', Buffer.alloc(1_000_000, 7)), 201);
  assert.equal(await put(other.key, 'picture-1', 'x'), 409);
  assert.equal(await put(d.key, 'picture-2', Buffer.alloc(2_000_001)).catch(() => 413), 413);
  const app = client(d.link);
  t.after(app.close);
  await app.got(app.said('look', { files: [{ file: 'picture-1', name: 'cat.png', type: 'image/png' }] }));
  await until(() => h.got.length);
  assert.equal(fs.statSync(h.got[0].files[0].path).size, 1_000_000);
  assert.match(h.got[0].prompt, /cat\.png/);
  assert.ok(!fs.readdirSync(path.join(s.dir, 'files')).some((f) => f.endsWith('.part')));
});

test('a silent connection is dropped, a live one is kept', async (t) => {
  const s = await up(t, { net: { pingMs: 100, silentMs: 500 } });
  const alive = client(s.device().link);
  t.after(alive.close);
  await alive.until(() => alive.welcome);
  const dead = client(s.device('dead').link, { reconnect: false });
  await dead.until(() => dead.welcome);
  dead.ws._socket.pause(); // no pong any more
  await until(() => s.server.live.size === 1, 4000);
  assert.equal(alive.closes.length, 0);
});

test('a key taken back: the connection ends, and it gets in no more', async (t) => {
  const s = await up(t);
  const { revokeDevice } = await import('../src/keys.js');
  const app = client(s.device().link);
  t.after(app.close);
  await app.until(() => app.welcome);
  revokeDevice(s.store, 'phone');
  await app.until(() => app.closes.includes('HTTP 401'));
});

test('a report and technical data go to their commands; a failing command is tried again', async (t) => {
  const reports = sink();
  const data = sink();
  const once = path.join(path.dirname(reports.command.split(' ').pop()), 'once');
  const s = await up(t, { commands: { onReport: `test -e ${once} || { touch ${once}; echo not yet >&2; exit 3; }; ${reports.command}`, onData: data.command }, limits: { noticeRetry: [50] } });
  const app = client(s.device().link);
  t.after(app.close);
  await app.until(() => app.welcome);
  assert.deepEqual(app.welcome.accepts, ['files', 'report', 'data']);
  const id = app.send({ t: 'report', text: 'the voice broke' });
  await app.got(id);
  await app.got(app.send({ t: 'data', v: 1, device: 'd-1', platform: 'mac', events: [{ ms: 3 }] }));
  await until(() => reports.read().length === 1 && data.read().length === 1);
  assert.equal(reports.read()[0].text, 'the voice broke');
  assert.deepEqual([data.read()[0].events, data.read()[0].device, data.read()[0].v], [[{ ms: 3 }], 'd-1', 1]);
  assert.ok(s.log.some((l) => /error.*exit 3: not yet/.test(l)));
});

test('a flood of strangers: someone with a key is still served', async (t) => {
  const s = await up(t);
  const app = client(s.device().link);
  t.after(app.close);
  await app.until(() => app.welcome);
  const idle = Array.from({ length: 300 }, () => net.connect(s.port, '127.0.0.1').on('error', () => {}).resume());
  t.after(() => idle.forEach((c) => c.destroy()));
  idle.forEach((c) => c.write('GET / HTTP/1.1\r\nHost: x\r\n')); // never finished
  const flood = Promise.all(Array.from({ length: 1000 }, () => fetch(`http://127.0.0.1:${s.port}/v1/ws`, { headers: { Authorization: 'Bearer wrong-key-wrong-key' } }).then((r) => r.status)));
  const from = Date.now();
  await app.got(app.said('still there?'), 5000);
  assert.ok(Date.now() - from < 5000);
  assert.ok((await flood).every((c) => c === 401));
  await until(() => idle.every((c) => c.destroyed), 20_000);
});

test('a link is an invitation: exchanged for a lasting key, dead once that was used, or after its time', async (t) => {
  const { invite } = await import('../src/keys.js');
  const out = sink();
  const s = await up(t, { commands: { notHeard: out.command } });
  const make = (name, ms) => `http://127.0.0.1:${s.port}/#${invite(s.store, name, ms).key}`;
  const link = make('Phone');
  // The answer with the key can get lost: the link still works, and the first key used counts.
  const lost = client(link, { reconnect: false });
  await lost.until(() => lost.welcome?.key);
  lost.close();
  const app = client(link, { device: 'Pixel' });
  t.after(app.close);
  await app.until(() => app.welcome?.key);
  assert.match(app.welcome.key, /^[\w-]{32}$/);
  assert.notEqual(app.welcome.key, lost.welcome.key);
  app.cut();
  await app.until(() => app.welcome && !app.welcome.key); // back with its own key
  for (const old of [link, link.replace(/#.*/, '#' + lost.welcome.key)]) {
    const late = client(old, { reconnect: false });
    await late.until(() => late.closes.includes('HTTP 401'));
  }
  const over = client(make('Mac', -1), { reconnect: false });
  await over.until(() => over.closes.includes('HTTP 401'));
  assert.equal((await app.end(app.said('still there'), 300).catch(() => 'open')), 'open');
  // Its owner hears of the first connection, once.
  await until(() => out.all().length);
  await wait(200);
  assert.deepEqual(out.all().map((x) => [x.kind, x.text]), [['device', 'scripted is connected to your assistant now (with the link for "Phone").']]);
  // The strangers are in the log and kept for `status`, and no key is anywhere.
  assert.ok(s.log.some((l) => /the used-up link of "Phone"/.test(l)) && s.log.some((l) => /the expired link of "Mac"/.test(l)) && s.log.some((l) => /an unknown key/.test(l)));
  await s.stop();
  const files = fs.readdirSync(s.dir).filter((f) => f.startsWith('link.db')).map((f) => fs.readFileSync(path.join(s.dir, f), 'latin1')).join('') + s.log.join('\n');
  for (const k of [link.split('#')[1], app.key, lost.key]) assert.equal(files.includes(k), false);
});
