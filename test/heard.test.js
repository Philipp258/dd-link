import test from 'node:test';
import assert from 'node:assert/strict';
import { spokenPause } from '../src/core.js';
import { up, hand, client, newId, wait, until, sink } from './help.js';

async function scene(t, options = {}) {
  const h = hand();
  const out = sink();
  const s = await up(t, { connector: h, commands: { notHeard: out.command }, limits: { takeMs: 700, goneMs: 1200, ...options.limits }, ...options.more });
  const d = s.device();
  const app = client(d.link);
  t.after(app.close);
  await app.until(() => app.welcome);
  const call = newId();
  const start = () => app.got(app.send({ t: 'call', call, state: 'started' }));
  return { h, out, s, d, app, call, start };
}
const at = (h, i) => until(() => h.got[i], 8000, 'message ' + i);

test('talked over: the agent is told what was heard up to where, and nobody is notified', async (t) => {
  const { h, out, app, call, start } = await scene(t);
  await start();
  const a = app.said('tell me', { call });
  await at(h, 0);
  h.say(a, 'First sentence here.', false);
  h.say(a, 'The second one is cut.', false);
  h.say(a, 'The third never plays.');
  await app.end(a);
  app.send({ t: 'heard', ns: [1] });
  app.said('stop', { call, missed: [{ n: 2, upTo: 'The second' }, { n: 3, upTo: '' }] });
  const m = await at(h, 1);
  assert.match(m.prompt, /heard only up to: "The second" Not heard: "one is cut\. The third never plays\."/);
  assert.doesNotMatch(m.prompt, /First sentence/);
  assert.doesNotMatch(m.prompt, /<voice-app>/); // the instructions went along the first time
  const b = m.id;
  h.say(b, 'Fine.');
  await app.end(b);
  app.send({ t: 'heard', ns: [5] });
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [] }));
  await wait(300);
  assert.deepEqual(out.read(), []);
});

test('hung up: what is in missed, in neither list, or written afterwards is passed on once, with the rest only', async (t) => {
  const { h, out, app, call, start } = await scene(t);
  await start();
  const a = app.said('one', { call });
  await at(h, 0);
  h.say(a, 'Heard this. Not this.', false);
  h.say(a, 'Nor that.');
  await app.end(a);
  const b = app.said('two', { call });
  await at(h, 1);
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [{ n: 1, upTo: 'Heard this.' }] }));
  await until(() => out.read().length === 1);
  h.say(b, 'Too late for the call.');
  await until(() => out.read().length === 2);
  await wait(200);
  assert.deepEqual(out.read().map((x) => [x.kind, x.id, x.text]), [['answer', a, 'Not this. Nor that.'], ['answer', b, 'Too late for the call.']]);
  assert.equal(h.got.length, 2); // start and end are no turns of the agent
});

test('news: read aloud in a call, passed on without one', async (t) => {
  const { h, out, app, call, start } = await scene(t);
  h.agent.write([], { t: 'say', text: 'Before the call.', raw: 'Before the call.' });
  await until(() => out.read().length === 1);
  await start();
  h.agent.write([], { t: 'say', text: 'In the call.', raw: 'In the call.' });
  const i = await app.until(() => app.items.find((x) => x.t === 'say'));
  assert.deepEqual([i.to, i.call, i.text], [null, call, 'In the call.']);
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [{ n: i.n, upTo: null }] }));
  await until(() => out.read().length === 2);
  assert.deepEqual(out.read().map((x) => [x.kind, x.text]), [['news', 'Before the call.'], ['news', 'In the call.']]);
});

test('a dictation: passed on when nobody takes the answer in the app, not when the user does', async (t) => {
  const { h, out, app } = await scene(t);
  const a = app.said('write a mail');
  await at(h, 0);
  h.say(a, 'Here it is.', false);
  h.agent.write([a], { t: 'insert', text: 'Dear Anna', raw: '', title: 'Mail' });
  h.agent.finish([a]);
  await until(() => out.read().length === 1);
  assert.deepEqual([out.read()[0].text, out.read()[0].inserts], ['Here it is.', [{ title: 'Mail', text: 'Dear Anna' }]]);
  const b = app.said('again');
  await at(h, 1);
  h.say(b, 'Taken.');
  const end = await app.end(b);
  await app.got(app.send({ t: 'heard', ns: [end.n - 1] }));
  await wait(1000);
  assert.equal(out.read().length, 1);
});

