import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSafe, assertTransition, signalsFor, SafetyViolation } from '../src/domain/invariants.js';
import { scoreAll } from '../src/domain/scoring.js';
import { createInitialState, step } from '../src/domain/engine.js';
import { normalizeConfig } from '../src/domain/config.js';
import { makeWorld, verifyClearance } from './helpers.js';

/* ---------------- invariants ---------------- */

test('invariant: conflicting greens are rejected', () => {
  assert.throws(() => assertSafe({ N: 'GREEN', S: 'GREEN', E: 'GREEN', W: 'GREEN' }), SafetyViolation);
  assert.throws(() => assertSafe({ N: 'GREEN', S: 'GREEN', E: 'YELLOW', W: 'YELLOW' }), SafetyViolation);
  assert.doesNotThrow(() => assertSafe(signalsFor('GREEN', 'NS')));
  assert.doesNotThrow(() => assertSafe(signalsFor('ALL_RED')));
});

test('invariant: only GREEN->YELLOW->ALL_RED->GREEN is legal', () => {
  assert.throws(() => assertTransition('GREEN', 'GREEN'), SafetyViolation);
  assert.throws(() => assertTransition('GREEN', 'ALL_RED'), SafetyViolation);
  assert.throws(() => assertTransition('YELLOW', 'GREEN'), SafetyViolation);
  assert.doesNotThrow(() => assertTransition('ALL_RED', 'GREEN'));
});

/* ---------------- clearance sequence under load ---------------- */

test('automatic cycling always follows GREEN->YELLOW(5s)->ALL_RED(2s)->GREEN, never conflicting', () => {
  const w = makeWorld({ cfg: { yellowMs: 5000, allRedMs: 2000, minGreenMs: 3000 } });
  w.arrive('a', 'N');
  w.advance(1000);
  for (let i = 0; i < 4; i++) {
    const [servedDir, waitingDir] = i % 2 === 0 ? ['N', 'E'] : ['E', 'N'];
    for (const id of Object.keys(w.state.vehicles)) w.clear(id, w.state.vehicles[id].direction); // served traffic leaves
    w.arrive(`w${i}a`, waitingDir);
    w.arrive(`w${i}b`, waitingDir);
    w.advance(12_000);
  }
  assert.deepEqual(verifyClearance(w.timeline, w.config), []);
  const greens = w.timeline.filter((p) => p.phase === 'GREEN');
  assert.ok(new Set(greens.map((g) => g.axis)).size === 2, 'both axes should have been served');
});

test('GREEN is never commanded before the controller confirms ALL_RED', () => {
  const w = makeWorld({ cfg: { minGreenMs: 1000, ackTimeoutMs: 10_000 } });
  w.arrive('x', 'N');
  w.advance(300);
  assert.equal(w.state.phase, 'GREEN');
  w.clear('x', 'N');
  w.arrive('y', 'E');
  w.advance(1200);
  assert.equal(w.state.phase, 'YELLOW');
  w.advance(500); // YELLOW command is acknowledged
  w.autoAck = false; // from now on the controller never confirms the ALL_RED command
  w.advance(5000); // yellow elapses -> ALL_RED desired
  assert.equal(w.state.phase, 'ALL_RED');
  w.advance(4000); // clearance time long elapsed, but actual_signals never became ALL_RED
  assert.equal(w.state.phase, 'ALL_RED', 'GREEN must be withheld');
  assert.notEqual(w.state.actual.N, 'RED');
  assert.equal(w.timeline.filter((p) => p.phase === 'GREEN').length, 1, 'only the initial green ever happened');
});

/* ---------------- telemetry ---------------- */

test('queues are derived from the vehicle map and never go below zero', () => {
  const w = makeWorld();
  w.clear('ghost', 'N'); // CLEARED for a vehicle that never arrived
  w.clear('ghost2', 'N');
  assert.deepEqual(w.queues(), { N: 0, S: 0, E: 0, W: 0 });
  w.arrive('v1', 'N');
  w.clear('v1', 'N');
  w.clear('v1', 'N'); // second clear is stale
  assert.equal(w.queues().N, 0);
  assert.ok(w.auditTypes().includes('CLEARED_WITHOUT_ARRIVAL'));
});

test('out-of-order: CLEARED(seq 2) arriving before ARRIVED(seq 1) leaves the queue empty', () => {
  const w = makeWorld();
  w.clear('v9', 'E', 2);
  const out = w.arrive('v9', 'E', 'TRUCK', 1);
  assert.equal(out.result.outcome, 'IGNORED_STALE');
  assert.equal(w.queues().E, 0);
});

test('a vehicle can legitimately return later with a higher sequence number', () => {
  const w = makeWorld();
  w.arrive('v1', 'N', 'TRUCK', 1);
  w.clear('v1', 'N', 2);
  w.arrive('v1', 'N', 'TRUCK', 3);
  assert.equal(w.queues().N, 1);
});

