// What a real agent makes of a meeting: plays a short one against a service of its own (nothing of yours is touched)
// and leaves the page it kept. node tools/meeting.js bb <thr_…> | claude <model>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startLink } from '../src/link.js';
import { addDevice } from '../src/keys.js';
import { client, newId } from '../src/client.js';
import bb, { findBb } from '../src/connectors/bb.js';
import claude from '../src/connectors/claude.js';

const [kind, what] = process.argv.slice(2);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-link-meeting-'));
const connector = kind === 'bb' ? bb({ chat: what, ...findBb() }) : claude({ folder: fs.mkdtempSync(path.join(os.tmpdir(), 'folder-')), model: what || null });
const t0 = Date.now();
const log = (k, t) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(6), k, t);
const link = await startLink({ dir, port: 0, connector, name: 'Try', open: null, log });
const app = client(`http://127.0.0.1:${link.port}/#${addDevice(link.store, 'try').key}`);
await app.until(() => app.welcome);
const meeting = newId();
const pages = () => app.items.filter((i) => i.t === 'page');
const step = async (f) => {
  const before = pages().length;
  app.send({ meeting, ...f });
  await app.until(() => pages().length > before, 120_000, 'a new page');
};
try {
  await step({ t: 'meeting', state: 'started', title: 'Release planning', user: 'Kim' });
  await step({ t: 'transcript', part: 1, now: true, text: 'Speaker A, 14:05: Let us release on the twelfth of January. Speaker B writes the notes.\n\nSpeaker B, 14:06: Fine. Is the twelfth a Monday or a Tuesday in 2027? Could you check that, Kim?' });
  await step({ t: 'meeting', state: 'ended' });
  await new Promise((ok) => setTimeout(ok, 8000));
} catch (ex) {
  log('PROBLEM', ex.message.slice(0, 300));
  process.exitCode = 1;
}
const out = path.join(dir, 'last.html');
if (pages().length) fs.writeFileSync(out, pages().at(-1).html);
log('page', `${pages().length} versions, the last one: ${out}`);
app.close();
await link.stop();
