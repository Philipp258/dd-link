#!/usr/bin/env node
// Does an agent that knows nothing but for-your-agent.md behave (put it into its instructions first)? Prints what a real one does; a person judges it.
//   node tools/behaves.js --link https://…/#key [--kill "command that kills the service"]
import { parseArgs } from 'node:util';
import { execSync } from 'node:child_process';
import { client, newId } from '../src/client.js';

const { values: v } = parseArgs({ options: { link: { type: 'string' }, kill: { type: 'string' } } });
const app = client(v.link);
await app.until(() => app.welcome);
const call = newId();
app.send({ t: 'call', call, state: 'started' });
const show = (id, what) => {
  console.log(`\n${what}`);
  for (const i of app.items.filter((x) => x.to === id)) console.log(`  ${i.t}: ${i.text ?? i.why ?? ''}${i.title ? ` [${i.title}]` : ''}`);
};
const heard = (id) => app.send({ t: 'heard', ns: app.items.filter((i) => i.to === id && i.t !== 'done').map((i) => i.n) });
let id = app.said("Write a short message to Anna that I'll be ten minutes late.", { call });
await app.end(id, 60_000);
show(id, 'A text to insert:');
heard(id);
id = app.said('Start a command in the background that sleeps eight seconds, and let me know when it is finished.', { call });
await app.end(id, 60_000);
show(id, 'Something that finishes later:');
heard(id);
await app.until(() => app.items.some((i) => i.to === null), 40_000, 'news').then(() => app.items.filter((i) => i.to === null).forEach((i) => (console.log(`  news, ${i.t}: ${i.text}`), app.send({ t: 'heard', ns: [i.n] }))), (ex) => console.log('  NO NEWS CAME'));
id = app.said('Explain in five sentences how a fridge works.', { call });
if (v.kill) {
  await app.until(() => app.items.some((i) => i.to === id), 60_000);
  execSync(v.kill);
  console.log(`\nkilled in the middle: ${v.kill}`);
}
await app.end(id, 60_000);
show(id, 'A longer answer:');
const says = app.items.filter((i) => i.to === id && i.t === 'say');
app.send({ t: 'heard', ns: [says[0].n] });
const missed = says.slice(1).map((s, k) => ({ n: s.n, upTo: k ? '' : s.text.split(' ').slice(0, 4).join(' ') }));
id = app.said('Sorry, what did you say after that? I talked over you.', { call, missed });
await app.end(id, 60_000);
show(id, `Talked over after "${missed[0]?.upTo}":`);
heard(id);
await app.got(app.send({ t: 'call', call, state: 'ended', missed: [] }));
const numbers = app.items.map((i) => i.n);
console.log(`\nItems ${numbers[0]} to ${numbers.at(-1)}, ${numbers.every((n, i) => !i || n === numbers[i - 1] + 1) ? 'none missing, none twice' : 'WITH GAPS OR TWICE'}`);
app.close();
