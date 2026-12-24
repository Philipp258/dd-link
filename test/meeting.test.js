import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bb from '../src/connectors/bb.js';
import claude from '../src/connectors/claude.js';
import { runFake } from '../src/fake.js';
import { fakeBb } from './fake-bb.js';
import { up, hand, client, newId, wait, until, tmp } from './help.js';

/** An agent by hand that can follow meetings. */
const follower = () => {
  const h = hand();
  h.meetings = [];
  h.meeting = { deliver: async (m) => (h.fault ? Promise.reject(h.fault) : (h.meetings.push(m), { conv: { a: 1 } })), find: async () => h.found ?? false };
  return h;
};
const scene = async (t, connector, more = {}) => {
  const s = await up(t, { connector, limits: { retry: [20, 40], pageMs: 60, ...more.limits }, ...more.options });
  const d = s.device();
  const app = client(d.link);
  t.after(app.close);
  await app.until(() => app.welcome);
  const meeting = newId();
  return {
    s, d, app, meeting,
    begin: (x) => app.send({ t: 'meeting', meeting, state: 'started', title: 'Planning', user: 'Kim', ...x }),
    part: (part, text, x) => app.send({ t: 'transcript', meeting, part, text, now: false, ...x }),
    end: () => app.send({ t: 'meeting', meeting, state: 'ended' }),
    pageFile: path.join(s.dir, 'meetings', meeting, 'meeting.html'),
  };
};
const pages = (app) => app.items.filter((i) => i.t === 'page' && typeof i.html === 'string'); // those it could fetch

