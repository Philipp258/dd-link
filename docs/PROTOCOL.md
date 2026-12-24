# Protocol, version 1

Two sides: the **app** (one device) and the **service**. Everything runs over one WebSocket the app opens, except files.

- Address: `wss://<host>[/<path>]/v1/ws`. Header: `Authorization: Bearer <device key>`. Never the key in the address.
- What the user puts into the app is one link: `https://<host>[/<path>]/#<device key>`. The part after `#` never travels as an address.
- The same link with the scheme `dictate-delegate://` instead of `https://` opens the app (button and QR code where the service shows the link). The app shows the host and asks before it switches: any page could fire such a link.
- Wrong or missing key: HTTP 401 with an empty body, before the upgrade.
- Text frames, one JSON object each, field `t` says what it is. Unknown fields are ignored; an unknown `t` from the app is `refused`, from the service it is ignored and logged.
- Times (`at`) are unix milliseconds of the side that writes them.
- Plain `ws://`/`http://` is allowed only to the same machine (127.0.0.1, localhost).

## Opening

App, first frame: `{"t":"hello","v":1,"app":"android|mac","version":"…","device":"<name to show>","box":"<id or null>","after":<n>}`

Service: `{"t":"welcome","v":1,"box":"<id>","n":<newest number>,"name":"<what is behind it, to show>","open":"<https address or null>","accepts":["files","report","data","meeting"]}`

