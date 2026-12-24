// What becomes of each message: kept, handed to the agent once, answered piece by piece, and passed on if the user didn't
// hear it. Knows neither sockets (server.js) nor what the agent is (connectors/).
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { compose } from './instructions.js';
import { restAfter } from './pieces.js';
import { createMeetings } from './meetings.js';

export const LIMITS = {
  reachMs: 10 * 60_000, // not at the agent by then: given back as failed
  goneMs: 3 * 60_000, // in a call without a connection: what the user doesn't hear is passed on
  takeMs: 3_000, // so long the user has to take an answer to a dictation in the app before it counts as not heard
  keepMs: 14 * 24 * 3600_000,
  deliverMs: 60_000,
  retry: [1000, 2000, 5000, 10_000],
  noticeRetry: [2000, 10_000, 30_000, 60_000, 5 * 60_000, 10 * 60_000],
  noticeMs: 24 * 3600_000,
  noticeRunMs: 30_000,
  pageMs: 400, // a meeting's page: so long nothing more is written to it before it is read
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
 * instructions: () => parts. commands: {notHeard, onReport, onData}, shell commands. filesDir: where uploads are.
 * meetings: own | usual | off (meetings.js).
 * send(device, frame) puts a frame on that device's connection, if there is one; online(device) says whether there is.
 */
export function createCore({ store, instructions, commands = {}, link = null, filesDir = '', meetingsDir = '', meetings: way = 'off', limits = {}, log = () => {} }) {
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
  function put(device, t, { to = null, call = null, grp = null, raw = null, title = null, fate = null, ...rest }) {
    store.run('update devices set n=n+1 where id=?', device);
    const { n } = store.get('select n from devices where id=?', device);
    const at = now();
    const frame = { n, t, ...(t === 'page' ? {} : { to }), ...(t === 'say' ? { call } : {}), ...(t === 'insert' ? { title } : {}), ...rest, at };
    store.run('insert into items (device,n,t,msg,call,frame,raw,title,grp,fate,at) values (?,?,?,?,?,?,?,?,?,?,?)', device, n, t, t === 'page' ? rest.meeting : to, call, JSON.stringify(frame), raw, title, grp, fate, at);
    outbox.push([device, frame]);
  }
  const since = (device, n) => store.all('select frame from items where device=? and n>? order by n', device, n).map((r) => JSON.parse(r.frame));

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
    log('app', `device ${device} is here for the first time${there ? '' : '; no notHeard command is set that would say so'}`);
  }
  const callsOpen = () => store.all("select c.device, c.id, c.state from calls c join devices d on d.id=c.device where c.state!='ended' and d.revoked is null");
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
        log('call', `${c.id}: no connection for ${Math.round(L.goneMs / 1000)} s, unheard answers are passed on`);
        settleCall(device, c.id);
      }
    })));
  }

  // ---- what the user heard

  // fate of an item with text: open (may still be played), heard, owed (the agent has to be told), told, passed (to notHeard).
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
  /** Unheard items in the order the user would have heard them, one entry per answer: {ids, heard, rest}. */
  function unheard(items) {
    const groups = new Map();
    for (const i of items) {
      const k = i.msg || 'news-' + i.grp;
      if (!groups.has(k)) groups.set(k, { key: k, items: [], heard: '', rest: '', inserts: [] });
      const g = groups.get(k);
      g.items.push(i);
      const { text } = JSON.parse(i.frame);
      if (i.t === 'insert') g.inserts.push({ title: i.title, text });
      else {
        const rest = restAfter(text, i.upto);
        if (i.upto && rest !== text) g.heard = i.upto.trim();
        g.rest += rest === text ? i.raw : rest + (/\s+$/.exec(i.raw) || [''])[0];
      }
    }
    for (const g of groups.values()) g.rest = g.rest.trim();
    return [...groups.values()];
  }

  // ---- what the user didn't hear, and what else goes to a command of the owner

  function notice(kind, id, body) {
    const command = { answer: 'notHeard', news: 'notHeard', failed: 'notHeard', device: 'notHeard', report: 'onReport', data: 'onData' }[kind];
    if (!commands[command]) return false;
    store.run("insert into notices (id,kind,body,at,next,state) values (?,?,?,?,?,'open')", id, kind, JSON.stringify(body), now(), now());
    queueMicrotask(runNotices);
    return true;
  }
  /** Passes on what is left of these items. Without a command for it the agent is told with the next message. */
  function pass(items) {
    for (const g of unheard(items)) {
      const kind = g.key.startsWith('news-') ? 'news' : 'answer';
      const there = (g.rest || g.inserts.length) && notice(kind, g.key, { kind, id: g.key, text: g.rest, inserts: g.inserts, link });
      const fate = there ? 'passed' : 'owed';
      for (const i of g.items) setFate(i, !g.rest && !g.inserts.length ? 'heard' : fate);
      log('unheard', `${g.key}: ${there ? 'passed on' : commands.notHeard ? 'nothing left' : 'no notHeard command is set, the agent is told with the next message'}`);
    }
  }
  const settleCall = (device, call) => {
    const items = store.all(`select i.* from items i left join messages m on m.id=i.msg where i.device=? and i.call=? and i.fate in ('open','owed') and (m.id is null or m.state not in ${OPEN}) order by i.n`, device, call);
    pass(items);
  };
  /** A finished message: what the user can't hear any more is passed on. */
  function settleMessage(m, waited = false) {
    if (m.call && callState(m.device, m.call) === 'on') return;
    const items = store.all("select * from items where msg=? and fate='open' order by n", m.id);
    if (!items.length) return;
    // With the app open the user may take it there.
    if (!waited && online(m.device)) return void after(L.takeMs, () => tx(() => settleMessage(m, true)));
    pass(items);
  }

  let running = false;
  const retries = new Map();
  /** One after the other, so notifications come in their order. One that fails is tried again, visibly, for a day. */
  async function runNotices() {
    if (running || stopping) return;
    running = true;
    try {
      for (;;) {
        const x = store.get("select * from notices where state='open' and next<=? order by seq limit 1", now());
        if (!x || stopping) break;
        const command = commands[{ report: 'onReport', data: 'onData' }[x.kind] || 'notHeard'];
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
      store.run("insert into messages (id,device,call,source,text,at,received,parts,files,state) values (?,?,?,?,?,?,?,?,?,'new')",
        f.id, device, call, source, text, Number.isSafeInteger(f.at) ? f.at : null, now(), JSON.stringify(parts), JSON.stringify(files));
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
    const ins = instructions();
    const was = store.getKv('instructed');
    const full = connector.forgets || !was || was.hash !== ins.hash || was.count >= L.repeatEvery;
    const items = store.all("select * from items where device=? and fate='owed' order by n", m.device);
    const files = JSON.parse(m.files).map((x) => ({ ...x, path: path.join(filesDir, x.file) }));
    const message = { id: m.id, device: m.device, source: m.source, call: m.call, text: m.text, at: m.at, parts: JSON.parse(m.parts), files };
    message.prompt = compose(ins, message, { unheard: unheard(items).filter((g) => g.rest), full });
    return { message, items, sent: () => store.setKv('instructed', { hash: ins.hash, count: full ? 1 : was.count + 1 }) };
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
          out = await withTime(connector.withdraw(m.id), L.deliverMs);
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
          health(false, why);
          store.run('update messages set why=? where id=?', why, m.id);
          // Everyone who waits is told, with the reason, once per reason.
          if (m.why !== why) tx(() => store.all("select id, device from messages where state in ('new','sending')").forEach((x) => outbox.push([x.device, { t: 'state', to: x.id, what: 'waiting', why }])));
          await sleep(Math.min(L.retry[Math.min(tries++, L.retry.length - 1)], Math.max(10, m.received + L.reachMs - now())));
        };
        if (m.state === 'sending') {
          // Tried before, and no telling how it ended: only the agent's own record knows.
          let there = null;
          try {
            there = await withTime(connector.find(m.id), L.deliverMs);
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
          const r = await withTime(connector.deliver(p.message), L.deliverMs);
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
            health(false, ex.message);
            tx(() => finish([m.id], { why: ex.message, again: false }));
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
  const agent = {
    tx,
    get: (k, other) => store.getKv('agent.' + k, other),
    set: (k, v) => store.setKv('agent.' + k, v),
    /** Ids it still owes an answer, oldest first. */
    open: () => store.all(`select id from messages where state in ('sending','queued','there','working','paused') order by seq`).map((m) => m.id),
    /** Ids it was given that it hasn't begun, as far as known here. */
    given: () => store.all("select id from messages where state in ('queued','there') order by seq").map((m) => m.id),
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
        if (!aloud || store.getKv('pauseSaid')) return;
        const calls = new Map(list.filter((m) => m.call && callState(m.device, m.call) === 'on').map((m) => [m.device, m.call]));
        for (const [device, call] of calls) put(device, 'say', { call, text: spokenPause(aloud) });
        if (calls.size) store.setKv('pauseSaid', true);
      }),
    /** A piece of the answer (see pieces.js). Without ids: news. */
    write: (ids, piece) =>
      tx(() => {
        goesOn();
        const grp = crypto.randomUUID();
        const item = { grp, raw: piece.raw, title: piece.title, text: piece.text, fate: 'open' };
        if (ids.length) {
          for (const m of newest(ids)) {
            if (m.state !== 'working') setState(m, 'working');
            put(m.device, piece.t, { to: m.id, call: m.call, ...item });
          }
          return;
        }
        const calls = callsOpen();
        for (const c of calls) put(c.device, piece.t, { call: c.id, ...item });
        // Gone from its call for long: passed on now, and there for the user when the user is back in it.
        if (calls.length && !calls.some((c) => c.state === 'on')) pass(store.all('select * from items where grp=? limit 1', grp));
        if (calls.length) return;
        const there = notice('news', 'news-' + grp, { kind: 'news', id: 'news-' + grp, text: piece.t === 'say' ? piece.text : '', inserts: piece.t === 'insert' ? [{ title: piece.title, text: piece.text }] : [], link });
        log(there ? 'news' : 'error', there ? `news-${grp}: passed on` : 'news from the agent while no call was on, and no notHeard command is set: it reached nobody');
      }),
    /** The answer to these is complete, or (`why`) none will come. */
    finish: (ids, end) => tx(() => finish(ids, end)),
    /** The agent may have lost the instructions: they go along in full with the next message. */
    forgot: () => store.setKv('instructed', null),
    trouble: (why) => health(false, why),
    well: () => health(true),
    log,
    /** The conversation of a meeting can't be continued. */
    meetingLost: (id, why) => meetings.lost(id, why),
    /** A turn in the conversation of a meeting is over; `why`: with this error. */
    meetingTurn: (id, why) => meetings.turn(id, why),
    meetingForgot: (id) => meetings.forgot(id),
    /** Whether the agent has something of this meeting it isn't through with. */
    meetingWaits: (id) => meetings.waits(id),
  };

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
      meetings.start();
    },
    async stop() {
      stopping = true;
      for (const t of timers) clearTimeout(t), clearInterval(t);
      if (wake) wake();
      await meetings.stop();
      if (connector) await connector.stop();
      for (let i = 0; i < 40 && (running || pumping); i++) await new Promise((r) => setTimeout(r, 50));
    },
  };
}
