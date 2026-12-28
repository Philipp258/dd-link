import test from 'node:test';
import assert from 'node:assert/strict';
import bb from '../src/connectors/bb.js';
import { putThrough, putBack } from '../src/lines.js';
import { openStore } from '../src/store.js';
import path from 'node:path';
import { fakeBb, obedient } from './fake-bb.js';
import { up, client, hand, until, wait } from './help.js';

async function scene(t, limits = {}) {
  const b = await fakeBb({ answer: obedient(() => 'The usual chat answers this.') });
  t.after(b.close);
  const shed = b.add({ id: 'thr_shed', title: 'Garden shed', parentThreadId: b.chat, parentNotifications: 'auto' });
  const make = () => bb({ chat: b.chat, server: b.url, timeoutMs: 1500 });
  const settings = { name: 'Ada', back: 'dd-link put-through back', limits: { retry: [30, 60, 100], lineMs: 30, ...limits } };
  const s = await up(t, { connector: make(), ...settings });
  const device = s.device();
  const app = client(device.link);
  t.after(app.close);
  await app.until(() => app.welcome);
  const call = (id, state) => app.got(app.send({ t: 'call', call: id, state }));
  const say = (text, id) => app.said(text, { from: 'call', call: id });
  // As the command does it: from another process, with a connection to the store of its own.
  const other = openStore(path.join(s.dir, 'link.db'));
  t.after(() => other.close());
  const state = () => other.get("select state from lines where chat='thr_shed'")?.state;
  return { b, shed, s, app, call, say, state, make, settings, through: (chat = shed.id) => putThrough(other, make(), chat), back: () => putBack(other) };
}

