#!/usr/bin/env node
process.removeAllListeners('warning'); // node:sqlite calls itself experimental on every start
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';

const HELP = `dd-link: the service between the voice app Dictate & Delegate and your agent

  dd-link setup            sets everything up, starts the service and shows the link for the app. Asks what it needs.
      --agent bb|claude|command
        bb:      --chat thr_…  [--bb-server http://127.0.0.1:38886] [--bb-token-file …]
        claude:  --folder <where it works>  [--model …] [--claude-args="…"]
        command: --command "…"  [--plain]   (gets the message on its input, prints the answer; --plain: your words only)
      --address caddy|funnel|local|https://…    how the app gets here (see README); [--host-name …] for caddy
      --name "…"           what the app shows     --open https://…   page where the conversation can be read
      --on-problem "…"     command that is told when a message got no answer or a new device connected (JSON on its input)
      --on-report "…"      command that gets failure reports of the app      --on-data "…"   its technical data
      --meetings own|usual|off   a meeting the app writes down: a conversation of its own each (default), the usual one (bb only), or not offered
      --instructions <file>   your own text for the agent (default: a copy you can edit in the folder below)
      --device "…"         name of the first device  --port 8797        --no-service   don't install a service
  dd-link device add "<name>" | list | revoke <number or name>      add shows a link that works once, within 24 hours
  dd-link status           is it running, is the agent there, what is open, what failed
  dd-link log [-f] [-n 100]
  dd-link restart | remove
  dd-link run              in the foreground
  dd-link fake [--help]    a stand-in for building and testing apps

  --dir <folder> keeps several apart (default ~/.dd-link). Run setup again to change something: what you don't name stays.`;

const [cmd = 'help', ...rest] = process.argv.slice(2);
const text = { type: 'string' };
const yes = { type: 'boolean' };
const fail = (why) => {
  console.error(why);
  process.exit(1);
};

