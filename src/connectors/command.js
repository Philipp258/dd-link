// Any program: it gets the message on its input, and what it prints is the answer, read aloud while it prints.
// One at a time; it remembers nothing between messages unless it does so itself.
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { pieces } from '../pieces.js';

export default function command({ command, plain = false, cwd, maxMs = 30 * 60_000 }) {
  let agent;
  let now = null; // {id, child}
  let stopped = false;
  const line = [];
  function next() {
    if (now || stopped || !line.length) return;
    const m = line.shift();
    agent.set('command', m.id); // from here on it may have done something: never started twice
    const child = spawn('/bin/sh', ['-c', command], { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true, env: { ...process.env, DD_ID: m.id, DD_FROM: m.source, DD_CALL: m.call || '' } });
    now = { id: m.id, child };
    agent.working([m.id]);
    const decode = new StringDecoder('utf8');
    let text = '';
    let err = '';
    let out = 0;
    let wrote = false;
    const write = (final) => {
      const all = pieces(text, { final });
      for (const p of all.slice(out)) agent.write([m.id], p), (wrote ||= !p.news);
      out = all.length;
    };
    const t = setTimeout(() => ((err = `it took longer than ${maxMs / 60_000} minutes`), kill(child)), maxMs);
    child.stdin.on('error', () => {}); // it doesn't have to read
    child.stdout.on('data', (d) => ((text += decode.write(d)), write(false)));
    child.stderr.on('data', (d) => (err = (err + d).slice(-300)));
    let over = false;
    const end = (why) => {
      clearTimeout(t);
      if (over || stopped) return;
      over = true;
      now = null;
      agent.tx(() => {
        write(true);
        agent.finish([m.id], why ? { why, again: true } : wrote ? undefined : { why: 'The command finished without an answer.', again: false });
      });
      next();
    };
    child.on('error', (ex) => end(`The command could not be started: ${ex.message}`));
    child.on('close', (code) => end(code === 0 ? null : `The command ended with ${code === null ? 'a stop' : 'error ' + code}${err.trim() ? ': ' + err.trim() : ''}`));
    child.stdin.end(plain ? m.text + '\n' : m.prompt + '\n');
  }
  const kill = (c) => {
    try {
      process.kill(-c.pid, 'SIGTERM');
    } catch {}
  };
  return {
    forgets: true,
    async start(a) {
      agent = a;
      const mine = agent.get('command');
      // Those waiting here were lost with the restart; `find` says so, and they are started then.
      for (const id of agent.open()) if (id === mine) agent.finish([id], { why: 'The service was restarted while the command ran.', again: true });
    },
    async deliver(m) {
      line.push(m);
      const busy = Boolean(now);
      next();
      if (busy) return { queued: true, why: 'The command is still busy with the message before.' };
    },
    find: async (id) => (now?.id === id ? true : line.some((m) => m.id === id) ? { queued: true } : false),
    async withdraw(id) {
      const i = line.findIndex((m) => m.id === id);
      return i >= 0 && line.splice(i, 1).length > 0;
    },
    async stop() {
      stopped = true;
      if (now) kill(now.child);
    },
  };
}