/* ---------------- scoring ---------------- */

test('scoring is deterministic and includes priority, wait and starvation terms', () => {
  const w = makeWorld();
  w.arrive('t1', 'N', 'TRUCK');
  w.arrive('f1', 'N', 'FORKLIFT');
  w.arrive('e1', 'E', 'EMPLOYEE_VEHICLE');
  const a = scoreAll(w.state, w.config, w.now);
  const b = scoreAll(w.state, w.config, w.now);
  assert.deepEqual(a, b);
  assert.equal(a.NS.total, 2 * 1 + 5 + 3); // queue + priorities, no wait yet
  assert.equal(a.EW.total, 1 + 1);
  const later = scoreAll(w.state, w.config, w.now + 61_000);
  assert.equal(later.EW.starvation, 50);
  assert.equal(later.EW.total, 1 + 1 + 0.5 * 61 + 50);
});

test('starvation protection: a lone low-priority vehicle is eventually served despite heavy opposing traffic', () => {
  const w = makeWorld({ cfg: { minGreenMs: 2000 } });
  w.arrive('lonely', 'E', 'EMPLOYEE_VEHICLE');
  let served = false;
  for (let i = 0; i < 40 && !served; i++) {
    w.arrive(`heavy${i}`, 'N', 'TRUCK'); // NS keeps getting heavier traffic
    w.arrive(`heavy${i}b`, 'S', 'TRUCK');
    w.advance(3000);
    served = w.timeline.some((p) => p.phase === 'GREEN' && p.axis === 'EW');
  }
  assert.ok(served, 'EW must eventually get a green');
});

/* ---------------- emergency ---------------- */

test('emergency on the crossing axis triggers YELLOW immediately, then ALL_RED, then GREEN for the emergency axis', () => {
  const w = makeWorld({ cfg: { minGreenMs: 60_000 } }); // minGreen must NOT delay an emergency
  w.arrive('t', 'N');
  w.advance(500);
  assert.equal(w.state.phase, 'GREEN');
  assert.equal(w.state.axis, 'NS');
  w.arrive('amb', 'E', 'EMERGENCY');
  assert.equal(w.state.mode, 'EMERGENCY');
  assert.equal(w.state.phase, 'YELLOW', 'preemption starts in the same step');
  w.advance(5100);
  assert.equal(w.state.phase, 'ALL_RED');
  w.advance(2300);
  assert.equal(w.state.phase, 'GREEN');
  assert.equal(w.state.axis, 'EW');
  assert.deepEqual(verifyClearance(w.timeline, w.config), []);
});

test('emergency clearing returns to AUTOMATIC', () => {
  const w = makeWorld({ cfg: { minGreenMs: 1000 } });
  w.arrive('amb', 'E', 'EMERGENCY');
  w.advance(3000);
  assert.equal(w.state.mode, 'EMERGENCY');
  w.clear('amb', 'E');
  assert.equal(w.state.mode, 'AUTOMATIC');
});

/* ---------------- manual override arbitration ---------------- */

test('manual green request: yellow->all-red->green for the requested axis, then hold until TTL expires', () => {
  const w = makeWorld({ cfg: { minGreenMs: 1000, manualTtlMs: 20_000 } });
  w.arrive('t', 'N');
  w.advance(500);
  const out = w.command({ type: 'MANUAL_GREEN_REQUEST', direction: 'E', operator_id: 'alice' });
  assert.equal(out.result.outcome, 'ACCEPTED');
  assert.equal(w.state.mode, 'MANUAL');
  w.advance(8000);
  assert.equal(w.state.phase, 'GREEN');
  assert.equal(w.state.axis, 'EW');
  w.arrive('n2', 'N');
  w.advance(5000);
  assert.equal(w.state.axis, 'EW', 'automatic scoring must not override a manual hold');
  w.advance(20_000);
  assert.equal(w.state.mode, 'AUTOMATIC');
  assert.ok(w.auditTypes().includes('MANUAL_EXPIRED'));
  assert.deepEqual(verifyClearance(w.timeline, w.config), []);
});

test('conflicting operators: second operator on a different axis is rejected; same operator may change axis', () => {
  const w = makeWorld();
  w.command({ type: 'MANUAL_GREEN_REQUEST', direction: 'N', operator_id: 'alice' });
  const bob = w.command({ type: 'MANUAL_GREEN_REQUEST', direction: 'E', operator_id: 'bob' });
  assert.equal(bob.result.outcome, 'REJECTED');
  assert.equal(bob.result.code, 'MANUAL_LOCKED');
  const alice = w.command({ type: 'MANUAL_GREEN_REQUEST', direction: 'E', operator_id: 'alice' });
  assert.equal(alice.result.outcome, 'ACCEPTED');
  assert.equal(w.state.manual.axis, 'EW');
});

