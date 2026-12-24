#!/usr/bin/env node
// Speaks Claude Code's JSON lines the way `claude -p --input-format stream-json` does.
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
const arg = (k) => process.argv[process.argv.indexOf(k) + 1];
if (!process.argv.includes('--input-format')) {
  // One run of a meeting: the text on its input, the page in the folder it was given.
  const text = fs.readFileSync(0, 'utf8');
  if (/please crash/.test(text)) process.exit(7);
  const resumed = process.argv.includes('--resume');
  fs.writeFileSync(path.join(arg('--add-dir'), 'meeting.html'), `${resumed ? 'resumed' : 'new'} ${arg(resumed ? '--resume' : '--session-id')}`);
  console.log(JSON.stringify({ type: 'result', is_error: false, result: 'ok' }));
  process.exit(0);
}
const out = (o) => console.log(JSON.stringify({ session_id: 'session-1', ...o }));
out({ type: 'system', subtype: 'init', resumed: process.argv.includes('--resume') });
for await (const l of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(l);
  const text = m.message.content;
  out({ ...m, isReplay: true });
  if (/crash/.test(text.split('\n').slice(0, 2).join(' '))) process.exit(7);
  if (/login/.test(text.split('\n').slice(0, 2).join(' '))) { out({ type: 'result', is_error: true, subtype: 'success', result: 'Not logged in · Please run /login' }); continue; }
  const answer = `Resumed is ${process.argv.includes('--resume')} here. This is the second sentence.`;
  out({ type: 'stream_event', parent_tool_use_id: 'helper', event: { type: 'content_block_start', content_block: { type: 'text' } } });
  out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
  for (const d of answer.match(/.{1,10}/g)) out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: d } } });
  out({ type: 'stream_event', event: { type: 'content_block_stop' } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: answer }] } });
  out({ type: 'result', is_error: false, result: answer });
}
