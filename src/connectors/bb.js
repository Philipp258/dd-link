// A chat in bb (https://getbb.app). What the chat writes comes over bb's own realtime connection, the one its web app
// uses: it says at once that there is something new, and only then it is read. So the agent needs no skill and no
// command to answer.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import WebSocket from 'ws';
import { pieces } from '../pieces.js';

const TYPES = ['client/turn/requested', 'client/turn/rejected', 'turn/started', 'turn/input/accepted', 'turn/completed', 'item/agentMessage/delta', 'item/completed', 'thread/compacted', 'thread/context/cleared', 'provider/error'];
const PAGE = 100;

/** Where bb runs on this machine and how to get in, from what it tells its own chats or its default folder. */
export function findBb(env = process.env) {
  const dir = env.BB_DATA_DIR || [path.join(os.homedir(), '.bb')].find((d) => fs.existsSync(d)) || null;
  return { server: env.BB_SERVER_URL || 'http://127.0.0.1:38886', tokenFile: dir ? path.join(dir, 'local-access-token') : null };
}

/**
 * meetingChat: what a meeting's own chat has otherwise than the chat behind the address, e.g. {"serviceTier": "default"}
 * (model, reasoningLevel, serviceTier, permissionMode).
 */
export default function bb(options) {
  const { chat, server, tokenFile = null, meetingChat = {}, timeoutMs = 20_000, lookMs = 60_000, stopMs = 3000, pingMs = 20_000 } = options;
  let agent;
  let ws = null;
  let stopped = false;
  let again = null; // timer of the next try to connect
  let look = null;
  let tries = 0;
  // Kept across restarts: how far the chat's record is read, and what belongs to turns still running.
  // {seq, asked: {bb's request: id}, turns: {turn: {ids, wrote, error}}, items: {item: {turn, ids, text, out}},
  //  held: a text that may only be bb's word about a limit, paused: {ids, wrote, why, at, stop, booked}}
  let s = null;
  const token = () => {
    try {
      const t = fs.readFileSync(tokenFile, 'utf8').trim();
      return { Authorization: 'Bearer ' + (t.startsWith('bbl_') ? t : 'bbl_' + t) };
    } catch {
      return {}; // a bb that wants none
    }
  };
  const thread = `/api/v1/threads/${encodeURIComponent(chat)}`;
  async function api(method, p, body, headers = {}) {
    let r;
    let text;
    try {
      r = await fetch(server + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...token(), ...headers }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      text = await r.text();
    } catch (ex) {
      const code = ex.cause?.code || '';
      throw Object.assign(new Error(ex.name === 'TimeoutError' ? `bb didn't answer for ${timeoutMs / 1000} s` : `bb can't be reached (${code || ex.message})`), { sure: ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH'].includes(code) });
    }
    if (r.ok) return text ? JSON.parse(text) : null;
    let why = text.slice(0, 200);
    let gone = r.status === 404 && p.startsWith('/api/v1/threads/');
    try {
      const j = JSON.parse(text);
      if (j.code === 'thread_not_writable' && ['archived', 'deleted'].includes(j.details?.reason)) gone = true;
      if (j.code === 'thread_environment_unavailable' && j.details?.reason === 'destroyed') gone = true; // its folder was deleted
      why = j.message || j.error?.message || (typeof j.error === 'string' ? j.error : null) || why;
    } catch {}
    if (r.status === 404 && p.startsWith('/api/v1/threads/')) why = p.startsWith(thread) ? (options.other ? 'that chat does not exist any more' : 'the chat behind this address does not exist any more') : 'its chat does not exist any more';
    throw Object.assign(new Error(`bb: ${why || 'HTTP ' + r.status}`), {
      status: r.status,
      gone, // the chat was deleted or archived: trying again doesn't help
      sure: r.status < 500,
      permanent: gone || r.status >= 400 && r.status < 500 && ![401, 403, 408, 409, 423, 425, 429].includes(r.status),
    });
  }
  const events = (q) => api('GET', `${thread}/events?${new URLSearchParams(q)}`);
  const textOf = (input) => (input || []).map((i) => i.text || '').join('\n');
  // The first one: ours stands before the user's text, which may hold another.
  const idIn = (text) => /\[request: ([A-Za-z0-9_-]{8,64})\]/.exec(text)?.[1] || null;

  // ---- reading

  let reading = null;
  let more = false;
  /** Reads what is new. Called while it already reads, it reads once more after that. */
  function read() {
    if (stopped) return Promise.resolve();
    more = true;
    return (reading ||= (async () => {
      try {
        while (more && !stopped) {
          more = false;
          for (;;) {
            const rows = await events({ afterSeq: s.seq, limit: PAGE, types: TYPES.join(',') });
            if (stopped) return;
            if (rows.length)
              agent.tx(() => {
                const before = structuredClone(s);
                try {
                  for (const e of rows) take(e), (s.seq = Math.max(s.seq, e.seq));
                  save();
                } catch (ex) {
                  s = before;
                  throw ex;
                }
              });
            if (rows.length < PAGE) break;
          }
        }
        agent.well();
      } catch (ex) {
        if (stopped) return;
        agent.trouble(ex.message);
        setTimeout(() => read(), 2000).unref();
      } finally {
        reading = null;
      }
    })());
  }
  const save = () => agent.set('bb', { chat, ...s });
  const turnOf = (id) => (s.turns[id] ||= { ids: [], wrote: false, error: null });

  function take(e) {
    const d = e.data || {};
    const turn = e.scope?.turnId;
    if (s.held) {
      // A limit comes as if the agent had written it, and right after it as an error with the same words.
      if (e.type === 'provider/error' && (d.detail || d.message) === s.items[s.held]?.text) delete s.items[s.held], (s.held = null);
      else release();
    }
    if (d.parentToolCallId || d.item?.parentToolCallId) return; // its helpers talk to it, not to the user
    if (e.type === 'client/turn/requested') {
      const id = idIn(textOf(d.input)) || s.asked[d.retryOfRequestId];
      if (id && agent.isOpen(id)) s.asked[d.requestId] = id;
    } else if (e.type === 'client/turn/rejected') {
      const id = s.asked[d.requestId];
      if (id) delete s.asked[d.requestId], agent.finish([id], { why: `bb didn't pass it on${d.message || d.reason ? `: ${d.message || d.reason}` : ''}.`, again: true });
    } else if (e.type === 'turn/started') {
      const t = turnOf(turn);
      t.fresh = true;
      if (!s.paused) return;
      // Whatever began it (bb's own "Please continue.", or another message that came first): the agent goes on with
      // everything it had, and bb goes on no second time.
      (t.ids = [...s.paused.ids]), (t.wrote = s.paused.wrote), (s.paused = null);
      agent.working(t.ids);
    }
    else if (e.type === 'turn/input/accepted') {
      const id = s.asked[d.clientRequestId];
      const { fresh } = turnOf(turn);
      turnOf(turn).fresh = false;
      if (!id) return;
      for (const k of Object.keys(s.asked)) if (s.asked[k] === id) delete s.asked[k];
      const { ids } = turnOf(turn);
      if (!ids.includes(id)) ids.push(id);
      // It came into a turn that runs already. What the agent writes next may still be about something else, and
      // nothing tells which of its texts is the answer: they all count.
      if (!fresh) (turnOf(turn).joined ||= []).push(id);
      agent.working([id]);
    } else if (e.type === 'item/agentMessage/delta') {
      const i = itemOf(d.itemId, turn);
      i.text += d.delta;
      write(i, false);
    } else if (e.type === 'item/completed') {
      if (d.item?.type !== 'agentMessage') return;
      const whole = !s.items[d.item.id]; // nothing of it came while it was being written
      const i = itemOf(d.item.id, turn);
      i.text = d.item.text || i.text;
      if (whole) return void ((s.held = d.item.id), setTimeout(letGo, 1000).unref());
      write(i, true);
      delete s.items[d.item.id];
    } else if (e.type === 'provider/error') {
      if (turn) turnOf(turn).error = d.detail || d.message || null;
    } else if (e.type === 'turn/completed') {
      const t = turnOf(turn);
      for (const [k, i] of Object.entries(s.items)) if (i.turn === turn) write(i, true), delete s.items[k]; // cut off in mid-sentence
      delete s.turns[turn];
      if (!t.ids.length) return;
      if (d.status !== 'completed') suspend(t.ids, failure(d, t.error), { wrote: t.wrote, stop: d.status === 'interrupted', at: e.createdAt });
      else if (!t.wrote) agent.finish(t.ids, { why: t.news ? 'The agent wrote only news, no answer to this. The news stands in the conversation.' : 'The agent finished without writing an answer.', again: false });
      else agent.finish(t.ids);
    } else agent.forgot(); // summarised or cleared
  }
  function release() {
    const i = s.items[s.held];
    delete s.items[s.held];
    s.held = null;
    if (i) write(i, true);
  }
  const letGo = () => stopped || !s?.held || agent.tx(() => (release(), save()));

  // ---- stopped, and maybe going on by itself: bb books another try after a limit, an overload or its own restart

  function suspend(ids, why, { wrote = false, stop = false, at = Date.now() } = {}) {
    const p = s.paused;
    s.paused = { ids: [...new Set([...(p?.ids || []), ...ids])], wrote: wrote || Boolean(p?.wrote), why, stop, at: at || Date.now(), booked: false };
    agent.pause(s.paused.ids, why);
    setTimeout(decide, 0);
  }
  const naps = new Set();
  const nap = (ms) =>
    new Promise((ok) => {
      const end = () => (clearTimeout(t), naps.delete(end), ok());
      const t = setTimeout(end, ms);
      naps.add(end);
    });
  // bb's own words for why it tries again; after its own restart there is nothing to say aloud.
  const aloud = (row, t) => {
    const kind = { 'Rate limited': 'limit', 'Provider overloaded': 'overload', 'Provider unavailable': 'overload' }[row.payload.reason];
    return kind ? { kind, who: t.providerId === 'claude-code' ? 'Claude' : null, until: row.sendAt } : null;
  };
  let deciding = null;
  /** Whether bb goes on with what is paused. Asked after a stop, when its waiting line changes, and once a minute. */
  const decide = () => (deciding ||= stopped || !s?.paused ? null : askBb().finally(() => (deciding = null)));
  async function askBb() {
    let began = Date.now();
    let wait = 250;
    let gone = 0;
    for (; !stopped && s.paused; await nap(wait), wait = Math.min(wait * 2, 3000)) {
      const p = s.paused;
      const end = (more = '') => agent.tx(() => ((s.paused = null), save(), agent.finish(p.ids, { why: p.why + more, again: true })));
      try {
        const row = (await api('GET', `${thread}/queued-messages`)).find((m) => m.payload?.kind === 'retry');
        const t = await api('GET', thread);
        if (stopped) return;
        agent.well();
        if (s.paused !== p) continue;
        if (row?.state === 'failed_exhausted') return void end(` bb tried to go on and couldn't${row.failureReason ? `: ${row.failureReason}` : ''}.`);
        if (row) {
          const when = row.sendAt ? `at ${new Date(row.sendAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })}` : 'soon';
          return void agent.tx(() => ((p.booked = true), save(), agent.pause(p.ids, `${p.why.replace(/[.\s]+$/, '')}. It goes on by itself ${when}.`, aloud(row, t.thread || t))));
        }
        if (!['idle', 'error'].includes((t.thread || t).status)) {
          await read(); // it goes on already
          continue;
        }
        // Twice, so that a try just beginning isn't taken for one that was called off.
        if (p.booked) {
          if (gone++ > 3) return void end(' It was not continued.');
          continue;
        }
        const waited = Date.now() - began;
        if (p.stop) {
          if (waited > stopMs) return void end();
          continue;
        }
        // The part of bb that books it says so when it doesn't, after a few seconds.
        const said = await api('POST', '/api/v1/plugins/provider-retry/rpc/decision.get', { threadId: chat }).then((r) => ({ there: true, last: r?.result ?? null }), () => ({ there: false }));
        if (stopped || s.paused !== p) continue;
        if (said.last?.decision?.kind === 'decline' && said.last.observedAt >= p.at - 1000) return void end();
        if (waited > (said.there ? 60_000 : 10_000)) return void end();
      } catch (ex) {
        if (stopped) return;
        agent.trouble(ex.message); // bb itself is away: asked again until it is back
        wait = 3000;
        began = Date.now();
      }
    }
  }

  // What it answers is decided when a text begins: a message that comes in the middle of it isn't answered by it.
  const itemOf = (id, turn) => (s.items[id] ||= { id, turn, ids: [...turnOf(turn).ids], joined: [...(turnOf(turn).joined || [])], text: '', out: 0 });
  function write(i, final) {
    const all = pieces(i.text, { final, only: !i.ids.length });
    for (const p of all.slice(i.out)) agent.write(i.ids, p, i.id, i.joined);
    i.out = Math.max(i.out, all.length);
    if (i.ids.length && all.some((p) => !p.news)) turnOf(i.turn).wrote = true;
    if (all.some((p) => p.news)) turnOf(i.turn).news = true;
  }

  // ---- meetings: each in a chat of its own below this one, or in this one

  const send = (id, text, key) => api('POST', `/api/v1/threads/${encodeURIComponent(id)}/send`, { input: [{ type: 'text', text, mentions: [] }], mode: 'steer-if-supported' }, { 'Idempotency-Key': key });
  const eventsOf = (id, q) => api('GET', `/api/v1/threads/${encodeURIComponent(id)}/events?${new URLSearchParams(q)}`);
  const last = async (id) => (await eventsOf(id, { order: 'desc', limit: 1 }))[0]?.seq || 0;
  const follows = new Map(); // meeting -> how far its chat's record is read
  const TURNS = ['turn/completed', 'provider/error', 'thread/compacted', 'thread/context/cleared'];
  const failure = (d, error) => (d.status === 'interrupted' ? 'The agent was stopped before it was finished.' : `The agent failed: ${d.error?.message || error || d.status}`);
  /** How the turns in a meeting's chat ended. */
  function readTurns(w) {
    if (stopped) return Promise.resolve();
    w.more = true;
    return (w.reading ||= (async () => {
      try {
        while (w.more && !stopped) {
          w.more = false;
          const key = 'bb.meeting.' + w.id;
          const at = agent.get(key, null);
          const rows = await eventsOf(w.chat, { afterSeq: at?.chat === w.chat ? at.seq : w.from, limit: PAGE, types: TURNS.join(',') });
          if (stopped) return;
          if (!rows.length) continue;
          agent.tx(() => {
            for (const e of rows) {
              const d = e.data || {};
              if (d.parentToolCallId) continue;
              if (e.type === 'provider/error') w.error = d.detail || d.message || null;
              else if (e.type === 'turn/completed') agent.meetingTurn(w.id, d.status === 'completed' ? null : failure(d, w.error)), (w.error = null);
              else agent.meetingForgot(w.id);
            }
            agent.set(key, { chat: w.chat, seq: rows.at(-1).seq });
          });
          if (rows.length === PAGE) w.more = true;
        }
      } catch (ex) {
        if (!stopped) agent.log('error', `meeting ${w.id}: its chat can't be read: ${ex.message}`); // again with the next change, and once a minute
      } finally {
        w.reading = null;
      }
    })());
  }
  /** Once a minute while a part is with the agent: a chat that ended without a word about it, or never began. */
  async function lookAtMeeting(w) {
    await readTurns(w);
    const was = w.idle;
    w.idle = false;
    if (stopped || !agent.meetingWaits(w.id)) return;
    try {
      const t = await api('GET', `/api/v1/threads/${encodeURIComponent(w.chat)}`);
      if (stopped || !['idle', 'error'].includes((t.thread || t).status)) return;
      const rows = await eventsOf(w.chat, { types: 'client/turn/requested,turn/completed', order: 'desc', limit: PAGE });
      if (stopped || !agent.meetingWaits(w.id)) return;
      const asked = rows.findIndex((e) => e.type === 'client/turn/requested' && textOf(e.data.input).includes('[message: '));
      const end = rows.slice(0, asked < 0 ? rows.length : asked).find((e) => e.type === 'turn/completed');
      if (end) return void agent.tx(() => agent.meetingTurn(w.id, end.data.status === 'completed' ? null : failure(end.data, null)));
      // Twice in a row, so that a turn just beginning isn't taken for a dead one.
      if (!was) return void (w.idle = true);
      agent.tx(() => agent.meetingTurn(w.id, 'The agent stopped without finishing this.'));
    } catch (ex) {
      if (stopped) return;
      if (ex.permanent) agent.tx(() => agent.meetingTurn(w.id, ex.message));
      else agent.log('error', `meeting ${w.id}: ${ex.message}`);
    }
  }
  // A chat that can't have chats below it gets them beside it.
  const above = async () => {
    const t = await api('GET', thread);
    return { t, parent: t.canSpawnChild === false ? t.parentThreadId : chat };
  };
  const meeting = {
    async deliver(m) {
      const conv = m.conv || (m.usual ? { chat, from: await last(chat) } : null);
      if (conv) return void (await send(conv.chat, m.prompt, 'dd-link-' + m.id)), { conv };
      const { t, parent } = await above();
      const o = await api('GET', `${thread}/default-execution-options`);
      const as = Object.fromEntries(['model', 'reasoningLevel', 'serviceTier', 'permissionMode'].map((k) => [k, meetingChat[k] ?? o?.[k]]).filter(([, v]) => v));
      const made = await api('POST', '/api/v1/threads', {
        projectId: t.projectId, providerId: t.providerId, origin: 'sdk', title: m.title, input: [{ type: 'text', text: m.prompt, mentions: [] }], ...as,
        environment: t.environmentId ? { type: 'reuse', environmentId: t.environmentId } : { type: 'project-default' },
        // Every few minutes a part ends: the chat above only hears when something is wrong.
        ...(parent ? { parentThreadId: parent, parentNotifications: 'stuck' } : {}),
      });
      agent.log('meeting', `${m.meeting}: its chat is ${made.id}`);
      return { conv: { chat: made.id, from: 0 } };
    },
    async find(m) {
      const has = async (id) => {
        const rows = await api('GET', `/api/v1/threads/${encodeURIComponent(id)}/events?${new URLSearchParams({ types: 'client/turn/requested', order: 'desc', limit: PAGE })}`);
        const queued = await api('GET', `/api/v1/threads/${encodeURIComponent(id)}/queued-messages`);
        return [...rows.map((e) => e.data.input), ...queued.map((q) => q.content)].some((i) => textOf(i).includes(`[message: ${m.id}]`));
      };
      const conv = m.conv || (m.usual ? { chat, from: 0 } : null);
      if (conv) return (await has(conv.chat)) ? { conv } : false;
      const { parent } = await above();
      const list = await api('GET', `/api/v1/threads?${new URLSearchParams({ ...(parent ? { parentThreadId: parent } : { projectId: (await api('GET', thread)).projectId }), limit: 50 })}`);
      for (const x of list) if (x.createdAt >= m.tried - 60_000 && x.title === m.title && (await has(x.id))) return { conv: { chat: x.id, from: 0 } };
      return false;
    },
    /** From now on what becomes of this meeting's turns is told (agent.meetingTurn). */
    follow(id, conv) {
      const w = { id, chat: conv.chat, from: conv.from || 0, error: null, reading: null, more: false, idle: false };
      follows.set(id, w);
      if (ws?.readyState === 1) ws.send(subscribe(w.chat));
      readTurns(w);
    },
    // Where the usual chat can be read, its own can, too.
    link: (conv, open) => (open && conv ? (open.includes(chat) ? open.replaceAll(chat, conv.chat) : conv.chat === chat ? open : null) : null),
  };

  // ---- hearing that there is something new

  function connect() {
    if (stopped) return;
    const mine = (ws = new WebSocket(server.replace(/^http/, 'ws') + '/ws', { headers: token(), handshakeTimeout: 10_000, maxPayload: 32 * 1024 * 1024 }));
    let last = Date.now();
    let beat;
    mine.on('open', () => {
      tries = 0;
      for (const id of new Set([chat, ...[...follows.values()].map((w) => w.chat)])) mine.send(subscribe(id));
      beat = setInterval(() => (Date.now() - last > 2.2 * pingMs ? mine.terminate() : mine.send('{"type":"ping"}')), pingMs);
      check(); // what came while nobody listened
      for (const w of follows.values()) readTurns(w);
    });
    mine.on('message', (raw) => {
      last = Date.now();
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        return;
      }
      if (m.type !== 'changed' || m.entity !== 'thread') return;
      const types = m.metadata?.eventTypes;
      const has = (list) => m.changes?.includes('events-appended') && (!types || types.some((t) => list.includes(t)));
      if (m.id === chat && has(TYPES)) read();
      if (m.id === chat && m.changes?.includes('queue-changed') && s) (s.paused && decide()), lookForLost();
      for (const w of follows.values()) if (w.chat === m.id && has(TURNS)) readTurns(w);
    });
    mine.on('error', (ex) => stopped || agent.trouble(`bb's realtime connection: ${ex.message || ex.code}`));
    mine.on('close', () => {
      clearInterval(beat);
      if (stopped || ws !== mine) return;
      again = setTimeout(connect, [100, 1000, 2000, 5000][Math.min(tries++, 3)]);
    });
  }

  /** One that lay in bb's waiting line and was deleted there: neither waiting nor in the chat's record. */
  let searching = null;
  const lookForLost = () => (searching ||= search().finally(() => (searching = null)));
  async function search() {
    const known = () => new Set([...Object.values(s.asked), ...Object.values(s.turns).flatMap((x) => x.ids), ...(s.paused?.ids || [])]);
    const unknown = () => agent.given().filter((id) => !known().has(id));
    let lost = unknown();
    // Twice, so that one just on its way from the line into the chat isn't taken for lost.
    for (let i = 0; i < 2 && lost.length && !stopped; i++) {
      if (i) await nap(3000);
      try {
        const queued = (await api('GET', `${thread}/queued-messages`)).map((m) => idIn(textOf(m.content)));
        const rows = (await events({ types: 'client/turn/requested', order: 'desc', limit: PAGE })).map((e) => idIn(textOf(e.data.input)));
        await read();
        if (stopped) return;
        const now = unknown();
        lost = lost.filter((id) => now.includes(id) && !queued.includes(id) && !rows.includes(id));
      } catch (ex) {
        return void (stopped || agent.trouble(ex.message)); // looked for again within a minute
      }
    }
    if (lost.length && !stopped) agent.finish(lost, { why: "It was taken out of bb's waiting line before the agent got it.", again: true });
  }

  /** The net below it: after a new connection, and once a minute while an answer is owed. Ends what bb has given up. */
  const subscribe = (id) => JSON.stringify({ type: 'subscribe', target: { kind: 'thread-detail', threadId: id } });
  let meetingLooks = null;
  const lookAtMeetings = () => (meetingLooks ||= Promise.all([...follows.values()].map(lookAtMeeting)).finally(() => (meetingLooks = null)));
  let checking = null;
  const check = () => (checking ||= lookAfter().finally(() => (checking = null)));
  let before = new Set(); // what looked given up the last time
  async function lookAfter() {
    const was = before;
    before = new Set();
    await read();
    if (stopped) return;
    if (s?.held) letGo();
    if (s?.paused) decide();
    if (s) lookForLost();
    const open = agent.open();
    if (!open.length) return;
    try {
      const t = await api('GET', thread);
      const status = (t.thread || t).status;
      if (!['idle', 'error'].includes(status)) return;
      const queued = await api('GET', `${thread}/queued-messages`);
      await read(); // it may have ended just now
      if (stopped) return;
      const waiting = new Set(queued.map((m) => idIn(textOf(m.content))));
      const stale = agent.open().filter((id) => open.includes(id) && !waiting.has(id) && (Object.values(s.asked).includes(id) || Object.values(s.turns).some((x) => x.ids.includes(id))));
      if (!stale.length) return;
      // Twice in a row, so that a turn just beginning isn't taken for a dead one.
      if (stale.every((id) => was.has(id))) agent.tx(() => {
        suspend(stale, 'The agent stopped without finishing this.', { wrote: Object.values(s.turns).some((x) => x.wrote && x.ids.some((id) => stale.includes(id))), stop: true });
        for (const [k, x] of Object.entries(s.turns)) if (x.ids.some((id) => stale.includes(id))) delete s.turns[k];
        for (const [k, id] of Object.entries(s.asked)) if (stale.includes(id)) delete s.asked[k];
        save();
      });
      before = new Set(stale);
    } catch (ex) {
      if (!stopped) agent.trouble(ex.message);
    }
  }

  // ---- another chat the user is put through to for a while

  const other = (id) => `/api/v1/threads/${encodeURIComponent(id)}`;
  const lines = {
    line: (id) => bb({ ...options, chat: id, other: true }),
    async look(id) {
      if (id === chat) throw new Error('That is the chat the user talks to anyway.');
      const t = await api('GET', other(id)).catch((ex) => {
        throw ex.status === 404 ? new Error(`There is no chat ${id} in bb.`) : ex;
      });
      if (t.archivedAt) throw new Error(`"${t.title}" is archived.`);
      return { title: t.title };
    },
    /** Whether its answers wake the chat above it: not while the user hears them already. */
    wakes: async (id) => (await api('GET', other(id))).parentNotifications,
    setWakes: (id, parentNotifications) => api('PATCH', other(id), { parentNotifications }),
    quiet: 'stuck',
    /** Whether it finished something since then. */
    async worked(id, since) {
      const [e] = await eventsOf(id, { types: 'turn/completed', order: 'desc', limit: 1 });
      return Boolean(e && e.createdAt >= since);
    },
    /** What the usual chat has to know about another one. */
    tellUsual: (text, key) => send(chat, `[voice app] ${text}`, 'dd-link-line-' + key),
    /** key: the same for the same request, so that asking again after a lost reply isn't a second one. */
    async askSummary(id, key) {
      const t = await api('GET', other(id));
      const how = t.parentThreadId === chat && t.parentNotifications === 'auto' ? 'Your answer to this message goes there by itself.' : `Send it with: bb thread tell ${chat} --message-file -`;
      await send(id, `[voice app] The user isn't on the phone with you any more; nothing you write is read aloud now. Write a short summary for the chat they usually talk to: what they decided, what they asked for, what is still open, and what you finished in the meantime that it hasn't heard of. ${how}`, 'dd-link-summary-' + key);
    },
  };

  return {
    meeting,
    ...lines,
    async start(a) {
      agent = a;
      const old = agent.get('bb');
      if (old && old.chat === chat) s = { seq: old.seq, asked: old.asked, turns: old.turns, items: old.items, held: old.held || null, paused: old.paused || null };
      else {
        // From now on, not the chat's past. Until bb says where that is, nothing is sent (deliver waits for it too).
        if (old) agent.forgot(), agent.finish(agent.open(), { why: 'Another chat is behind this address now. The one before may have got this already.', again: true });
        await begin().catch((ex) => agent.trouble(ex.message));
      }
      connect();
      look = setInterval(() => {
        if (agent.open().length && s) check();
        if ([...follows.keys()].some((id) => agent.meetingWaits(id))) lookAtMeetings();
      }, lookMs);
    },
    async deliver(m) {
      if (!s) await begin();
      const r = await api('POST', `${thread}/send`, { input: [{ type: 'text', text: m.prompt, mentions: [] }], mode: 'steer-if-supported' }, { 'Idempotency-Key': 'dd-link-' + m.id });
      if (r?.delivery === 'queued') return { queued: true, why: 'It waits in bb until the chat can take it.' };
    },
    async find(id) {
      const rows = await events({ types: 'client/turn/requested', order: 'desc', limit: PAGE });
      if (rows.some((e) => idIn(textOf(e.data.input)) === id)) return true;
      const queued = await api('GET', `${thread}/queued-messages`);
      return queued.some((m) => idIn(textOf(m.content)) === id) ? { queued: true } : false;
    },
    async withdraw(id) {
      const m = (await api('GET', `${thread}/queued-messages`)).find((x) => idIn(textOf(x.content)) === id);
      if (!m) return false;
      try {
        await api('DELETE', `${thread}/queued-messages/${m.id}`);
        return true;
      } catch (ex) {
        if ([404, 409].includes(ex.status)) return false; // sent off just now
        throw ex;
      }
    },
    async stop() {
      stopped = true;
      clearTimeout(again);
      clearInterval(look);
      if (ws) ws.terminate();
      // The storage closes next: nothing here may still be on its way to it.
      if (checking) await checking;
      if (reading) await reading;
      for (const end of [...naps]) end();
      if (deciding) await deciding;
      if (searching) await searching;
      if (meetingLooks) await meetingLooks;
      await Promise.all([...follows.values()].map((w) => w.reading));
    },
  };

  async function begin() {
    const [e] = await events({ order: 'desc', limit: 1 });
    s = { seq: e ? e.seq : 0, asked: {}, turns: {}, items: {} };
    save();
    // A turn that runs already: what it writes is not for the user, but news in it is.
  }
}