test('emergency during MANUAL suspends the manual session; manual requests are refused during emergency', () => {
  const w = makeWorld({ cfg: { minGreenMs: 1000 } });
  w.command({ type: 'MANUAL_GREEN_REQUEST', direction: 'N', operator_id: 'alice' });
  w.advance(3000);
  w.arrive('amb', 'E', 'EMERGENCY');
  assert.equal(w.state.mode, 'EMERGENCY');
  assert.equal(w.state.manual, null);
  assert.ok(w.auditTypes().includes('MANUAL_SUSPENDED_BY_EMERGENCY'));
  const refused = w.command({ type: 'MANUAL_GREEN_REQUEST', direction: 'N', operator_id: 'alice' });
  assert.equal(refused.result.code, 'EMERGENCY_ACTIVE');
});

test('RETURN_TO_AUTOMATIC leaves MANUAL and is idempotent', () => {
  const w = makeWorld();
  w.command({ type: 'MANUAL_GREEN_REQUEST', direction: 'N', operator_id: 'alice' });
  assert.equal(w.command({ type: 'RETURN_TO_AUTOMATIC' }).result.outcome, 'ACCEPTED');
  assert.equal(w.state.mode, 'AUTOMATIC');
  assert.equal(w.command({ type: 'RETURN_TO_AUTOMATIC' }).result.outcome, 'ACCEPTED');
});

/* ---------------- desired vs actual, controller faults ---------------- */

test('actual_signals change only on ACK; desired leads actual while a command is pending', () => {
  const w = makeWorld({ ackLatencyMs: 1000 });
  w.arrive('t', 'N');
  w.advance(100);
  assert.equal(w.state.desired.N, 'GREEN');
  assert.equal(w.state.actual.N, 'RED', 'not executed until the controller ACKs');
  assert.equal(w.state.pending.desired.N, 'GREEN');
  w.advance(1000);
  assert.equal(w.state.actual.N, 'GREEN');
});

test('NACK -> DEGRADED -> wind-down to ALL_RED through YELLOW; recovery attempt hitting a new fault degrades again', () => {
  const w = makeWorld({ cfg: { minGreenMs: 1000 } });
  w.arrive('t', 'N');
  w.advance(500);
  assert.equal(w.state.phase, 'GREEN');
  w.clear('t', 'N');
  w.arrive('e', 'E');
  w.nextAck = 'NACK'; // the next command (YELLOW) is NACKed
  w.advance(1200);
  assert.equal(w.state.mode, 'DEGRADED');
  w.advance(8000);
  assert.equal(w.state.phase, 'ALL_RED');
  assert.equal(w.state.desired.N, 'RED');
  assert.ok(!w.timeline.some((p, i) => i > 1 && p.mode === 'DEGRADED' && p.phase === 'GREEN'), 'no GREEN while degraded');
  assert.deepEqual(verifyClearance(w.timeline, w.config), []);
  w.nextAck = 'OFFLINE';
  w.command({ type: 'RETURN_TO_AUTOMATIC' });
  w.advance(500);
  assert.equal(w.state.mode, 'DEGRADED');
  assert.ok(w.auditTypes().includes('CONTROLLER_OFFLINE'));
});

test('ack timeout (silent controller) enters DEGRADED, then FAIL_SAFE on the next unanswered safe command', () => {
  const w = makeWorld({ cfg: { ackTimeoutMs: 1000, minGreenMs: 500 } });
  w.arrive('t', 'N');
  w.advance(300);
  w.clear('t', 'N');
  w.arrive('e', 'E');
  w.autoAck = false; // controller stops answering
  w.advance(1500);
  assert.equal(w.state.mode, 'DEGRADED');
  assert.equal(w.state.degradedReason, 'ACK_TIMEOUT');
  w.advance(10_000);
  assert.equal(w.state.mode, 'FAIL_SAFE');
  assert.equal(w.state.desired.N, 'RED');
});

test('a late ACK after the timeout is ignored (cannot resurrect a dead command)', () => {
  const w = makeWorld({ cfg: { ackTimeoutMs: 1000 }, autoAck: false });
  w.arrive('t', 'N');
  w.advance(100);
  const cmdId = w.state.pending.id;
  w.advance(1500);
  assert.notEqual(w.state.mode, 'AUTOMATIC');
  const out = w.apply({ type: 'ACK', ack: { command_id: cmdId, status: 'ACK' } });
  assert.equal(out.result.outcome, 'IGNORED');
  assert.equal(out.result.reason, 'TIMED_OUT');
  assert.equal(w.state.actual.N, 'RED');
});