test('the phone is gone in a call: after a while what the user does not hear is passed on; short gaps pass nothing on', async (t) => {
  const { h, out, app, d, call, start } = await scene(t);
  await start();
  const a = app.said('one', { call });
  await at(h, 0);
  app.cut(); // comes back at once
  h.say(a, 'Short gap.');
  await app.end(a);
  await wait(600);
  assert.equal(out.read().length, 0);
  app.send({ t: 'heard', ns: [1] });
  const b = app.said('two', { call });
  await at(h, 1);
  app.close();
  await wait(50);
  h.say(b, 'Nobody there.');
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].text, 'Nobody there.');
  // The end arrives later than everything: nothing comes twice.
  const back = client(d.link, { box: app.box, after: app.n });
  t.after(back.close);
  await back.got(back.send({ t: 'call', call, state: 'ended', at: null, missed: [{ n: 3, upTo: null }] }));
  await wait(200);
  assert.equal(out.read().length, 1);
});

test('without a notHeard command the agent is told with the next message', async (t) => {
  const { h, app, call, start } = await scene(t, { more: { commands: {} } });
  await start();
  const a = app.said('one', { call });
  await at(h, 0);
  h.say(a, 'Unheard words.');
  await app.end(a);
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [{ n: 1, upTo: '' }] }));
  app.said('next');
  assert.match((await at(h, 1)).prompt, /didn't hear this from you: "Unheard words\."/);
});

test('a message of a call that is over does not open it again', async (t) => {
  const { h, out, app, call, start } = await scene(t);
  await start();
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [] }));
  const a = app.said('late', { call });
  await at(h, 0);
  h.say(a, 'For no running call.');
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].id, a);
});

test('two devices: a text for both reaches both, heard on one is heard', async (t) => {
  const { h, out, s, app, call, start } = await scene(t);
  const mac = client(s.device('mac').link);
  t.after(mac.close);
  await start();
  const a = app.said('on the phone', { call });
  const b = mac.said('on the mac');
  await until(() => h.got.length === 2);
  h.say([a, b], 'For both.', false);
  await mac.until(() => mac.items.length);
  await app.until(() => app.items.length);
  await app.got(app.send({ t: 'heard', ns: [1] }));
  h.agent.finish([a, b]);
  await Promise.all([app.end(a), mac.end(b)]);
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [] }));
  await wait(1000);
  assert.deepEqual(out.read(), []);
});

test('back in the call after a long gap: what was passed on is sent all the same, and passed on once, whatever is said of it later', async (t) => {
  const { h, out, s, d, app, call, start } = await scene(t, { limits: { goneMs: 400 } });
  await start();
  const a = app.said('tell me', { call });
  await at(h, 0);
  h.say(a, 'It was said before the gap.', false);
  await app.until(() => app.items.length === 1);
  const { box, n } = app;
  app.close();
  await until(() => s.server.live.size === 0);
  h.agent.write([a], { t: 'insert', text: 'Hi Anna', raw: '', title: 'To Anna' });
  h.say(a, 'And this during the gap.');
  h.agent.write([], { t: 'say', text: 'The parcel is here.', raw: 'The parcel is here.', title: null }); // news, the call still counts as on
  await until(() => out.read().length === 2);
  h.agent.write([], { t: 'say', text: 'And news in the gap.', raw: 'And news in the gap.', title: null });
  await until(() => out.read().length === 3);
  const passed = out.read();
  assert.deepEqual(passed.map((x) => [x.kind, x.text, x.inserts.length]), [['answer', 'It was said before the gap. And this during the gap.', 1], ['news', 'The parcel is here.', 0], ['news', 'And news in the gap.', 0]]);
  const back = client(d.link, { box, after: n });
  t.after(back.close);
  await back.until(() => back.items.length === 5); // all of it still comes, also the news from when it was gone for long
  assert.deepEqual(back.items.map((i) => i.t), ['insert', 'say', 'done', 'say', 'say']);
  assert.deepEqual(back.items.slice(3).map((i) => [i.to, i.call, i.text]), [[null, call, 'The parcel is here.'], [null, call, 'And news in the gap.']]);
  const [, say, , news, late] = back.items;
  // Heard, talked over, never played, and reported twice: nothing goes out again, and the agent isn't told of it either.
  back.send({ t: 'heard', ns: [1] });
  const b = back.said('go on', { call, missed: [{ n: say.n, upTo: 'And this' }, { n: news.n, upTo: null }, { n: late.n, upTo: '' }] });
  const m = await at(h, 1);
  assert.doesNotMatch(m.prompt, /the gap|parcel/);
  h.say(b, 'This one is new.');
  await back.end(b);
  const fresh = back.items.findLast((i) => i.t === 'say');
  await back.got(back.send({ t: 'call', call, state: 'ended', missed: [say, news, late, fresh].map((i) => ({ n: i.n, upTo: '' })) }));
  await until(() => out.read().length === 4);
  await wait(900);
  assert.deepEqual(out.read().slice(3).map((x) => x.text), ['This one is new.']);
});

