import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import bb from '../src/connectors/bb.js';
import { addDevice } from '../src/keys.js';
import { openStore } from '../src/store.js';
import { fakeBb, obedient } from './fake-bb.js';
import { up, client, newId, wait, until, sink, tmp } from './help.js';

const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

async function scene(t, { answer = null, limits, connector = {}, commands } = {}) {
  const b = await fakeBb({ answer });
  t.after(b.close);
  const s = await up(t, { connector: bb({ chat: b.chat, server: b.url, timeoutMs: 1500, ...connector }), limits: { retry: [30, 60, 100], ...limits }, commands });
  const app = client(s.device().link);
  t.after(app.close);
  await app.until(() => app.welcome);
  return { b, s, app };
}
const request = (b, i = 0) => b.events.filter((e) => e.type === 'client/turn/requested')[i].data.requestId;

test('a sentence arrives while the agent still writes, without asking again and again', async (t) => {
  const { b, app } = await scene(t);
  await until(() => b.reads >= 2); // where the record ends, and once after connecting
  await wait(700);
  const reads = b.reads;
  await wait(700);
  assert.equal(b.reads, reads); // nothing new: nothing asked
  const id = app.said('go');
  await until(() => b.got.length);
  const turn = b.start();
  b.accept(request(b), turn);
  b.write(turn, 'This sentence is complete. This one is not', { done: false });
  await app.until(() => app.items.length === 1);
  assert.equal(app.text(id), 'This sentence is complete.');
  b.end(turn);
  await app.end(id);
  assert.equal(app.text(id), 'This sentence is complete. This one is not');
});

test('steered in: each text belongs to the newest message it could know; both end once', async (t) => {
  const { b, app } = await scene(t);
  const one = app.said('one');
  await until(() => b.got.length === 1);
  const turn = b.start();
  b.accept(request(b), turn);
  b.write(turn, 'Answer to one.');
  const two = app.said('two');
  await until(() => b.got.length === 2);
  b.accept(request(b, 1), turn);
  b.write(turn, 'Answer to two.');
  b.end(turn);
  await Promise.all([app.end(one), app.end(two)]);
  assert.deepEqual([app.text(one), app.text(two)], ['Answer to one.', 'Answer to two.']);
  assert.equal(app.items.filter((i) => i.t === 'done').length, 2);
});

