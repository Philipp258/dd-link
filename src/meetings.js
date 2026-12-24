// Whole meetings: what was said goes to the agent part by part, and the page it keeps of the meeting goes to the app
// whenever it changed. Apart from the messages (core.js): a meeting never holds up something the user said, or the other way.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fill } from './instructions.js';

const PAGE = 'meeting.html';
const LINK = 'open.txt';
const MAX_PAGE = 2 * 1024 * 1024;
const SCHEMA = `
create table if not exists meetings (id text primary key, device integer not null, title text not null, user text, state text not null, at integer not null,
  conv text, told text, count integer not null default 0, page text, link text, trouble text, stopped text);
create table if not exists meeting_parts (seq integer primary key autoincrement, id text not null, meeting text not null, kind text not null, part integer,
  text text not null, now integer not null, received integer not null, state text not null, batch text, tried integer, why text);
create index if not exists meeting_parts_state on meeting_parts (state);
`;
// A part is: new, sending (no telling yet whether it arrived), there (the agent has it), done (it worked through it),
// stopped (the app was told so; done once the agent goes on), failed (it never got there).
// meetings.stopped: the agent stopped with an error, and nothing has shown yet that it goes on.

const isId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(s);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const line = (s) => String(s).replace(/[\[\]\s]+/g, ' ').trim();

