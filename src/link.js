// The whole service in one place: store, core, server and the agent behind it.
import path from 'node:path';
import { openStore } from './store.js';
import { createCore } from './core.js';
import { createServer } from './server.js';
import { openInstructions, DEFAULT_FILE } from './instructions.js';

export async function startLink({ dir, port, host, connector, name, open, commands, instructions = DEFAULT_FILE, meetings = 'own', limits, net, faults, log = () => {}, trace }) {
  const store = openStore(dir === ':memory:' ? dir : path.join(dir, 'link.db'));
  const filesDir = path.join(dir, 'files');
  const core = createCore({ store, instructions: openInstructions(instructions, log), commands, link: open, filesDir, meetingsDir: path.join(dir, 'meetings'), meetings: connector.meeting ? meetings : 'off', limits, log });
  const server = createServer({ core, store, filesDir, name, open, net, faults, log, trace });
  const at = await server.listen(port, host); // a second service on the same port ends here, before it touches the agent
  await core.start(connector);
  return {
    port: at, store, core, server,
    async stop() {
      await server.close();
      await core.stop();
      store.close();
    },
  };
}
