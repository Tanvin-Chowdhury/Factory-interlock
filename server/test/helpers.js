// Test harness: a fake clock plus a simulated controller driving the pure engine.
import { createInitialState, step, queueCounts } from '../src/domain/engine.js';
import { normalizeConfig } from '../src/domain/config.js';
import { assertSafe } from '../src/domain/invariants.js';

export function makeWorld({ cfg = {}, ackLatencyMs = 200, autoAck = true } = {}) {
  const config = normalizeConfig(cfg, { enforceFloors: false });
  let now = 1_000_000;
  let state = createInitialState('j1', now);
  const scheduled = []; // [{ at, ack }]
  const timeline = []; // every change of desired/phase/mode
  const audit = [];
  let seq = 1000;
  let last = '';

  const world = {
    config,
    get state() { return state; },
    get now() { return now; },
    timeline,
    audit,
    autoAck,
    ackLatencyMs,
    nextAck: null, // override next auto-response: 'NACK' | 'OFFLINE' | 'SILENT'
    apply(input) {
      const out = step(state, input, config, now);
      state = out.state;
      audit.push(...out.audit);
      assertSafe(state.desired);
      assertSafe(state.actual);
      for (const e of out.effects) {
        if (!world.autoAck) continue;
        const mode = world.nextAck ?? 'ACK';
        world.nextAck = null;
        if (mode === 'SILENT') continue;
        scheduled.push({ at: now + world.ackLatencyMs, ack: { command_id: e.command.id, status: mode } });
      }
      const sig = JSON.stringify([state.phase, state.desired, state.mode]);
      if (sig !== last) {
        last = sig;
        timeline.push({ t: now, phase: state.phase, axis: state.axis, desired: { ...state.desired }, mode: state.mode });
      }
      return out;
    },
    advance(ms, stepMs = 50) {
      const end = now + ms;
      while (now < end) {
        now = Math.min(end, now + stepMs);
        scheduled.sort((a, b) => a.at - b.at);
        while (scheduled.length && scheduled[0].at <= now) world.apply({ type: 'ACK', ack: scheduled.shift().ack });
        world.apply({ type: 'TICK' });
      }
    },
    arrive(vehicleId, direction, type = 'TRUCK', sequenceNo = ++seq) {
      return world.apply({
        type: 'TELEMETRY',
        event: { event_id: `e-${vehicleId}-${sequenceNo}`, event_type: 'VEHICLE_ARRIVED', vehicle_id: vehicleId, vehicle_type: type, direction, sequence_no: sequenceNo, timestamp: new Date(now).toISOString() },
      });
    },
    clear(vehicleId, direction, sequenceNo = ++seq) {
      return world.apply({
        type: 'TELEMETRY',
        event: { event_id: `e-${vehicleId}-${sequenceNo}`, event_type: 'VEHICLE_CLEARED', vehicle_id: vehicleId, vehicle_type: 'TRUCK', direction, sequence_no: sequenceNo, timestamp: new Date(now).toISOString() },
      });
    },
    command(command) {
      return world.apply({ type: 'COMMAND', command });
    },
    queues: () => queueCounts(state),
    auditTypes: () => audit.map((a) => a.type),
  };
  return world;
}

/** Walk the timeline and verify the clearance sequence + minimum durations. Returns list of violations. */
export function verifyClearance(timeline, cfg) {
  const problems = [];
  const phases = timeline.filter((p, i) => i === 0 || p.phase !== timeline[i - 1].phase);
  for (let i = 1; i < phases.length; i++) {
    const a = phases[i - 1];
    const b = phases[i];
    const ok = (a.phase === 'GREEN' && b.phase === 'YELLOW') || (a.phase === 'YELLOW' && b.phase === 'ALL_RED') || (a.phase === 'ALL_RED' && b.phase === 'GREEN');
    if (!ok) problems.push(`illegal ${a.phase}->${b.phase} at ${b.t}`);
    if (a.phase === 'YELLOW' && b.t - a.t < cfg.yellowMs) problems.push(`yellow only ${b.t - a.t}ms`);
    if (a.phase === 'ALL_RED' && i > 1 && b.t - a.t < cfg.allRedMs) problems.push(`all-red only ${b.t - a.t}ms`);
  }
  return problems;
}