if (cmd === 'fake' || cmd === '--fake') {
  const { runFake, FAKE_HELP } = await import('./fake.js');
  const { values } = parseArgs({ args: rest, options: { port: text, key: text, dir: text, quiet: yes, help: yes } });
  if (values.help) console.log(FAKE_HELP);
  else {
    const f = await runFake({ ...values, port: Number(values.port ?? 8790) });
    console.log(`Stand-in at http://127.0.0.1:${f.port}/#${f.key}   (ws://127.0.0.1:${f.port}/v1/ws)   data: ${f.dir}\nThe same as an invitation, which works once: ${f.invite()}\nType "help" for what it can do.`);
  }
} else {
  let v;
  let words;
  try {
    ({ values: v, positionals: words } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        dir: text, agent: text, chat: text, 'bb-server': text, 'bb-token-file': text, folder: text, model: text, 'claude-args': text, command: text, plain: yes, address: text, 'host-name': text,
        name: text, open: text, 'on-problem': text, 'on-report': text, 'on-data': text, meetings: text, instructions: text, device: text, port: text, 'no-service': yes, follow: { type: 'boolean', short: 'f' }, lines: { type: 'string', short: 'n', default: '100' },
      },
    }));
  } catch (ex) {
    fail(`${ex.message}\n\n${HELP}`);
  }
  const dir = path.resolve(v.dir || path.join(os.homedir(), '.dd-link'));
  const configFile = path.join(dir, 'config.json');
  const config = () => (fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : fail(`Nothing is set up in ${dir}. Begin with: dd-link setup`));
  const { service } = await import('./service.js');
  const serviceName = path.basename(dir).replace(/^\.+/, '').replace(/[^\w-]/g, '-') || 'dd-link';
  const svc = service(serviceName, dir);
  const { openStore } = await import('./store.js');
  const withStore = async (fn) => {
    const s = openStore(path.join(dir, 'link.db'));
    try {
      return await fn(s);
    } finally {
      s.close();
    }
  };
  const showLink = async (c, name) => {
    const { invite } = await import('./keys.js');
    const { key, id } = await withStore((s) => invite(s, name));
    const link = `${c.address}/#${key}`;
    const qr = (await import('qrcode-terminal')).default;
    console.log(`\nThe link for "${name}" (device ${id}). It works once, within 24 hours: the app gets its own key for it, which is shown nowhere. Until then, whoever has the link can talk to your agent.\n\n  ${link}\n\nPaste it in the app, or scan this with the phone:\n`);
    qr.generate(link.replace(/^https?:/, 'dictate-delegate:'), { small: true }, (t) => console.log(t));
  };

  if (cmd === 'setup') await setup();
  else if (cmd === 'run') await runService();
  else if (cmd === 'device' || cmd === 'devices') await devices();
  else if (cmd === 'status') await status();
  else if (cmd === 'log') process.exitCode = svc.log(v.lines, v.follow);
  else if (cmd === 'restart') config(), svc.restart(), console.log('Restarted.');
  else if (cmd === 'remove') {
    svc.remove();
    console.log(`The service is stopped and removed. Its data stays in ${dir}; its address (${config().address}) stays set up in ${config().via === 'funnel' ? 'Tailscale ("tailscale funnel status")' : config().via === 'caddy' ? '/etc/caddy/Caddyfile' : 'whatever you use for it'}.`);
  } else if (['help', '--help', '-h'].includes(cmd)) console.log(HELP);
  else fail(`"${cmd}" doesn't exist.\n\n${HELP}`);

  async function setup() {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : null;
    const tty = process.stdin.isTTY && process.stdout.isTTY;
    const rl = tty && readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = async (question, flag, other = null) => {
      if (!rl) return other ?? fail(`${flag} is missing.`);
      const a = (await rl.question(`${question}${other ? ` [${other}]` : ''}: `)).trim() || other;
      return a || ask(question, flag, other);
    };
    const c = { port: 8797, ...old };
    const kind = v.agent || old?.agent?.kind || (await ask('Which agent is behind it: bb (a chat in bb), claude (Claude Code on its own) or command (any program)?', '--agent'));
    const was = old?.agent?.kind === kind ? old.agent : {};
    if (kind === 'bb') {
      const { findBb } = await import('./connectors/bb.js');
      const found = findBb();
      c.agent = { kind, chat: v.chat || was.chat || (await ask('The chat (thr_…, in its address in bb)', '--chat')), server: v['bb-server'] || was.server || found.server, tokenFile: v['bb-token-file'] || was.tokenFile || found.tokenFile };
      if (!/^thr_[a-z0-9]+$/.test(c.agent.chat)) fail(`"${c.agent.chat}" is no chat of bb: it looks like thr_…`);
    } else if (kind === 'claude') {
      c.agent = { kind, folder: path.resolve(v.folder || was.folder || (await ask('The folder Claude Code works in', '--folder', process.cwd()))), model: v.model ?? was.model ?? null, args: v['claude-args'] ? v['claude-args'].split(/\s+/).filter(Boolean) : was.args || [] };
      if (!fs.existsSync(c.agent.folder)) fail(`There is no folder ${c.agent.folder}.`);
      const { spawnSync } = await import('node:child_process');
      const has = spawnSync('claude', ['--version'], { stdio: 'ignore', timeout: 15000 });
      if (has.error || has.status) console.error('Careful: the command `claude` was not found or does not run here. Without it no message gets an answer.');
      else if (/"loggedIn":\s*false/.test(spawnSync('claude', ['auth', 'status'], { encoding: 'utf8', timeout: 15000 }).stdout || '')) console.error('Careful: Claude Code says it is not signed in for this user. Run `claude`, then /login; until then every message fails.');
    } else if (kind === 'command') c.agent = { kind, command: v.command || was.command || (await ask('The command', '--command')), plain: v.plain ?? was.plain ?? false };
    else fail(`"${kind}" is no agent this service knows: bb, claude or command.`);
    // A name nobody chose goes with the agent: after a change of agent the app must not show the old one's.
    const usual = { bb: 'bb', claude: 'Claude Code', command: 'Command' };
    c.name = v.name ?? (c.name && c.name !== usual[old?.agent?.kind] ? c.name : usual[kind]);
    for (const [flag, k] of [['open', 'open'], ['on-problem', 'onProblem'], ['on-report', 'onReport'], ['on-data', 'onData']]) if (v[flag] !== undefined) c[k] = v[flag] || null;
    if (v['on-problem'] !== undefined) delete c.notHeard;
    if (v.meetings) c.meetings = ['own', 'usual', 'off'].includes(v.meetings) ? v.meetings : fail('--meetings is own, usual or off.');
    if (c.meetings === 'usual' && kind !== 'bb') fail('--meetings usual exists only with bb.');
    if (v.port) c.port = Number(v.port);
    if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) fail('--port is no port.');
    const { DEFAULT_FILE, FOR_AGENT, parse } = await import('./instructions.js');
    let sends;
    if (v.instructions) c.instructions = path.resolve(v.instructions);
    else if (!c.instructions) {
      c.instructions = path.join(dir, 'instructions.txt');
      if (!fs.existsSync(c.instructions)) fs.copyFileSync(DEFAULT_FILE, c.instructions);
    }
    try {
      sends = parse(fs.readFileSync(c.instructions, 'utf8')).instructions;
    } catch (ex) {
      fail(`The instructions (${c.instructions}) can't be used: ${ex.message}`);
    }
    const address = await import('./address.js');
    let way = v.address || (c.address ? null : await ask('How does the app get here: caddy (this machine has a public address), funnel (a machine at home), local (only this machine), or an https:// address you set up yourself?', '--address', address.publicIp() ? 'caddy' : 'funnel'));
    // The service first, then the way to it.
    const save = () => (fs.writeFileSync(configFile + '.new', JSON.stringify(c, null, 2) + '\n', { mode: 0o600 }), fs.renameSync(configFile + '.new', configFile));
    save();
    try {
      if (way === 'caddy') {
        const r = address.caddyAddress({ port: c.port, host: v['host-name'] || null });
        c.address = r.url;
        if (r.changed) console.log(`Caddy now serves ${r.url} (its old settings: ${r.backup}).`);
      } else if (way === 'funnel') c.address = address.funnelAddress({ port: c.port }).url;
      else if (way === 'local') c.address = `http://127.0.0.1:${c.port}`;
      else if (way) c.address = /^https:\/\/[^\s#?]+$/.test(way) ? way.replace(/\/+$/, '') : fail(`"${way}" is none of caddy, funnel, local or an https:// address.`);
    } catch (ex) {
      fail(ex.message);
    }
    if (way) c.via = way.startsWith('https:') ? 'own' : way;
    save();
    if (!v['no-service']) {
      try {
        svc.install({ tight: kind === 'bb' });
      } catch (ex) {
        fail(`The service could not be installed: ${String(ex.stderr || ex.message).trim()}\nWithout one: dd-link run --dir ${dir}`);
      }
      const ok = await reachable(c);
      console.log(ok === true ? `The service runs and is reachable at ${c.address}.` : `The service is installed, but it can't be reached at ${c.address} yet: ${ok}\nA new address can take a minute to get its certificate. Look again with: dd-link status`);
    } else console.log(`Set up. Start it with: dd-link run --dir ${dir}`);
    if (v.device || !(await withStore((s) => s.get('select id from devices where revoked is null')))) await showLink(c, v.device || (rl ? await ask('A name for the first device', '--device', 'Phone') : 'Phone'));
    if (!c.onProblem && !c.notHeard) console.log('No --on-problem command is set: that a message got no answer is shown in the app and by `dd-link status` only.');
    console.log(sends ? `What your agent is told: ${c.instructions} (edit it as you like)` : `Your agent doesn't know the voice app yet: put the text of ${FOR_AGENT} into its own instructions. Until then it doesn't know that its answers are read aloud, and texts to insert and later news don't work.`);
    if (rl) rl.close();
  }

  /** true, or why not. Without a key the service answers 401 and nothing else, so that is the sign. */
  async function reachable(c, tries = 20) {
    let why = '';
    for (let i = 0; i < tries; i++) {
      try {
        const r = await fetch(c.address + '/v1/ws', { signal: AbortSignal.timeout(5000) });
        if (r.status === 401) return true;
        why = `it answers with HTTP ${r.status}`;
      } catch (ex) {
        why = ex.cause?.message || ex.message;
      }
      if (i < tries - 1) await new Promise((ok) => setTimeout(ok, 1000));
    }
    return why;
  }

  async function runService() {
    const c = config();
    const { startLink } = await import('./link.js');
    const make = (await import(`./connectors/${c.agent.kind}.js`)).default;
    const log = (kind, t) => console.log(`${new Date().toISOString()} ${kind === 'error' ? 'ERROR' : kind}: ${t}`);
    let link;
    try {
      // notHeard: what onProblem was called in settings from before 25 December 2026.
      link = await startLink({ dir, port: c.port, connector: make(c.agent), name: c.name, open: c.open || null, commands: { onProblem: c.onProblem || c.notHeard, onReport: c.onReport, onData: c.onData }, instructions: c.instructions, meetings: c.meetings, log });
    } catch (ex) {
      log('error', `could not start: ${ex.code === 'EADDRINUSE' ? `port ${c.port} is in use, maybe by another one of these` : ex.message}`);
      process.exit(1);
    }
    log('service', `ready on 127.0.0.1:${link.port} for ${c.address}, agent: ${c.agent.kind}`);
    let stopping = false;
    for (const s of ['SIGTERM', 'SIGINT'])
      process.on(s, async () => {
        if (stopping) return;
        stopping = true;
        log('service', 'stops');
        setTimeout(() => process.exit(0), 8000).unref();
        await link.stop();
        process.exit(0);
      });
  }

  async function devices() {
    const c = config();
    const [what = 'list', name] = words;
    if (what === 'add') await showLink(c, name || fail('A name is missing: dd-link device add "Phone"'));
    else if (what === 'revoke') {
      const { revokeDevice } = await import('./keys.js');
      const gone = await withStore((s) => revokeDevice(s, name));
      if (!gone.length) fail(`There is no device "${name}". See: dd-link device list`);
      console.log(`Taken back: ${gone.map((d) => `${d.id} ${d.name}`).join(', ')}. Its connection ends within a second or two.`);
    } else if (what === 'list') await withStore((s) => list(s));
    else fail(`dd-link device add|list|revoke`);
  }
  function when(t) {
    return t ? new Date(t).toLocaleString('sv-SE') : 'never';
  }
  function list(s) {
    for (const d of s.all('select * from devices order by id')) console.log(`  ${d.id}  ${d.name}${d.shown && d.shown !== d.name ? ` (${d.shown})` : ''}  ${d.app || ''} ${d.version || ''}  last here: ${when(d.seen)}${d.revoked ? '  TAKEN BACK' : d.invited ? (d.invited > Date.now() ? `  its link works until ${when(d.invited)}` : '  its link has EXPIRED, unused') : ''}`);
  }
  async function status() {
    const c = config();
    const running = svc.running();
    const at = await reachable(c, 1);
    let bad = !running || at !== true;
    console.log(`Service:  ${running ? 'running' : 'NOT running'} (${serviceName})\nAddress:  ${c.address}  ${at === true ? 'reachable' : `NOT reachable: ${at}`}`);
    await withStore((s) => {
      const h = s.getKv('health');
      console.log(`Agent:    ${c.agent.kind}${c.agent.chat ? ' ' + c.agent.chat : ''}  ${!h ? 'not tried yet' : h.ok ? `reachable since ${when(h.since)}` : `NOT reachable since ${when(h.since)}: ${h.why}`}`);
      const { session } = (c.agent.kind === 'claude' && s.getKv('agent.claude')) || {};
      if (session) console.log(`          read it: cd ${c.agent.folder} && claude --resume ${session}`);
      if (h && !h.ok) bad = true;
      const open = s.all("select id, state, why, received from messages where state not in ('done','failed') order by seq");
      console.log(`Open:     ${open.length ? '' : 'nothing'}`);
      for (const m of open) console.log(`  ${m.id}  ${m.state} since ${when(m.received)}${m.why ? ': ' + m.why : ''}`);
      if (s.get("select name from sqlite_master where name='meeting_parts'"))
        for (const p of s.all("select m.title, p.kind, p.part, p.received, p.why from meeting_parts p join meetings m on m.id=p.meeting where p.state in ('new','sending') order by p.seq"))
          console.log(`  ${p.title}: ${p.kind === 'part' ? 'part ' + (p.part ?? '') : p.kind} since ${when(p.received)}${p.why ? ': ' + p.why : ''}`), p.why && (bad = true);
      if (s.all('pragma table_info(meetings)').some((c) => c.name === 'stopped'))
        for (const m of s.all("select title, stopped from meetings where state='on' and stopped is not null")) console.log(`  ${m.title}: ${m.stopped}`), (bad = true);
      const failed = s.all("select id, why, finished from messages where state='failed' order by seq desc limit 5");
      if (failed.length) console.log('Last failed:');
      for (const m of failed) console.log(`  ${m.id}  ${when(m.finished)}: ${m.why}`);
      const stuck = s.all("select kind, id, state, tries, why from notices where state='failed' or tries>0 and state='open' order by seq desc limit 5");
      if (stuck.length) console.log('Your commands had trouble with:'), (bad = true);
      for (const n of stuck) console.log(`  ${n.kind} ${n.id}: ${n.state === 'failed' ? 'given up' : 'is tried again'} after ${n.tries} tries: ${n.why}`);
      console.log('Devices:');
      list(s);
      const refused = Object.entries(s.getKv('refused', {})).sort((a, b) => b[1].last - a[1].last);
      if (refused.length) console.log('Refused connections:');
      for (const [what, r] of refused.slice(0, 5)) console.log(`  with ${what}: ${r.count}, the last ${when(r.last)}${r.from ? ` from ${r.from}` : ''}`);
    });
    if (bad) process.exitCode = 1;
  }
}
