import { realpathSync } from 'node:fs';
import { ProviderAuth } from '../src/runtime/provider-auth.js';
import { createSubscriptionBroker } from '../src/runtime/subscription-broker.js';

if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1' || !process.env.STATE_DIRECTORY ||
    !process.execArgv.includes('--disable-sigusr1')) {
  throw new Error('Start the subscription broker through its systemd socket and service.');
}

const auth = new ProviderAuth(realpathSync(process.env.STATE_DIRECTORY), { persistent: true });
const server = createSubscriptionBroker(auth);
server.listen({ fd: 3 });

function stop() {
  server.close();
  server.closeAllConnections();
  void auth.stop().then(() => process.exit(0), () => process.exit(1));
}

process.once('SIGTERM', stop);
process.once('SIGINT', stop);
