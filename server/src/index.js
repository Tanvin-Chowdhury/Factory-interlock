import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Db } from './persistence/db.js';
import { JunctionManager } from './runtime/manager.js';
import { ControllerAdapter } from './controller/adapter.js';
import { createApp } from './transport/app.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4000);
const DB_PATH = process.env.DB_PATH || path.resolve(here, '../data/interlock.db');

const db = new Db(DB_PATH);
const manager = new JunctionManager({ db, tickMs: Number(process.env.TICK_MS || 250) });
const adapter = new ControllerAdapter({ manager, defaultLatencyMs: Number(process.env.PLC_LATENCY_MS || 300) });
manager.setAdapter(adapter);

// Seed data (NOT hardcoded in the engine): create a first junction only on an empty database.
if (db.listJunctions().length === 0 && process.env.SEED_JUNCTION !== 'false') {
  await manager.createJunction({ id: 'junction-a', name: 'Junction A' });
  console.log('Seeded "Junction A" (empty database)');
}

await manager.start(); // loads junctions + runs crash recovery for each, then starts the tick loop

const app = createApp({ manager, adapter, staticDir: path.resolve(here, '../../client/dist') });
const server = app.listen(PORT, () => console.log(`Interlock API listening on http://localhost:${PORT}  (db: ${DB_PATH})`));

function shutdown(signal) {
  console.log(`${signal}: shutting down`);
  manager.stop();
  adapter.stop();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export { app };
