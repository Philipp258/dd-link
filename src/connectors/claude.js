// Claude Code on its own: one `claude` process that stays open, spoken to over its JSON lines. The conversation is
// continued after a restart. It takes in a message also while it works, at its next step.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { pieces } from '../pieces.js';

const DENIED = /not logged in|\/login|authentication|invalid api key|oauth/i;

export default function claude({ folder, model = null, args = [], bin = 'claude' }) {
  let agent;
  let child = null;
  let session = null;
  let stopped = false;
  let sent = new Map(); // uuid -> id: written to it, not yet read by it
  let turn = { ids: [], out: 0, text: '', wrote: false, block: [] };
  const fresh = () => (turn = { ids: [], out: 0, text: '', wrote: false, block: [] });

  function write(final) {
    const all = pieces(turn.text, { final, only: !turn.block.length });
    for (const p of all.slice(turn.out)) agent.write(turn.block, p, turn.textId), (turn.wrote ||= !p.news);
    turn.out = Math.max(turn.out, all.length);
  }
  function start() {
    const mine = (child = spawn(bin, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages', '--include-partial-messages',
      ...(model ? ['--model', model] : []), ...(session ? ['--resume', session] : []), ...args], { cwd: folder, stdio: ['pipe', 'pipe', 'pipe'] }));
    let err = '';
    let greeted = false;
    mine.stderr.on('data', (d) => (err = (err + d).slice(-500)));
    mine.stdin.on('error', () => {}); // its end is said below
    readline.createInterface({ input: mine.stdout }).on('line', (l) => {
      let e;
      try {
        e = JSON.parse(l);
      } catch {
        return;
      }
      if (child !== mine || stopped) return;
      greeted = true;
      agent.tx(() => take(e));
    });
    const ended = (why) => {
      if (child !== mine || stopped) return;
      child = null;
      const lost = [...new Set([...turn.ids, ...sent.values()])];
      sent = new Map();
      fresh();
      // A conversation that can't be continued isn't tried for ever.
      if (!greeted && session) (session = null), agent.set('claude', { session }), agent.forgot();
      agent.trouble(`Claude Code ${why}`);
      if (lost.length) agent.finish(lost, { why: `Claude Code ${why}`, again: true });
    };
    mine.on('error', (ex) => ended(`could not be started: ${ex.message}`));
    mine.on('close', (code) => ended(`ended (${code ?? 'stopped'})${err.trim() ? ': ' + err.trim() : ''}`));
  }
  function take(e) {
    if (e.session_id && e.session_id !== session) (session = e.session_id), agent.set('claude', { session });
    if (e.parent_tool_use_id) return; // its helpers
    if (e.type === 'user' && e.isReplay && sent.has(e.uuid)) {
      turn.ids.push(sent.get(e.uuid));
      sent.delete(e.uuid);
      agent.working(turn.ids);
    } else if (e.type === 'system' && e.subtype === 'compact_boundary') agent.forgot();
    else if (e.type === 'stream_event') {
      const x = e.event;
      if (x.type === 'content_block_start' && x.content_block?.type === 'text') (turn.text = ''), (turn.out = 0), (turn.textId = crypto.randomUUID()), (turn.block = [...turn.ids]);
      else if (x.type === 'content_block_delta' && x.delta?.type === 'text_delta') (turn.text += x.delta.text), write(false);
      else if (x.type === 'content_block_stop') write(true), (turn.text = ''), (turn.out = 0);
    } else if (e.type === 'result') {
      const { ids, wrote } = turn;
      fresh();
      if (!e.is_error) agent.well();
      if (!ids.length) return;
      if (e.is_error) {
        const why = String(e.result || e.subtype || 'no reason given');
        agent.finish(ids, { why: `Claude Code: ${why.slice(0, 300)}`, again: !DENIED.test(why) });
        agent.trouble(`Claude Code: ${why.slice(0, 300)}`);
      } else agent.finish(ids, wrote ? undefined : { why: 'Claude Code finished without writing an answer.', again: false });
    }
  }
  // A meeting is a conversation of its own, beside this one: one run for each message, continued by the next.
  const runs = new Map(); // meeting -> its process
  const meeting = {
    async deliver(m) {
      if (runs.has(m.meeting)) throw Object.assign(new Error('Claude Code is still busy with the part before'), { sure: true });
      const conv = m.conv || { session: crypto.randomUUID() };
      const child = spawn(bin, ['-p', '--output-format', 'json', ...(model ? ['--model', model] : []), m.conv ? '--resume' : '--session-id', conv.session,
        // The page is all it may write without being asked, unless the owner allows more.
        '--add-dir', m.dir, '--allowedTools', `Edit(/${m.dir}/**)`, ...args], { cwd: folder, stdio: ['pipe', 'pipe', 'pipe'] });
      runs.set(m.meeting, child);
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out = (out + d).slice(-20_000)));
      child.stderr.on('data', (d) => (err = (err + d).slice(-500)));
      child.stdin.on('error', () => {});
      const t = setTimeout(() => ((err = 'it took longer than 15 minutes'), child.kill()), 15 * 60_000);
      const end = (code) => {
        clearTimeout(t);
        if (!runs.delete(m.meeting) || stopped) return;
        let why = code === 0 ? null : err.trim() || `it ended with ${code}`;
        try {
          const r = JSON.parse(out);
          if (r.is_error) why = String(r.result || r.subtype);
        } catch {}
        if (why) agent.trouble(`Claude Code: ${why.slice(0, 300)}`), agent.meetingLost(m.meeting, `Claude Code: ${why.slice(0, 300)}`);
        else agent.well(), agent.meetingTurn(m.meeting);
      };
      child.on('close', end);
      await new Promise((ok, no) => {
        child.once('spawn', ok);
        child.once('error', (ex) => (clearTimeout(t), runs.delete(m.meeting), no(Object.assign(new Error(`Claude Code could not be started: ${ex.message}`), { sure: true }))));
      });
      child.stdin.end(m.prompt + '\n');
      return { conv };
    },
    // Its runs end with the service, so one that was on its way is given to it again.
    find: async () => false,
    link: () => null,
  };
  return {
    meeting,
    async start(a) {
      agent = a;
      session = agent.get('claude')?.session ?? null;
      const lost = agent.open().filter((id) => id !== null);
      // The process ended with the service, and what it was doing with it.
      const had = new Set(agent.get('claude.sent', []));
      agent.finish(lost.filter((id) => had.has(id)), { why: 'The service was restarted while Claude Code worked on it.', again: true });
    },
    async deliver(m) {
      if (!child) start();
      const uuid = crypto.randomUUID();
      agent.set('claude.sent', [...agent.get('claude.sent', []).slice(-50), m.id]); // from here on it may have it
      sent.set(uuid, m.id);
      child.stdin.write(JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: m.prompt } }) + '\n');
    },
    find: async () => false,
    withdraw: async () => false,
    async stop() {
      stopped = true;
      if (child) child.kill();
      for (const c of runs.values()) c.kill();
    },
  };
}