test('a meeting from its start to its end: briefed once, each part, sent now, the page whenever it changed', async (t) => {
  const h = follower();
  const { app, begin, part, end, meeting, pageFile, s, d } = await scene(t, h, { options: { open: 'https://x.test/chat' } });
  assert.ok(app.welcome.accepts.includes('meeting'));
  begin();
  await until(() => h.meetings.length === 1);
  assert.match(h.meetings[0].prompt, /^<meeting>/);
  assert.ok(h.meetings[0].prompt.includes(pageFile) && h.meetings[0].prompt.includes('a meeting Kim is in'));
  assert.doesNotMatch(h.meetings[0].prompt, /\{\{/);
  fs.writeFileSync(pageFile, '<h1>One ä</h1>');
  await app.until(() => pages(app).length === 1);
  const { n, at, arrived, ...p } = pages(app)[0];
  const first = p.file;
  assert.deepEqual(p, { t: 'page', meeting, file: first, size: 15, html: '<h1>One ä</h1>', open: 'https://x.test/chat' });
  const url = d.link.replace(/#.*/, 'v1/files/' + first);
  const as = (key, method = 'GET') => fetch(url, { method, headers: key ? { Authorization: 'Bearer ' + key } : {} });
  const r = await as(app.key || d.key);
  assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(Number(r.headers.get('content-length')), p.size);
  assert.deepEqual([(await as(null)).status, (await as(s.device('other').key)).status, (await as(app.key || d.key, 'DELETE')).status], [401, 404, 405]);
  part(1, 'Speaker A, 14:05: Hello $& [sent now].');
  await until(() => h.meetings.length === 2);
  assert.match(h.meetings[1].prompt, /^\[meeting: Planning\] \[transcript, part 1\]\n\nSpeaker A, 14:05: Hello \$& \[sent now\]\.\n\n\[page: /);
  part(2, '', { now: true });
  await until(() => h.meetings.length === 3);
  assert.match(h.meetings[2].prompt, /\[sent now\]\n\nNothing new/);
  part(3, 'Speaker B: Bye.');
  await until(() => h.meetings.length === 4);
  end();
  await until(() => h.meetings.length === 5);
  assert.match(h.meetings[4].prompt, /\[meeting ended\]/);
  fs.writeFileSync(pageFile, '<h1>Two</h1>'); // after the end still
  await app.until(() => pages(app).length === 2);
  fs.writeFileSync(pageFile, '<h1>Two</h1>');
  await wait(250);
  assert.equal(pages(app).length, 2); // the same again is no change
  assert.equal(s.store.all("select n from items where t='page'").length, 1);
  assert.equal((await as(app.key || d.key)).status, 404); // only the newest is kept
  // Nothing of it became a message or an answer.
  assert.equal(h.got.length, 0);
  assert.equal(app.items.some((i) => i.t === 'done' || i.t === 'say'), false);
});

test('the agent is away: parts wait and go together, too old ones go back; calls go on beside it', async (t) => {
  const h = follower();
  h.fault = Object.assign(new Error('away'), { sure: true });
  const { app, begin, part, end } = await scene(t, h, { limits: { reachMs: 900 } });
  begin();
  const a = part(1, 'one');
  const said = app.said('Beside it');
  await until(() => h.got.length === 1);
  h.say(said, 'Of course.');
  await app.end(said);
  const f = await app.until(() => app.items.find((i) => i.t === 'failed'));
  assert.equal(f.to, a);
  assert.match(f.why, /couldn't be reached.*away/);
  assert.equal(f.again, true);
  part(2, 'one again and two');
  part(3, 'three');
  await wait(100);
  h.fault = null;
  await until(() => h.meetings.length);
  assert.match(h.meetings[0].prompt, /\[meeting started\] \[transcript, part 2 and 3\]\n\none again and two\n\nthree/); // its beginning wasn't lost
  end();
  await until(() => h.meetings.length === 2);
});

test('no telling whether a part arrived: the agent\'s own record decides', async (t) => {
  const h = follower();
  const { begin, part } = await scene(t, h);
  begin();
  await until(() => h.meetings.length === 1);
  h.fault = new Error('cut');
  h.found = { conv: { a: 2 } };
  part(1, 'one');
  await wait(150);
  h.fault = null;
  part(2, 'two');
  await until(() => h.meetings.length === 2);
  assert.match(h.meetings[1].prompt, /part 2\]\n\ntwo/); // part 1 was there
  assert.deepEqual(h.meetings[1].conv, { a: 2 });
});

test('a restart loses nothing: waiting parts go out, a page written meanwhile arrives', async (t) => {
  const h = follower();
  const one = await scene(t, h);
  one.begin();
  await until(() => h.meetings.length === 1);
  h.fault = Object.assign(new Error('away'), { sure: true });
  await one.app.got(one.part(1, 'kept'));
  one.app.close();
  await one.s.stop();
  fs.writeFileSync(one.pageFile, 'written while it was down');
  const h2 = follower();
  const s2 = await up(t, { connector: h2, dir: one.s.dir, limits: { pageMs: 60 } });
  const app = client(one.d.link.replace(/:\d+/, ':' + s2.port), { box: one.app.box, after: one.app.n });
  t.after(app.close);
  await app.until(() => pages(app).length === 1);
  await until(() => h2.meetings.length === 1);
  assert.match(h2.meetings[0].prompt, /^\[meeting: Planning\] \[transcript, part 1\]\n\nkept/);
  assert.equal(pages(app)[0].html, 'written while it was down');
});

test('a page over 2 MB is not sent and the agent is told; a link it left beside it is', async (t) => {
  const h = follower();
  const { app, begin, part, pageFile } = await scene(t, h);
  begin();
  await until(() => h.meetings.length === 1);
  fs.writeFileSync(pageFile, 'x'.repeat(2.1 * 1024 * 1024));
  await wait(250);
  part(1, 'one');
  await until(() => h.meetings.length === 2);
  assert.match(h.meetings[1].prompt, /\[The page is 2\.1 MB/);
  assert.equal(pages(app).length, 0);
  fs.writeFileSync(path.join(path.dirname(pageFile), 'open.txt'), 'https://y.test/page\n');
  fs.writeFileSync(pageFile, 'small');
  await app.until(() => pages(app).length === 1);
  assert.equal(pages(app)[0].open, 'https://y.test/page');
});

test('refused: turned off, no text for it, another device\'s meeting, no ids', async (t) => {
  const off = await scene(t, follower(), { options: { meetings: 'off' } });
  assert.ok(!off.app.welcome.accepts.includes('meeting'));
  off.begin();
  await off.app.until(() => off.app.frames.find((f) => f.t === 'refused' && /not wanted/.test(f.why)));
  const file = path.join(tmp(), 'i.txt');
  fs.writeFileSync(file, '=== in a call ===\n{{id}}\n=== dictated ===\n{{id}}\n');
  const none = await scene(t, follower(), { options: { instructions: file } });
  assert.ok(!none.app.welcome.accepts.includes('meeting')); // the owner's own text has none
  const cannot = await scene(t, hand());
  assert.ok(!cannot.app.welcome.accepts.includes('meeting'));
  const x = await scene(t, follower());
  await x.app.got(x.begin());
  const other = client(x.s.device('mac').link);
  t.after(other.close);
  other.send({ t: 'transcript', meeting: x.meeting, part: 1, text: 'mine' });
  await other.until(() => other.frames.find((f) => f.t === 'refused' && /taken/.test(f.why)));
  other.send({ t: 'transcript', meeting: '../../x', part: 1, text: 'mine' });
  await other.until(() => other.frames.find((f) => f.t === 'refused' && /A-Za/.test(f.why)));
});

test('bb: a chat of its own below the usual one, with its settings; made once even if the answer got lost', async (t) => {
  const b = await fakeBb({});
  t.after(b.close);
  const c = await scene(t, bb({ chat: b.chat, server: b.url, timeoutMs: 1500, meetingChat: { serviceTier: 'default' } }), { options: { open: `https://bb.test/threads/${b.chat}` } });
  b.faults.lostCreate = 1;
  c.begin();
  await until(() => b.made.length === 1);
  await until(() => c.s.log.some((l) => /the agent has a message/.test(l)));
  const m = b.made[0];
  assert.equal(b.made.length, 1);
  assert.deepEqual([m.title, m.parentThreadId, m.parentNotifications, m.model, m.serviceTier, m.environment.environmentId], ['Planning', b.chat, 'stuck', 'model-1', 'default', 'env_1']);
  c.part(1, 'Speaker A: hello');
  await until(() => m.got.length === 2);
  assert.match(m.got[1], /Speaker A: hello/);
  assert.equal(b.got.length, 0); // nothing in the usual chat
  fs.writeFileSync(c.pageFile, 'x');
  await c.app.until(() => pages(c.app).length === 1);
  assert.equal(pages(c.app)[0].open, `https://bb.test/threads/${m.id}`);
  b.made.length = 0; // the user deleted the chat
  const gone = c.part(2, 'more');
  const f = await c.app.until(() => c.app.items.find((i) => i.t === 'failed' && i.to === gone));
  assert.match(f.why, /does not exist/);
  assert.equal(f.again, false);
});

test('bb: meetings in the usual chat, if its owner wants that', async (t) => {
  const b = await fakeBb({});
  t.after(b.close);
  const c = await scene(t, bb({ chat: b.chat, server: b.url, timeoutMs: 1500 }), { options: { meetings: 'usual' } });
  c.begin();
  await until(() => b.got.length === 1);
  assert.match(b.got[0], /\[meeting started\]/);
  assert.equal(b.made.length, 0);
});

test('Claude Code (a scripted one): one conversation per meeting, a new one after it broke', async (t) => {
  const bin = fileURLToPath(new URL('./fake-claude.js', import.meta.url));
  const c = await scene(t, claude({ bin, folder: tmp() }));
  c.begin();
  await c.app.until(() => pages(c.app).length === 1);
  const first = pages(c.app)[0].html;
  assert.match(first, /^new /);
  c.part(1, 'one');
  await c.app.until(() => pages(c.app).length === 2);
  assert.equal(pages(c.app)[1].html, first.replace('new', 'resumed'));
  const lost = c.part(2, 'please crash');
  const f = await c.app.until(() => c.app.items.find((i) => i.t === 'failed'));
  assert.deepEqual([f.to, f.again], [lost, true]);
  assert.match(f.why, /ended with 7/);
  c.part(3, 'three');
  await c.app.until(() => pages(c.app).length === 3);
  assert.match(pages(c.app)[2].html, /^new /);
  assert.notEqual(pages(c.app)[2].html, first);
});

test('the stand-in plays a meeting', async (t) => {
  const f = await runFake({ port: 0, quiet: true, input: null, print: () => {} });
  t.after(() => f.stop());
  const app = client(`http://127.0.0.1:${f.port}/#${f.key}`);
  t.after(app.close);
  await app.until(() => app.welcome?.accepts.includes('meeting'));
  const meeting = newId();
  app.send({ t: 'meeting', meeting, state: 'started', title: 'Try' });
  app.send({ t: 'transcript', meeting, part: 1, text: 'Speaker A: <hello>' });
  await app.until(() => pages(app).some((p) => /Speaker A: &lt;hello>/.test(p.html)));
  const bad = app.send({ t: 'transcript', meeting, part: 2, text: 'please fail' });
  await app.until(() => app.items.some((i) => i.t === 'failed' && i.to === bad));
  const stops = app.send({ t: 'transcript', meeting, part: 3, text: 'it stops' });
  await app.until(() => app.items.some((i) => i.t === 'failed' && i.to === stops));
  const next = app.send({ t: 'transcript', meeting, part: 4, text: 'and on' });
  await app.until(() => app.frames.some((f) => f.t === 'state' && f.to === next && f.what === 'delivered'));
  app.send({ t: 'meeting', meeting, state: 'ended' });
  await app.until(() => pages(app).some((p) => /The meeting is over/.test(p.html)));
  app.fetched = [];
  app.send({ t: 'transcript', meeting, part: 5, text: 'a big one, and nopage' });
  const big = await app.until(() => pages(app).find((p) => p.size > 1.9e6));
  assert.equal(Buffer.byteLength(big.html), big.size);
  assert.deepEqual(app.fetched, [500, 500, 200]);
  await f.command('slowpage');
  app.send({ t: 'transcript', meeting, part: 6, text: 'more' });
  const n = app.items.length;
  await app.until(() => app.items.length > n && app.items.at(-1).t === 'page');
  const said = app.said('Beside the page');
  await app.end(said, 5000);
  assert.equal(app.items.findLast((i) => i.t === 'page').html, undefined); // still on its way; the answer is here
});

/** A meeting in bb with one part at its agent. */
const inBb = async (t, connector = {}, options = {}) => {
  const b = await fakeBb({});
  t.after(b.close);
  const make = () => bb({ chat: b.chat, server: b.url, timeoutMs: 1500, ...connector });
  const c = await scene(t, make(), { options });
  c.begin();
  await until(() => b.made.length === 1);
  const m = b.made[0];
  const ended = (status, detail) => (detail && m.push('provider/error', { message: 'Provider error', detail }), m.push('turn/completed', { status }));
  await until(() => c.s.log.some((l) => /the agent has a message/.test(l)));
  ended('completed');
  await until(() => c.s.store.get("select state from meeting_parts order by seq limit 1").state === 'done');
  const part = async (n) => {
    const id = c.part(n, 'part ' + n);
    await until(() => c.s.store.get('select state from meeting_parts where id=?', id)?.state === 'there');
    return id;
  };
  return { ...c, b, m, make, ended, part };
};
const failed = (app, to) => app.until(() => app.items.find((i) => i.t === 'failed' && i.to === to));
const goesOn = (app, to) => app.until(() => app.frames.find((f) => f.t === 'state' && f.to === to && f.what === 'delivered'));

test('bb: the agent stops with an error: the parts it had fail with the reason, and the user sees when it goes on', async (t) => {
  const { app, ended, part, m } = await inBb(t);
  const ids = [await part(1), await part(2)];
  ended('failed', "You've hit your 5-hour limit");
  for (const id of ids) assert.deepEqual([(await failed(app, id)).why, (await failed(app, id)).again], ["The agent failed: You've hit your 5-hour limit", true]);
  assert.equal(app.frames.some((f) => f.t === 'state'), false);
  // bb goes on by itself ("Please continue.")
  m.push('client/turn/requested', { requestId: 'r', retryOfRequestId: 'x', input: [{ type: 'text', text: 'Please continue.' }] });
  ended('completed');
  await goesOn(app, ids[1]);
  assert.equal(app.items.filter((i) => i.t === 'failed').length, 2); // each once
  const three = await part(3);
  ended('interrupted');
  assert.match((await failed(app, three)).why, /was stopped/);
  ended('failed', 'again'); // with nothing new at it: already said
  await wait(150);
  assert.equal(app.items.filter((i) => i.t === 'failed').length, 3);
});

test('bb: it stops after it was through with everything, or while finishing the page: the user still sees it', async (t) => {
  const { app, ended, part, end } = await inBb(t);
  const one = await part(1);
  ended('completed');
  await wait(150);
  ended('failed', 'overloaded');
  assert.match((await failed(app, one)).why, /overloaded/);
  ended('completed');
  await goesOn(app, one);
  const over = end();
  await wait(200);
  ended('failed', 'overloaded');
  await failed(app, over);
});

test('bb: a chat that ends without a word about it is noticed, one that finished unheard is not taken for it', async (t) => {
  const { app, part, m, b, s } = await inBb(t, { lookMs: 100 });
  b.faults.deaf = true;
  const one = await part(1);
  m.push('turn/completed', { status: 'completed' });
  m.status = 'idle';
  await until(() => s.store.get('select state from meeting_parts where id=?', one).state === 'done');
  m.status = 'active';
  const two = await part(2);
  await wait(300);
  assert.equal(app.items.some((i) => i.t === 'failed'), false); // it works
  m.status = 'error';
  assert.match((await failed(app, two)).why, /without finishing/);
});

for (const over of [false, true]) test(`bb: it stops and goes on while the service or the app is away (meeting ${over ? 'over' : 'on'})`, async (t) => {
  const x = await inBb(t);
  let one = await x.part(1);
  if (over) {
    x.ended('completed');
    one = x.end();
    await until(() => x.s.store.get('select state from meeting_parts where id=?', one)?.state === 'there');
  }
  x.app.close();
  await x.s.stop();
  x.ended('failed', 'limit');
  const s2 = await up(t, { connector: x.make(), dir: x.s.dir });
  const link = x.d.link.replace(/:\d+/, ':' + s2.port);
  const app = client(link, { box: x.app.box, after: x.app.n });
  await failed(app, one);
  const { box, n } = app;
  app.close();
  await until(() => s2.server.live.size === 0);
  x.ended('completed');
  await until(() => s2.log.some((l) => /goes on/.test(l)));
  const two = client(link, { box, after: n });
  t.after(two.close);
  await two.until(() => two.welcome);
  await wait(100);
  assert.equal(two.items.length, 0);
  await goesOn(two, one);
});