test('a limit in a call is said aloud once per pause: no answer, no news, nothing anyone is told the user missed', async (t) => {
  const { h, out, app, call, start } = await scene(t);
  await start();
  const until3 = new Date(new Date().getFullYear() + 1, 0, 5, 15, 0, 20).getTime();
  const limit = { kind: 'limit', who: 'Claude', until: until3 };
  const quiet = app.said('a dictation meanwhile');
  await at(h, 0);
  h.agent.pause([quiet], 'limit until 3', limit); // nothing to say it into
  const a = app.said('tell me', { call });
  await at(h, 1);
  h.agent.pause([quiet, a], 'limit until 3', limit);
  await app.until(() => app.items.length === 1);
  const said = app.items[0];
  assert.deepEqual([said.t, said.to, said.call], ['say', null, call]);
  assert.match(said.text, /^Your Claude limit is reached\. Your assistant goes on on \w+day at three pm and answers then\.$/);
  const b = app.said('and this', { call, missed: [{ n: said.n, upTo: 'Your' }] });
  await at(h, 2);
  h.agent.working([quiet, a, b]); // tried again and stopped at once: still the same pause
  h.agent.pause([quiet, a, b], 'limit until 4', { ...limit, until: until3 + 3600_000 });
  await wait(100);
  assert.equal(app.items.length, 1);
  h.say([a, b], 'Here is the answer.');
  await app.end(b);
  h.agent.finish([quiet], { why: 'x' });
  const c = app.said('next', { call });
  const m = await at(h, 3);
  assert.doesNotMatch(m.prompt, /Not heard|didn't hear/);
  h.agent.pause([c], 'overloaded', { kind: 'overload', who: null, until: Date.now() + 5000 }); // a new pause
  await app.until(() => app.items.at(-1).text === 'The AI service is overloaded right now. Your assistant goes on in a moment and answers then.');
  const n = app.items.at(-1).n;
  app.send({ t: 'heard', ns: app.items.filter((i) => i.to === b).map((i) => i.n) });
  h.agent.finish([c], { why: 'y' });
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [{ n, upTo: '' }] }));
  await wait(900);
  assert.deepEqual(out.read().filter((x) => /limit|overloaded/.test(x.text)), []);
});

test('the time of a pause as it is said', () => {
  const now = new Date(2026, 11, 23, 13, 0).getTime();
  const at = (h, m) => spokenPause({ kind: 'limit', who: 'Claude', until: new Date(2026, 11, h > 23 ? 24 : 23, h % 24, m, 30).getTime() }, now);
  assert.equal(at(15, 0), 'Your Claude limit is reached. Your assistant goes on at three pm and answers then.');
  assert.match(at(18, 7), /goes on at 6:07 pm and/);
  assert.match(at(24, 0), /goes on at twelve am and/);
  assert.match(at(27, 30), /goes on at 3:30 am and/);
  assert.match(spokenPause({ kind: 'limit', who: null, until: null }), /^Your usage limit is reached\. Your assistant goes on soon/);
});
