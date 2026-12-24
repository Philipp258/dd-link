// One key per device. Only hashes are kept. What the owner sees is an invitation: a link with a key that works until the
// app has used the lasting one it gets in exchange (welcome.key), so no lasting key is ever shown anywhere.
import crypto from 'node:crypto';

export const hash = (key) => crypto.createHash('sha256').update(key).digest('hex');
const newKey = () => crypto.randomBytes(24).toString('base64url');
export const INVITED_MS = 24 * 3600_000;

/** A device with a lasting key at once: for tests and tools. */
export function addDevice(store, name) {
  const key = newKey();
  const r = store.run('insert into devices (name, hash, box, created) values (?,?,?,?)', name, hash(key), crypto.randomUUID(), Date.now());
  return { id: Number(r.lastInsertRowid), key };
}
export function invite(store, name, ms = INVITED_MS) {
  const d = addDevice(store, name);
  store.run('update devices set invited=? where id=?', Date.now() + ms, d.id);
  return d;
}

/** The device this key opens, `invitation` if it is one still open. The first use of a lasting key ends its invitation. */
export function findDevice(store, key) {
  const h = hash(key);
  const d = store.get('select * from devices where hash=? and revoked is null', h);
  if (d) return d.invited === null ? d : d.invited > Date.now() ? { ...d, invitation: true } : null;
  // An answer with the key can get lost, so several may be on their way; the first one used counts.
  const p = store.get('select * from devices where revoked is null and pending is not null and instr(pending, ?)', h);
  if (!p) return null;
  store.run('update devices set used=hash, hash=?, pending=null, invited=null where id=?', h, p.id);
  return { ...p, hash: h };
}
/** The lasting key for an app that came with an invitation. */
export function exchange(store, id) {
  const key = newKey();
  const { pending } = store.get('select pending from devices where id=?', id);
  store.run('update devices set pending=? where id=?', [...(pending ? pending.split(' ') : []), hash(key)].slice(-5).join(' '), id);
  return key;
}
/** What a key that opens nothing was, for the owner. */
export function whatWas(store, key) {
  const h = hash(key);
  const d = store.get('select * from devices where hash=? or used=? or (pending is not null and instr(pending, ?))', h, h, h);
  if (!d) return 'an unknown key';
  return `${d.revoked ? 'the key taken back from' : d.used === h ? 'the used-up link of' : 'the expired link of'} "${d.name}" (device ${d.id})`;
}

/** By number or name. Returns the names taken back. */
export function revokeDevice(store, which) {
  const list = store.all('select id, name from devices where revoked is null').filter((d) => String(d.id) === String(which) || d.name === which);
  for (const d of list) store.run('update devices set revoked=? where id=?', Date.now(), d.id);
  return list;
}
