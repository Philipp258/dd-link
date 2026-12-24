// The stand-in's agent: answers by itself, by words the user says (see cli.js fake).
import fs from 'node:fs';
import path from 'node:path';
import { pieces } from '../pieces.js';

export default function fake({ delayMs = 300, pieceMs = 250 } = {}) {
  let agent;
  const timers = new Set();
  const mode = { silent: false, slow: false };
  const sleep = (ms) => new Promise((ok) => { const t = setTimeout(() => (timers.delete(t), ok()), ms); timers.add(t); });
  async function answer(m) {
    const has = (w) => new RegExp(`\\b${w}\\b`, 'i').test(m.text);
    const slow = mode.slow || has('slow');
    await sleep(slow ? 6000 : delayMs);
    if (mode.silent || has('silent')) return; // no answer, ever
    agent.working([m.id]);
    if (has('limit')) {
      const until = Date.now() + 10_000;
      agent.pause([m.id], 'The stand-in was asked to reach a limit. It goes on by itself in 10 s.', { kind: 'limit', who: 'Claude', until });
      await sleep(10_000);
      agent.working([m.id]);
    }
    if (has('fail')) return agent.finish([m.id], { why: 'The stand-in was asked to fail.', again: true });
    let text = `You said: ${m.text.slice(0, 200)}${/[.!?]$/.test(m.text.slice(0, 200)) ? '' : '.'} This is the second sentence of the answer.`;
    if (has('long')) text = Array.from({ length: 12 }, (_, i) => `This is sentence number ${i + 1} of a long answer, so that there is time to talk over it.`).join(' ');
    if (has('insert')) text += ' Here is a text for you. <insert title="A test">Hello,\n\nthis is the text to insert.\n\nBest regards</insert>';
    if (has('news')) sleep(5000).then(() => news());
    let out = 0;
    for (const p of pieces(text, { final: true })) {
      if (out++) await sleep(slow ? 3000 : pieceMs);
      agent.write([m.id], p);
    }
    agent.finish([m.id]);
  }
  const news = (text = 'News nobody asked for: the thing you started is ready.') => pieces(text, { final: true }).forEach((p) => agent.write([], p));
  const seen = new Map(); // meeting -> what it got
  const meeting = {
    async deliver(m) {
      const has = (w) => new RegExp(`\\b${w}\\b`, 'i').test(m.prompt.split('[meeting: ').at(-1));
      if (has('fail')) throw Object.assign(new Error('The stand-in was asked to fail.'), { permanent: true });
      const got = [...(seen.get(m.meeting) || []), m.prompt.split('[meeting: ').at(-1).split('\n\n[page: ')[0]];
      seen.set(m.meeting, got);
      const text = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      sleep(mode.slow || has('slow') ? 6000 : 1000).then(() => {
        if (mode.silent || has('silent')) return;
        if (has('stops')) return agent.meetingTurn(m.meeting, 'The stand-in was asked to stop.');
        fs.writeFileSync(path.join(m.dir, 'meeting.html'), `<!doctype html><meta charset="utf-8"><title>${text(m.title)}</title><style>:root{color-scheme:light dark}body{font:16px system-ui;margin:1rem}pre{white-space:pre-wrap}</style>
<h1>${text(m.title)}</h1><p>${got.length} messages so far.${got.at(-1).includes('[meeting ended]') ? ' The meeting is over.' : ''} <button onclick="this.textContent='Scripts work'">Press me</button></p>${got.toReversed().map((g) => `<pre>${text('[meeting: ' + g)}</pre>`).join('\n')}${has('big') ? `\n<!-- ${'x'.repeat(1.9 * 1024 * 1024)} -->` : ''}`);
        agent.meetingTurn(m.meeting);
      });
      return { conv: { fake: true } };
    },
    find: async () => false,
  };
  return {
    mode, news, meeting,
    async start(a) {
      agent = a;
      for (const id of a.open()) a.finish([id], { why: 'The stand-in was restarted before it answered.', again: true });
    },
    async deliver(m) {
      answer(m).catch((ex) => agent.log('error', ex.message));
    },
    find: async () => false,
    withdraw: async () => false,
    async stop() {
      for (const t of timers) clearTimeout(t);
    },
  };
}
