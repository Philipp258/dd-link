// As much of bb as the connector uses, with its faults: a chat's record, sending into it, its waiting line, and the
// realtime connection that says there is something new.
import http from 'node:http';
import { WebSocketServer } from 'ws';

export async function fakeBb({ chat = 'thr_test', answer = null, port = 0 } = {}) {
  const b = { events: [], queued: [], got: [], status: 'idle', faults: {}, reads: 0, chat, made: [], decision: { observedAt: Infinity, decision: { kind: 'decline', reason: 'not-retryable' } } };
  const keys = new Map();
  let turn = 0;
  let item = 0;
  const wss = new WebSocketServer({ noServer: true });
  b.push = (type, data, turnId) => {
    b.events.push({ seq: b.events.length + 1, type, data, scope: turnId ? { kind: 'turn', turnId } : { kind: 'thread' }, createdAt: Date.now() });
    if (!b.faults.deaf) for (const ws of wss.clients) if (ws.wants === chat) ws.send(JSON.stringify({ type: 'changed', entity: 'thread', id: chat, changes: ['events-appended'], metadata: { eventTypes: [type] } }));
  };
  b.start = () => ((b.status = 'active'), b.push('turn/started', {}, 'turn' + ++turn), 'turn' + turn);
  b.request = (text) => {
    const requestId = 'creq_' + b.events.length;
    b.push('client/turn/requested', { requestId, input: [{ type: 'text', text }] });
    return requestId;
  };
  b.accept = (requestId, t) => b.push('turn/input/accepted', { clientRequestId: requestId }, t);
  b.write = (t, text, { cut = 9, done = true } = {}) => {
    const itemId = 'item' + ++item;
    for (let i = 0; i < text.length; i += cut) b.push('item/agentMessage/delta', { itemId, delta: text.slice(i, i + cut) }, t);
    if (done) b.push('item/completed', { item: { type: 'agentMessage', id: itemId, text } }, t);
    return itemId;
  };
  b.end = (t, status = 'completed', error) => ((b.status = 'idle'), b.push('turn/completed', { status, ...(error ? { error: { message: error } } : {}) }, t));
  const taken = (text) => {
    b.got.push(text);
    const r = b.request(text);
    if (answer) answer(b, text, r);
    return r;
  };
  const queueChanged = () => wss.clients.forEach((ws) => ws.wants === chat && ws.send(JSON.stringify({ type: 'changed', entity: 'thread', id: chat, changes: ['queue-changed'] })));
  /** As at a usage limit: the words come as the agent's and as an error, then the turn has failed. */
  b.limit = (t, detail = "You've hit your 5-hour limit · resets 1pm") => {
    b.push('item/completed', { item: { type: 'agentMessage', id: 'item' + ++item, text: detail } }, t);
    b.push('provider/error', { message: 'Provider error', detail, errorInfo: { category: 'rate-limit' } }, t);
    b.end(t, 'failed');
  };
  b.book = (sendAt) => (b.queued.push({ id: 'retry', content: [], state: 'scheduled', sendAt, payload: { kind: 'retry', retryOfTurnRequestId: 'x', attempt: 2, reason: 'Rate limited' } }), queueChanged());
  b.unbook = () => (b.queued.splice(0), queueChanged());
  b.goOn = () => {
    b.unbook();
    const requestId = 'creq_' + b.events.length;
    b.push('client/turn/requested', { requestId, retryOfRequestId: 'x', retryAttempt: 2, input: [{ type: 'text', text: 'Please continue.' }] });
    const t = b.start();
    b.accept(requestId, t);
    return t;
  };
  /** Another chat beside the one behind the address. */
  b.add = (x) => {
    const made = { got: [], status: 'idle', events: [], createdAt: Date.now(), ...x };
    b.made.push(made);
    made.push = (type, data, turnId) => {
      made.events.push({ seq: made.events.length + 1, type, data, scope: turnId ? { kind: 'turn', turnId } : {}, createdAt: Date.now() });
      if (!b.faults.deaf) for (const ws of wss.clients) if (ws.also?.has(made.id)) ws.send(JSON.stringify({ type: 'changed', entity: 'thread', id: made.id, changes: ['events-appended'], metadata: { eventTypes: [type] } }));
    };
    made.take = (text) => made.push('client/turn/requested', { requestId: 'c' + made.events.length, input: [{ type: 'text', text }] });
    /** A turn of its own that answers the newest request, or (request false) that nobody asked for. */
    made.answer = (text, { request = true, end = true } = {}) => {
      const t = made.id + '-turn' + made.events.length;
      made.push('turn/started', {}, t);
      if (request) made.push('turn/input/accepted', { clientRequestId: made.events.findLast((e) => e.type === 'client/turn/requested').data.requestId }, t);
      const itemId = 'item-' + t;
      made.push('item/agentMessage/delta', { itemId, delta: text }, t);
      made.push('item/completed', { item: { type: 'agentMessage', id: itemId, text } }, t);
      const over = () => made.push('turn/completed', { status: 'completed' }, t);
      return end ? over() : over;
    };
    return made;
  };
  b.release = () => b.queued.splice(0).forEach((q) => taken(q.content[0].text));
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://bb');
    const reply = (code, body) => (res.writeHead(code, { 'Content-Type': 'application/json' }), res.end(JSON.stringify(body)));
    if (b.faults.slow) await new Promise((ok) => setTimeout(ok, Math.random() * b.faults.slow));
    if (b.faults.http) return reply(b.faults.http, { message: 'told to fail' });
    // Other chats, made for meetings: they only take what they get.
    if (url.pathname === '/api/v1/threads') {
      if (req.method === 'GET') return reply(200, b.made.filter((x) => x.parentThreadId === url.searchParams.get('parentThreadId')).map((x) => ({ id: x.id, title: x.title, createdAt: x.createdAt })));
      const x = JSON.parse(raw);
      const made = b.add({ ...x, id: 'thr_made' + (b.made.length + 1), got: [x.input[0].text], status: 'active' });
      made.take(made.got[0]);
      return b.faults.lostCreate ? (b.faults.lostCreate--, req.socket.destroy()) : reply(201, { id: b.made.at(-1).id });
    }
    if (url.pathname.endsWith('/rpc/decision.get')) return b.decision === undefined ? reply(404, { message: 'no such plugin' }) : reply(200, { ok: true, result: b.decision && { ...b.decision, observedAt: Math.min(b.decision.observedAt, Date.now()) } });
    const other = b.made.find((x) => `${url.pathname}/`.startsWith(`/api/v1/threads/${x.id}/`));
    if (other) {
      if (b.faults.archived === other.id && url.pathname.endsWith('/send')) return reply(409, { code: 'thread_not_writable', message: 'Thread is archived', details: { reason: 'archived' } });
      if (b.faults.busy === other.id && url.pathname.endsWith('/send')) return reply(503, { message: 'busy' });
      if (b.faults.patch && req.method === 'PATCH') return reply(b.faults.patch, { message: 'no' });
      if (url.pathname.endsWith('/send')) {
        const key = other.id + req.headers['idempotency-key'];
        if (!keys.has(key)) keys.set(key, true), other.got.push(JSON.parse(raw).input[0].text), other.take(other.got.at(-1));
        return b.faults.lostReply ? (b.faults.lostReply--, req.socket.destroy()) : reply(200, { ok: true, delivery: 'sent' });
      }
      if (url.pathname.endsWith(other.id) && req.method === 'PATCH') Object.assign(other, JSON.parse(raw));
      if (url.pathname.endsWith(other.id)) return reply(200, { ...other, got: undefined, events: undefined });
      if (!url.pathname.endsWith('/events')) return reply(200, []);
      const q = url.searchParams;
      const rows = other.events.filter((e) => e.seq > Number(q.get('afterSeq') || 0) && (!q.get('types') || q.get('types').split(',').includes(e.type)));
      return reply(200, (q.get('order') === 'desc' ? rows.toReversed() : rows).slice(0, Number(q.get('limit') || 100)));
    }
    const base = `/api/v1/threads/${chat}`;
    if (!url.pathname.startsWith(base)) return reply(404, { message: 'Thread not found' });
    const p = url.pathname.slice(base.length);
    if (p === '') return reply(200, { id: chat, status: b.status, projectId: 'proj_1', providerId: 'claude-code', environmentId: 'env_1', parentThreadId: null, canSpawnChild: true });
    if (p === '/default-execution-options') return reply(200, { model: 'model-1', reasoningLevel: 'medium', serviceTier: 'fast', permissionMode: 'full', source: 'x' });
    if (p === '/events') {
      b.reads++;
      const q = url.searchParams;
      let rows = b.events.filter((e) => e.seq > Number(q.get('afterSeq') || 0) && (!q.get('types') || q.get('types').split(',').includes(e.type)));
      if (q.get('order') === 'desc') rows = rows.toReversed();
      return reply(200, rows.slice(0, Number(q.get('limit') || 100)));
    }
    if (p === '/queued-messages') return reply(200, b.queued);
    if (req.method === 'DELETE' && p.startsWith('/queued-messages/')) {
      const i = b.queued.findIndex((x) => x.id === p.split('/')[2]);
      return i < 0 ? reply(404, { message: 'gone' }) : (b.queued.splice(i, 1), reply(200, { ok: true }));
    }
    if (p === '/send') {
      const key = req.headers['idempotency-key'];
      const text = JSON.parse(raw).input[0].text;
      if (!keys.has(key)) {
        if (b.faults.queue) b.queued.push({ id: 'q' + key, content: [{ type: 'text', text }] }), keys.set(key, { ok: true, delivery: 'queued' });
        else taken(text), keys.set(key, { ok: true, delivery: 'sent' });
        // As after a restart of bb: it doesn't remember the key any more.
        if (b.faults.forgetful) keys.delete(key);
      }
      if (b.faults.lostReply) return b.faults.lostReply--, req.socket.destroy();
      return reply(200, { ok: true, delivery: b.faults.queue ? 'queued' : 'sent' });
    }
    reply(404, { message: 'no' });
  });
  server.on('upgrade', (req, s, h) =>
    wss.handleUpgrade(req, s, h, (ws) =>
      ws.on('message', (m) => {
        const f = JSON.parse(m);
        if (f.type === 'ping') ws.send('{"type":"pong"}');
        if (f.type === 'subscribe') (ws.also ||= new Set()).add(f.target.threadId), (ws.wants = ws.also.has(chat) ? chat : null);
      }),
    ),
  );
  await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
  b.url = `http://127.0.0.1:${server.address().port}`;
  b.cut = () => wss.clients.forEach((c) => c.terminate());
  b.close = () => (b.cut(), server.closeAllConnections(), new Promise((ok) => server.close(ok)));
  return b;
}
/** Answers every message in a turn of its own. */
export const obedient = (text = (id) => `This is the first sentence for ${id}. And here comes the second one for it.`) => (b, prompt, request) => {
  const id = /\[request: ([\w-]+)\]/.exec(prompt)?.[1];
  const t = b.start();
  b.accept(request, t);
  b.write(t, text(id));
  b.end(t);
};
