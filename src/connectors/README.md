# What can be behind the service

A connector is one file with a default function `(options, {dir}) => connector`:

| Part | What it does |
|---|---|
| `start(agent)` | Begins to listen to the agent. `agent.open()` are the ids still owed an answer from before a restart. |
| `deliver(message)` | Hands over `message.prompt` (the text, with instructions and notes; `text`, `parts`, `files` are there separately too). Resolves once the agent has it; `{queued: true, why}` if it lies in the agent's own waiting line. Throws if not: with `sure: true` if it certainly didn't arrive (it is tried again), `permanent: true` if trying again can't help. Any other error: `find` decides. |
| `find(id)` | Did it arrive? `true` / `{queued}`, `false`, or `null` for "can't tell yet". |
| `withdraw(id)` | Takes a queued one back: `true` done, `false` the agent has it by now. |
| `stop()` | Stops listening. |
| `forgets` | `true` if the agent remembers nothing between messages: the instructions go along every time. |
| `meeting` | Optional: it can follow a whole meeting (below). |

It answers through `agent`:

- `agent.working(ids)`: it is on it.
- `agent.pause(ids, why, {kind: 'limit' | 'overload', who, until})`: it has them, stopped (a usage limit), and goes on by itself; `why` says when. The third part, if given, is said aloud once in a running call. Then `working` again, or `finish`.
- `agent.write(ids, piece, text)`: a piece of the answer, cut by `pieces()` from `../pieces.js`. `ids` are all messages this text answers. An empty list: news. So is a piece with `news: true`, which `pieces()` gives for what stood in `<tell>`: it goes to no message, and a turn that wrote nothing else ends with `why`. `text`: an id of the text the piece is from, if the agent can write several for one message (before and after using a tool, say); in a call only the first one is read aloud. A fourth argument, `joined`: those of `ids` for which it can't tell which text is the answer, because they came in while it was writing about something else; for them all are read.
- `agent.finish(ids)` or `agent.finish(ids, {why, again})`: complete, or no answer will come.
- `agent.forgot()`: the agent may have lost the instructions (its context was summarised).
- `agent.get/set(key)` keep what must survive a restart; `agent.tx(fn)` makes several of these one step.
- `agent.trouble(why)`, `agent.well()`: for the state its owner sees. `agent.log(kind, text)`.

`meeting`, if it has one:

- `deliver({id, meeting, title, prompt, conv, usual, dir})`: hands over `prompt` in the conversation `conv` (whatever `deliver` returned the last time as `{conv}`, null the first time; `usual`: in the usual conversation) and returns `{conv}` once the agent has it. Throws like `deliver` above. The agent writes the page into `dir`; everything else is done for you.
- `find({id, title, conv, tried, …})`: `{conv}` if it arrived (the text ends with `[message: <id>]`), else `false`.
- `link(conv, open)`: the address where this conversation can be read, or null.
- `follow(meeting, conv)`: optional; from then on it says how each turn in this conversation ended: `agent.meetingTurn(meeting)`, or `agent.meetingTurn(meeting, why)` if it stopped with an error. `agent.meetingForgot(meeting)`: its context was summarised.
- `agent.meetingLost(meeting, why)`: this conversation can't go on; the next part begins a new one.
