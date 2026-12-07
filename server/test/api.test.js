import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../src/persistence/db.js';
import { JunctionManager } from '../src/runtime/manager.js';
import { ControllerAdapter } from '../src/controller/adapter.js';
import { createApp } from '../src/transport/app.js';
import { assertSafe } from '../src/domain/invariants.js';

const quiet = { error() {}, log() {} };

async function boot(file = ':memory:', { seed = true } = {}) {
  const db = new Db(file);
  const manager = new JunctionManager({ db, tickMs: 40, logger: quiet });
  const adapter = new ControllerAdapter({ manager, defaultLatencyMs: 30, logger: quiet });
  manager.setAdapter(adapter);
  if (seed && db.listJunctions().length === 0) await manager.createJunction({ id: 'junction-a', name: 'Junction A' });
  await manager.start();
  const app = createApp({ manager, adapter });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const stop = async () => {
    manager.stop(); adapter.stop();
    await new Promise((r) => server.close(r));
    db.close();
  };
  return { db, manager, adapter, call, stop };
}

let counter = 0;
const evt = (o = {}) => ({
  junction_id: 'junction-a',
  event_id: `ev-${Date.now()}-${++counter}`,
  event_type: 'VEHICLE_ARRIVED',
  vehicle_id: `veh-${counter}`,
  vehicle_type: 'TRUCK',
  direction: 'N',
  sequence_no: 1,
  timestamp: new Date().toISOString(),
  ...o,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('malformed telemetry is rejected with 400 and details; unknown junction is 404', async () => {
  const t = await boot();
  try {
    assert.equal((await t.call('POST', '/api/telemetry/events', { event_id: 'x' })).status, 400);
    assert.equal((await t.call('POST', '/api/telemetry/events', '{not json')).status, 400);
    assert.equal((await t.call('POST', '/api/telemetry/events', evt({ vehicle_type: 'BICYCLE' }))).status, 400);
    assert.equal((await t.call('POST', '/api/telemetry/events', evt({ sequence_no: -1 }))).status, 400);
    assert.equal((await t.call('POST', '/api/telemetry/events', evt({ timestamp: 'yesterday-ish' }))).status, 400);
    assert.equal((await t.call('POST', '/api/telemetry/events', evt({ junction_id: 'nope' }))).status, 404);
  } finally { await t.stop(); }
});

test('50 concurrent copies of the same event_id are applied exactly once', async () => {
  const t = await boot();
  try {
    const e = evt({ direction: 'E' });
    const rs = await Promise.all(Array.from({ length: 50 }, () => t.call('POST', '/api/telemetry/events', e)));
    assert.ok(rs.every((r) => r.status === 200));
    assert.equal(rs.filter((r) => !r.body.duplicate).length, 1);
    const { body } = await t.call('GET', '/api/junctions/junction-a');
    assert.equal(body.state.queues.E, 1);
  } finally { await t.stop(); }
});

test('concurrent burst (truck + emergency + manual override + duplicate + stale clear) keeps the junction consistent and safe', async () => {
  const t = await boot();
  try {
    const truck = evt({ direction: 'N', vehicle_id: 'burst-truck' });
    const amb = evt({ direction: 'E', vehicle_type: 'EMERGENCY', vehicle_id: 'burst-amb' });
    const results = await Promise.all([
      t.call('POST', '/api/telemetry/events', truck),
      t.call('POST', '/api/telemetry/events', amb),
      t.call('POST', '/api/junctions/junction-a/commands', { type: 'MANUAL_GREEN_REQUEST', direction: 'S', operator_id: 'op1' }),
      t.call('POST', '/api/telemetry/events', truck), // duplicate
      t.call('POST', '/api/telemetry/events', evt({ event_type: 'VEHICLE_CLEARED', vehicle_id: 'never-arrived', direction: 'W', sequence_no: 5 })),
    ]);
    assert.ok(results.every((r) => [200, 409].includes(r.status)), JSON.stringify(results.map((r) => r.status)));
    await sleep(300);
    const { body } = await t.call('GET', '/api/junctions/junction-a');
    assert.equal(body.state.mode, 'EMERGENCY'); // emergency wins regardless of arrival order
    assert.deepEqual(body.state.queues, { N: 1, S: 0, E: 1, W: 0 });
    const hist = (await t.call('GET', '/api/junctions/junction-a/history?limit=500')).body.items;
    assert.ok(!hist.some((h) => h.type === 'SAFETY_FAULT'));
    for (const h of hist.filter((x) => x.type === 'CONTROLLER_COMMAND_SENT')) assertSafe(h.data.desired); // every command ever sent was safe
    // Emergency may preempt or refuse, but both outcomes are audited.
    assert.ok(hist.some((h) => ['MANUAL_SUSPENDED_BY_EMERGENCY', 'COMMAND_REJECTED'].includes(h.type)));
  } finally { await t.stop(); }
});

test('history is filterable and the audit log is append-only (DB triggers)', async () => {
  const t = await boot();
  try {
    await t.call('POST', '/api/telemetry/events', evt({ direction: 'W', vehicle_id: 'filter-me' }));
    const byDir = (await t.call('GET', '/api/junctions/junction-a/history?direction=W&event_type=VEHICLE_ARRIVED')).body.items;
    assert.ok(byDir.length >= 1 && byDir.every((i) => i.direction === 'W' && i.type === 'VEHICLE_ARRIVED'));
    assert.equal((await t.call('GET', '/api/junctions/junction-a/history?direction=Q')).status, 400);
    assert.throws(() => t.db.db.exec("UPDATE audit_log SET type = 'X'"), /append-only/);
    assert.throws(() => t.db.db.exec('DELETE FROM audit_log'), /append-only/);
  } finally { await t.stop(); }
});

test('junctions can be created dynamically and run independently; bad config is refused', async () => {
  const t = await boot();
  try {
    const r = await t.call('POST', '/api/junctions', { name: 'Junction B', config: { minGreenMs: 4000 } });
    assert.equal(r.status, 201);
    assert.equal(r.body.junction.id, 'junction-b');
    assert.equal((await t.call('POST', '/api/junctions', { name: 'Junction B' })).status, 409);
    assert.equal((await t.call('POST', '/api/junctions', { name: 'Fast', config: { yellowMs: 1000 } })).status, 400);
    await t.call('POST', '/api/telemetry/events', evt({ junction_id: 'junction-b', direction: 'S', vehicle_id: 'b-only' }));
    const a = (await t.call('GET', '/api/junctions/junction-a')).body.state;
    const b = (await t.call('GET', '/api/junctions/junction-b')).body.state;
    assert.equal(b.queues.S, 1);
    assert.equal(a.queues.S, 0);
    assert.equal((await t.call('GET', '/api/junctions')).body.junctions.length, 2);
  } finally { await t.stop(); }
});

test('controller NACK via API puts the junction into DEGRADED; recovery is refused until ALL_RED', async () => {
  const t = await boot();
  try {
    await t.call('PUT', '/api/junctions/junction-a/controller', { mode: 'MANUAL' });
    await t.call('POST', '/api/telemetry/events', evt({ direction: 'N', vehicle_id: 'nack-1' }));
    await sleep(120);
    let st = (await t.call('GET', '/api/junctions/junction-a')).body.state;
    assert.ok(st.pending_command, 'a command is awaiting the controller');
    assert.equal(st.signals_diverged, true, 'desired ahead of actual');
    const nack = await t.call('POST', '/api/controller/ack', { junction_id: 'junction-a', status: 'NACK', reason: 'test' });
    assert.equal(nack.status, 200);
    assert.equal(nack.body.state.mode, 'DEGRADED');
    const recover = await t.call('POST', '/api/junctions/junction-a/commands', { type: 'MANUAL_GREEN_REQUEST', direction: 'E' });
    assert.equal(recover.status, 409);
    assert.equal(recover.body.code, 'JUNCTION_DEGRADED');
    assert.equal((await t.call('POST', '/api/controller/ack', { junction_id: 'junction-a', status: 'BOGUS' })).status, 400);
  } finally { await t.stop(); }
});

test('delayed ACK: scheduled (202) and applied later without blocking the request', async () => {
  const t = await boot();
  try {
    await t.call('PUT', '/api/junctions/junction-a/controller', { mode: 'MANUAL' });
    await t.call('POST', '/api/telemetry/events', evt({ direction: 'S', vehicle_id: 'delay-1' }));
    await sleep(100);
    const t0 = Date.now();
    const r = await t.call('POST', '/api/controller/ack', { junction_id: 'junction-a', status: 'ACK', delay_ms: 400 });
    assert.equal(r.status, 202);
    assert.ok(Date.now() - t0 < 200, 'request returned immediately');
    await sleep(600);
    const st = (await t.call('GET', '/api/junctions/junction-a')).body.state;
    assert.equal(st.actual_signals.S, 'GREEN');
  } finally { await t.stop(); }
});

test('state, queues and audit log survive a restart; recovery re-drives the junction through ALL_RED', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interlock-'));
  const file = path.join(dir, 'test.db');
  let t = await boot(file);
  await t.call('POST', '/api/telemetry/events', evt({ direction: 'N', vehicle_id: 'persist-1' }));
  await t.call('POST', '/api/telemetry/events', evt({ direction: 'E', vehicle_id: 'persist-2' }));
  await sleep(150);
  const before = (await t.call('GET', '/api/junctions/junction-a')).body.state;
  const auditBefore = (await t.call('GET', '/api/junctions/junction-a/history?limit=500')).body.items.length;
  assert.equal(before.phase, 'GREEN');
  await t.stop(); // simulates process death (state was committed on every change)

  t = await boot(file, { seed: false });
  try {
    const after = (await t.call('GET', '/api/junctions/junction-a')).body.state;
    assert.deepEqual(after.queues, before.queues);
    assert.equal(after.mode, 'DEGRADED');
    assert.equal(after.degraded_reason, 'RESTART_RECOVERY');
    assert.equal(after.phase, 'YELLOW', 'a persisted GREEN is wound down via YELLOW, never GREEN->ALL_RED');
    const hist = (await t.call('GET', '/api/junctions/junction-a/history?limit=500')).body.items;
    assert.ok(hist.length > auditBefore, 'old audit entries preserved, new ones appended');
    assert.ok(hist.some((h) => h.type === 'RECOVERY_STARTED'));
  } finally { await t.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
