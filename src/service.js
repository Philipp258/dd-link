// Keeps the service running: systemd on Linux, launchd on a Mac.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));
const mac = process.platform === 'darwin';
const root = process.getuid?.() === 0;
const user = root ? [] : ['--user'];
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const quote = (s) => `"${String(s).replace(/(["\\%])/g, (c) => (c === '%' ? '%%' : '\\' + c))}"`;
const xml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

// What bb, its token and an owner's commands don't need. Not: a read-only home (commands may write there), a memory lock
// (Node compiles as it runs). A user's own systemd can't do these, so only for a service of the system.
const TIGHT = `NoNewPrivileges=yes
ProtectSystem=full
ProtectKernelModules=yes
ProtectKernelTunables=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
PrivateDevices=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
CapabilityBoundingSet=~CAP_SYS_ADMIN CAP_SYS_MODULE CAP_SYS_PTRACE CAP_SYS_BOOT CAP_SYS_RAWIO CAP_SYS_TIME CAP_NET_ADMIN CAP_NET_RAW CAP_BPF CAP_PERFMON
`;

export function service(name, dir) {
  const label = `app.${name}`;
  const file = mac ? path.join(os.homedir(), 'Library/LaunchAgents', label + '.plist') : path.join(root ? '/etc/systemd/system' : path.join(os.homedir(), '.config/systemd/user'), name + '.service');
  const log = path.join(dir, 'service.log');
  const target = mac ? `gui/${process.getuid()}` : null;
  // The commands an owner sets find what the user has in their own shell.
  const env = { PATH: process.env.PATH, HOME: os.homedir(), NODE_NO_WARNINGS: '1' };
  return {
    file,
    exists: () => fs.existsSync(file),
    /** tight: this service only talks to bb and runs the owner's small commands, so it needs less than an agent would. */
    install({ tight = false } = {}) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (mac) {
        const list = [process.execPath, CLI, 'run', '--dir', dir].map((a) => `<string>${xml(a)}</string>`).join('');
        const vars = Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('');
        fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${list}</array><key>EnvironmentVariables</key><dict>${vars}</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>5</integer><key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string></dict></plist>
`);
        spawnSync('launchctl', ['bootout', `${target}/${label}`], { stdio: 'ignore' });
        run('launchctl', ['bootstrap', target, file]);
        return;
      }
      fs.writeFileSync(file, `[Unit]
Description=Dictate & Delegate Link (${name})
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
ExecStart=${[process.execPath, CLI, 'run', '--dir', dir].map((a) => quote(a).replaceAll('$', '$$$$')).join(' ')}
${Object.entries(env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`).join('\n')}
Restart=always
RestartSec=2
TimeoutStopSec=15
UMask=0077
${tight && root ? TIGHT : ''}
[Install]
WantedBy=${root ? 'multi-user' : 'default'}.target
`);
      run('systemctl', [...user, 'daemon-reload']);
      run('systemctl', [...user, 'enable', name]);
      run('systemctl', [...user, 'restart', name]);
      // Without this a user's services end when the user logs out.
      if (!root) spawnSync('loginctl', ['enable-linger'], { stdio: 'ignore' });
    },
    restart: () => (mac ? run('launchctl', ['kickstart', '-k', `${target}/${label}`]) : run('systemctl', [...user, 'restart', name])),
    running() {
      if (mac) return /state = running/.test(spawnSync('launchctl', ['print', `${target}/${label}`], { encoding: 'utf8' }).stdout || '');
      return spawnSync('systemctl', [...user, 'is-active', name], { encoding: 'utf8' }).stdout?.trim() === 'active';
    },
    log(lines, follow) {
      const [cmd, args] = mac ? ['tail', ['-n', lines, ...(follow ? ['-f'] : []), log]] : ['journalctl', [...user, '-u', name, '-n', lines, '-o', 'cat', '--no-pager', ...(follow ? ['-f'] : [])]];
      return spawnSync(cmd, args, { stdio: 'inherit' }).status;
    },
    remove() {
      if (mac) spawnSync('launchctl', ['bootout', `${target}/${label}`], { stdio: 'ignore' });
      else spawnSync('systemctl', [...user, 'disable', '--now', name], { stdio: 'ignore' });
      fs.rmSync(file, { force: true });
      if (!mac) run('systemctl', [...user, 'daemon-reload']);
    },
  };
}
