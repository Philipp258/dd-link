# What must always hold

Every change is checked against this list. The app's own principles (docs/PRINCIPLES.md in its repository) hold as well.

1. **The app knows nothing about what is behind the address.** It sends text somewhere; what is done with it isn't its business.
   Check: no bb, chat, thread or agent name in the protocol or in the app's code for this connection.
2. **A message says where it comes from; how the agent behaves is the agent's own.** The text for that is a file the owner gives the agent.
   Check: with the default settings a message holds only its mark, what the user said, and what they didn't hear. Setup says where that text is. Nothing is installed into the user's agent.
3. **One lasting connection, no asking again and again.** Asking costs time in every answer.
   Check: an answer reaches the app without the app asking for it.
4. **Nothing fails silently.**
   Check: every message ends as answered or as failed with a reason the app shows; the service's log says what happened to each.
5. **Nothing the user said is lost.** `got` is sent only once the message is on disk. A cut connection, a restart of either side or an agent that is down loses nothing.
6. **Nothing twice.** The same id counts once, across restarts.
7. **Nothing old by surprise.** A message that couldn't reach the agent within 10 minutes is given back as failed; only the user sends it again.
8. **Only someone with a key gets in.** Without one there is no answer that tells what this is. Keys are per device and can be taken back; they appear in no log and no address line.
