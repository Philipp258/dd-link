// What becomes of each message: kept, handed to the agent once, and answered piece by piece. The answer stands in the
// conversation with the agent; what was to be heard in a call and wasn't, the agent is told with the next call.
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { compose } from './instructions.js';
import { restAfter } from './pieces.js';
import { createMeetings } from './meetings.js';
import { briefing } from './lines.js';

export const LIMITS = {
  reachMs: 10 * 60_000, // not at the agent by then: given back as failed
  goneMs: 3 * 60_000, // a call without a connection for so long: nothing about a pause is said into it any more
  keepMs: 14 * 24 * 3600_000,
  deliverMs: 60_000,
  retry: [1000, 2000, 5000, 10_000],
  noticeRetry: [2000, 10_000, 30_000, 60_000, 5 * 60_000, 10 * 60_000],
  noticeMs: 24 * 3600_000,
  noticeRunMs: 30_000,
  pageMs: 400, // a meeting's page: so long nothing more is written to it before it is read
  lineMs: 1000, // how often it is looked whether the user left a chat they were put through to
  repeatEvery: 50, // messages after which the agent gets the whole instructions again, whatever happened
};
// new, sending (no telling yet whether it arrived), queued (in the agent's own waiting line), there, working,
// paused (the agent has it, stopped at a limit or the like, and goes on by itself), done, failed.
const OPEN = "('new','sending','queued','there','working','paused')";
const HOURS = ['twelve', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'];
/** What is said aloud in a call when the agent has to pause. pause: {kind: 'limit' | 'overload', who: 'Claude' | null, until: ms | null}. */
export function spokenPause({ kind, who, until }, now = Date.now()) {
  const first = kind === 'limit' ? `Your ${who || 'usage'} limit is reached.` : `${who || 'The AI service'} is overloaded right now.`;
  let when = 'soon';
  if (until && until - now < 90_000) when = 'in a moment';
  else if (until) {
    const d = new Date(until);
    const m = d.getMinutes();
    const day = until - now > 20 * 3600_000 ? `on ${d.toLocaleDateString('en-GB', { weekday: 'long' })} ` : '';
    when = `${day}at ${m === 0 ? HOURS[d.getHours() % 12] : `${d.getHours() % 12 || 12}:${String(m).padStart(2, '0')}`} ${d.getHours() < 12 ? 'am' : 'pm'}`;
  }
  return `${first} Your assistant goes on ${when} and answers then.`;
}
const mark = (n) => Array(n).fill('?').join(',');

/**
 * instructions: () => parts. commands: {onProblem, onReport, onData}, shell commands. filesDir: where uploads are.
 * meetings: own | usual | off (meetings.js).
 * name: what the usual chat is called. back: the command by which a chat gives the user back to it.
 * send(device, frame) puts a frame on that device's connection, if there is one; online(device) says whether there is.
 */
export function createCore({ store, name = 'Agent', back = '', instructions, commands = {}, link = null, filesDir = '', meetingsDir = '', meetings: way = 'off', limits = {}, log = () => {} }) {
  const L = { ...LIMITS, ...limits };
  const now = () => Date.now();
  let connector = null;
  let send = () => {};
  let online = () => false;
  let stopping = false;
  const timers = new Set();
  const after = (ms, fn) => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!stopping) fn();
    }, ms);
    timers.add(t);
    return t;
  };
  const drop = (t) => (clearTimeout(t), timers.delete(t));

  // ---- the mailbox of each device

  let outbox = []; // frames of the running tx: they go out only once they are on the disk
  const tx = (fn) => {
    const mine = outbox.length === 0 && !tx.on;
    if (!mine) return fn();
    tx.on = true;
    let r;
    try {
      r = store.tx(fn);
    } catch (ex) {
      outbox = [];
      throw ex;
    } finally {
      tx.on = false;
    }
    const out = outbox;
    outbox = [];
    for (const [d, f] of out) send(d, f);
    return r;
  };
  function put(device, t, { to = null, call = null, grp = null, raw = null, title = null, fate = null, line = null, ...rest }) {
    store.run('update devices set n=n+1 where id=?', device);
    const { n } = store.get('select n from devices where id=?', device);
    const at = now();
    const frame = { n, t, ...(t === 'page' ? {} : { to }), ...(t === 'say' ? { call } : {}), ...(t === 'insert' ? { title } : {}), ...rest, at };
    store.run('insert into items (device,n,t,msg,call,frame,raw,title,grp,fate,at,line) values (?,?,?,?,?,?,?,?,?,?,?,?)', device, n, t, t === 'page' ? rest.meeting : to, call, JSON.stringify(frame), raw, title, grp, fate, at, line);
    if (t !== 'unread') outbox.push([device, frame]);
  }
  /** Not for the app: it would read it aloud. The agent is told with the next message of the user. */
  function unread(device, item) {
    put(device, 'unread', { ...item, fate: 'owed' });
    log('unread', `${item.to || 'news'}: ${item.text.length} letters, the agent is told with the next message`);
  }
  const since = (device, n) => store.all("select frame from items where device=? and n>? and t!='unread' order by n", device, n).map((r) => JSON.parse(r.frame));

  const meetings = createMeetings({ store, tx, put, instructions, connector: () => connector, way: () => way, dir: meetingsDir, open: link, send: (d, f) => outbox.push([d, f]), limits: L, log });

  // ---- calls

  const callState = (device, id) => (store.get('select state from calls where device=? and id=?', device, id) || {}).state || null;
  const setCall = (device, id, state, at) =>
    store.run('insert into calls (device,id,state,at) values (?,?,?,?) on conflict(device,id) do update set state=excluded.state, at=excluded.at', device, id, state, at || now());
  /** Only one call at a time on a device: a new one means the one before is over, whatever became of its end. */
  function begin(device, id, at) {
    if (callState(device, id) === 'ended') return;
    for (const c of store.all("select id from calls where device=? and state!='ended' and id!=?", device, id)) endCall(device, c.id, [], null);
    setCall(device, id, 'on', at);
    log('call', `${id} is on (device ${device})`);
  }
  function endCall(device, id, missed, at) {
    setCall(device, id, 'ended', at);
    noteMissed(device, missed);
    log('call', `${id} is over (device ${device})`);
    settleCall(device, id);
  }
  /** A device is here for the first time: its owner is told, in case it isn't the user's. */
  function firstTime(device, shown, name) {
    const round = (t) => String(t).replace(/\s+/g, ' ').trim().slice(0, 60);
    const text = `${round(shown)} is connected to your assistant now${round(shown) === round(name) ? '' : ` (with the link for "${round(name)}")`}.`;
    const there = tx(() => notice('device', `device-${device}-${now()}`, { kind: 'device', id: `device-${device}`, text, inserts: [], link }));
    log('app', `device ${device} is here for the first time${there ? '' : '; no onProblem command is set that would say so'}`);
  }
  const callsOpen = () => store.all("select c.device, c.id, c.state, c.line from calls c join devices d on d.id=c.device where c.state!='ended' and d.revoked is null");
  const gone = new Map(); // device -> timer
  /** The connection of a device came or went. */
  function connection(device, on) {
    if (stopping) return;
    if (gone.has(device)) drop(gone.get(device)), gone.delete(device);
    const calls = () => store.all("select id from calls where device=? and state!='ended'", device);
    if (on) return void tx(() => calls().forEach((c) => setCall(device, c.id, 'on')));
    if (!calls().length) return;
    gone.set(device, after(L.goneMs, () => tx(() => {
      gone.delete(device);
      for (const c of calls()) {
        setCall(device, c.id, 'gone');
        log('call', `${c.id}: no connection for ${Math.round(L.goneMs / 1000)} s`);
      }
    })));
  }

  // ---- what the user heard

  // fate of an item with text: open (may still be played), heard, owed (not heard in a call: the agent is told with the next
  // message in one), told, left (an answer to a dictation: it stands in the conversation).
  // The same text can be in the mailboxes of two devices (grp): heard on one is heard.
  const setFate = (item, fate) => (item.grp ? store.run('update items set fate=? where grp=?', fate, item.grp) : store.run('update items set fate=? where device=? and n=?', fate, item.device, item.n));
  function heard(device, ns) {
    for (const n of ns) {
      const i = store.get('select * from items where device=? and n=? and fate is not null', device, n);
      if (i) setFate(i, 'heard');
    }
  }
  function noteMissed(device, missed) {
    for (const m of missed) {
      const i = store.get("select * from items where device=? and n=? and fate in ('open','owed')", device, m.n);
      if (!i) continue;
      store.run('update items set upto=? where device=? and n=?', m.upTo ?? '', device, m.n);
      setFate(i, 'owed');
    }
  }
  /** Unheard items in the order the user would have heard them, one entry per answer: {heard, rest, at}. `at` only if it was in another call than `now`. */
  function unheard(items, now) {
    const groups = new Map();
    const seen = new Set(); // a text for two devices is one text
    for (const i of items) {
      if (i.grp && seen.has(i.grp)) continue;
      seen.add(i.grp);
      const k = i.msg || 'news ' + i.call;
      if (!groups.has(k)) groups.set(k, { heard: '', rest: '', at: i.call === now ? null : i.at });
      const g = groups.get(k);
      const { text } = JSON.parse(i.frame);
      if (i.t === 'insert') continue;
      const rest = restAfter(text, i.upto);
      if (i.upto && rest !== text) g.heard = i.upto.trim();
      if (g.rest && !/\s$/.test(g.rest)) g.rest += ' ';
      g.rest += rest === text ? i.raw : rest + (/\s+$/.exec(i.raw) || [''])[0];
    }
    for (const g of groups.values()) g.rest = g.rest.trim();
    return [...groups.values()];
  }

  // ---- what the user didn't hear, and what else goes to a command of the owner

  function notice(kind, id, body) {
    const command = { failed: 'onProblem', device: 'onProblem', report: 'onReport', data: 'onData' }[kind];
    if (!commands[command]) return false;
    store.run("insert into notices (id,kind,body,at,next,state) values (?,?,?,?,?,'open')", id, kind, JSON.stringify(body), now(), now());
    queueMicrotask(runNotices);
    return true;
  }
  /** A call is over: what wasn't heard in it, the agent is told with the next one. */
  function settleCall(device, call) {
    const items = store.all(`select i.* from items i left join messages m on m.id=i.msg where i.device=? and i.call=? and i.fate='open' and (m.id is null or m.state not in ${OPEN}) order by i.n`, device, call);
    owe(items);
  }
  function owe(items) {
    for (const i of items) setFate(i, 'owed');
    if (items.length) log('unheard', `${[...new Set(items.map((i) => i.msg || 'news'))].join(', ')}: the agent is told in the next call`);
  }
  /** A finished message whose answer nobody waits to hear: it stands in the conversation. */
  function settleMessage(m) {
    if (m.call && ['on', 'gone'].includes(callState(m.device, m.call))) return;
    const items = store.all("select * from items where msg=? and fate='open' order by n", m.id);
    if (m.call) owe(items);
    else for (const i of items) setFate(i, 'left');
  }

  let running = false;
  const retries = new Map();
  /** One after the other, in their order. One that fails is tried again, visibly, for a day. */
  async function runNotices() {
    if (running || stopping) return;
    running = true;
    try {
      for (;;) {
        const x = store.get("select * from notices where state='open' and next<=? order by seq limit 1", now());
        if (!x || stopping) break;
        const command = commands[{ report: 'onReport', data: 'onData' }[x.kind] || 'onProblem'];
        const why = command ? await runCommand(command, x) : 'no command is set for it any more';
        if (stopping) return;
        if (!why) {
          store.run("update notices set state='done', why=null, body='{}' where seq=?", x.seq);
          log('command', `${x.kind} ${x.id}: handed over`);
          continue;
        }
        const wait = L.noticeRetry[Math.min(x.tries, L.noticeRetry.length - 1)];
        const over = !command || now() - x.at > L.noticeMs;
        store.run('update notices set tries=tries+1, next=?, why=?, state=? where seq=?', now() + wait, why, over ? 'failed' : 'open', x.seq);
        log('error', `${x.kind} ${x.id}: the command failed (${why}); ${over ? 'given up' : `again in ${wait / 1000} s`}`);
      }
    } finally {
      running = false;
    }
    if (stopping) return;
    const next = store.get("select min(next) t from notices where state='open'").t;
    if (next && !stopping) {
      if (retries.has('t')) drop(retries.get('t'));
      retries.set('t', after(Math.max(50, next - now()), runNotices));
    }
  }
  const children = new Set();
  function runCommand(command, x) {
    return new Promise((ok) => {
      const body = JSON.parse(x.body);
      const child = spawn('/bin/sh', ['-c', command], {
        stdio: ['pipe', 'ignore', 'pipe'],
        detached: true,
        env: { ...process.env, DD_KIND: x.kind, DD_ID: x.id, DD_LINK: body.link || '' },
      });
      children.add(child);
      let err = '';
      const kill = () => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
      };
      const t = setTimeout(() => ((err = `it took longer than ${L.noticeRunMs / 1000} s`), kill()), L.noticeRunMs);
      child.stderr.on('data', (d) => (err = (err + d).slice(-300)));
      child.stdin.on('error', () => {});
      child.on('error', (ex) => (clearTimeout(t), children.delete(child), ok(ex.message)));
      child.on('exit', (code) => (clearTimeout(t), children.delete(child), ok(code === 0 ? null : `${code === null ? 'stopped' : 'exit ' + code}${err ? ': ' + err.trim() : ''}`)));
      child.stdin.end(JSON.stringify(body) + '\n');
    });
  }

  // ---- from the app

  const refuse = (id, why, again = false) => ({ t: 'refused', id: id ?? null, why, again });
  const idOk = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(s);
  const str = (s, max) => (typeof s === 'string' ? s.slice(0, max) : '');
  const missedOf = (f) => {
    if (f.missed == null) return [];
    if (!Array.isArray(f.missed) || !f.missed.every((m) => m && Number.isSafeInteger(m.n))) throw new Error('missed is not a list of {n, upTo}');
    return f.missed.map((m) => ({ n: m.n, upTo: typeof m.upTo === 'string' ? m.upTo : null }));
  };
  function filesOf(f, fileThere) {
    if (f.files == null) return [];
    if (!Array.isArray(f.files) || f.files.length > 50) throw new Error('files is not a list, or a too long one');
    return f.files.map((x) => {
      if (!x || !idOk(x.file)) throw new Error('a file has no valid id');
      if (!fileThere(x.file)) throw Object.assign(new Error(`the file ${str(x.name, 80) || x.file} hasn't arrived here`), { again: true });
      return { file: x.file, name: str(x.name, 200) || x.file, type: str(x.type, 100) };
    });
  }

  /** One frame of a device. Returns what to answer (null for none); it is on the disk by then. */
  function frame(device, f, { fileThere = () => false } = {}) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return refuse(null, 'not a JSON object');
    if (f.t === 'past') {
      if (Number.isSafeInteger(f.n)) store.run('update devices set past=max(past,?) where id=?', f.n, device);
      return null;
    }
    if (!['call', 'said', 'heard', 'report', 'data', 'meeting', 'transcript'].includes(f.t)) return refuse(f.id, `this service doesn't know "${str(String(f.t), 40)}"`);
    if (!idOk(f.id)) return refuse(typeof f.id === 'string' ? f.id.slice(0, 64) : null, 'id is missing or not 8 to 64 of A-Za-z0-9_-');
    const known = store.get('select device from frames where id=?', f.id);
    if (known) return known.device === device ? { t: 'got', id: f.id } : refuse(f.id, 'this id is taken');
    try {
      const answer = tx(() => {
        const bad = handle(device, f, fileThere);
        if (bad) return bad;
        store.run('insert into frames (id,device,at) values (?,?,?)', f.id, device, now());
        return { t: 'got', id: f.id };
      });
      if (f.t === 'said' && answer.t === 'got') queueMicrotask(pump);
      return answer;
    } catch (ex) {
      const ours = ex.code === 'ERR_SQLITE_ERROR' || ex.errcode;
      log('error', `${f.t} ${f.id} from device ${device}: ${ex.message}`);
      return refuse(f.id, ours ? 'the service could not write it to its disk' : ex.message, Boolean(ours || ex.again));
    }
  }
  function handle(device, f, fileThere) {
    if (f.t === 'meeting' || f.t === 'transcript') {
      const why = meetings.handle(device, f);
      return why ? refuse(f.id, why) : null;
    }
    if (f.t === 'heard') {
      if (!Array.isArray(f.ns)) return refuse(f.id, 'ns is not a list');
      heard(device, f.ns.filter(Number.isSafeInteger));
    } else if (f.t === 'call') {
      if (typeof f.call !== 'string' || !f.call || f.call.length > 100) return refuse(f.id, 'call is missing');
      if (f.state === 'started') begin(device, f.call, f.at);
      else if (f.state === 'ended') endCall(device, f.call, missedOf(f), f.at);
      else return refuse(f.id, 'state is neither started nor ended');
    } else if (f.t === 'report') {
      const text = str(f.text, 200_000);
      if (!text) return refuse(f.id, 'text is missing');
      const files = filesOf(f, fileThere).map((x) => ({ ...x, path: path.join(filesDir, x.file) }));
      const d = store.get('select shown, name, app, version from devices where id=?', device);
      const there = notice('report', f.id, { kind: 'report', id: f.id, text, files, device: d.shown || d.name, app: d.app, version: d.version, link });
      log('report', `${f.id} from device ${device}${there ? '' : `, no onReport command is set: ${JSON.stringify(text.slice(0, 2000))}`}`);
    } else if (f.t === 'data') {
      if (!Array.isArray(f.events)) return refuse(f.id, 'events is not a list');
      const { t: _t, ...all } = f; // the app's own envelope, with whatever stands beside the events
      if (!notice('data', f.id, { ...all, kind: 'data' })) return refuse(f.id, 'technical data is not wanted here');
    } else {
      const source = f.from === 'call' ? 'call' : 'dictation';
      const text = str(f.text, 1_000_000).trim();
      const parts = (Array.isArray(f.parts) ? f.parts : []).filter((p) => p && typeof p.text === 'string' && ['pasted', 'context'].includes(p.kind)).map((p) => ({ kind: p.kind, from: str(p.from, 200), text: p.text }));
      const files = filesOf(f, fileThere);
      if (!text && !parts.length && !files.length) return refuse(f.id, 'text is missing');
      const call = typeof f.call === 'string' && f.call ? f.call.slice(0, 100) : null;
      noteMissed(device, missedOf(f));
      if (call && source === 'call' && callState(device, call) !== 'on') begin(device, call, f.at); // its start got lost; one that is over stays over
      const line = source === 'call' && call ? store.get('select line from calls where device=? and id=?', device, call).line : null;
      // Words that come after the user left, late or from a call that was cut off: it is with them once more.
      if (line) store.run("update lines set state='on', since=? where chat=? and state='off'", now(), line);
      store.run("insert into messages (id,device,call,source,text,at,received,parts,files,line,state) values (?,?,?,?,?,?,?,?,?,?,'new')",
        f.id, device, call, source, text, Number.isSafeInteger(f.at) ? f.at : null, now(), JSON.stringify(parts), JSON.stringify(files), line);
      log('said', `${f.id} from device ${device} (${source}, ${text.length} letters${files.length ? `, ${files.length} files` : ''})`);
    }
    return null;
  }

  // ---- to the agent, one after the other

  const getMessage = (id) => store.get('select * from messages where id=?', id);
  function setState(m, state, extra = {}) {
    store.run('update messages set state=?, tried=coalesce(?,tried) where id=?', state, extra.tried ?? null, m.id);
    if (state === 'working' || state === 'paused') store.run('update messages set why=? where id=?', extra.why ?? null, m.id);
    const what = { new: 'waiting', sending: null, queued: 'waiting', there: 'delivered', working: 'working', paused: 'waiting' }[state];
    if (what && !extra.quiet) outbox.push([m.device, { t: 'state', to: m.id, what, why: extra.why ?? null }]);
  }
  const states = (device) =>
    store.all(`select id, state, why from messages where device=? and state in ${OPEN} order by seq`, device).map((m) => ({ t: 'state', to: m.id, what: { there: 'delivered', working: 'working' }[m.state] || 'waiting', why: m.why })).concat(meetings.states(device));

  const health = (ok, why = null) => {
    const old = store.getKv('health');
    if (old && old.ok === ok && old.why === why) return;
    store.setKv('health', { ok, why, since: now() });
    log(ok ? 'agent' : 'error', ok ? 'the agent can be reached' : `the agent can't be reached: ${why}`);
  };

  function prompt(m) {
    const line = m.line && store.get('select * from lines where chat=?', m.line);
    const ins = line ? { ...instructions(), instructions: briefing({ title: line.title, name, back }) } : instructions();
    const was = store.getKv(instructed(m.line));
    const full = connector.forgets || !was || was.hash !== ins.hash || was.count >= L.repeatEvery;
    // A dictation comes from someone who can look at the conversation; a call has to say what was missed in the last one.
    // Whichever device that was on; what is owed of a call still on elsewhere belongs to that one.
    const items = m.call
      ? store.all("select i.* from items i left join calls c on c.device=i.device and c.id=i.call where i.fate='owed' and i.line is ? and (i.device=? or c.state='ended') order by i.at, i.device, i.n", m.line, m.device)
      : [];
    const files = JSON.parse(m.files).map((x) => ({ ...x, path: path.join(filesDir, x.file) }));
    const message = { id: m.id, device: m.device, source: m.source, call: m.call, text: m.text, at: m.at, parts: JSON.parse(m.parts), files };
    message.prompt = compose(ins, message, { unheard: unheard(items, m.call).filter((g) => g.rest), full });
    return { message, items, sent: () => store.setKv(instructed(m.line), { hash: ins.hash, count: full ? 1 : was.count + 1 }) };
  }

  // ---- the chats the user was put through to (lines.js)

  const instructed = (line) => (line ? 'instructed:' + line : 'instructed');
  const others = new Map(); // chat -> its connector, started
  async function connectorOf(line) {
    if (!line) return connector;
    if (!others.has(line)) {
      const c = connector.line(line);
      others.set(line, c.start(agentOf(line)).then(() => c));
    }
    return others.get(line);
  }
  let tending = null;
  /** Nobody has to say that a line ends: it does when no call goes to it, and its last answer is written. */
  const tend = () => (tending ||= tendLines().finally(() => (tending = null)));
  const later = new Map(); // chat -> {why, tries, at, on}: what didn't work with it, and when it is tried again
  async function tendLines() {
    for (const l of store.all("select * from lines where state!='off'")) {
      if (stopping) return;
      const was = later.get(l.chat);
      const on = goesTo(l.chat);
      if (was && was.on === on && now() < was.at) continue;
      try {
        await tendLine(l);
        later.delete(l.chat);
      } catch (ex) {
        if (stopping) return;
        const why = ex.message;
        // Tried again after longer and longer; said once for each reason.
        const tries = was && was.on === on ? was.tries + 1 : 0;
        later.set(l.chat, { why, tries, on, at: now() + L.lineMs * [1, 2, 5, 15, 60, 300][Math.min(tries, 5)] });
        if (!was || was.why !== why) log('error', `the chat the user was put through to, ${l.chat}: ${why}`);
        if (!ex.permanent || on) continue;
        // It can't be left as it should: the usual chat has to know, as nobody else hears of it.
        const said = await connector.tellUsual(`The user was put through to the chat "${l.title}" (${l.chat}) and has left it, but it couldn't be asked for a summary${l.before === null || ex.restored ? '' : `, and whether it notifies its parent chat couldn't be set back to "${l.before}"`}: ${why}. Look there for what was said and what it finished.`, `${l.chat}-${l.since}`).then(() => true, (x) => (log('error', `the usual chat couldn't be told about ${l.chat}: ${x.message}`), false));
        if (said && !stopping) later.delete(l.chat), await endLine(l.chat);
      }
    }
  }
  const goesTo = (chat) => callsOpen().some((c) => c.line === chat && c.state === 'on');
  /** The chat a call went to is gone: the call goes on with the usual one, and the user hears it. */
  function lostLine(m, why) {
    const { title } = store.get('select title from lines where chat=?', m.line);
    for (const c of callsOpen().filter((c) => c.line === m.line)) {
      store.run('update calls set line=null where device=? and id=?', c.device, c.id);
      put(c.device, 'say', { call: c.id, text: `"${title}" can't be reached any more. You are back with ${name}. Please say that again.` });
    }
    log('error', `${m.line}: ${why}; the call goes on with the usual chat`);
  }
  async function tendLine({ chat, state, before, since }) {
    await connectorOf(chat); // its news is heard from now on, and an answer still missing after a restart
    if (goesTo(chat)) {
      // Something went wrong while they were leaving, and they came back: it may have been set back already.
      if (before !== null) return void (later.has(chat) && (await connector.setWakes(chat, connector.quiet)));
      // Written down first: after a stop in between it is still known.
      store.run('update lines set before=? where chat=?', await connector.wakes(chat), chat);
      return void (await connector.setWakes(chat, connector.quiet));
    }
    if (state === 'on') {
      store.run("update lines set state='leaving' where chat=?", chat);
      log('line', `the user left ${chat}`);
    }
    if (store.get(`select id from messages where line=? and state in ${OPEN}`, chat)) return;
    if (before !== null) await connector.setWakes(chat, before);
    const again = () => goesTo(chat) && (store.run('update lines set before=null where chat=?', chat), true); // put through again just now
    if (again()) return;
    try {
      // Also when nothing was said to it: what it finished meanwhile, its parent chat wasn't told.
      if (store.get('select id from messages where line=? and received>=?', chat, since) || (before === 'auto' && (await connector.worked(chat, since)))) await connector.askSummary(chat, `${chat}-${since}`);
    } catch (ex) {
      throw Object.assign(ex, { restored: true });
    }
    if (!again()) await endLine(chat);
  }
  async function endLine(chat) {
    store.run("update lines set state='off', before=null where chat=?", chat);
    const c = await others.get(chat);
    others.delete(chat);
    if (c) await c.stop();
    store.run('delete from kv where k=?', keyOf(chat, 'bb')); // the next time it begins anew, not with what was written since
  }

  let pumping = false;
  let wake = null;
  const sleep = (ms) =>
    new Promise((ok) => {
      const t = after(ms, () => ((wake = null), ok()));
      wake = () => (drop(t), (wake = null), ok());
    });
  const withTime = (p, ms) => {
    let t;
    return Promise.race([p, new Promise((_, no) => (t = setTimeout(() => no(new Error(`no answer from it for ${ms / 1000} s`)), ms)))]).finally(() => clearTimeout(t));
  };
  /** Those that have waited too long, wherever they stand in the line. One in the agent's own waiting line is taken out of it. */
  async function giveBack() {
    for (const m of store.all("select * from messages where state in ('new','sending','queued') and received<=? order by seq", now() - L.reachMs)) {
      const min = Math.round(L.reachMs / 60_000);
      if (m.state === 'queued') {
        let out = null;
        try {
          out = await withTime((await connectorOf(m.line)).withdraw(m.id), L.deliverMs);
        } catch (ex) {
          if (!stopping) log('error', `${m.id}: could not be taken back from the agent's waiting line: ${ex.message}`);
        }
        if (stopping) return;
        if (!['queued', undefined].includes((getMessage(m.id) || {}).state)) continue;
        if (!out) {
          if (out === false) tx(() => setState(m, 'there'));
          continue;
        }
      }
      tx(() =>
        m.state === 'sending'
          ? finish([m.id], { why: `It can't be told whether the agent got this${m.why ? ` (${m.why})` : ''}. Please look before you send it again.`, again: false })
          : finish([m.id], { why: `The agent couldn't be reached for ${min} minutes${m.why ? ` (${m.why})` : ''}. It didn't get this.`, again: true }),
      );
    }
  }
  async function pump() {
    if (wake) wake();
    if (pumping || stopping || !connector) return;
    pumping = true;
    let tries = 0;
    let last = null;
    try {
      while (!stopping) {
        await giveBack();
        if (stopping) return;
        const m = store.get("select * from messages where state in ('new','sending') order by seq limit 1");
        if (!m || stopping) break;
        if (m.id !== last) (last = m.id), (tries = 0);
        const trouble = async (ex) => {
          if (stopping) return;
          const why = String(ex.message || ex).slice(0, 300);
          if (!m.line) health(false, why);
          store.run('update messages set why=? where id=?', why, m.id);
          // Everyone who waits is told, with the reason, once per reason.
          if (m.why !== why) tx(() => store.all("select id, device from messages where state in ('new','sending')").forEach((x) => outbox.push([x.device, { t: 'state', to: x.id, what: 'waiting', why }])));
          await sleep(Math.min(L.retry[Math.min(tries++, L.retry.length - 1)], Math.max(10, m.received + L.reachMs - now())));
        };
        if (m.state === 'sending') {
          // Tried before, and no telling how it ended: only the agent's own record knows.
          let there = null;
          try {
            there = await withTime((await connectorOf(m.line)).find(m.id), L.deliverMs);
          } catch (ex) {
            await trouble(ex);
            continue;
          }
          if (stopping) return;
          if (getMessage(m.id).state !== 'sending') continue;
          if (there === null) await trouble(new Error('it is not certain yet whether the agent got it'));
          else if (there) arrived(m, there);
          else tx(() => setState(m, 'new', { quiet: true }));
          continue;
        }
        const p = prompt(m);
        tx(() => setState(m, 'sending', { tried: now() }));
        try {
          const r = await withTime((await connectorOf(m.line)).deliver(p.message), L.deliverMs);
          if (stopping) return;
          tx(() => {
            p.sent();
            for (const i of p.items) if (store.get('select fate from items where device=? and n=?', i.device, i.n).fate === 'owed') setFate(i, 'told');
            arrived(m, r);
          });
        } catch (ex) {
          if (stopping) return;
          if (ex.sure || ex.permanent) tx(() => getMessage(m.id).state === 'sending' && setState(m, 'new', { quiet: true }));
          if (ex.permanent) {
            if (!m.line) health(false, ex.message);
            tx(() => {
              finish([m.id], { why: ex.message, again: false });
              if (m.line && ex.gone) lostLine(m, ex.message);
            });
          } else await trouble(ex);
        }
      }
    } catch (ex) {
      if (stopping) return;
      log('error', `delivering stopped, again in 5 s: ${ex.stack || ex}`);
      after(5000, pump);
    } finally {
      pumping = false;
    }
    if (stopping) return;
    const next = store.get("select min(received) t from messages where state in ('new','sending','queued')").t;
    if (next && !stopping) after(Math.max(1000, next + L.reachMs - now()), pump);
  }
  function arrived(m, r) {
    health(true);
    tx(() => {
      store.run('update messages set why=null where id=?', m.id);
      // The first piece can be faster than the word that it arrived.
      if (getMessage(m.id).state === 'sending') setState(m, r && r.queued ? 'queued' : 'there', { why: r && r.queued ? r.why || 'The agent is busy.' : null });
    });
    log('agent', `${m.id}: ${r && r.queued ? 'in its waiting line' : 'it has it'} after ${now() - m.received} ms`);
  }

  // ---- from the agent. ids: all messages the text answers; it counts for the newest one of each device.

  const open = (ids) => (ids.length ? store.all(`select * from messages where id in (${mark(ids.length)}) and state in ${OPEN} order by seq`, ...ids) : []);
  const newest = (ids) => [...new Map(open(ids).map((m) => [m.device, m])).values()];
  const goesOn = () => store.getKv('pauseSaid') && store.setKv('pauseSaid', null);
  function finish(ids, { why = null, again = false } = {}) {
    goesOn();
    for (const m of open(ids)) {
      store.run('update messages set state=?, finished=?, why=? where id=?', why ? 'failed' : 'done', now(), why, m.id);
      if (why) put(m.device, 'failed', { to: m.id, call: m.call, why, again });
      else put(m.device, 'done', { to: m.id, call: m.call });
      log(why ? 'error' : 'done', `${m.id}: ${why ? 'failed: ' + why : 'answered'} after ${now() - m.received} ms`);
      settleMessage(m);
      if (why && !online(m.device)) notice('failed', m.id, { kind: 'failed', id: m.id, text: why, said: m.text.slice(0, 200), again, inserts: [], link });
    }
  }
  const keyOf = (line, k) => `agent.${line ? line + '.' : ''}${k}`;
  /** What a connector answers through. line: the chat it stands for, null: the usual one. */
  const agentOf = (line) => ({
    tx,
    get: (k, other) => store.getKv(keyOf(line, k), other),
    set: (k, v) => store.setKv(keyOf(line, k), v),
    /** Ids it still owes an answer, oldest first. */
    open: () => store.all(`select id from messages where line is ? and state in ('sending','queued','there','working','paused') order by seq`, line).map((m) => m.id),
    /** Ids it was given that it hasn't begun, as far as known here. */
    given: () => store.all("select id from messages where line is ? and state in ('queued','there') order by seq", line).map((m) => m.id),
    isOpen: (id) => open([id]).length > 0,
    working: (ids) => tx(() => open(ids).forEach((m) => m.state !== 'working' && setState(m, 'working'))),
    /**
     * It has these, but stopped and goes on by itself: `why` says when. aloud: what spokenPause takes; it is said in a
     * running call, once until the agent has gone on. No answer and no news: with no fate nobody asks whether the user heard it.
     */
    pause: (ids, why, aloud = null) =>
      tx(() => {
        const list = open(ids);
        list.forEach((m) => (m.state !== 'paused' || m.why !== why) && setState(m, 'paused', { why }));
        for (const m of list) store.run('update messages set answer=null where id=?', m.id); // it was only begun: what comes after the pause is read, too
        if (!aloud || store.getKv('pauseSaid')) return;
        const calls = new Map(list.filter((m) => m.call && callState(m.device, m.call) === 'on').map((m) => [m.device, m.call]));
        for (const [device, call] of calls) put(device, 'say', { call, text: spokenPause(aloud) });
        if (calls.size) store.setKv('pauseSaid', true);
      }),
    /**
     * A piece of the answer (see pieces.js). Without ids, or marked as news by the agent: news. text: which of the agent's texts it is from, if it can write
     * several for one message. In a call only the first one is read aloud, so that the user can stay on one point; the rest,
     * and news, the agent is told as not heard with the next message. joined: those of ids for which it can't be told which
     * text is the answer; for them all are read.
     */
    write: (ids, piece, text = '', joined = []) =>
      tx(() => {
        goesOn();
        const grp = crypto.randomUUID();
        const item = { grp, raw: piece.raw, title: piece.title, text: piece.text, fate: 'open', line };
        if (ids.length && !piece.news) {
          for (const m of newest(ids)) {
            if (m.state !== 'working') setState(m, 'working');
            if (piece.t === 'say' && m.answer === null) store.run('update messages set answer=? where id=?', text, m.id);
            if (m.call && piece.t === 'say' && (m.answer ?? text) !== text && !joined.includes(m.id)) unread(m.device, { to: m.id, call: m.call, ...item });
            else put(m.device, piece.t, { to: m.id, call: m.call, ...item });
          }
          return;
        }
        const calls = callsOpen().filter((c) => c.line === line);
        for (const c of calls) piece.t === 'say' ? unread(c.device, { call: c.id, ...item }) : put(c.device, piece.t, { call: c.id, ...item });
        if (!calls.length) log('news', 'no call with this chat is on: it stands in the conversation');
      }),
    /** The answer to these is complete, or (`why`) none will come. */
    finish: (ids, end) => tx(() => finish(ids, end)),
    /** The agent may have lost the instructions: they go along in full with the next message. */
    forgot: () => store.setKv(instructed(line), null),
    trouble: (why) => (line ? log('error', `${line}: ${why}`) : health(false, why)),
    well: () => line || health(true),
    log,
    /** The conversation of a meeting can't be continued. */
    meetingLost: (id, why) => meetings.lost(id, why),
    /** A turn in the conversation of a meeting is over; `why`: with this error. */
    meetingTurn: (id, why) => meetings.turn(id, why),
    meetingForgot: (id) => meetings.forgot(id),
    /** Whether the agent has something of this meeting it isn't through with. */
    meetingWaits: (id) => meetings.waits(id),
  });
  const agent = agentOf(null);

  /** What is no longer needed goes: items and texts after 14 days (files: server.js). */
  function tidy() {
    const old = now() - L.keepMs;
    store.tx(() => {
      store.run('delete from items where at<?', old);
      store.run('delete from pages where at<?', old);
      store.run(`delete from messages where received<? and state not in ${OPEN}`, old);
      store.run("delete from notices where at<? and state!='open'", old);
      meetings.tidy(old);
      store.run('delete from frames where at<?', now() - 2 * L.keepMs);
      store.run("delete from calls where at<? and state='ended'", now() - 2 * L.keepMs);
    });
  }

  return {
    frame, since, states, connection, arrived: firstTime, tidy, agent,
    accepts: () => ['files', 'report', ...(commands.onData ? ['data'] : []), ...(meetings.offered() ? ['meeting'] : [])],
    wire: (s, o) => ((send = s), (online = o)),
    async start(c) {
      connector = c;
      // Whether one is still in the agent's waiting line, only `find` knows now.
      store.run("update messages set state='sending' where state='queued'");
      tidy();
      const every = setInterval(tidy, 3600_000);
      every.unref();
      timers.add(every);
      // Nobody is connected yet: calls that were on get their time to come back.
      for (const d of store.all("select distinct device from calls where state!='ended'")) if (!online(d.device)) connection(d.device, false);
      await c.start(agent);
      tx(() => store.all("select distinct m.* from messages m join items i on i.msg=m.id where m.state in ('done','failed') and i.fate='open'").forEach((m) => settleMessage(m)));
      runNotices();
      pump();
      if (c.line) {
        const t = setInterval(tend, L.lineMs);
        t.unref();
        timers.add(t);
      }
      meetings.start();
    },
    async stop() {
      stopping = true;
      for (const t of timers) clearTimeout(t), clearInterval(t);
      if (wake) wake();
      await meetings.stop();
      if (tending) await tending;
      for (const c of others.values()) await (await c).stop();
      if (connector) await connector.stop();
      for (let i = 0; i < 40 && (running || pumping); i++) await new Promise((r) => setTimeout(r, 50));
    },
  };
}
