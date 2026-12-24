import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import command from '../src/connectors/command.js';
import claude from '../src/connectors/claude.js';
import { runFake } from '../src/fake.js';
import { caddyAddress } from '../src/address.js';
import { up, client, until, tmp, wait } from './help.js';

const open = async (t, connector, more = {}) => {
  const s = await up(t, { connector, ...more });
  const d = s.device();
  const app = client(d.link);
  t.after(app.close);
  await app.until(() => app.welcome);
  return { s, d, app };
};

test('a command: their text on its input, its output as the answer while it prints, one after the other', async (t) => {
  const notes = path.join(tmp(), 'notes');
  const { app } = await open(t, command({ command: `cat >> ${notes}; echo "This has been noted. "; sleep 0.4; echo "And that was all of it."`, plain: true }));
  const a = app.said('buy milk');
  const b = app.said('call mum');
  await app.until(() => app.items.length === 1);
  assert.equal(app.items[0].text, 'This has been noted.');
  await app.end(b);
  assert.equal(app.text(a), 'This has been noted. And that was all of it.');
  assert.equal(fs.readFileSync(notes, 'utf8'), 'buy milk\ncall mum\n');
});

test('a command that fails, says nothing, or is cut off by a restart', async (t) => {
  const { app } = await open(t, command({ command: 'read x; case "$x" in bad) echo broken >&2; exit 4;; esac', plain: true }));
  assert.match((await app.end(app.said('bad'))).why, /error 4: broken/);
  assert.match((await app.end(app.said('quiet'))).why, /without an answer/);
  const count = path.join(tmp(), 'count');
  const slow = () => command({ command: `echo x >> ${count}; sleep 20`, plain: true });
  const first = await open(t, slow());
  const id = first.app.said('one');
  await until(() => fs.existsSync(count));
  await first.s.stop();
  const s = await up(t, { connector: slow(), dir: first.s.dir });
  const back = client(first.d.link.replace(/:\d+/, ':' + s.port), { box: first.app.box, after: first.app.n });
  t.after(back.close);
  assert.match((await back.end(id)).why, /restarted/);
  assert.equal(fs.readFileSync(count, 'utf8'), 'x\n'); // never started twice
});

test('Claude Code (a scripted one): sentences, a crash, no login, the conversation goes on after a restart', async (t) => {
  const bin = fileURLToPath(new URL('./fake-claude.js', import.meta.url));
  const { s, d, app } = await open(t, claude({ bin, folder: tmp() }));
  const a = app.said('hello');
  await app.end(a);
  assert.equal(app.text(a), 'Resumed is false here. This is the second sentence.');
  const c = await app.end(app.said('crash'));
  assert.match(c.why, /ended \(7\)/);
  assert.match((await app.end(app.said('login'))).why, /Not logged in/);
  app.close();
  await s.stop();
  const s2 = await up(t, { connector: claude({ bin, folder: tmp() }), dir: s.dir });
  const app2 = client(d.link.replace(/:\d+/, ':' + s2.port), { box: app.box, after: app.n });
  t.after(app2.close);
  const b = app2.said('again');
  await app2.end(b);
  assert.match(app2.text(b), /Resumed is true/);
});

test('the stand-in does what its help says', async (t) => {
  const f = await runFake({ port: 0, quiet: true, input: null, print: () => {} });
  t.after(() => f.stop());
  const app = client(`http://127.0.0.1:${f.port}/#${f.key}`);
  t.after(app.close);
  await app.until(() => app.welcome);
  const ends = [];
  // Not at once: a cut for one of them would take the answers of the others along.
  for (const w of ['fail', 'lost', 'insert', 'cut', 'busy']) {
    const id = app.said(w + ' please');
    if (w === 'busy') await app.until(() => app.frames.some((x) => x.t === 'refused' && x.id === id && x.again)), app.raw({ t: 'said', id, text: 'busy please', from: 'dictation' });
    ends.push((await app.end(id)).t);
  }
  assert.deepEqual(ends, ['failed', 'done', 'done', 'done', 'done']);
  assert.ok(app.items.some((i) => i.t === 'insert'));
  app.said('refuse this');
  await app.until(() => app.frames.some((x) => x.t === 'refused' && !x.again));
  let pongs = 0;
  const ping = async () => ((pongs = 0), app.ws.on('pong', () => pongs++), app.ws.ping(), await wait(200), app.ws.removeAllListeners('pong'), pongs);
  assert.equal(await ping(), 1);
  f.command('mute');
  const unheard = app.said('into the void');
  assert.equal(await ping(), 0);
  assert.equal(app.frames.some((x) => x.id === unheard), false);
  f.command('mute');
  await app.end(unheard);
  f.command('news Hello there.');
  f.command('down 0.3');
  await app.until(() => app.closes.includes(1012));
  await app.end(app.said('after it was down'));
});

test('Caddy: a block is added once, the old file is kept, a refused change is undone', async (t) => {
  const file = path.join(tmp(), 'Caddyfile');
  fs.writeFileSync(file, 'example.test {\n\treverse_proxy 127.0.0.1:1\n}\n');
  const o = { port: 8797, ip: '203.0.113.7', file, reload: false };
  let r;
  try {
    r = caddyAddress(o);
  } catch (ex) {
    if (/not installed/.test(ex.message)) return t.skip('no caddy here');
    throw ex;
  }
  assert.match(r.url, /^https:\/\/link-[0-9a-f]{6}\.203-0-113-7\.sslip\.io$/);
  assert.match(fs.readFileSync(file, 'utf8'), /^example\.test/);
  assert.deepEqual([caddyAddress(o).url, caddyAddress(o).changed], [r.url, false]);
  const good = fs.readFileSync(file, 'utf8');
  assert.throws(() => caddyAddress({ ...o, port: 9, host: 'bad{name' }), /undone/);
  assert.equal(fs.readFileSync(file, 'utf8'), good);
});

test('setup: a name nobody chose goes with the agent, a chosen one stays', () => {
  const dir = path.join(tmp(), 'link');
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const name = (...args) => {
    const r = spawnSync(process.execPath, [cli, 'setup', '--dir', dir, '--no-service', '--address', 'local', '--device', 'Test', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).name;
  };
  assert.equal(name('--agent', 'command', '--command', 'cat'), 'Command');
  assert.equal(name('--agent', 'bb', '--chat', 'thr_abc123'), 'bb');
  assert.equal(name('--name', 'Ada'), 'Ada');
  assert.equal(name('--agent', 'command', '--command', 'cat'), 'Ada');
});
