import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startLink } from '../src/link.js';
import { addDevice } from '../src/keys.js';
import { client, newId } from '../src/client.js';

export { client, newId };
export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dd-link-test-'));
export const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
export async function until(f, ms = 8000, name = String(f)) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(15)) {
    const r = await f();
    if (r) return r;
  }
  throw new Error(`waited ${ms} ms for ${name}`);
}
/** Everything an agent can do, by hand. */
export function hand() {
  const h = { got: [], deliver: async (m) => void h.got.push(m), find: async () => false, withdraw: async () => false, start: async (a) => void (h.agent = a), stop: async () => {} };
  h.say = (ids, text, end = true) => {
    h.agent.write([].concat(ids), { t: 'say', text, raw: text + ' ', title: null });
    if (end) h.agent.finish([].concat(ids));
  };
  return h;
}
export async function up(t, options = {}) {
  const dir = options.dir || tmp();
  const log = [];
  const link = await startLink({ dir, port: 0, connector: options.connector || hand(), name: 'Test', open: null, log: (k, x) => log.push(`${k} ${x}`), ...options });
  let running = true;
  const stop = async () => running && ((running = false), await link.stop());
  t.after(stop);
  const device = (name = 'phone') => {
    const { id, key } = addDevice(link.store, name);
    return { id, key, link: `http://127.0.0.1:${link.port}/#${key}` };
  };
  return { ...link, dir, log, device, stop };
}
/** A command for the owner's side that writes each JSON line into a file. */
export function sink(dir = tmp()) {
  const file = path.join(dir, 'sink');
  const all = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  // That a device connected for the first time is said in every test: only `all` has it.
  return { command: `cat >> ${file}`, all, read: () => all().filter((x) => x.kind !== 'device') };
}