test('degraded: manual requests are refused; RETURN_TO_AUTOMATIC refused until ALL_RED reached', () => {
  const w = makeWorld({ cfg: { minGreenMs: 500 } });
  w.arrive('t', 'N');
  w.advance(300);
  w.clear('t', 'N');
  w.arrive('e', 'E');
  w.nextAck = 'NACK';
  w.advance(700);
  assert.equal(w.state.mode, 'DEGRADED');
  assert.equal(w.command({ type: 'MANUAL_GREEN_REQUEST', direction: 'E', operator_id: 'x' }).result.code, 'JUNCTION_DEGRADED');
  assert.equal(w.command({ type: 'RETURN_TO_AUTOMATIC' }).result.code, 'NOT_SAFE_YET');
  w.advance(9000);
  const ok = w.command({ type: 'RETURN_TO_AUTOMATIC' });
  assert.equal(ok.result.outcome, 'ACCEPTED');
  w.advance(4000);
  assert.equal(w.state.mode, 'AUTOMATIC');
  assert.equal(w.state.phase, 'GREEN', 'resumes serving traffic after confirmed ALL_RED');
});

/* ---------------- crash recovery ---------------- */

test('boot recovery from persisted GREEN: distrust actual, wind down YELLOW->ALL_RED, auto-resume, queues kept', () => {
  const w = makeWorld({ cfg: { minGreenMs: 60_000 } });
  w.arrive('t', 'N');
  w.arrive('q', 'E');
  w.advance(1000);
  assert.equal(w.state.phase, 'GREEN');
  const persisted = structuredClone(w.state); // what the DB would hold when the process is killed
  const cfg = w.config;
  // --- new process ---
  const w2 = makeWorld({ cfg: { minGreenMs: 60_000 } });
  w2.apply({ type: 'TICK' });
  // inject persisted state into the fresh world by stepping BOOT from it
  const out = step(persisted, { type: 'BOOT' }, cfg, w.now + 30_000);
  assert.equal(out.state.mode, 'DEGRADED');
  assert.equal(out.state.degradedReason, 'RESTART_RECOVERY');
  assert.equal(out.state.phase, 'YELLOW', 'never GREEN->ALL_RED directly');
  assert.deepEqual(out.state.actual, { N: 'UNKNOWN', S: 'UNKNOWN', E: 'UNKNOWN', W: 'UNKNOWN' });
  assert.equal(Object.keys(out.state.vehicles).length, 2, 'queues survive');
  assert.ok(out.audit.some((a) => a.type === 'RECOVERY_STARTED'));
  assert.equal(out.effects[0].type, 'SEND_COMMAND');
});

test('config floors: clearance times below the brief are refused', () => {
  assert.throws(() => normalizeConfig({ yellowMs: 1000 }), /yellowMs/);
  assert.throws(() => normalizeConfig({ allRedMs: 500 }), /allRedMs/);
  assert.doesNotThrow(() => normalizeConfig({}));
});

test('step() is pure: previous state object is never mutated', () => {
  const cfg = normalizeConfig({});
  const s0 = createInitialState('j', 0);
  const frozen = JSON.stringify(s0);
  step(s0, { type: 'TICK' }, cfg, 100);
  assert.equal(JSON.stringify(s0), frozen);
});

test('after restart recovery an emergency already in the queue is served first (no wrong-axis GREEN flash)', () => {
  const w = makeWorld({ cfg: { minGreenMs: 1000 } });
  // heavy NS traffic would win by score, but an ambulance waits on EW
  for (let i = 0; i < 5; i++) w.arrive(`t${i}`, 'N', 'TRUCK');
  w.arrive('amb', 'E', 'EMERGENCY');
  w.advance(500);
  const persisted = structuredClone(w.state);
  const w2 = makeWorld({ cfg: { minGreenMs: 1000 } });
  let now = w.now + 60_000;
  const boot = step(persisted, { type: 'BOOT' }, w2.config, now);
  let state = boot.state;
  const greens = [];
  const pendingAcks = boot.effects.map((e) => ({ at: now + 200, id: e.command.id }));
  for (let i = 0; i < 400; i++) {
    now += 50;
    while (pendingAcks.length && pendingAcks[0].at <= now) {
      const out = step(state, { type: 'ACK', ack: { command_id: pendingAcks.shift().id, status: 'ACK' } }, w2.config, now);
      state = out.state;
    }
    const out = step(state, { type: 'TICK' }, w2.config, now);
    state = out.state;
    for (const e of out.effects) pendingAcks.push({ at: now + 200, id: e.command.id });
    if (state.phase === 'GREEN') greens.push(state.axis);
  }
  assert.ok(greens.length > 0);
  assert.equal(new Set(greens).size, 1, 'only one axis was ever green');
  assert.equal(greens[0], 'EW');
});
