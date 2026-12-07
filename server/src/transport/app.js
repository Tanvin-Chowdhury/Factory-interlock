// Transport layer: REST API (Express). Thin: validate -> hand an intent to the manager -> map the outcome to HTTP.
// Clients can only submit INTENTS (telemetry events, commands, controller responses). There is no endpoint
// that writes signal states.
import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { ConflictError, NotFoundError } from '../runtime/manager.js';
import { validateAck, validateBehavior, validateCommand, validateJunction, validateTelemetry, parseHistoryQuery } from './validation.js';

const bad = (res, errors) => res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', details: errors } });

export function createApp({ manager, adapter, staticDir = null }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors());
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

  /* ---------- junctions ---------- */

  app.get('/api/junctions', (_req, res) => res.json({ junctions: manager.listViews() }));

  app.post('/api/junctions', async (req, res) => {
    const v = validateJunction(req.body);
    if (!v.ok) return bad(res, v.errors);
    const view = await manager.createJunction(v.value);
    res.status(201).json({ junction: manager.describe(v.value.id), state: view });
  });

  app.get('/api/junctions/:id', (req, res) => {
    res.json({
      junction: manager.describe(req.params.id),
      state: manager.view(req.params.id),
      controller_behavior: adapter.getBehavior(req.params.id),
    });
  });

  app.get('/api/junctions/:id/history', (req, res) => {
    if (!manager.has(req.params.id)) throw new NotFoundError(req.params.id);
    const q = parseHistoryQuery(req.query);
    if (!q.ok) return bad(res, q.errors);
    const items = manager.db.queryAudit(req.params.id, q.value);
    res.json({ items, count: items.length, next_before_id: items.length ? items[items.length - 1].id : null });
  });

  /* ---------- intents ---------- */

  // Idempotent telemetry ingestion.
  app.post('/api/telemetry/events', async (req, res) => {
    const v = validateTelemetry(req.body);
    if (!v.ok) return bad(res, v.errors);
    const { junction_id, event } = v.value;
    if (!manager.has(junction_id)) throw new NotFoundError(junction_id);
    const out = await manager.submit(junction_id, { type: 'TELEMETRY', event }, { dedupeKey: `evt:${event.event_id}` });
    res.status(200).json({
      status: out.duplicate ? 'DUPLICATE' : out.result.outcome,
      duplicate: out.duplicate,
      event_id: event.event_id,
      queues: out.view.queues,
      mode: out.view.mode,
    });
  });

  // Operator commands (intents, never raw signal states).
  app.post('/api/junctions/:id/commands', async (req, res) => {
    if (!manager.has(req.params.id)) throw new NotFoundError(req.params.id);
    const v = validateCommand(req.body);
    if (!v.ok) return bad(res, v.errors);
    const out = await manager.submit(req.params.id, { type: 'COMMAND', command: v.value }, { dedupeKey: v.request_id ? `cmd:${req.params.id}:${v.request_id}` : undefined });
    if (out.duplicate) return res.status(200).json({ accepted: true, duplicate: true, state: out.view });
    const r = out.result;
    if (r.outcome === 'REJECTED') return res.status(409).json({ accepted: false, code: r.code, message: r.message, state: out.view });
    res.status(200).json({ accepted: true, result: r, state: out.view });
  });

  // Simulated controller feedback: ACK | NACK | OFFLINE, optionally delayed.
  app.post('/api/controller/ack', async (req, res) => {
    const v = validateAck(req.body);
    if (!v.ok) return bad(res, v.errors);
    const { junction_id, status, reason, delay_ms = 0 } = v.value;
    if (!manager.has(junction_id)) throw new NotFoundError(junction_id);
    const command_id = v.value.command_id ?? manager.pendingCommandId(junction_id);
    if (!command_id) {
      return res.status(409).json({ accepted: false, code: 'NO_PENDING_COMMAND', message: 'The junction has no command awaiting a controller response.' });
    }
    const ack = { command_id, status, reason };
    if (delay_ms > 0) {
      await adapter.respond(junction_id, ack, delay_ms);
      return res.status(202).json({ scheduled: true, delay_ms, command_id, status });
    }
    const out = await manager.submit(junction_id, { type: 'ACK', ack });
    res.status(200).json({ scheduled: false, command_id, status, result: out.result, state: out.view });
  });

  app.put('/api/junctions/:id/controller', (req, res) => {
    if (!manager.has(req.params.id)) throw new NotFoundError(req.params.id);
    const v = validateBehavior(req.body);
    if (!v.ok) return bad(res, v.errors);
    res.json({ controller_behavior: adapter.setBehavior(req.params.id, v.value) });
  });

  /* ---------- static operator console (optional, after `npm run build` in /client) ---------- */
  if (staticDir && fs.existsSync(path.join(staticDir, 'index.html'))) {
    app.use(express.static(staticDir));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.resolve(staticDir, 'index.html')));
  }

  app.use('/api', (_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown endpoint' } }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof NotFoundError) return res.status(404).json({ error: { code: err.code, message: err.message } });
    if (err instanceof ConflictError) return res.status(409).json({ error: { code: err.code, message: err.message } });
    if (err.code === 'INVALID_CONFIG') return bad(res, err.details);
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'MALFORMED_JSON', message: 'Request body is not valid JSON' } });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
    console.error('[unhandled]', err);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error' } });
  });

  return app;
}
