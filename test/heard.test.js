import test from 'node:test';
import assert from 'node:assert/strict';
import { spokenPause } from '../src/core.js';
import { up, hand, client, newId, wait, until, sink } from './help.js';

async function scene(t, options = {}) {
  const h = hand();
  const out = sink();
  const s = await up(t, { connector: h, commands: { onProblem: out.command }, limits: { goneMs: 1200, ...options.limits }, ...options.more });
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
  const b = m.id;
  h.say(b, 'Fine.');
  await app.end(b);
  app.send({ t: 'heard', ns: [5] });
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [] }));
  await wait(300);
  assert.deepEqual(out.read(), []);
});

test('hung up: what is in missed, in neither list, or written afterwards is told to the agent with the next call, once, and nobody is notified', async (t) => {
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
  h.say(b, 'Too late for the call.');
  await app.end(b);
  assert.equal(h.got.length, 2); // start and end are no turns of the agent
  // Someone dictating can look at the conversation: nothing is said about it there, and it isn't used up by that.
  const c = app.said('a dictation');
  assert.doesNotMatch((await at(h, 2)).prompt, /hear/);
  h.say(c, 'Written.');
  await app.end(c);
  const next = newId();
  await app.got(app.send({ t: 'call', call: next, state: 'started' }));
  const d = app.said('three', { call: next });
  const { prompt } = await at(h, 3);
  assert.match(prompt, /Not heard in the call of \d+ \w+,? \d\d:\d\d, but it is in the conversation: "Not this\. Nor that\."/);
  assert.match(prompt, /in the conversation: "Too late for the call\."/);
  assert.doesNotMatch(prompt, /Written/);
  h.say(d, 'Yes.');
  await app.end(d);
  app.send({ t: 'heard', ns: app.items.filter((i) => i.to === d).map((i) => i.n) });
  app.said('four', { call: next });
  assert.doesNotMatch((await at(h, 4)).prompt, /hear/);
  assert.deepEqual(out.read(), []);
});

test('news: read aloud in a call, and only in the conversation without one', async (t) => {
  const { h, out, s, app, call, start } = await scene(t);
  h.agent.write([], { t: 'say', text: 'Before the call.', raw: 'Before the call.' });
  await start();
  for (const text of ['In the call. ', 'Two sentences.']) h.agent.write([], { t: 'say', text: text.trim(), raw: text });
  await app.until(() => app.items.length === 2);
  assert.deepEqual(app.items.map((i) => [i.to, i.call, i.text]), [[null, call, 'In the call.'], [null, call, 'Two sentences.']]);
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [{ n: app.items[0].n, upTo: null }] }));
  const next = newId();
  await app.got(app.send({ t: 'call', call: next, state: 'started' }));
  app.said('hello', { call: next });
  const { prompt } = await at(h, 0);
  assert.match(prompt, /in the conversation: "In the call\. Two sentences\."/); // one note, not one per sentence
  assert.doesNotMatch(prompt, /Before/);
  assert.deepEqual(out.read(), []);
  assert.ok(s.log.some((l) => /it stands in the conversation/.test(l)));
});

test('a dictation: the app gets the answer, nobody is notified, and the agent is not told anything was missed', async (t) => {
  const { h, out, app } = await scene(t);
  const a = app.said('write a mail');
  await at(h, 0);
  h.say(a, 'Here it is.', false);
  h.agent.write([a], { t: 'insert', text: 'Dear Anna', raw: '', title: 'Mail' });
  h.agent.finish([a]);
  await app.end(a);
  assert.deepEqual(app.items.map((i) => i.t), ['say', 'insert', 'done']);
  app.said('again');
  assert.doesNotMatch((await at(h, 1)).prompt, /hear|Here it is/);
  await wait(300);
  assert.deepEqual(out.read(), []);
});

test('a message that gets no answer while the app is away: its owner is told', async (t) => {
  const { h, out, app } = await scene(t);
  const a = app.said('tell me');
  await at(h, 0);
  app.close();
  await wait(100);
  h.agent.finish([a], { why: 'It stopped.' });
  await until(() => out.read().length === 1);
  assert.deepEqual(out.read().map((x) => [x.kind, x.id, x.text, x.said]), [['failed', a, 'It stopped.', 'tell me']]);
});

test('the phone is gone in a call and never comes back to it: the agent is told in the next one', async (t) => {
  const { h, out, app, d, call, start } = await scene(t);
  await start();
  const a = app.said('one', { call });
  await at(h, 0);
  app.cut(); // comes back at once
  h.say(a, 'Short gap.');
  await app.end(a);
  app.send({ t: 'heard', ns: [1] });
  app.said('two', { call });
  const { id: b } = await at(h, 1);
  app.close();
  await wait(50);
  h.say(b, 'Nobody there.');
  await wait(1400);
  const back = client(d.link, { box: app.box, after: app.n });
  t.after(back.close);
  const next = newId();
  await back.got(back.send({ t: 'call', call: next, state: 'started' })); // the end of the one before never came
  back.said('three', { call: next });
  const { prompt } = await at(h, 2);
  assert.match(prompt, /in the conversation: "Nobody there\."/);
  assert.doesNotMatch(prompt, /Short gap/);
  assert.deepEqual(out.read(), []);
});

test('a message of a call that is over does not open it again', async (t) => {
  const { h, app, call, start } = await scene(t);
  await start();
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [] }));
  const a = app.said('late', { call });
  await at(h, 0);
  h.say(a, 'For no running call.');
  await app.end(a);
  const next = newId();
  await app.got(app.send({ t: 'call', call: next, state: 'started' }));
  app.said('hello', { call: next });
  assert.match((await at(h, 1)).prompt, /in the conversation: "For no running call\."/);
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

test('back in the call after a long gap: all of it still comes, and the agent is told only what was not heard then', async (t) => {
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
  await wait(600);
  h.agent.write([], { t: 'say', text: 'The parcel is here.', raw: 'The parcel is here.', title: null });
  const back = client(d.link, { box, after: n });
  t.after(back.close);
  await back.until(() => back.items.length === 4);
  assert.deepEqual(back.items.map((i) => i.t), ['insert', 'say', 'done', 'say']);
  const [, say, , news] = back.items;
  back.send({ t: 'heard', ns: [1, news.n] });
  back.said('go on', { call, missed: [{ n: say.n, upTo: 'And this' }] });
  const { prompt } = await at(h, 1);
  assert.match(prompt, /heard only up to: "And this" Not heard: "during the gap\."/);
  assert.doesNotMatch(prompt, /parcel|before the gap/);
  assert.deepEqual(out.read(), []);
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

test('missed on one device, the next call is on another: the agent is told there, once', async (t) => {
  const { h, s, app, call, start } = await scene(t);
  const mac = client(s.device('mac').link);
  t.after(mac.close);
  await mac.until(() => mac.welcome);
  await start();
  const a = app.said('one', { call });
  await at(h, 0);
  h.say(a, 'Missed on the phone.');
  await app.end(a);
  const other = newId();
  await mac.got(mac.send({ t: 'call', call: other, state: 'started' }));
  mac.said('while the phone is still in its call', { call: other });
  assert.doesNotMatch((await at(h, 1)).prompt, /Missed/);
  await app.got(app.send({ t: 'call', call, state: 'ended', missed: [] }));
  mac.said('and now', { call: other });
  assert.match((await at(h, 2)).prompt, /in the conversation: "Missed on the phone\."/);
  const next = newId();
  await app.got(app.send({ t: 'call', call: next, state: 'started' }));
  app.said('back on the phone', { call: next });
  assert.doesNotMatch((await at(h, 3)).prompt, /Missed/);
});
