// How the app reaches this machine from outside. The service itself only ever listens on 127.0.0.1.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';

export const has = (cmd) => {
  try {
    execFileSync('/bin/sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 });
const said = (ex) => String(ex.stderr || ex.stdout || ex.message).trim();

/** An IPv4 address of this machine that is reachable from the internet, or null (at home, behind a router). */
export function publicIp() {
  const closed = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|198\.1[89]\.|0\.)/;
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !closed.test(a.address)) return a.address;
  return null;
}

const CADDYFILE = '/etc/caddy/Caddyfile';
const begin = (host) => `# dd-link: ${host}`;

/**
 * Caddy in front, with a certificate it gets by itself. The name comes from sslip.io, a free name service that needs no
 * account: <word>.<a-b-c-d>.sslip.io always is a.b.c.d. Only names go there, no content.
 */
export function caddyAddress({ port, ip = publicIp(), host = null, file = CADDYFILE, reload = true }) {
  if (!host && !ip) throw new Error('This machine has no public IP address of its own; use --address funnel, or --address https://… for a way you set up yourself.');
  if (!has('caddy')) throw new Error('Caddy is not installed. It is free: https://caddyserver.com/docs/install . Install it as a service, then run this again.');
  if (!fs.existsSync(file)) throw new Error(`Caddy has no ${file}. Set Caddy up as a service first, or put this there yourself:\n${host || 'NAME'} {\n\treverse_proxy 127.0.0.1:${port}\n}`);
  const before = fs.readFileSync(file, 'utf8');
  const old = new RegExp(`# dd-link: (\\S+)\\n\\S+ \\{\\n\\treverse_proxy 127\\.0\\.0\\.1:${port}\\n\\}`).exec(before);
  if (old && (!host || host === old[1])) return { url: `https://${old[1]}`, changed: false };
  host ||= `link-${crypto.randomBytes(3).toString('hex')}.${ip.replaceAll('.', '-')}.sslip.io`;
  const backup = `${file}.before-dd-link-${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}`;
  fs.copyFileSync(file, backup);
  fs.writeFileSync(file, `${before.trimEnd()}\n\n${begin(host)}\n${host} {\n\treverse_proxy 127.0.0.1:${port}\n}\n`);
  try {
    run('caddy', ['validate', '--config', file, '--adapter', 'caddyfile']);
    if (reload) run('systemctl', ['reload', 'caddy']);
  } catch (ex) {
    fs.copyFileSync(backup, file);
    throw new Error(`Caddy didn't take the change, so it was undone: ${said(ex).slice(-400)}`);
  }
  return { url: `https://${host}`, changed: true, backup };
}

/**
 * Tailscale Funnel, for a machine at home: free, a fixed name, and encrypted up to this machine, so Tailscale's relay
 * can't read along. The phone needs no Tailscale.
 */
export function funnelAddress({ port }) {
  if (!has('tailscale')) throw new Error('Tailscale is not installed: https://tailscale.com/download . Install it, sign in (free), then run this again.');
  let name;
  try {
    name = JSON.parse(run('tailscale', ['status', '--json'])).Self.DNSName.replace(/\.$/, '');
  } catch (ex) {
    throw new Error(`Tailscale isn't running or not signed in ("tailscale up"): ${said(ex)}`);
  }
  let taken = {};
  try {
    taken = JSON.parse(run('tailscale', ['funnel', 'status', '--json'])).Web || {};
  } catch {} // nothing served yet
  const isOurs = (v) => Object.values(v.Handlers || {}).some((h) => h.Proxy === `http://127.0.0.1:${port}`);
  const at = (p) => `${name}:${p}`;
  let out = [443, 8443, 10000].find((p) => taken[at(p)] && isOurs(taken[at(p)]));
  if (!out) {
    out = [443, 8443, 10000].find((p) => !taken[at(p)]); // never over something that is there already
    if (!out) throw new Error('All three ports Funnel can use (443, 8443, 10000) are taken on this machine.');
    try {
      run('tailscale', ['funnel', '--bg', `--https=${out}`, `http://127.0.0.1:${port}`]);
    } catch (ex) {
      throw new Error(`Funnel could not be switched on. If there is an address below, open it once, allow Funnel, and run this again.\n${said(ex)}`);
    }
  }
  return { url: `https://${name}${out === 443 ? '' : ':' + out}`, changed: true };
}
