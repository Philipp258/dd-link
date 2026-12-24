// A runnable stand-in of the service for building and testing apps: the real protocol, storage and rules, with an
// agent that answers by itself and faults on request.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { startLink } from './link.js';
import { hash, invite } from './keys.js';
import fakeAgent from './connectors/fake.js';

export const FAKE_HELP = `dd-link fake [--port 8790] [--key <key>] [--dir <folder>] [--quiet]

A stand-in without an agent. Keeps its data in --dir (default: a new temporary folder, so a new mailbox at each start).

Say a word in a message, and it happens for that message:
  slow     the answer takes 6 s to begin and 3 s between its sentences
  silent   no answer ever comes (neither done nor failed)
  fail     failed, with a reason
  limit    a usage limit: waiting with the reason, said aloud once in a call, the answer 10 s later
  long     twelve sentences, to talk over
  insert   a text to insert comes along
  news     5 s after it, news nobody asked for
  refuse   refused, again: false        busy   refused, again: true (the same id is taken the next time)
  lost     taken and kept, but the connection is cut before got    cut   cut in the middle of the answer

A meeting: the page is there 1 s after each message and shows what arrived (slow, silent, fail, refuse, busy, lost and cut
work in a transcript as well). "stops": the agent stops with an error 1 s after it got the part (failed), and goes on
with the next one (state delivered). "big": the page is 1.9 MB. "nopage": the next two times the app fetches the page fail (500).

The fixed key (--key) is a lasting one, for tests. Type "invite" for a link as the real service gives it: it works until
the app has used the key it got in welcome.

Type a line here, and it happens to everything until it is typed again (or once, for the last ones):
  slow | silent | refuse | busy | mute (gets everything, says nothing, answers no ping; ends with a cut)
  nopage (fetching a page fails, 500) | slowpage (a page takes 10 s to come)
  cut | down <seconds> | news <text> | state | invite [minutes]`;

export async function runFake({ port = 8790, key = 'fake-key-for-testing-only', dir = null, quiet = false, commands = {}, print = console.log, input = process.stdin, net, limits } = {}) {
  dir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'dd-link-fake-'));
  const agent = fakeAgent();
  const on = { refuse: false, busy: false, mute: false, nopage: false, slowpage: false };
  let failPages = 0;
  const once = new Set();
  const say = (...a) => !quiet && print(new Date().toISOString().slice(11, 23), ...a);
  let link;
  const faults = {
    mute: () => on.mute,
    onPage() {
      const code = on.nopage || failPages > 0 ? 500 : 0;
      if (failPages > 0) failPages--;
      return { code, after: on.slowpage ? 10_000 : 0 };
    },
    onFrame(device, f, ws) {
      const has = (w) => (f.t === 'said' || f.t === 'transcript') && new RegExp(`\\b${w}\\b`, 'i').test(f.text || '');
      if (on.mute) return { ignore: true };
      if (!f.id) return null;
      if (on.refuse || has('refuse')) return { answer: { t: 'refused', id: f.id, why: 'The stand-in was asked to refuse.', again: false } };
      if ((on.busy || has('busy')) && !once.has(f.id)) return once.add(f.id), { answer: { t: 'refused', id: f.id, why: 'The stand-in is busy.', again: true } };
      if (has('lost') && !once.has(f.id)) {
        once.add(f.id);
        link.core.frame(device, f, { fileThere: () => true });
        ws.terminate();
        return { ignore: true };
      }
      if (f.t === 'transcript' && has('nopage') && !once.has(f.id)) once.add(f.id), (failPages = 2);
      if (has('cut') && !once.has(f.id)) once.add(f.id), setTimeout(() => ws.terminate(), 420);
      return null;
    },
  };
  const start = async (p) => {
    link = await startLink({ dir, port: p, connector: agent, name: 'Stand-in', open: null, commands: { onData: 'cat >/dev/null', ...commands }, faults, net, limits, log: (k, t) => say(`[${k}]`, t), trace: (d, i, f) => say(d, JSON.stringify(f)) });
  };
  await start(port);
  const at = link.port;
  if (!link.store.get('select id from devices')) {
    link.store.run('insert into devices (name, hash, box, created) values (?,?,?,?)', 'fake', hash(key), 'box-' + Date.now().toString(36), Date.now());
  }
  const newInvite = (minutes) => `http://127.0.0.1:${at}/#${invite(link.store, 'invited', minutes && minutes * 60_000).key}`;
  const command = async (line) => {
    const [w, ...rest] = line.trim().split(/\s+/);
    if (w === 'slow' || w === 'silent') print(w, (agent.mode[w] = !agent.mode[w]) ? 'on' : 'off');
    else if (w in on) {
      print(w, (on[w] = !on[w]) ? 'on' : 'off');
      if (w === 'mute' && !on.mute) link.server.cut(); // what went unsaid meanwhile comes with the next connection
    }
    else if (w === 'cut') link.server.cut();
    else if (w === 'invite') print(newInvite(Number(rest[0]) || undefined));
    else if (w === 'news') agent.news(rest.join(' ') || undefined);
    else if (w === 'state') print({ ...agent.mode, ...on, connected: link.server.live.size });
    else if (w === 'down') {
      await link.stop();
      print(`down for ${Number(rest[0]) || 5} s`);
      await new Promise((r) => setTimeout(r, (Number(rest[0]) || 5) * 1000));
      await start(at);
      print('up again');
    } else if (w) print(FAKE_HELP);
  };
  if (input) readline.createInterface({ input }).on('line', (l) => command(l).catch((ex) => print('error', ex.message)));
  return { port: at, key, dir, command, invite: newInvite, link: () => link, stop: () => link.stop() };
}