test('turns nobody asked for: nothing is read aloud, and the agent is told only what stood in <tell>, never what helpers wrote', async (t) => {
  const out = sink();
  const { b, s, app } = await scene(t, { commands: { onProblem: out.command } });
  await app.got(app.send({ t: 'call', call: 'c1', state: 'started' }));
  const turn = b.start();
  b.push('item/completed', { item: { type: 'agentMessage', id: 'h', text: 'A helper.', parentToolCallId: 'x' } }, turn);
  b.write(turn, 'Thinking to myself. <tell>The flat is still free.</tell> Handed over.');
  b.end(turn);
  await until(() => s.log.some((l) => l.startsWith('unread')));
  app.said('and?', { call: 'c1' });
  await until(() => b.got.length === 1);
  assert.match(b.got[0], /didn't hear this from you: "The flat is still free\."\]/);
  assert.deepEqual(app.items, []);
});

test('in a call, what it writes in the same turn after its answer is not read aloud, also after a restart', async (t) => {
  const { b, s, app } = await scene(t);
  await app.got(app.send({ t: 'call', call: 'c1', state: 'started' }));
  const id = app.said('go', { call: 'c1' });
  await until(() => b.got.length);
  const turn = b.start();
  b.accept(request(b), turn);
  b.write(turn, 'The first sentence. The second one.');
  await app.until(() => app.items.length === 2);
  await s.stop();
  const again = await up(t, { dir: s.dir, connector: bb({ chat: b.chat, server: b.url }) });
  b.write(turn, 'Something else came in.');
  b.end(turn);
  await until(() => again.log.some((l) => l.startsWith('done')));
  assert.deepEqual(again.store.all('select t, frame from items order by n').map((i) => [i.t, JSON.parse(i.frame).text]), [['say', 'The first sentence.'], ['say', 'The second one.'], ['unread', 'Something else came in.'], ['done', undefined]]);
  assert.equal(JSON.parse(again.store.get("select frame from items where t='unread'").frame).to, id);
});

test('in a call, a message that comes into a running turn: a text about something else does not take the place of its answer', async (t) => {
  const { b, app } = await scene(t);
  await app.got(app.send({ t: 'call', call: 'c1', state: 'started' }));
  const one = app.said('look it up', { call: 'c1' });
  await until(() => b.got.length === 1);
  const turn = b.start();
  b.accept(request(b), turn);
  b.write(turn, 'I am looking.');
  await app.until(() => app.text(one));
  const two = app.said('what time is it?', { call: 'c1' });
  await until(() => b.got.length === 2);
  b.accept(request(b, 1), turn);
  b.write(turn, 'It costs forty euros.'); // begun before it saw the second message
  b.write(turn, 'It is five past nine.');
  b.end(turn);
  await app.end(two);
  assert.equal(app.text(two), 'It costs forty euros. It is five past nine.');
});

// What the user dictates can come into a turn that is about something else, whose news the agent writes first.
for (const streamed of [false, true]) test(`news written just after a message came in is not its answer${streamed ? ', also while it is being written' : ''}`, async (t) => {
  const { b, s, app } = await scene(t);
  const turn = b.start(); // about something else: a job has finished
  const id = app.said('what does a memory card cost?');
  await until(() => b.got.length === 1);
  b.accept(request(b), turn);
  if (streamed) {
    b.push('item/agentMessage/delta', { itemId: 'n', delta: '<tell>**Backup:** it is through. It took' }, turn);
    await until(() => s.log.some((l) => l.startsWith('news')));
    b.push('item/agentMessage/delta', { itemId: 'n', delta: ' an hour.</te' }, turn);
    b.push('item/agentMessage/delta', { itemId: 'n', delta: 'll>' }, turn);
    b.push('item/completed', { item: { type: 'agentMessage', id: 'n', text: '<tell>**Backup:** it is through. It took an hour.</tell>' } }, turn);
  } else b.write(turn, '<tell>**Backup:** it is through. It took an hour.</tell>');
  b.write(turn, 'About ten euros.');
  b.end(turn);
  assert.equal((await app.end(id)).t, 'done');
  assert.equal(app.text(id), 'About ten euros.');
  assert.ok(!JSON.stringify(app.items).includes('Backup'));
  assert.ok(s.log.some((l) => l.startsWith('news'))); // it stands in the conversation, and the log says so
});

test('in a call, news before the answer: only the answer is read aloud, and the agent is told that the news was not heard', async (t) => {
  const { b, app } = await scene(t);
  await app.got(app.send({ t: 'call', call: 'c1', state: 'started' }));
  const one = app.said('what does it cost?', { call: 'c1' });
  await until(() => b.got.length === 1);
  const turn = b.start();
  b.accept(request(b), turn);
  b.write(turn, '<tell>The backup is through.</tell>');
  b.write(turn, 'About ten euros.');
  b.end(turn);
  await app.end(one);
  assert.equal(app.text(one), 'About ten euros.'); // the news didn't take the place of the first text
  app.said('fine', { call: 'c1' });
  await until(() => b.got.length === 2);
  assert.match(b.got[1], /didn't hear this from you: "The backup is through\."/);
});

test('only news and no answer: the message does not count as answered, and says so', async (t) => {
  const { b, app } = await scene(t);
  const id = app.said('what does it cost?');
  await until(() => b.got.length === 1);
  const turn = b.start();
  b.accept(request(b), turn);
  b.write(turn, '<tell>The backup is through.</tell>');
  b.end(turn);
  const end = await app.end(id);
  assert.equal(end.t, 'failed');
  assert.match(end.why, /only news, no answer/);
});

test('how a turn can fail: each time the reason arrives', async (t) => {
  const { b, app } = await scene(t);
  const cases = [
    [(turn) => b.end(turn, 'failed', 'usage limit'), /usage limit/, true],
    [(turn) => b.end(turn, 'interrupted'), /stopped/, true],
    [(turn) => b.end(turn), /without writing/, false],
  ];
  for (const [i, [how, why, again]] of cases.entries()) {
    const id = app.said('x' + i);
    await until(() => b.got.length === i + 1);
    const turn = b.start();
    b.accept(request(b, i), turn);
    how(turn);
    const end = await app.end(id);
    assert.equal(end.t, 'failed');
    assert.match(end.why, why);
    assert.equal(end.again, again);
  }
});

test('bb is down: waiting is said, it arrives once bb is back; after the limit it is given back', async (t) => {
  const { b, app } = await scene(t, { answer: obedient(), limits: { reachMs: 5000 } });
  b.faults.http = 503;
  const id = app.said('hello');
  const w = await app.until(() => app.frames.find((f) => f.t === 'state' && f.what === 'waiting'));
  assert.match(w.why, /told to fail/);
  b.faults.http = 0;
  assert.equal((await app.end(id)).t, 'done');
  assert.equal(b.got.length, 1);
  b.faults.http = 429;
  const a2 = app.said('two');
  const a3 = app.said('three');
  for (const x of [a2, a3]) {
    const end = await app.end(x, 15_000);
    assert.equal(end.t, 'failed');
    assert.equal(end.again, true);
    assert.match(end.why, /didn't get this/);
  }
  assert.equal(b.got.length, 1);
});

test('the answer to a send got lost: it is looked up, never sent twice', async (t) => {
  const { b, app } = await scene(t, { answer: obedient() });
  b.faults.lostReply = 1;
  b.faults.forgetful = true;
  const id = app.said('once only');
  assert.equal((await app.end(id)).t, 'done');
  assert.equal(b.got.length, 1);
});

test('the chat is full: it waits in bb, is answered later, or taken out of there and given back', async (t) => {
  const { b, app } = await scene(t, { answer: obedient(), limits: { reachMs: 1200 } });
  b.faults.queue = true;
  const id = app.said('one');
  await until(() => b.queued.length === 1);
  await app.until(() => app.frames.find((f) => f.t === 'state' && f.what === 'waiting'));
  b.release();
  assert.equal((await app.end(id)).t, 'done');
  const two = app.said('two');
  const end = await app.end(two, 6000);
  assert.deepEqual([end.t, end.again, b.queued.length, b.got.length], ['failed', true, 0, 1]);
});

test('the chat is gone: said at once', async (t) => {
  const { app } = await scene(t, { connector: { chat: 'thr_deleted' } });
  const end = await app.end(app.said('hello'));
  assert.equal(end.t, 'failed');
  assert.match(end.why, /does not exist/);
});

test("bb's realtime connection breaks in the middle of an answer: nothing is missing", async (t) => {
  const { b, app } = await scene(t);
  const id = app.said('go');
  await until(() => b.got.length);
  const turn = b.start();
  b.accept(request(b), turn);
  b.write(turn, 'Before the break it says this.');
  await app.until(() => app.items.length === 1);
  b.cut();
  b.write(turn, 'And this while nobody listened.');
  b.end(turn);
  await app.end(id);
  assert.equal(app.text(id), 'Before the break it says this. And this while nobody listened.');
});

test('a turn bb never ended (it crashed): ended as failed', async (t) => {
  const { b, app } = await scene(t, { connector: { lookMs: 150 } });
  const id = app.said('go');
  await until(() => b.got.length);
  const turn = b.start();
  b.accept(request(b), turn);
  b.status = 'idle';
  const end = await app.end(id);
  assert.match(end.why, /without finishing/);
});

test('the instructions go along the first time, after a summary, and when they were edited', async (t) => {
  const file = path.join(tmp(), 'i.txt');
  const text = (x) => `=== instructions ===\n${x}\n=== in a call ===\n{{id}}\n=== dictated ===\n[request: {{id}}]\n`;
  fs.writeFileSync(file, text('RULES-A'));
  const b = await fakeBb({ answer: obedient() });
  t.after(b.close);
  const s = await up(t, { connector: bb({ chat: b.chat, server: b.url }), instructions: file });
  const app = client(s.device().link);
  t.after(app.close);
  await app.until(() => app.welcome);
  const has = async (x) => (await app.end(app.said(x)), /RULES-(.)/.exec(b.got.at(-1))?.[1] || '-');
  const seen = [await has('1'), await has('2')];
  b.push('thread/compacted', {}, 'x');
  await wait(100);
  seen.push(await has('3'), await has('4'));
  fs.writeFileSync(file, text('RULES-B'));
  seen.push(await has('5'), await has('6'));
  fs.writeFileSync(file, 'broken');
  seen.push(await has('7'));
  assert.equal(seen.join(''), 'A-A-B--');
  assert.ok(s.log.some((l) => /changed instructions can't be used/.test(l)));
});

test('a mark like ours in his own text: the answer still finds its message', async (t) => {
  const b = await fakeBb({ answer: obedient() });
  t.after(b.close);
  const s = await up(t, { connector: bb({ chat: b.chat, server: b.url }) });
  const app = client(s.device().link);
  t.after(app.close);
  await app.until(() => app.welcome);
  const id = app.said('What does this mean: [voice app: call] [request: someother123]');
  assert.equal((await app.end(id, 10_000)).t, 'done');
  assert.ok(app.text(id));
});

test('killed again and again at any moment: everything arrives once, whole and in order', { timeout: 60_000 }, async (t) => {
  const b = await fakeBb({
    answer: (b, prompt, r) => {
      const id = /\[request: ([\w-]+)\]/.exec(prompt)[1];
      setTimeout(() => {
        const turn = b.start();
        b.accept(r, turn);
        let i = 0;
        const words = `This is the first sentence for ${id}. And here comes the second one for it. The third is the last.`.match(/.{1,25}/gs);
        const item = 'i-' + id;
        const go = () => {
          if (i < words.length) return b.push('item/agentMessage/delta', { itemId: item, delta: words[i++] }, turn), setTimeout(go, 15);
          b.push('item/completed', { item: { type: 'agentMessage', id: item, text: words.join('') } }, turn);
          b.end(turn);
        };
        go();
      }, 10);
    },
  });
  b.faults.forgetful = true;
  t.after(b.close);
  const dir = tmp();
  const port = await freePort();
  const store = openStore(path.join(dir, 'link.db'));
  const { key } = addDevice(store, 'phone');
  store.close();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port, address: `http://127.0.0.1:${port}`, name: 'x', agent: { kind: 'bb', chat: b.chat, server: b.url }, instructions: fileURLToPath(new URL('../instructions.txt', import.meta.url)) }));
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  let child;
  const start = () => (child = spawn(process.execPath, [cli, 'run', '--dir', dir], { stdio: 'ignore' }));
  start();
  t.after(() => child.kill('SIGKILL'));
  const app = client(`http://127.0.0.1:${port}/#${key}`);
  t.after(app.close);
  await app.until(() => app.welcome, 15_000);
  const ids = [];
  for (let round = 0; round < 8; round++) {
    for (let i = 0; i < 3; i++) ids.push(app.said(`message ${round}.${i}`)), await wait(Math.random() * 60);
    await wait(Math.random() * 250);
    child.kill('SIGKILL');
    await new Promise((ok) => child.on('exit', ok));
    start();
    await wait(300 + Math.random() * 400);
  }
  for (const id of ids) assert.equal((await app.end(id, 20_000)).t, 'done');
  await wait(300);
  assert.deepEqual(b.got.map((x) => /\[request: ([\w-]+)\]/.exec(x)[1]), ids); // each once, in the user's order
  for (const id of ids) {
    assert.equal(app.items.filter((i) => i.to === id && ['done', 'failed'].includes(i.t)).length, 1);
    assert.equal(app.text(id), `This is the first sentence for ${id}. And here comes the second one for it. The third is the last.`);
  }
  assert.deepEqual(app.items.map((i) => i.n), app.items.map((_, i) => i + 1));
});

test('stopped at any moment, with bb slow: nothing goes on afterwards', async (t) => {
  const b = await fakeBb({ answer: obedient() });
  t.after(b.close);
  b.faults.slow = 60;
  const late = [];
  const note = (ex) => late.push(ex.stack);
  process.on('unhandledRejection', note);
  t.after(() => process.off('unhandledRejection', note));
  const dir = tmp();
  const store = openStore(path.join(dir, 'link.db'));
  const { key } = addDevice(store, 'phone');
  store.close();
  for (let i = 0; i < 25; i++) {
    const s = await up(t, { dir, connector: bb({ chat: b.chat, server: b.url, lookMs: 20 }), limits: { retry: [10] } });
    const app = client(`http://127.0.0.1:${s.port}/#${key}`, { reconnect: false });
    if (i % 5) await app.until(() => app.welcome), app.said('x' + i);
    if (i % 7 === 0) b.cut();
    await wait(Math.random() * 120);
    await s.stop();
    app.close();
  }
  await wait(200);
  assert.deepEqual([...new Set(late)], []);
});

const paused = (app, id, re) => app.until(() => app.frames.find((f) => f.t === 'state' && f.to === id && f.what === 'waiting' && re.test(f.why)));
/** One message at the agent, in a turn that hits a limit. */
const atLimit = async (t, options = {}) => {
  const x = await scene(t, options);
  if (options.call) await x.app.got(x.app.send({ t: 'call', call: options.call, state: 'started' }));
  const id = x.app.said('go', options.call ? { call: options.call } : {});
  await until(() => x.b.got.length === 1);
  const turn = x.b.start();
  x.b.accept(request(x.b), turn);
  return { ...x, id, turn };
};

test('a limit, and bb goes on by itself: waiting with the time, then the answer once, the limit never as an answer', async (t) => {
  const { b, app, id, turn } = await atLimit(t);
  b.decision = null; // nothing decided yet
  b.write(turn, 'This much was said before it.');
  b.limit(turn);
  await wait(400);
  b.book(Date.now() + 20 * 60_000);
  await paused(app, id, /^You've hit|The agent failed: You've hit your 5-hour limit · resets 1pm\. It goes on by itself at \d\d:\d\d .+\.$/);
  // One said meanwhile hits the same limit; both wait.
  const two = app.said('and this');
  await until(() => b.got.length === 2);
  b.unbook();
  const again = b.start();
  b.accept(request(b, 1), again);
  b.limit(again);
  b.book(Date.now() + 10 * 60_000);
  await paused(app, two, /goes on by itself/);
  assert.equal(app.items.some((i) => i.t === 'failed' || i.t === 'done'), false);
  const on = b.goOn();
  b.write(on, 'And here is the rest of it.');
  b.end(on);
  assert.deepEqual([(await app.end(id)).t, (await app.end(two)).t], ['done', 'done']);
  assert.equal(app.text(id), 'This much was said before it.');
  assert.equal(app.text(two), 'And here is the rest of it.');
  await wait(1200);
  assert.equal(app.items.filter((i) => i.t === 'say').length, 2);
  assert.equal(app.items.filter((i) => i.t === 'done').length, 2);
});

test('a limit in a call the user then ends: the answer that comes later is told to the agent in the next call', async (t) => {
  const out = sink();
  const { b, app, id, turn } = await atLimit(t, { call: 'c1', commands: { onProblem: out.command }, });
  b.limit(turn);
  b.book(Date.now() + 60_000);
  await paused(app, id, /goes on by itself/);
  assert.deepEqual(app.items.map((i) => [i.t, i.to, i.call, i.text]), [['say', null, 'c1', 'Your Claude limit is reached. Your assistant goes on in a moment and answers then.']]);
  await app.got(app.send({ t: 'call', call: 'c1', state: 'ended', missed: [] }));
  await wait(200);
  assert.equal(out.read().length, 0);
  const on = b.goOn();
  b.write(on, 'Here is the late answer.');
  b.end(on);
  await app.end(id);
  await app.got(app.send({ t: 'call', call: 'c2', state: 'started' }));
  app.said('and?', { call: 'c2' });
  await until(() => b.got.length === 2);
  assert.match(b.got[1], /in the conversation: "Here is the late answer\."/);
  assert.equal(out.read().length, 0);
});

test('another message reaches the chat before bb goes on: that turn takes over what waited', async (t) => {
  const { b, app, id, turn } = await atLimit(t);
  b.limit(turn);
  b.book(Date.now() + 60_000);
  await paused(app, id, /goes on by itself/);
  b.unbook(); // bb drops its own try then
  const r = b.request('[bb system] something else');
  const on = b.start();
  b.accept(r, on);
  b.write(on, 'It is done, both of it.');
  b.end(on);
  assert.equal((await app.end(id)).t, 'done');
  assert.equal(app.text(id), 'It is done, both of it.');
});

test('failed only when bb does not go on: it says so, the user takes it out, it gives up, or there is nothing that would', async (t) => {
  const run = async (f, re) => {
    const x = await atLimit(t);
    await f(x);
    const end = await x.app.end(x.id, 14_000);
    assert.deepEqual([end.t, end.again], ['failed', true]);
    assert.match(end.why, re);
    await wait(100);
    assert.equal(x.app.items.length, 1);
  };
  await Promise.all([
    run(async ({ b, turn }) => ((b.decision = null), b.limit(turn), await wait(600), (b.decision = { observedAt: Date.now(), decision: { kind: 'decline', reason: 'beyond-maximum-wait' } })), /5-hour limit · resets 1pm$/),
    run(async ({ b, turn, app, id }) => (b.limit(turn), b.book(Date.now() + 60_000), await paused(app, id, /goes on/), b.unbook()), /It was not continued/),
    run(async ({ b, turn }) => (b.limit(turn), b.book(Date.now()), (b.queued[0].state = 'failed_exhausted'), (b.queued[0].failureReason = 'no host')), /couldn't: no host/),
    run(async ({ b, turn }) => ((b.decision = undefined), b.limit(turn)), /5-hour limit/), // a bb without that part
    run(async ({ b, turn }) => b.end(turn, 'interrupted'), /was stopped/),
  ]);
});

test('paused over a restart of the service: still waiting, answered then', async (t) => {
  const b = await fakeBb({});
  t.after(b.close);
  const make = () => bb({ chat: b.chat, server: b.url, timeoutMs: 1500 });
  const s = await up(t, { connector: make() });
  const d = s.device();
  const app = client(d.link);
  const id = app.said('go');
  await until(() => b.got.length === 1);
  const turn = b.start();
  b.accept(request(b), turn);
  b.limit(turn);
  b.book(Date.now() + 60_000);
  await paused(app, id, /goes on by itself/);
  app.close();
  await s.stop();
  const s2 = await up(t, { connector: make(), dir: s.dir });
  const app2 = client(d.link.replace(/:\d+/, ':' + s2.port), { box: app.box, after: app.n });
  t.after(app2.close);
  await paused(app2, id, /goes on by itself/);
  const on = b.goOn();
  b.write(on, 'After all of that.');
  b.end(on);
  assert.equal((await app2.end(id)).t, 'done');
  assert.equal(app2.text(id), 'After all of that.');
});

test('a text that comes whole, without its beginnings, is not held back for long', async (t) => {
  const { b, app, id, turn } = await atLimit(t);
  b.push('item/completed', { item: { type: 'agentMessage', id: 'w', text: 'All of it at once.' } }, turn);
  await app.until(() => app.text(id) === 'All of it at once.', 2500);
  b.end(turn);
  assert.equal((await app.end(id)).t, 'done');
});

test("deleted in bb's waiting line: failed at once, one that goes on its way is not taken for it", async (t) => {
  const { b, app } = await scene(t, { answer: obedient() });
  b.faults.queue = true;
  const one = app.said('one');
  await until(() => b.queued.length === 1);
  await app.until(() => app.frames.find((f) => f.t === 'state' && f.what === 'waiting'));
  b.unbook();
  const end = await app.end(one, 8000);
  assert.deepEqual([end.t, end.again], ['failed', true]);
  assert.match(end.why, /taken out of bb's waiting line/);
  const two = app.said('two');
  await until(() => b.queued.length === 1);
  await wait(150);
  const row = b.queued[0];
  b.unbook(); // out of the line first, in the chat a moment later
  await wait(700);
  b.queued.push(row);
  b.release();
  assert.equal((await app.end(two)).t, 'done');
  assert.equal(app.items.filter((i) => i.t === 'failed').length, 1);
});
