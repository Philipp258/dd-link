# Dictate & Delegate Link

The small service between the voice app [Dictate & Delegate](https://github.com/Philipp258/dictate-and-delegate) and your own agent.

The app records, writes down, reads aloud and inserts. It sends its text to one address and doesn't know what is behind it. This service is that address: it keeps one WebSocket open with the app, hands each message to your agent together with what the agent has to know, and sends the answer back sentence by sentence while it is being written. You install this one thing next to your agent; the agent needs no skill.

## Set it up

You need [Node.js](https://nodejs.org) 22.13 or newer on the machine your agent runs on (Linux or Mac).

```sh
git clone https://github.com/Philipp258/dd-link.git
cd dd-link
npm install --omit=dev
npm link                  # makes the command dd-link; without it, write: node src/cli.js …
dd-link setup
```

It asks which agent is behind it and how the app gets there, starts itself as a service (systemd, or launchd on a Mac, which is not tried yet), and shows a link and a QR code. Put the link into the app. That's all. (`npm link` may need `sudo`, depending on how Node was installed. The service itself doesn't need it.)

The same without questions:

```sh
dd-link setup --agent bb --chat thr_abc123 --address caddy --device Phone
dd-link setup --agent claude --folder ~/work --address funnel --device Phone
dd-link setup --agent command --command 'cat >> ~/notes.txt; echo Noted.' --plain --address local --device Mac
```

### The agent

| `--agent` | What is behind it |
|---|---|
| `bb` | A chat in [bb](https://getbb.app) on the same machine (`--chat thr_…`, the last part of its address). Hears of new text at once over bb's own realtime connection. |
| `claude` | Claude Code on its own, working in `--folder`. It must be signed in for the user the service runs as (`claude`, then `/login`). It can't ask you for permissions: give it what it may do with `--claude-args="--permission-mode acceptEdits"` or in the folder's settings. |
| `command` | Any program. It gets the message on its input; what it prints is the answer. With `--plain` it gets only your words, otherwise also what an agent has to know. |

Something else: [a connector is one small file](src/connectors/README.md).

### The address

The service itself only listens on its own machine. The app reaches it through one of these:

| | For | Costs | Account | Address | Who can read along |
|---|---|---|---|---|---|
| `--address caddy` | a server with a public IP and [Caddy](https://caddyserver.com/docs/install) installed as a service | free | none | stays the same: `link-….1-2-3-4.sslip.io` (or your own with `--host-name`) | nobody; only names go to sslip.io |
| `--address funnel` | a laptop or computer at home, with [Tailscale](https://tailscale.com/download) installed and signed in | free | Tailscale | stays the same: `machine.….ts.net` | nobody: Tailscale's relay passes it on encrypted, it is opened on your machine. The phone needs no Tailscale. |
| `--address https://…` | whatever you set up yourself in front of `127.0.0.1:8797` | | | | |
| `--address local` | an app on the same machine | free | none | `http://127.0.0.1:8797` | nobody |

`caddy` adds one block to `/etc/caddy/Caddyfile`, keeps a copy of the file beside it, and reloads Caddy; connections open through that Caddy at that moment can be cut. `funnel` asks you once, in the browser, to allow Funnel; it is marked as beta and has bandwidth limits without a published number.

Others that work with `--address https://…`, as of December 2026 from their own documentation:

- **cloudflared** without an account (`cloudflared tunnel --url http://127.0.0.1:8797`): free, good for a quick try. The address is a new one at each start, so the app needs a new link each time, and there is no promise that it stays up. With a fixed name it needs a domain of your own at Cloudflare. Cloudflare can read along.
- **ngrok** (`ngrok http 8797`): free with an account, one fixed address, 1 GB and 20,000 requests a month. ngrok can read along on the free plan.

A laptop that sleeps can't be reached. What you say then waits in the app.

## Day to day

```sh
dd-link status                 # is it running, is the agent there, what is open, what failed
dd-link log -f                 # what happened to each message (never its text)
dd-link device add "Mac"       # a link for another device; it works once
dd-link device list
dd-link device revoke "Phone"  # takes the key back; an open connection ends
dd-link setup --name "Ada"     # changes one thing, the rest stays
dd-link restart
dd-link remove                 # the service; its data stays
```

Everything lies in `~/.dd-link`: `config.json`, `instructions.txt`, `link.db` (messages and answers, 14 days) and `files/` (what came with messages, 14 days). `--dir` keeps a second one apart, for a second agent.

**What the agent is told** is in `~/.dd-link/instructions.txt`. Edit it as you like; a change counts from the next message on. The whole text goes along with the first message, again after the agent's context was summarised, when you changed it, and every 50 messages; otherwise only the one line at the end of each message.

**What you didn't hear.** When a call is over and something of an answer wasn't played, when an answer is ready while no call is on, or when the agent has news, the service runs the command you set with `--not-heard`. It gets one JSON line on its input:

```json
{"kind": "answer", "id": "…", "text": "…", "inserts": [{"title": null, "text": "…"}], "link": "https://…"}
```

`kind` is `answer`, `news`, `failed` or `device` (a device connected for the first time). `link` is what you gave with `--open`. The environment has `DD_KIND`, `DD_ID` and `DD_LINK`. A command that ends with an error is tried again for a day; `id` is the same then. Without a command the agent is told with your next message what you didn't hear, and **an answer to a dictation reaches you only if the app is open when it comes**. So set one if you dictate to your agent. For example, a notification on your phone through [ntfy](https://ntfy.sh) (choose a topic nobody can guess: whoever knows it can read along, and so can the server):

```sh
dd-link setup --not-heard "jq -r '.text' | curl -fsS -H 'Title: Your agent' --data-binary @- https://ntfy.sh/your-secret-topic"
```

 `--on-report` and `--on-data` work the same way for failure reports and technical data of the app.

**Meetings.** The app can write down a whole meeting and have your agent follow it: what was said goes to it every three minutes, it keeps one page of the meeting, and the app shows that page beside the transcript. With `bb` each meeting gets a chat of its own below the chat behind the address, with the same model and settings; with `claude` a conversation of its own; `command` can't do it. `--meetings usual` puts them into the usual chat instead (bb only), `--meetings off` doesn't offer them. What the agent is told is the part `=== meeting ===` of the instructions file; without that part meetings aren't offered. In it `{{page}}` is the file it writes, `{{user}}` and `{{title}}` come from the app, and a web address the agent leaves in the file `{{link}}` becomes the page's button "open". The pages stay in `~/.dd-link/meetings/` until you delete them. Other settings for the meeting chats of bb go into `config.json`: `"agent": {…, "meetingChat": {"model": "…", "reasoningLevel": "…", "serviceTier": "…", "permissionMode": "…"}}`.

## Security

Whoever has the link can talk to your agent, and your agent can do what it can do. The link works once, within 24 hours: the app gets its own key in exchange (192 random bits), which is shown nowhere and of which only the hash is stored. So a link that stays behind in a chat or on a screen opens nothing later. The first time a device connects, `--not-heard` gets `{"kind": "device", "text": "… is connected to your assistant now."}`; if that wasn't you, `dd-link device revoke`. Connections with a used-up, expired, unknown or revoked key are in the log and in `dd-link status`. Without a key every request gets the same empty `401`. The key is in no address line and in no log.

## Known gaps

- Used daily on Linux. On a Mac all tests were run and a message went through once, with the service started from its launchd file by hand; launchd itself wasn't tried.
- Most used with bb. The connector for Claude Code on its own is tested against a stand-in and was tried once with the real one: a call with a text to insert, news that came later, and an interrupted answer.
- If bb takes more than 20 seconds to accept a message and is restarted at that very moment, the agent can get it twice.
- A dictation can reach the agent up to about 25 minutes after it was said: up to 15 in the app without a connection, and up to 10 here while the agent can't be reached. The app shows it as waiting all that time. After a usage limit it waits as long as bb does (6 hours at most by default).
- After a limit bb may go on in a turn that something else began; everything the agent writes in it then counts as the answer.

## Building

```sh
npm test                                # everything, a minute or two
dd-link fake                            # a stand-in to build an app against (dd-link fake --help)
node tools/latency.js --chat thr_…      # how long a piece of an answer takes from a real bb chat to the app
node tools/behaves.js --link https://…  # what a real agent makes of the instructions
node tools/meeting.js bb thr_…          # a short meeting with a real agent (makes a chat below that one)
```

- [docs/PROTOCOL.md](docs/PROTOCOL.md): what the app and the service say to each other
- [docs/PRINCIPLES.md](docs/PRINCIPLES.md): what must always hold, and how it is checked
- `src/core.js` what becomes of a message, `src/server.js` the open door, `src/pieces.js` cutting answers into sentences, `src/meetings.js` whole meetings, `src/connectors/` the agents. All tests are in `test/`.
