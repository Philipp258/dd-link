#!/usr/bin/env node
// A scripted app on one end, a real bb chat on the other: how long a piece of an answer takes from being written into
// bb's record to arriving in the app. Uses the chat for real, so take one made for it.
//   node tools/latency.js --chat thr_… [--link https://…/#key]  [--times 3]
// Without --link it runs a service of its own for it.
process.removeAllListeners('warning');
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { client, newId } from '../src/client.js';
import { startLink } from '../src/link.js';
import { addDevice } from '../src/keys.js';
import bb, { findBb } from '../src/connectors/bb.js';

const { values: v } = parseArgs({ options: { chat: { type: 'string' }, link: { type: 'string' }, times: { type: 'string', default: '3' }, verbose: { type: 'boolean' } } });
if (!v.chat) throw new Error('--chat is missing');
const at = findBb();
let link = v.link;
let own = null;
if (!link) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-link-latency-'));
  own = await startLink({ dir, port: 0, connector: bb({ chat: v.chat, ...at }), name: 'bb', open: null, log: v.verbose ? (k, t) => console.log(`[${k}] ${t}`) : (k, t) => k === 'error' && console.log(`[${k}] ${t}`) });
  link = `http://127.0.0.1:${own.port}/#${addDevice(own.store, 'latency').key}`;
}
const app = client(link);
await app.until(() => app.welcome);
const call = newId();
app.send({ t: 'call', call, state: 'started' });
const asks = ['Tell me in three sentences why the sky is blue.', 'And in three sentences why sunsets are red.', 'And in two sentences what a rainbow is.', 'In two sentences, what is fog?', 'In two sentences, what is thunder?'];
const token = fs.existsSync(at.tokenFile || '') ? { Authorization: 'Bearer ' + fs.readFileSync(at.tokenFile, 'utf8').trim().replace(/^(?!bbl_)/, 'bbl_') } : {};
const all = [];
for (let i = 0; i < Number(v.times); i++) {
  const sent = Date.now();
  const id = app.said(asks[i % asks.length], { call });
  const got = await app.got(id, 20_000);
  const end = await app.end(id, 120_000);
  const says = app.items.filter((x) => x.to === id && x.t === 'say');
  const rows = (await (await fetch(`${at.server}/api/v1/threads/${v.chat}/events?order=desc&limit=100&types=client/turn/requested,turn/input/accepted,item/agentMessage/delta,item/completed`, { headers: token })).json()).reverse();
  const asked = rows.findIndex((r) => r.type === 'client/turn/requested' && JSON.stringify(r.data.input).includes(`[request: ${id}]`));
  const later = rows.slice(asked); // only what belongs to this message
  const read = later.find((r) => r.type === 'turn/input/accepted');
  // The text the first piece ends in: until it was written, there was nothing to send.
  let sofar = '';
  const first = says.length && later.find((r) => (r.type === 'item/agentMessage/delta' ? (sofar += r.data.delta) : r.data.item?.type === 'agentMessage' ? (sofar = r.data.item.text) : '').includes(says[0].text));
  const ms = (t) => (t ? `${t - sent}` : '?');
  if (first) all.push(says[0].arrived - first.createdAt);
  console.log(`${i + 1}. ${end.t}${end.why ? ` (${end.why})` : ''}, ms after sending: kept by the service ${ms(got.arrived)}, in bb's record ${ms(rows[asked]?.createdAt)}, read by the agent ${ms(read?.createdAt)}, first piece written ${ms(first?.createdAt)}, in the app ${ms(says[0]?.arrived)}; all ${says.length} pieces ${ms(end.arrived)}`);
  if (v.verbose) for (const s of says) console.log(`   +${s.arrived - sent} ms ${s.text}`);
  app.send({ t: 'heard', ns: says.map((s) => s.n) });
}
app.send({ t: 'call', call, state: 'ended', missed: [] });
if (all.length) console.log(`First piece, from written to in the app: ${all.join(', ')} ms (median ${all.toSorted((a, b) => a - b)[all.length >> 1]})`);
await new Promise((r) => setTimeout(r, 500));
app.close();
if (own) await own.stop();
