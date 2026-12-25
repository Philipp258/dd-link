// What the agent has to know, from one text file its owner can edit. A line "=== name ===" begins a part.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const DEFAULT_FILE = fileURLToPath(new URL('../instructions.txt', import.meta.url));
/** For the agent's own instructions: how to answer what comes from the voice app. */
export const FOR_AGENT = fileURLToPath(new URL('../for-your-agent.md', import.meta.url));
const PARTS = ['instructions', 'in a call', 'dictated', 'heard up to', 'not heard', 'from an earlier call', 'meeting'];

export function parse(text) {
  const parts = {};
  let now = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^===\s*(.+?)\s*===\s*$/.exec(line);
    if (m) {
      now = m[1].toLowerCase();
      if (!PARTS.includes(now)) throw new Error(`the instructions file has a part "${m[1]}" that doesn't exist; there are: ${PARTS.join(', ')}`);
      parts[now] = [];
    } else if (now) parts[now].push(line);
    else if (line.trim() && !line.startsWith('#')) throw new Error('the instructions file must begin with a line "=== instructions ==="');
  }
  const out = {};
  for (const p of PARTS) out[p] = parts[p] ? parts[p].join('\n').trim() : null;
  if (out['in a call'] === null || out.dictated === null) throw new Error('the instructions file needs the parts "in a call" and "dictated"');
  if (![out['in a call'], out.dictated].every((p) => p.includes('{{id}}'))) throw new Error('"in a call" and "dictated" must contain {{id}}: by it the answer finds its message');
  return out;
}

/** Read again whenever it changed, so an edit counts from the next message on. A broken edit keeps the last good one. */
export function openInstructions(file, log = () => {}) {
  let last = null;
  let bad = null;
  return () => {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
      if (last && last.text === text) return last;
      last = { ...parse(text), text, hash: crypto.createHash('sha256').update(text).digest('hex').slice(0, 16) };
      bad = null;
    } catch (ex) {
      if (!last) throw ex;
      if (bad !== ex.message) log('error', `The changed instructions can't be used, the ones before stay: ${ex.message}`);
      bad = ex.message;
    }
    return last;
  };
}

// A function as replacement: the user's words may contain "$&".
export const fill = (t, values) => t.replace(/\{\{(\w+)\}\}/g, (all, k) => (k in values ? String(values[k]) : all));
const attr = (s) => String(s || '').replace(/["<>\n]/g, ' ').trim();

/**
 * The text the agent gets for one message. `unheard`: [{heard, rest, at}] what of its answers didn't reach the user.
 * The mark comes first: where it is from, and the id by which the answer finds it.
 * `full`: with the part "instructions", if the owner has one, because the agent hasn't seen it yet or may have lost it.
 */
export function compose(ins, m, { unheard = [], full = true } = {}) {
  // Brackets in it would look like the end of the note.
  const round = (t) => String(t).replaceAll('[', '(').replaceAll(']', ')');
  const notes = unheard
    .map((u) => ({ heard: round(u.heard), rest: round(u.rest), when: u.at && new Date(u.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) }))
    .map((u) => (u.when && ins['from an earlier call'] ? fill(ins['from an earlier call'], u) : u.heard ? fill(ins['heard up to'] || '', u) : fill(ins['not heard'] || '', u)))
    .filter(Boolean)
    .join('\n');
  const parts = (m.parts || [])
    .map((p) => (p.kind === 'pasted' ? `<pasted>\n${p.text}\n</pasted>` : `<context from="${attr(p.from)}">\n${p.text}\n</context>`))
    .join('\n\n');
  const files = (m.files || []).length ? 'Files that came with it:\n' + m.files.map((f) => `- ${f.path} (${attr(f.name)})`).join('\n') : '';
  const mark = fill(m.source === 'call' ? ins['in a call'] : ins.dictated, { id: m.id });
  return [mark + (m.text ? '\n' + m.text : ''), parts, files, notes, full && ins.instructions].filter(Boolean).join('\n\n');
}