test('put through: the words go to the other chat and its answer is heard; back again, and it is asked for a summary', async (t) => {
  const { b, shed, app, call, say, state, through, back } = await scene(t);
  await call('c1', 'started');
  await app.end(say('put me through', 'c1'));
  assert.equal(await through(), 'Garden shed');
  await until(() => shed.parentNotifications === 'stuck');
  const id = say('what is the idea?', 'c1');
  await until(() => shed.got.length === 1);
  assert.equal(b.got.length, 1);
  assert.match(shed.got[0], /^\[voice app: call\] \[request: /);
  assert.match(shed.got[0], /what is the idea\?[\s\S]*put through to you, "Garden shed"[\s\S]*dd-link put-through back[\s\S]*<tell>/);
  shed.answer('This is the chat about the shed.');
  await app.end(id);
  assert.equal(app.text(id), 'This is the chat about the shed.');

  const bye = say('back please', 'c1');
  await until(() => shed.got.length === 2);
  assert.doesNotMatch(shed.got[1], /put through to you/); // it knows by now
  const end = shed.answer('You are back with Ada.', { end: false });
  back();
  await until(() => state() === 'leaving');
  await wait(150);
  assert.equal(shed.got.length, 2); // still answering: a summary asked for now would be read aloud
  end();
  await app.end(bye);
  await until(() => state() === 'off');
  assert.equal(shed.parentNotifications, 'auto');
  assert.match(shed.got[2], /summary[\s\S]*goes there by itself/);
  shed.take('x');
  shed.answer('We decided on oak.', { request: false });
  const last = say('and now?', 'c1');
  await app.end(last);
  assert.equal(app.text(last), 'The usual chat answers this.');
  assert.ok(!app.items.some((i) => /oak/.test(i.text)));
});

test('hanging up is enough: the next call begins with the usual chat, and a dictation always goes there', async (t) => {
  const { b, shed, app, call, say, state, through } = await scene(t);
  await call('c1', 'started');
  await through();
  await app.end(app.said('dictated'));
  assert.equal(shed.got.length, 0);
  await call('c1', 'ended');
  await until(() => state() === 'off');
  assert.equal(shed.got.length, 0); // nothing was said to it: nothing to sum up
  assert.equal(shed.parentNotifications, 'auto');
  await call('c2', 'started');
  await app.end(say('hello', 'c2'));
  assert.equal(b.got.length, 2);
});

test('news while put through: read aloud from no chat, and only the one the user talks to is told so', async (t) => {
  const { b, s, shed, app, call, say, through } = await scene(t);
  await call('c1', 'started');
  await through();
  await until(() => shed.parentNotifications === 'stuck');
  await wait(100);
  const turn = b.start();
  b.write(turn, 'Thinking. <tell>The tests are through now.</tell>');
  b.end(turn);
  await wait(100);
  shed.answer('Hm. <tell>I found the number you wanted.</tell>', { request: false });
  await until(() => s.log.some((l) => l.startsWith('unread')));
  say('and?', 'c1');
  await until(() => shed.got.length === 1);
  assert.match(shed.got[0], /didn't hear this from you: "I found the number you wanted\."\]/);
  assert.doesNotMatch(shed.got[0], /tests are through/);
  assert.deepEqual(app.items, []);
});

test('what was not heard is told to the chat that said it', async (t) => {
  const { b, shed, app, call, say, through, back } = await scene(t);
  await call('c1', 'started');
  await through();
  const one = say('one', 'c1');
  await until(() => shed.got.length === 1);
  shed.answer('This was never heard.');
  await app.end(one);
  back();
  const n = app.items.find((i) => i.t === 'say').n;
  await app.end(app.said('two', { from: 'call', call: 'c1', missed: [{ n, upTo: '' }] }));
  assert.doesNotMatch(b.got.at(-1), /never heard/);
  await through();
  say('three', 'c1');
  const third = await until(() => shed.got.find((x) => /\nthree\n/.test(x)));
  assert.match(third, /never heard/);
});

test('a restart in the middle: the answer still arrives, and the call stays with the other chat', async (t) => {
  const { shed, s, app, call, say, through, make, settings } = await scene(t);
  await call('c1', 'started');
  await through();
  const id = say('one', 'c1');
  await until(() => shed.got.length === 1);
  const { port } = s;
  await s.stop();
  await up(t, { dir: s.dir, port, connector: make(), ...settings });
  shed.answer('Here is the answer after all.');
  assert.equal((await app.end(id, 15_000)).t, 'done');
  assert.equal(app.text(id), 'Here is the answer after all.');
  say('two', 'c1');
  await until(() => shed.got.length === 2);
});

test('put through again before the summary: no summary yet, and the notifications come back in the end', async (t) => {
  const { shed, app, call, say, state, through, back } = await scene(t);
  await call('c1', 'started');
  await through();
  const id = say('one', 'c1');
  await until(() => shed.got.length === 1);
  back();
  await until(() => state() === 'leaving');
  await through();
  shed.answer('Here I am again for you.');
  await app.end(id);
  await wait(150);
  assert.equal(state(), 'on');
  assert.equal(shed.got.length, 1);
  await call('c1', 'ended');
  await until(() => state() === 'off');
  assert.equal(shed.parentNotifications, 'auto');
});

test('what cannot be: no call, no such chat, an archived one, the usual one, another kind of agent', async (t) => {
  const { b, shed, call, through, s } = await scene(t);
  await assert.rejects(through(), /No call is on/);
  assert.equal(shed.parentNotifications, 'auto');
  await call('c1', 'started');
  await assert.rejects(through('thr_none'), /There is no chat thr_none/);
  await assert.rejects(through(b.chat), /anyway/);
  b.add({ id: 'thr_old', title: 'Old', archivedAt: 1 });
  await assert.rejects(through('thr_old'), /archived/);
  await assert.rejects(putThrough(s.store, hand(), 'thr_shed'), /Only an agent in bb/);
});

test('left while it still answers, and a restart: the answer arrives, and the chat is as it was before', async (t) => {
  const { shed, s, app, call, say, state, through, back, make, settings } = await scene(t);
  await call('c1', 'started');
  await through();
  await until(() => shed.parentNotifications === 'stuck');
  const id = say('back please', 'c1');
  await until(() => shed.got.length === 1);
  back();
  await until(() => state() === 'leaving');
  const { port } = s;
  await s.stop();
  await up(t, { dir: s.dir, port, connector: make(), ...settings });
  shed.answer('You are back with the other one.');
  await app.end(id, 15_000);
  await until(() => state() === 'off');
  assert.equal(shed.parentNotifications, 'auto');
  assert.match(shed.got[1], /summary/);
});

test('a chat that was deleted does not hold up another one', async (t) => {
  const { b, shed, call, state, through } = await scene(t);
  b.add({ id: 'thr_gone', title: 'Gone soon', parentThreadId: b.chat, parentNotifications: 'auto' });
  await call('c1', 'started');
  await through('thr_gone');
  await until(() => b.made[1].parentNotifications === 'stuck');
  b.made.pop();
  await through();
  await until(() => shed.parentNotifications === 'stuck');
  await call('c1', 'ended');
  await until(() => state() === 'off');
  assert.equal(shed.parentNotifications, 'auto');
});

test('the reply to the request for a summary got lost: the chat is asked once', async (t) => {
  const { b, shed, app, call, say, state, through } = await scene(t);
  await call('c1', 'started');
  await through();
  const id = say('one', 'c1');
  await until(() => shed.got.length === 1);
  shed.answer('Here is the answer to one.');
  await app.end(id);
  b.faults.lostReply = 2;
  await call('c1', 'ended');
  await until(() => state() === 'off');
  assert.equal(shed.got.length, 2);
});

test('the app is gone in the middle: the chat is left, and has the user again when they are back in that call', async (t) => {
  const { shed, s, app, call, say, state, through } = await scene(t, { goneMs: 100 });
  await call('c1', 'started');
  await through();
  const id = say('one', 'c1');
  await until(() => shed.got.length === 1);
  shed.answer('Here is the answer to one.');
  await app.end(id);
  app.close();
  await until(() => state() === 'off');
  assert.equal(shed.parentNotifications, 'auto');
  assert.match(shed.got[1], /summary/);
  s.core.frame(1, { t: 'said', id: 'late-words', from: 'call', call: 'c1', text: 'late words' });
  await until(() => shed.got.some((x) => /late words/.test(x)));
  shed.answer('Here is the answer to that.');
  s.core.frame(1, { t: 'call', id: 'hung-up-now', call: 'c1', state: 'ended' });
  await until(() => state() === 'off' && shed.got.length === 4);
});

test('an archived chat: the call goes on with the usual one and the user hears it; nothing waits, and the usual chat is told', async (t) => {
  const { b, shed, s, app, call, say, state, through } = await scene(t);
  await call('c1', 'started');
  await through();
  await until(() => shed.parentNotifications === 'stuck');
  shed.answer('x', { request: false });
  b.faults.archived = 'thr_shed';
  const lost = await app.end(say('are you there?', 'c1'));
  assert.match(lost.why, /archived/);
  await app.until(() => app.items.some((i) => i.t === 'say' && i.to === null && /"Garden shed" can't be reached any more\. You are back with Ada\./.test(i.text)));
  const next = say('and now?', 'c1');
  await app.end(next);
  assert.equal(app.text(next), 'The usual chat answers this.');
  await until(() => state() === 'off');
  assert.equal(shed.parentNotifications, 'auto');
  assert.equal(b.got.filter((x) => /"Garden shed" \(thr_shed\).*couldn't be asked for a summary: .*archived/.test(x)).length, 1);
  assert.equal(s.store.getKv('health').ok, true); // the usual chat can be reached
});

test('what a chat finished while the user was through to it is asked for, also when they said nothing', async (t) => {
  const { shed, call, state, through } = await scene(t);
  await call('c1', 'started');
  await through();
  await until(() => shed.parentNotifications === 'stuck');
  shed.answer('The report is finished: 42.', { request: false });
  await call('c1', 'ended');
  await until(() => state() === 'off');
  assert.equal(shed.got.length, 1);
  assert.match(shed.got[0], /finished in the meantime/);
});

test('bb is away when the user leaves: tried again less and less often, said once, and all is set back in the end', async (t) => {
  const { b, shed, s, call, state, through } = await scene(t);
  await call('c1', 'started');
  await through();
  await until(() => shed.parentNotifications === 'stuck');
  b.faults.http = 503;
  await call('c1', 'ended');
  await wait(900);
  assert.equal(s.log.filter((l) => /put through to, thr_shed/.test(l)).length, 1);
  b.faults.http = 0;
  await until(() => state() === 'off');
  assert.equal(shed.parentNotifications, 'auto');
});

test('its notifications cannot be set back: the usual chat is told', async (t) => {
  const { b, shed, call, state, through } = await scene(t);
  await call('c1', 'started');
  await through();
  await until(() => shed.parentNotifications === 'stuck');
  b.faults.patch = 400;
  await call('c1', 'ended');
  await until(() => state() === 'off');
  assert.equal(b.got.filter((x) => /couldn't be set back to "auto"/.test(x)).length, 1);
});

test('put through again after the request for a summary failed: its answers stay quiet once more', async (t) => {
  const { b, shed, app, call, say, state, through, back } = await scene(t, { lineMs: 100 });
  await call('c1', 'started');
  await through();
  await until(() => shed.parentNotifications === 'stuck');
  const id = say('one', 'c1');
  await until(() => shed.got.length === 1);
  shed.answer('Yes.');
  await app.end(id);
  b.faults.busy = 'thr_shed';
  back();
  await until(() => shed.parentNotifications === 'auto');
  await wait(50);
  await through();
  await until(() => shed.parentNotifications === 'stuck');
  b.faults.busy = null;
  await call('c1', 'ended');
  await until(() => state() === 'off');
  assert.equal(shed.parentNotifications, 'auto');
});
