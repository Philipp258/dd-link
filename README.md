# dd-link

**Talk to Claude Code, or another agent of your own, from your phone or computer. You speak, it works on your machine, and you hear the answer.**

The talking happens in a voice app, [Dictate & Delegate](https://github.com/Philipp258/dictate-and-delegate) (Android, Mac, Windows and Linux; free and open source). The app writes down what you say and reads answers aloud, but it doesn't know any agent. dd-link is the missing piece between the two: a small service that runs next to your agent.

<p align="center">
<picture>
<source media="(prefers-color-scheme: dark)" srcset="docs/images/way-dark.svg">
<img src="docs/images/way-light.svg" width="620" alt="The voice app on your phone or computer sends what you say as text to dd-link on the machine your agent runs on. dd-link passes it to your agent and sends the answer back.">
</picture>
</p>

For example, you are out for a walk and say: *"Why did the export fail last night?"* Claude Code looks into it in your project folder at home. You hear the answer sentence by sentence, while it is still being written, and can talk over it.

There are three ways to talk to your agent in the app:

- **A call.** Hands-free: you talk, the answer is read aloud, you go on.
- **A dictation.** You say one thing in any app and send it to your agent. The answer comes when it is ready. If it is a text you asked for, an email say, the app offers to insert it where you are writing.
- **A meeting.** The app writes down a whole meeting, and your agent follows it and keeps a page about it.

Only text reaches dd-link. Your voice goes from the app to the speech provider you choose there.

## Set it up

You need:

- an agent on a Linux machine or a Mac: Claude Code, a chat in [bb](https://getbb.app) (a free app that runs coding agents as chats on your machine), or any program that reads text and prints an answer. It is used every day with bb on Linux; Claude Code alone and the Mac were tried once ([known gaps](#known-gaps)).
- [Node.js](https://nodejs.org) 22.13 or newer on that machine
- a way for your phone to reach it: [Tailscale](https://tailscale.com/download) (free) for a computer at home, or [Caddy](https://caddyserver.com/docs/install) on a server with a public address. Not needed if the app runs on the same machine.
- the [voice app](https://github.com/Philipp258/dictate-and-delegate) on your phone or computer. It needs your own keys at the model providers, which you pay per use.

**1. Install it** on the machine your agent runs on:

```sh
git clone https://github.com/Philipp258/dd-link.git
cd dd-link
npm install --omit=dev
npm link                  # makes the command dd-link; may need sudo
```

**2. Run `dd-link setup`.** It asks which agent you have and how your phone reaches this machine, starts itself as a service, and shows a link and a QR code. For Claude Code on a computer at home, the same without questions:

```sh
dd-link setup --agent claude --folder ~/my-project --address funnel --device Phone
```

**3. Tell your agent about the voice app:** put the text of [for-your-agent.md](for-your-agent.md) into its own instructions, for Claude Code into the `CLAUDE.md` of its folder. It says what your agent can't know by itself: that its answers are read aloud, and how to mark a text you want to insert.

**4. Put the link into the app:** Assistants → Connect an assistant, then paste it, or open or scan it on the phone. The app tries it at once and says what works. The link works once; another device gets its own.

**5. Try it.** Start a call in the app and ask your agent something. If nothing comes back, `dd-link status` says whether the agent is there and what failed.

**6. If you dictate to your agent,** you read its answers where your conversation with it is: [Where the answers are](#where-the-answers-are).

The two choices in step 2, in detail:

### The agent

| `--agent` | What is behind it |
|---|---|
| `bb` | A chat in [bb](https://getbb.app) on the same machine: `--chat thr_…`, which is the last part of the chat's web address. |
| `claude` | Claude Code on its own, working in `--folder`. It keeps one conversation going, apart from those in your terminal. It must be signed in for the user who runs `dd-link setup` (`claude`, then `/login`). It can't ask you for permissions, and what it isn't allowed is refused: say what it may do with `--claude-args="--permission-mode acceptEdits"` or in the folder's settings. |
| `command` | Any program. It gets the message on its input; what it prints is the answer. With `--plain` it gets only your words, otherwise also a mark that says [where it comes from](#what-your-agent-has-to-know). |

For another agent, you write [one small file](src/connectors/README.md).

```sh
dd-link setup --agent bb --chat thr_abc123 --address caddy --device Phone
dd-link setup --agent command --command 'cat >> ~/notes.txt; echo Noted.' --plain --address local --device Mac
```

(`--device` is a name of your choice for the first phone or computer.)

### The address

The service itself only listens on its own machine. The app reaches it through one of these:

- **`--address funnel`**, for a computer at home. Needs [Tailscale](https://tailscale.com/download) installed and signed in there (free, with an account); the phone needs no Tailscale. The address stays the same: `machine.….ts.net`. Nobody can read along: Tailscale's relay passes it on encrypted, and it is opened on your machine.
- **`--address caddy`**, for a server with a public IP address. Needs [Caddy](https://caddyserver.com/docs/install) installed as a service (free, no account). The address stays the same: `link-….1-2-3-4.sslip.io`, or your own with `--host-name`. Nobody can read along; the free name service sslip.io only turns the name into your IP address.
- **`--address local`**, for an app on the same machine: `http://127.0.0.1:8797`.
- **`--address https://…`**, for whatever you set up yourself in front of `127.0.0.1:8797`.

`caddy` adds one block to `/etc/caddy/Caddyfile`, keeps a copy of the file beside it, and reloads Caddy, so it needs the rights to do that (usually root; the service and the agent then run as root, too); connections open through that Caddy at that moment can be cut. `funnel` uses Tailscale's Funnel, which makes one port of your machine reachable from the internet. It asks you once, in the browser, to allow Funnel; it is marked as beta and has bandwidth limits without a published number.

Others that work with `--address https://…`, as of December 2026 from their own documentation:

- **cloudflared** without an account (`cloudflared tunnel --url http://127.0.0.1:8797`): free, good for a quick try. The address is a new one at each start, so the app needs a new link each time, and there is no promise that it stays up. With a fixed name it needs a domain of your own at Cloudflare. Cloudflare can read along.
- **ngrok** (`ngrok http 8797`): free with an account, one fixed address, 1 GB and 20,000 requests a month. ngrok can read along on the free plan.

A laptop that sleeps can't be reached. What you say then waits in the app. It goes out by itself if the machine is back within 15 minutes; after that the app asks you first.

## Day to day

```sh
dd-link status                 # is it running, is the agent there, what is open, what failed
dd-link log -f                 # what happened to each message (never its text)
dd-link device add "Mac"       # a link for another device; it works once
dd-link device list
dd-link device revoke "Phone"  # takes the key back; an open connection ends
dd-link setup --name "Ada"     # the agent's name in the app; run setup again to change one thing, the rest stays
dd-link restart
dd-link remove                 # the service; its data stays
```

Everything lies in `~/.dd-link`: `config.json`, `instructions.txt`, `link.db` (messages and answers, 14 days) and `files/` (what came with messages, 14 days). For a second agent, run a second dd-link with `--dir` and another folder.

### Talking with another chat (bb only)

During a call you can ask your agent to put you through to another chat in bb. From then on, what you say in this call goes to that chat, and its answers are read aloud. Ask that chat to bring you back, or hang up: the next call begins with the usual chat.

Your agent has to know how. Put this into its instructions, with the path to your dd-link:

> When the user wants to talk to another chat during a call, run `node …/dd-link/src/cli.js put-through thr_…` with that chat's id, and tell them in one sentence whom they are talking to now.

- The other chat gets `put-through.md` and `for-your-agent.md` with your first message, so it needs no preparation.
- Only the chat you are talking to is read aloud. What the usual chat writes meanwhile stands in its conversation.
- While you are through, the other chat's answers don't notify its parent chat in bb. When you have left, it is asked for a summary for the usual chat, if you said something to it.
- Dictations always go to the usual chat.

### What your agent has to know

A message only says where it comes from: it begins with `[voice app: call]` or `[voice app: dictated]` and an id, and in a call tells what you didn't hear of the last answers. How to answer belongs in your agent's own instructions (`CLAUDE.md`, a skill, a system prompt): [for-your-agent.md](for-your-agent.md) is a text for that. Without it answers arrive all the same, but the agent doesn't know that they are read aloud, and texts to insert and later news don't work. If your agent has no place for it, paste the text into `~/.dd-link/instructions.txt` under a line `=== instructions ===`: then it goes along with the first message, again after the agent's context was summarised, when you changed it, and every 50 messages. A setup from before 25 December 2026 has it there already, and it still goes along; only the mark now stands at the beginning of a message, where that text says "at its end".

### Where the answers are

In a call they are read aloud: one answer to each thing you say, the first text the agent writes after it. What it adds later, or writes because something else has finished, isn't read, so that you can stay on one point; the agent is told with your next message and can bring it up then. Outside a call, answers stand in your conversation with the agent (a chat in bb; for Claude Code `dd-link status` shows the command that opens it; a program of your own keeps them wherever it does), and so does what the agent writes later, when something it started has finished. A text to insert that answers your message is also offered in the app while that is open. Neither the app nor dd-link notifies you of answers.

What you still hadn't heard when a call ended stands there, too, and your agent is told what it was with your first message of the next call.

If something goes wrong, you can be told: `--on-problem` sets a command that runs when a message got no answer while the app isn't connected, and when a device connected for the first time. It gets one JSON line on its input:

```json
{"kind": "failed", "id": "…", "text": "why", "said": "what you said", "again": true, "inserts": [], "link": "https://…"}
```

`kind` is `failed` or `device`. `link` is the web page where the conversation can be read, if you gave one with `--open`. The environment has `DD_KIND`, `DD_ID` and `DD_LINK`. A command that ends with an error is tried again for a day; `id` is the same then. Without one, a message without an answer shows in the app and in `dd-link status`. In a setup from before 25 December 2026 the command is called `notHeard`; it goes on working, for these two kinds only.

The app can also report its own failures, and send technical data about its speed (never text or audio). `--on-report` and `--on-data` set a command for each, in the same way. Without one, reports only go into the log and the technical data isn't sent.

### Meetings

The app can write down a whole meeting and have your agent follow it: what was said goes to it every three minutes, it keeps one page of the meeting, and the app shows that page beside the transcript. With `bb` each meeting gets a chat of its own below the chat you chose, with the same model and settings; with `claude` a conversation of its own; `command` can't do it. `--meetings usual` puts them into the usual chat instead (bb only), `--meetings off` doesn't offer them. What the agent is told is the part `=== meeting ===` of the instructions file; without that part meetings aren't offered. In it `{{page}}` is the file it writes, `{{user}}` and `{{title}}` come from the app, and a web address the agent leaves in the file `{{link}}` becomes the page's button "open". The pages stay in `~/.dd-link/meetings/` until you delete them. Other settings for the meeting chats of bb go into `config.json`: `"agent": {…, "meetingChat": {"model": "…", "reasoningLevel": "…", "serviceTier": "…", "permissionMode": "…"}}`.

## Security

Whoever has the link can talk to your agent, and your agent can do what it can do. The link works once, within 24 hours: the app gets its own key in exchange (192 random bits), which is shown nowhere and of which only the hash is stored. So a link that stays behind in a chat or on a screen opens nothing later. The first time a device connects, `--on-problem` gets `{"kind": "device", "text": "… is connected to your assistant now."}`; if that wasn't you, `dd-link device revoke`. Connections with a used-up, expired, unknown or revoked key are in the log and in `dd-link status`. Without a key every request gets the same empty `401`. The key is in no address line and in no log.

## Known gaps

- Used daily on Linux. On a Mac all tests were run and a message went through once, with the service started from its launchd file by hand; launchd itself wasn't tried.
- Most used with bb. The connector for Claude Code on its own has automatic tests against a simulated Claude Code and was tried once with the real one: a call with a text to insert, news that came later, and an interrupted answer.
- If bb takes more than 20 seconds to accept a message and is restarted at that very moment, the agent can get it twice.
- A dictation can reach the agent up to about 25 minutes after it was said: up to 15 in the app without a connection, and up to 10 here while the agent can't be reached. The app shows it as waiting all that time. After a usage limit it waits as long as bb does (6 hours at most by default).
- With bb, after a usage limit, the agent may answer you together with something else it was doing; all it writes then counts as the answer to you.

## Building

```sh
npm test                                # everything, a minute or two
dd-link fake                            # a stand-in to build an app against (dd-link fake --help)
node tools/latency.js --chat thr_…      # how long a piece of an answer takes from a real bb chat to the app
node tools/behaves.js --link https://…  # what a real agent makes of for-your-agent.md
node tools/meeting.js bb thr_…          # a short meeting with a real agent (makes a chat below that one)
```

- [docs/PROTOCOL.md](docs/PROTOCOL.md): what the app and the service say to each other
- [docs/PRINCIPLES.md](docs/PRINCIPLES.md): what must always hold, and how it is checked
- `src/core.js` what becomes of a message, `src/server.js` the open door, `src/pieces.js` cutting answers into sentences, `src/meetings.js` whole meetings, `src/connectors/` the agents. All tests are in `test/`.
