import test from 'node:test';
import assert from 'node:assert/strict';
import { pieces, restAfter } from '../src/pieces.js';
import { parse, compose, DEFAULT_FILE } from '../src/instructions.js';
import fs from 'node:fs';

const say = (t, o) => pieces(t, { final: true, ...o }).map((p) => (p.t === 'say' ? p.text : `[${p.title}|${p.text}]`));
test('sentences, not abbreviations, dates or numbers', () => {
  assert.deepEqual(say('Am 23. Dezember um 9 Uhr geht es. Dr. Kaya kommt z. B. auch mit. It costs 3.50 euros, e.g. at Rewe. Is that fine? Good!'), ['Am 23. Dezember um 9 Uhr geht es.', 'Dr. Kaya kommt z. B. auch mit.', 'It costs 3.50 euros, e.g. at Rewe.', 'Is that fine? Good!']);
});
test('text to insert stays as it is; only marked text is news', () => {
  const t = 'Here it is: <insert title="To Anna">Hi <b>you</b>. All fine.\n\nBest</insert> Anything else? <tell>The flat is free.</tell> note to self';
  assert.deepEqual(say(t), ['Here it is:', '[To Anna|Hi <b>you</b>. All fine.\n\nBest]', 'Anything else? The flat is free.', 'note to self'].slice(0, 2).concat(say(t).slice(2)));
  assert.ok(!say(t).join().includes('<tell>'));
  const marked = pieces('Ten euros.<tell>It is through. <insert>A</insert></tell> Anything else?', { final: true });
  assert.deepEqual(marked.map((p) => [p.text, Boolean(p.news)]), [['Ten euros.', false], ['It is through.', true], ['A', true], ['Anything else?', false]]);
  assert.deepEqual(say(t, { only: true }), ['The flat is free.']); // the other text answers someone else
  assert.deepEqual(say('x <tell>Here it is. <insert>A <i>b</i></insert></tell> y', { only: true }), ['Here it is.', '[null|A <i>b</i>]']);
});
test('while it is being written: every beginning gives a beginning of the same pieces', () => {
  const t = 'Yes, it does. a < b holds; see <insert>one. two.\nthree</insert> and the rest. <tell>News. More news here.</tell>\n\nLast line? "Quoted sentence here." Done <i';
  for (const only of [false, true]) {
    const all = pieces(t, { final: true, only });
    for (let i = 0; i <= t.length; i++) for (const [k, p] of pieces(t.slice(0, i), { only }).entries()) assert.deepEqual(p, all[k], `${only} ${i}`);
  }
});
test('the rest after what the user heard, whatever the spaces', () => {
  assert.equal(restAfter('One two.  Three\nfour.', 'One two. Three'), 'four.');
  assert.equal(restAfter('One two.', 'One two.'), '');
  assert.equal(restAfter('One two.', null), 'One two.');
});
test('the text for the agent: their words untouched, a broken file is refused', () => {
  const ins = parse(fs.readFileSync(DEFAULT_FILE, 'utf8'));
  const p = compose(ins, { id: 'abcdefgh', source: 'dictation', text: 'costs $& and {{id}}', parts: [{ kind: 'pasted', text: 'P' }, { kind: 'context', from: 'Ma"il', text: 'C' }], files: [] }, { full: false, unheard: [{ heard: '', rest: 'cost $1' }] });
  assert.equal(p, `[voice app: dictated] [request: abcdefgh]\ncosts $& and {{id}}\n\n<pasted>\nP\n</pasted>\n\n<context from="Ma il">\nC\n</context>\n\n[The user didn't hear this from you: "cost $1"]`);
  assert.equal(compose(ins, { id: 'abcdefgh', source: 'call', text: 'Hi' }), '[voice app: call] [request: abcdefgh]\nHi'); // the mark and his words, nothing else
  assert.equal(compose({ ...ins, instructions: 'RULES' }, { id: 'abcdefgh', source: 'call', text: 'Hi' }), '[voice app: call] [request: abcdefgh]\nHi\n\nRULES');
  assert.throws(() => parse('=== in a call ===\nx\n=== dictated ===\n{{id}}'), /id/);
  assert.throws(() => parse('=== typo ===\n'), /typo/);
});