- `box` is the service's mailbox for this device. Same `box` as the app knows: everything after `after` follows at once. Another or none: the app starts at `n`, nothing old comes.
- `key` (optional, `"key":"<new device key>"`): the link was an invitation. The app stores this key in place of the one from the link before it does anything else, and uses it from its next connection on. The invitation works until the new key was used once, at most 24 hours, and is worthless afterwards: so a link that lay in a chat, a card or the clipboard opens nothing later. A used or expired one gets the same 401; the app says that a link works only once and that a new one is needed.
- `open` is a page where the conversation can be read, if there is one. The app only shows a button for it.
- Another major version: `{"t":"refused","why":"…","again":false}` and close with code 4400.
- A second connection with the same key replaces the first (closed with 4409; the app doesn't reconnect on that code by itself).

## App → service

Every frame has an `id` the app made (8 to 64 of `A-Za-z0-9_-`). It is answered with `got` or `refused`, and sent again with the same `id` after a drop, until one of the two came. Frames go out, and are handled, in the order they were made.

| Frame | Meaning |
|---|---|
| `{"t":"call","id","call":"<call id>","state":"started","at"}` | A hands-free call begins. |
| `{"t":"said","id","from":"call"\|"dictation","call":"<call id or null>","text","at","missed":[…],"parts":[…],"files":[…]}` | The user finished. `text` is what the user said and nothing else. |
| `{"t":"heard","id","ns":[…]}` | These items were read aloud to the end, or the user took them (inserted, copied, opened). |
| `{"t":"call","id","call","state":"ended","at","missed":[…]}` | The user hung up at `at`, however late this arrives. Last words go as a `said` before it. If the app was killed: `at` is null. |
| `{"t":"report","id","text","files":[…]}` | Something in the app failed, or the user sends its logs; for whoever looks after it. `files` (optional) as in `said`. |

- `{"t":"data","id","events":[…]}`, only if `accepts` has `data`: technical data of the app (times, sizes, kinds of errors; never text, audio or answers), in the form the app already uses. The service hands it to a command its owner set up (`onData`), or doesn't offer it. Nothing the user said ever waits for it.
- `missed`: `[{"n":<item>,"upTo":"<the words the user heard>"}]`. `upTo` holds all words the user heard from the item's beginning, `""` for none, `null` if unknown (the app was killed). Every `say` the app got for this call and that isn't in `heard` is listed once, in the next `said` or in the `ended`. A `say` of the call that is in neither when `ended` came didn't reach the user in time: the service counts it as not heard.
- A `said` the app couldn't hand over for 15 minutes, with no call on, waits in the app for their own Send. It can therefore come after its call's `ended`, with its old `id` and `call`: its answer is then for no running call.
- `parts` (optional): what belongs to the message without being said: `{"kind":"pasted","text"}`, `{"kind":"context","from":"<app>","text"}`.
- `files` (optional): `[{"file":"<id>","name","type"}]`, uploaded before with `PUT <address>/v1/files/<id>` (same header, body is the file, at most 90 MB; the same id again is fine). 201 when stored.

Answers: `{"t":"got","id"}` = it is on the service's disk, the app may let go of it. `{"t":"refused","id","why","again":true|false}` = it isn't; `again` says whether trying later can help.
After `failed`, sending the same words again needs a new `id`; after `refused` the old one may be used.

## Service → app

Items carry a number `n` that counts up by one per mailbox, and are kept until the app says it is past them (`hello.after`, or `{"t":"past","n"}`, which needs no answer) but at most 14 days.

| Item | Meaning |
|---|---|
| `{"n","t":"say","to":"<id>"\|null,"call":"<call id>"\|null,"text","at"}` | Read this aloud if that call is on; `call` null is never read aloud, so news during a call carries the call's id. A piece as soon as it is written; several may come for one message. `to` null: news nobody asked for just now. |
| `{"n","t":"insert","to","title"\|null,"text","at"}` | Text to insert, exactly as it is. `to` null: it came with news nobody asked for just now. |
| `{"n","t":"done","to","at"}` | The answer to this message is complete. |
| `{"n","t":"failed","to","why","again":true\|false,"at"}` | No (complete) answer will come, with the reason in words. |

Without a number, only while connected: `{"t":"state","to","what":"waiting"|"delivered"|"working","why":"…"|null}`: how far a message is (`waiting` = the agent can't be reached at the moment, it is being tried; or the agent has the message but pauses, e.g. at a usage limit, and goes on by itself: `why` says until when, and the answer comes then).

Every `said` ends in exactly one `done` or `failed`.

## Meetings

The app can write down a whole meeting and have the agent follow it. Only if `accepts` has `meeting`.

App → service (with `id`, answered like every frame):

| Frame | Meaning |
|---|---|
| `{"t":"meeting","id","meeting":"<meeting id>","state":"started","at","title","user":"<name or null>"}` | It begins. |
| `{"t":"transcript","id","meeting","part":<1, 2, …>,"text","now":true\|false,"at"}` | What was said since the last part, one paragraph per speaker turn ("Speaker A, 14:05: …"). Every 3 minutes, or at once when the user presses Send now (`now` true: the user wants something done about what was just said). |
| `{"t":"meeting","id","meeting","state":"ended","at"}` | It is over. The last part goes before it. |

Service → app:

| Item | Meaning |
|---|---|
| `{"n","t":"page","meeting","file":"<id>","size":<bytes>,"open":"<https address or null>","at"}` | The page the agent keeps of the meeting changed. The app fetches it with `GET <address>/v1/files/<id>` (same header; one HTML file, at most 2 MB), beside the connection, so it never holds up an answer. 404: a newer one is on its way. Only the newest per meeting is kept. `open`: where it, or the conversation about it, can be read outside the app. |
| `failed` with `to` = the id of a transcript part, or of `started` or `ended` | It didn't reach the agent, or the agent stopped before it was through with it (`why` says which). The app shows it and sends the part again with the next one, under a new id. For `ended`: the page wasn't finished; `ended` again under a new id lets the agent finish it. |
| `state` with `delivered` for a part, after a `failed` | The agent goes on: the app takes the error away. It may see a part twice. |

`text` may be empty with `now` (nothing new was said). Words still being spoken go as a last paragraph marked "(still speaking)" and come again in full with the next part. A part sent again after the end is followed by `ended` a second time.

Which conversation a meeting goes to is the service's to decide (its owner's setting: one of its own for each meeting, or the usual one). The page is shown in the app without access to anything of the app. A meeting keeps the connection open while it lasts; a call can run beside it.

## Playing

Which `say` plays is the app's decision (its principles 1 to 4): only while the user is quiet, only for the user's newest message or with `to` null, never later. The service sends them all and learns from `heard` and `missed` what became of them.

What the user hasn't heard when a call is over, and news while no call is on, is the service's to pass on: it hands it to whatever its owner set up for that (`notHeard` in its settings). The app shows no notifications.

If the app is gone in the middle of a call for some minutes, the service passes the unheard answers on and still sends them when the app is back in that call: someone driving can hear them, but not read a notification. It passes each item on once at most, whatever is reported about it later.

## Staying connected

- The app opens the connection when a recording or a call starts, so nothing waits for it after the user's stop. It holds it during a call, and otherwise until every message has its `done` or `failed` (10 minutes at most), not all day. While one is still missing after that, it looks once whenever its window or panel is opened, or the computer wakes.
- Both sides ping every 20 s and drop a connection that was silent for 45 s.
- The app reconnects at once, then after 1, 2, 5, 10 s, then every 10 s in a call; a change of network means at once. In a call its screen says that the connection is gone for as long as it is.
- A drop, a new address of the phone and a restart of the service look the same to the user: nothing.