/** "Meeting, Wed 16 Dec, 14:05", for one that came without a title. */
export function meetingTitle(at) {
  const d = new Date(at);
  const two = (n) => String(n).padStart(2, '0');
  return `Meeting, ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${d.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/**
 * way: () => 'own' (each meeting a conversation of its own) | 'usual' | 'off'. put(device, t, fields): an item in its mailbox.
 * connector: () => the agent's side, with `meeting: {deliver, find}` if it can do this (connectors/README.md).
 */
export function createMeetings({ store, tx, put, instructions, connector, way, dir, send, open = null, limits: L, log }) {
  store.exec(SCHEMA);
  if (!store.all('pragma table_info(meetings)').some((c) => c.name === 'stopped')) store.exec('alter table meetings add column stopped text');
  const now = () => Date.now();
  let started = false;
  let stopping = false;
  const folder = (id) => path.join(dir, id);
  const get = (id) => store.get('select * from meetings where id=?', id);
  const offered = () => way() !== 'off' && Boolean(instructions().meeting);

  // ---- from the app (inside core's tx). Returns why it is refused, or null.

  function handle(device, f) {
    if (!offered()) return 'meetings are not wanted here';
    if (!isId(f.meeting)) return 'meeting is missing or not 8 to 64 of A-Za-z0-9_-';
    const m = get(f.meeting);
    if (m && m.device !== device) return 'this meeting is taken';
    const at = Number.isSafeInteger(f.at) ? f.at : now();
    const begin = () => {
      const title = typeof f.title === 'string' && line(f.title) ? line(f.title).slice(0, 200) : meetingTitle(at);
      const user = typeof f.user === 'string' && line(f.user) ? line(f.user).slice(0, 100) : null;
      store.run("insert into meetings (id,device,title,user,state,at) values (?,?,?,?,'on',?)", f.meeting, device, title, user, at);
      log('meeting', `${f.meeting} began (device ${device})`);
    };
    const queue = (kind, text = '') =>
      store.run("insert into meeting_parts (id,meeting,kind,part,text,now,received,state) values (?,?,?,?,?,?,?,'new')", f.id, f.meeting, kind, Number.isSafeInteger(f.part) ? f.part : null, text, f.now === true ? 1 : 0, now());
    if (f.t === 'transcript') {
      if (typeof f.text !== 'string') return 'text is missing';
      if (f.text.length > 1_000_000) return 'text is too long';
      if (!m) begin();
      if (f.text.trim() || f.now === true) queue('part', f.text.trim());
    } else if (f.state === 'started') {
      if (!m) begin();
      else store.run("update meetings set state='on' where id=?", f.meeting);
      queue(m ? 'again' : 'start');
    } else if (f.state === 'ended') {
      if (!m) return 'there is no such meeting here';
      store.run("update meetings set state='ended' where id=?", f.meeting);
      queue('end');
      log('meeting', `${f.meeting} is over`);
    } else return 'state is neither started nor ended';
    queueMicrotask(() => run(f.meeting));
    return null;
  }

  // ---- to the agent: per meeting one after the other, what is waiting goes together

  function compose(m, rows, batch) {
    const text = instructions().meeting || '';
    const full = m.told !== sha(text) || m.count % 20 === 0; // again now and then: a long conversation gets summarised
    const has = (k) => rows.some((r) => r.kind === k);
    const page = path.join(folder(m.id), PAGE);
    const parts = rows.filter((r) => r.kind === 'part');
    const numbers = parts.map((r) => r.part).filter((n) => n !== null);
    const tags = [
      `[meeting: ${m.title}]`,
      has('start') && '[meeting started]',
      has('again') && '[meeting goes on]',
      numbers.length && `[transcript, part ${numbers.join(' and ')}]`,
      rows.some((r) => r.now) && '[sent now]',
      has('end') && '[meeting ended]',
    ].filter(Boolean).join(' ');
    const said = parts.map((r) => r.text).filter(Boolean).join('\n\n');
    return {
      told: sha(text),
      prompt: [
        full && fill(text, { page, link: path.join(folder(m.id), LINK), user: m.user || 'the user', title: m.title }),
        tags,
        said || (parts.length || has('end') ? 'Nothing new was said since the last message.' : ''),
        m.trouble && `[${m.trouble}]`,
        `[page: ${page}] [message: ${batch}]`,
      ].filter(Boolean).join('\n\n'),
    };
  }

  const running = new Map(); // meeting -> promise
  const wakes = new Map(); // meeting -> cuts its waiting short
  function run(id) {
    if (!started || stopping) return;
    if (running.has(id)) return void wakes.get(id)?.();
    const p = go(id)
      .catch((ex) => stopping || (log('error', `meeting ${id}: ${ex.stack || ex}`), later(id, 5000)))
      .finally(() => {
        running.delete(id);
        // One that came while the last look was just over.
        if (!stopping && store.get("select seq from meeting_parts where meeting=? and state='new' limit 1", id) && !timers.has(id)) run(id);
      });
    running.set(id, p);
  }
  const timers = new Map();
  const later = (id, ms) => timers.set(id, setTimeout(() => (timers.delete(id), run(id)), ms));
  const pause = (id, ms) =>
    new Promise((ok) => {
      const end = () => (clearTimeout(t), wakes.delete(id), ok());
      const t = setTimeout(end, ms);
      wakes.set(id, end);
    });
  const withTime = (p, ms) => {
    let t;
    return Promise.race([p, new Promise((_, no) => (t = setTimeout(() => no(new Error(`no answer from it for ${ms / 1000} s`)), ms)))]).finally(() => clearTimeout(t));
  };
  const setBatch = (batch, state, why = null) => store.run('update meeting_parts set state=?, why=? where batch=?', state, why, batch);
  /** That it began or is over is said as long as it takes, for a day; a part goes back to the app, which sends it again. */
  function giveUp(m, rows, why, again) {
    if (!rows.length) return;
    tx(() => {
      for (const r of rows) {
        if (again && r.kind !== 'part' && now() - r.received < L.noticeMs) {
          store.run("update meeting_parts set state='new', batch=null where seq=?", r.seq);
          continue;
        }
        store.run("update meeting_parts set state='failed', why=? where seq=?", why, r.seq);
        put(m.device, 'failed', { to: r.id, why, again });
      }
    });
    log('error', `meeting ${m.id}: ${rows.length} of its messages didn't reach the agent: ${why}`);
  }
  async function go(id) {
    let tries = 0;
    while (!stopping) {
      const m = get(id);
      if (!m) return;
      let rows = store.all("select * from meeting_parts where meeting=? and state='sending' order by seq", id);
      const sure = !rows.length;
      if (sure) rows = store.all("select * from meeting_parts where meeting=? and state='new' order by seq", id);
      if (!rows.length) return;
      const old = rows.filter((r) => now() - r.received >= (r.kind === 'part' ? L.reachMs : L.noticeMs));
      if (old.length) {
        const why = old[0].why ? ` (${old[0].why})` : '';
        giveUp(m, sure ? old : rows, sure ? `The agent couldn't be reached for ${Math.round(L.reachMs / 60_000)} minutes${why}.` : `It can't be told whether the agent got this${why}.`, true);
        continue;
      }
      const c = connector().meeting;
      const batch = sure ? rows[0].id : rows[0].batch;
      const conv = m.conv ? JSON.parse(m.conv) : null;
      const about = { id: batch, meeting: id, title: m.title, conv, usual: way() === 'usual', dir: folder(id) };
      const there = (r, told) => {
        tx(() => {
          setBatch(batch, 'there');
          store.run('update meetings set conv=?, told=coalesce(?,told), count=count+1, trouble=null where id=?', JSON.stringify(r?.conv ?? conv), told, id);
        });
        follow(id);
        log('meeting', `${id}: the agent has ${rows.length === 1 ? 'a message' : rows.length + ' messages'} after ${now() - rows[0].received} ms`);
        tries = 0;
      };
      try {
        if (!sure) {
          const r = await withTime(c.find({ ...about, tried: rows[0].tried }), L.deliverMs);
          if (stopping) return;
          if (r) there(r, null);
          else tx(() => setBatch(batch, 'new'));
          continue;
        }
        fs.mkdirSync(folder(id), { recursive: true, mode: 0o700 });
        watch(id);
        const { prompt, told } = compose(m, rows, batch);
        tx(() => rows.forEach((r) => store.run("update meeting_parts set state='sending', batch=?, tried=? where seq=?", batch, now(), r.seq)));
        const r = await withTime(c.deliver({ ...about, prompt }), L.deliverMs);
        if (stopping) return;
        there(r, told);
      } catch (ex) {
        if (stopping) return;
        const why = String(ex.message || ex).slice(0, 300);
        if (ex.permanent) {
          giveUp(m, rows, why, false);
          continue;
        }
        if (rows[0].why !== why) log('error', `meeting ${id}: the agent can't be reached: ${why}`);
        tx(() => setBatch(batch, ex.sure && sure ? 'new' : 'sending', why));
        await pause(id, L.retry[Math.min(tries++, L.retry.length - 1)]);
      }
    }
  }

  // ---- what became of it at the agent

  const following = new Set();
  function follow(id) {
    const m = get(id);
    if (following.has(id) || !m.conv || !connector().meeting.follow) return;
    following.add(id);
    connector().meeting.follow(id, JSON.parse(m.conv));
  }
  const newest = (id) => store.get('select * from meeting_parts where meeting=? order by seq desc limit 1', id);
  /** The agent ended a turn in this meeting's conversation: worked through what it had, or (`why`) stopped with an error. */
  function turn(id, why = null) {
    const m = get(id);
    if (!m) return;
    tx(() => {
      if (!why) {
        store.run("update meeting_parts set state='done' where meeting=? and state in ('there','stopped')", id);
        if (!m.stopped) return;
        store.run('update meetings set stopped=null where id=?', id);
        log('meeting', `${id}: the agent goes on`);
        goesOn(m, newest(id));
        return;
      }
      let had = store.all("select * from meeting_parts where meeting=? and state='there' order by seq", id);
      // It stopped at something else, or again: with the meeting on the user still has to know.
      if (!had.length && (m.state === 'on' || m.stopped)) had = [newest(id)].filter((r) => r && r.state === 'done');
      store.run('update meetings set stopped=? where id=?', why, id);
      log('error', `meeting ${id}: the agent stopped: ${why}`);
      for (const r of had) {
        store.run("update meeting_parts set state='stopped', why=? where seq=?", why, r.seq);
        put(m.device, 'failed', { to: r.id, why, again: true });
      }
    });
  }
  const goesOn = (m, r) => r && send(m.device, { t: 'state', to: r.id, what: 'delivered', why: null });

  // ---- the page

  const watching = new Map(); // meeting -> fs.FSWatcher
  const soon = new Map();
  function watch(id) {
    if (watching.has(id) || stopping) return;
    try {
      const w = fs.watch(folder(id), () => {
        // Not in the middle of its being written.
        clearTimeout(soon.get(id));
        soon.set(id, setTimeout(() => (soon.delete(id), look(id)), L.pageMs));
      });
      w.on('error', () => (w.close(), watching.delete(id))); // the look once a minute goes on
      watching.set(id, w);
    } catch (ex) {
      if (ex.code !== 'ENOENT') log('error', `meeting ${id}: its folder can't be watched, looking once a minute instead: ${ex.message}`);
    }
  }
  const read = (file) => {
    try {
      return fs.readFileSync(file);
    } catch (ex) {
      if (ex.code === 'ENOENT') return null;
      throw ex;
    }
  };
  function look(id) {
    if (stopping) return;
    try {
      const m = get(id);
      if (!m) return;
      const file = path.join(folder(id), PAGE);
      const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
      if (!size) return;
      if (size > MAX_PAGE) {
        const trouble = `The page is ${(size / 1024 / 1024).toFixed(1)} MB. Over 2 MB it isn't shown: make it smaller`;
        if (m.trouble !== trouble) store.run('update meetings set trouble=? where id=?', trouble, id), log('error', `meeting ${id}: ${trouble}. The agent is told with the next part.`);
        return;
      }
      const html = read(file).toString('utf8');
      const own = (read(path.join(folder(id), LINK)) || '').toString().trim();
      const conv = m.conv ? JSON.parse(m.conv) : null;
      const link = /^https:\/\/[^\s"<>]+$/.test(own) ? own : connector().meeting.link?.(conv, open) ?? open;
      if (sha(html) === m.page && link === m.link) return;
      tx(() => {
        store.run("delete from items where t='page' and msg=?", id);
        store.run('delete from pages where meeting=?', id);
        const page = crypto.randomBytes(12).toString('base64url');
        store.run('insert into pages (file,meeting,device,html,at) values (?,?,?,?,?)', page, id, m.device, html, now());
        put(m.device, 'page', { meeting: id, file: page, size: Buffer.byteLength(html), open: link });
        store.run('update meetings set page=?, link=?, trouble=null where id=?', sha(html), link, id);
      });
      log('meeting', `${id}: its page changed (${size} bytes)`);
    } catch (ex) {
      log('error', `meeting ${id}: its page can't be read: ${ex.message}`);
    }
  }
  /** All that may still change: a page can be finished, or corrected, long after the end. */
  function lookAll() {
    for (const { id } of store.all('select id from meetings where at>?', now() - L.keepMs)) watch(id), look(id);
  }
  let every = null;

  return {
    offered, handle,
    /** The conversation of this meeting broke down: the next part begins a new one, which finds the page as it is. */
    lost(id, why) {
      // What it got last is gone with it: the app sends that again.
      tx(() => (turn(id, why), store.run('update meetings set conv=null, told=null where id=?', id)));
      following.delete(id);
    },
    turn,
    /** Its context was summarised: it gets the whole instructions again. */
    forgot: (id) => store.run('update meetings set told=null where id=?', id),
    waits: (id) => Boolean(store.get("select seq from meeting_parts where meeting=? and state='there' limit 1", id)),
    /** For an app that connects: a meeting that had stopped, over or not, may go on by now. As long back as items are kept. */
    states: (device) =>
      store.all("select id from meetings where device=? and (state='on' or at>?) and stopped is null", device, now() - L.keepMs).map((m) => newest(m.id)).filter((r) => r && ['there', 'done'].includes(r.state)).map((r) => ({ t: 'state', to: r.id, what: 'delivered', why: null })),
    start() {
      started = true;
      if (!connector().meeting) return;
      lookAll();
      every = setInterval(lookAll, 60_000);
      for (const { id } of store.all("select id from meetings where at>? and (state='on' or stopped is not null or id in (select meeting from meeting_parts where state='there'))", now() - L.keepMs)) follow(id);
      for (const { meeting } of store.all("select distinct meeting from meeting_parts where state in ('new','sending')")) run(meeting);
    },
    tidy(old) {
      store.run("delete from meeting_parts where received<? and state in ('there','done','stopped','failed')", old);
    },
    async stop() {
      stopping = true;
      clearInterval(every);
      for (const t of [...timers.values(), ...soon.values()]) clearTimeout(t);
      for (const w of watching.values()) w.close();
      for (const w of [...wakes.values()]) w();
      await Promise.race([Promise.allSettled(running.values()), new Promise((ok) => setTimeout(ok, 3000).unref())]);
    },
  };
}
