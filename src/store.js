// Everything that must survive a restart, in one SQLite file. Each change is on the disk before the call returns
// (synchronous=FULL), and what belongs together changes together (tx).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
create table if not exists devices (id integer primary key, name text not null, hash text not null unique, box text not null,
  n integer not null default 0, past integer not null default 0, app text, version text, shown text, created integer not null, seen integer, revoked integer);
create table if not exists frames (id text primary key, device integer not null, at integer not null);
create table if not exists calls (device integer not null, id text not null, state text not null, at integer not null, primary key (device, id));
create table if not exists messages (seq integer primary key autoincrement, id text not null unique, device integer not null, call text, source text not null,
  text text not null, at integer, received integer not null, parts text not null, files text not null, state text not null, tried integer, finished integer, why text);
create index if not exists messages_state on messages (state);
create table if not exists items (device integer not null, n integer not null, t text not null, msg text, call text, frame text not null,
  raw text, title text, grp text, fate text, upto text, at integer not null, primary key (device, n));
create index if not exists items_fate on items (fate);
create index if not exists items_msg on items (msg);
create index if not exists items_grp on items (grp);
-- The newest page of each meeting: the app fetches it (server.js), its item only says that there is one.
create table if not exists pages (file text primary key, meeting text not null, device integer not null, html text not null, at integer not null);
create table if not exists notices (seq integer primary key autoincrement, id text not null, kind text not null, body text not null, at integer not null,
  tries integer not null default 0, next integer not null, state text not null, why text);
create table if not exists kv (k text primary key, v text not null);
`;

export function openStore(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode=wal; pragma synchronous=full; pragma busy_timeout=5000;');
  db.exec(SCHEMA);
  // invited: until when its link works (null: it has its lasting key). pending: hashes of the lasting keys given out for
  // that link and not used yet. used: hash of the link's key, once it was exchanged.
  const has = new Set(db.prepare('pragma table_info(devices)').all().map((c) => c.name));
  for (const [c, type] of [['invited', 'integer'], ['pending', 'text'], ['used', 'text']]) if (!has.has(c)) db.exec(`alter table devices add column ${c} ${type}`);
  if (file !== ':memory:') fs.chmodSync(file, 0o600);
  const ready = new Map();
  const q = (sql) => {
    let s = ready.get(sql);
    if (!s) ready.set(sql, (s = db.prepare(sql)));
    return s;
  };
  let depth = 0;
  return {
    run: (sql, ...a) => q(sql).run(...a),
    get: (sql, ...a) => q(sql).get(...a),
    exec: (sql) => db.exec(sql),
    all: (sql, ...a) => q(sql).all(...a),
    /** All or nothing. Inside another one it simply belongs to that. */
    tx(fn) {
      if (depth) return fn();
      db.exec('begin immediate');
      depth++;
      try {
        const r = fn();
        db.exec('commit');
        return r;
      } catch (ex) {
        db.exec('rollback');
        throw ex;
      } finally {
        depth--;
      }
    },
    getKv(k, other = null) {
      const r = q('select v from kv where k=?').get(k);
      return r ? JSON.parse(r.v) : other;
    },
    setKv(k, v) {
      q('insert into kv (k,v) values (?,?) on conflict(k) do update set v=excluded.v').run(k, JSON.stringify(v));
    },
    close: () => db.close(),
  };
}
