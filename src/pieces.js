// Cuts what the agent writes into pieces, while it is still writing: a sentence at a time to read aloud, and what
// stands in <insert>…</insert> whole. For the same beginning it always gives the same pieces, so after a restart it is
// enough to know how many went out.

const TAG = /<(\/?)(insert|tell)((?:\s[^<>]*)?)>/gi;
const TAGS = ['<insert', '</insert>', '<tell', '</tell>'];
const SHORT = 16; // letters: anything shorter waits for the next sentence, so "Yes." doesn't stand alone in mid-flow

/** Where the text may be cut safely when more can follow: not inside something that may become a tag. */
function settled(text) {
  const i = text.lastIndexOf('<');
  if (i < 0 || text.includes('>', i)) return text.length;
  const rest = text.slice(i).toLowerCase();
  return TAGS.some((t) => t.startsWith(rest) || rest.startsWith(t)) ? i : text.length;
}

/** Ends of sentences in `s`. The last one counts only when something follows it, or `whole`. */
function sentences(s, whole) {
  const out = [];
  let from = 0;
  const end = /([.!?…:]+["'»«”“’)\]*_]*)(\s+)(?=\S)|\n\s*(?=\S)/gu;
  for (let m; (m = end.exec(s)); ) {
    const at = m.index + m[0].length;
    if (m[1]) {
      const before = s.slice(from, m.index + m[1].length);
      if (before.trim().length < SHORT || m[1][0] === ':') continue;
      // "23. Dezember", "z. B.", "Dr. Kaya", "e.g. this": no end of a sentence.
      if (m[1][0] === '.' && m[1].length === 1 && (/(^|[\s(])(\p{L}|\d+|\p{L}{1,3}|bzw|usw|inkl|Prof|Mrs)\.$/u.test(before) || /\.\p{L}{1,2}\.$/u.test(before))) {
        // A short word can end a sentence too ("I'll do it. Then …"): it does if a capital follows and it is written small.
        if (!/(^|\s)\p{Ll}{2,3}\.$/u.test(before) || /(^|\s)(ca|vgl|ggf|evtl|bzw|etc|vs|no|nr)\.$/iu.test(before) || !/\p{Lu}/u.test(s[at] || '')) continue;
      }
      if (/\p{Ll}/u.test(s[at] || '')) continue;
    } else if (!s.slice(from, m.index).trim()) continue;
    out.push(s.slice(from, at));
    from = at;
  }
  if (whole && s.slice(from).trim()) out.push(s.slice(from));
  return out;
}

/**
 * text: everything written so far. final: nothing more follows. only: the agent wrote this without being asked, so only
 * what it marked is for the user. Returns [{t: 'say'|'insert', text, raw, title}]; with news: true when the agent marked it as
 * news in a text that answers a message, so that nobody takes it for the answer.
 */
export function pieces(text, { final = false, only = false } = {}) {
  const s = final ? text : text.slice(0, settled(text));
  const out = [];
  let inside = null; // open <insert>
  let telling = !only;
  let news = false; // open <tell> in an answer
  let at = 0;
  let plain = '';
  const flush = (whole) => {
    for (const raw of sentences(plain, whole)) out.push({ t: 'say', text: raw.trim(), raw, title: null, ...(news && { news }) });
    plain = '';
  };
  TAG.lastIndex = 0;
  for (let m; (m = TAG.exec(s)); ) {
    const [all, close, name, attrs] = m;
    const tag = name.toLowerCase();
    if (inside) {
      if (tag !== 'insert' || !close) continue; // part of the text to insert
      if (telling) out.push({ t: 'insert', text: s.slice(at, m.index).replace(/^\r?\n|\r?\n$/g, ''), raw: '', title: inside.title, ...(news && { news }) });
      inside = null;
    } else {
      if (telling) plain += s.slice(at, m.index);
      if (tag === 'insert' && close) continue;
      if (tag === 'insert') {
        flush(true);
        inside = { title: (/title\s*=\s*"([^"]*)"/i.exec(attrs) || [])[1] || null };
      } else if (only) {
        if (telling) flush(true);
        telling = !close;
      } else {
        flush(true);
        news = !close;
      }
    }
    at = m.index + all.length;
  }
  if (inside) {
    if (final && telling) out.push({ t: 'insert', text: s.slice(at).trim(), raw: '', title: inside.title, ...(news && { news }) });
  } else {
    if (telling) plain += s.slice(at);
    flush(final);
  }
  return out.filter((p) => p.text);
}

/** What follows after the words the user heard (`upTo` from the beginning of the text). */
export function restAfter(text, upTo) {
  const heard = (String(upTo || '').match(/\S+/g) || []).length;
  if (!heard) return text;
  const words = /\S+/g;
  for (let i = 0; i < heard; i++) if (!words.exec(text)) return '';
  return text.slice(words.lastIndex).trim();
}
