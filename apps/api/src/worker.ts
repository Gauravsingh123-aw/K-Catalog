import { relayOutbox } from './jobs/outbox-relay';
import { log } from './log';

// ponytail: plain polling loop; move to BullMQ when there are scheduled jobs (DigiCatalog job polling).
let running = true;
process.on('SIGTERM', () => (running = false));
process.on('SIGINT', () => (running = false));

while (running) {
  try {
    if ((await relayOutbox()) === 0) await new Promise((r) => setTimeout(r, 1000));
  } catch (e) {
    log.error({ err: e }, 'outbox relay failed');
    await new Promise((r) => setTimeout(r, 5000));
  }
}
process.exit(0);
