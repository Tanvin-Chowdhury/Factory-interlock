// Framework-agnostic domain engine.
//
//   step(prevState, input, config, now) -> { state, audit[], effects[], result }
//
// * Pure: no I/O, no Date.now(), no timers, no sleep. Time is an argument, so tests use a fake clock.
// * Never mutates prevState (works on a clone) so a failed commit cannot corrupt in-memory state.
// * Emits `effects` (e.g. SEND_COMMAND) instead of performing them; the runtime executes them AFTER commit.
// * Every returned state has been checked by assertSafe(desired) and assertSafe(actual).

import {
  ALL_RED_SIGNALS,
  UNKNOWN_SIGNALS,
  PHASES,
  assertSafe,
  assertTransition,
  axisOf,
  isAllRed,
  oppositeAxis,
  signalsEqual,
  signalsFor,
  SafetyViolation,
  AXES,
} from './invariants.js';
import { pickAxisByScore, scoreAll } from './scoring.js';

const ACTIVE_MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY'];
const SAFE_MODES = ['DEGRADED', 'FAIL_SAFE'];
const RETIRED_KEEP = 50;
const SEEN_PRUNE_AT = 5000;

/* ------------------------------------------------------------------ */
/* State creation                                                      */
/* ------------------------------------------------------------------ */

export function createInitialState(junctionId, now) {
  // Commissioning assumption: a new junction starts with all signals RED (both desired and actual).
  return {
    junctionId,
    mode: 'AUTOMATIC',
    phase: PHASES.ALL_RED,
    axis: null, // axis that is (or was last) GREEN/YELLOW
    nextAxis: null, // axis that will receive GREEN after the current ALL_RED
    phaseStartedAt: now,
    phaseDeadline: now, // initial ALL_RED can be left immediately (nothing was green before)
    desired: { ...ALL_RED_SIGNALS },
    actual: { ...ALL_RED_SIGNALS },
    pending: null, // last command sent to the controller and not yet answered
    controller: { status: 'ONLINE', lastAckAt: null, lastError: null },
    vehicles: {}, // vehicleId -> { direction, type, arrivedAt }
    seen: {}, // vehicleId -> { seq, at }  (latest applied sequence_no, for out-of-order protection)
    manual: null, // { axis, operatorId, since, expiresAt }
    degradedReason: null,
    needsResync: false,
    cmdSeq: 0,
    retired: [], // recent commands that can no longer be ACKed [{id, reason}]
    createdAt: now,
    lastStepAt: now,
  };
}

/* ------------------------------------------------------------------ */
/* Public entry point                                                  */
/* ------------------------------------------------------------------ */

export function step(prev, input, cfg, now) {
  const s = structuredClone(prev);
  const ctx = { cfg, now, audit: [], effects: [], result: { outcome: 'OK' } };
  s.lastStepAt = now;

  // A command that already missed its deadline is dead BEFORE we look at the new input,
  // so a late ACK can never "resurrect" it.
  checkAckTimeout(s, ctx);

  switch (input.type) {
    case 'TELEMETRY':
      applyTelemetry(s, input.event, ctx);
      break;
    case 'COMMAND':
      handleCommand(s, input.command, ctx);
      break;
    case 'ACK':
      handleAck(s, input.ack, ctx);
      break;
    case 'BOOT':
      recoverOnBoot(s, ctx);
      break;
    case 'FAULT': // runtime reports an internal safety violation / unexpected error: fail towards ALL_RED
      log(s, ctx, 'SAFETY_FAULT', { data: { reason: input.reason, details: input.details ?? null } });
      failure(s, ctx, input.reason || 'INTERNAL_FAULT');
      break;
    case 'TICK':
      pruneSeen(s, ctx);
      break;
    default:
      throw new Error(`Unknown input type: ${input.type}`);
  }

  progress(s, ctx);

  // Last line of defence: refuse to return an unsafe state. The runtime does not commit it.
  assertSafe(s.desired, 'desired_signals');
  assertSafe(s.actual, 'actual_signals');
  return { state: s, audit: ctx.audit, effects: ctx.effects, result: ctx.result };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function log(s, ctx, type, extra = {}) {
  ctx.audit.push({
    ts: ctx.now,
    junction_id: s.junctionId,
    type,
    direction: extra.direction ?? null,
    mode: s.mode,
    vehicle_id: extra.vehicle_id ?? null,
    data: extra.data ?? {},
  });
}

function setMode(s, ctx, to, reason) {
  if (s.mode === to) return;
  const from = s.mode;
  s.mode = to;
  log(s, ctx, 'MODE_CHANGE', { data: { from, to, reason } });
}

function retire(s, id, reason) {
  s.retired.push({ id, reason });
  if (s.retired.length > RETIRED_KEEP) s.retired.shift();
}

function emergencyAxis(s) {
  let best = null;
  for (const [id, v] of Object.entries(s.vehicles)) {
    if (v.type !== 'EMERGENCY') continue;
    if (!best || v.arrivedAt < best.v.arrivedAt || (v.arrivedAt === best.v.arrivedAt && id < best.id)) best = { id, v };
  }
  return best ? axisOf(best.v.direction) : null; // oldest emergency vehicle is served first
}

export function queueCounts(s) {
  const q = { N: 0, S: 0, E: 0, W: 0 };
  for (const v of Object.values(s.vehicles)) q[v.direction] += 1;
  return q; // derived from the vehicle map, so it can never go below 0
}

/** Issue a command to the controller. Only desired_signals change here; actual changes ONLY on ACK. */
function sendCommand(s, ctx, kind = 'NORMAL') {
  if (s.pending) {
    retire(s, s.pending.id, 'SUPERSEDED');
    log(s, ctx, 'COMMAND_SUPERSEDED', { data: { command_id: s.pending.id, by: `${s.junctionId}-c${s.cmdSeq + 1}` } });
  }
  s.cmdSeq += 1;
  s.needsResync = false; // any command re-asserts the desired state
  const cmd = {
    id: `${s.junctionId}-c${s.cmdSeq}`,
    desired: { ...s.desired },
    phase: s.phase,
    kind,
    sentAt: ctx.now,
    deadline: ctx.now + ctx.cfg.ackTimeoutMs,
  };
  s.pending = cmd;
  ctx.effects.push({ type: 'SEND_COMMAND', junctionId: s.junctionId, command: { ...cmd } });
  log(s, ctx, 'CONTROLLER_COMMAND_SENT', { data: { command_id: cmd.id, kind, phase: cmd.phase, desired: cmd.desired } });
}

function commandKind(s) {
  return SAFE_MODES.includes(s.mode) ? 'SAFE' : 'NORMAL';
}

/* ------------------------------------------------------------------ */
/* Phase transitions (the only code that changes `phase`/`desired`)    */
/* ------------------------------------------------------------------ */

function startYellow(s, ctx, nextAxis, reason) {
  assertTransition(s.phase, PHASES.YELLOW);
  s.phase = PHASES.YELLOW;
  s.nextAxis = nextAxis;
  s.phaseStartedAt = ctx.now;
  s.phaseDeadline = ctx.now + ctx.cfg.yellowMs;
  s.desired = signalsFor(PHASES.YELLOW, s.axis);
  log(s, ctx, 'PHASE_CHANGE', { data: { to: 'YELLOW', axis: s.axis, next_axis: nextAxis, reason, duration_ms: ctx.cfg.yellowMs } });
  sendCommand(s, ctx, commandKind(s));
}

function startAllRed(s, ctx, reason) {
  assertTransition(s.phase, PHASES.ALL_RED);
  s.phase = PHASES.ALL_RED;
  s.phaseStartedAt = ctx.now;
  s.phaseDeadline = ctx.now + ctx.cfg.allRedMs;
  s.desired = { ...ALL_RED_SIGNALS };
  log(s, ctx, 'PHASE_CHANGE', { data: { to: 'ALL_RED', reason, duration_ms: ctx.cfg.allRedMs } });
  sendCommand(s, ctx, commandKind(s));
}

function startGreen(s, ctx, axis, reason) {
  assertTransition(s.phase, PHASES.GREEN);
  if (SAFE_MODES.includes(s.mode)) throw new SafetyViolation('GREEN is forbidden in DEGRADED/FAIL_SAFE');
  if (!isAllRed(s.actual)) {
    // Interlock: GREEN may only be requested when the controller has CONFIRMED all-red.
    throw new SafetyViolation('GREEN requested while actual_signals are not confirmed ALL_RED', { actual: s.actual });
  }
  s.phase = PHASES.GREEN;
  s.axis = axis;
  s.nextAxis = null;
  s.phaseStartedAt = ctx.now;
  s.phaseDeadline = null;
  s.desired = signalsFor(PHASES.GREEN, axis);
  log(s, ctx, 'PHASE_CHANGE', { data: { to: 'GREEN', axis, reason } });
  sendCommand(s, ctx, 'NORMAL');
}

/* ------------------------------------------------------------------ */
/* Scheduler / mode arbitration: runs after EVERY input                */
/* ------------------------------------------------------------------ */

function progress(s, ctx) {
  const { now, cfg } = ctx;

  /* 1. auto-recovery after a restart once the controller confirmed ALL_RED (BEFORE arbitration, so an
     emergency waiting in the queue is honoured in the very same pass instead of one tick later) */
  if (s.mode === 'DEGRADED' && s.degradedReason === 'RESTART_RECOVERY' && s.phase === PHASES.ALL_RED && now >= s.phaseDeadline && isAllRed(s.actual) && !s.pending) {
    s.degradedReason = null;
    setMode(s, ctx, 'AUTOMATIC', 'restart recovery confirmed by controller');
    log(s, ctx, 'RECOVERY_COMPLETE');
  }

  /* 2. mode arbitration (EMERGENCY > MANUAL > AUTOMATIC; DEGRADED/FAIL_SAFE override everything) */
  if (ACTIVE_MODES.includes(s.mode)) {
    const em = emergencyAxis(s);
    if (em) {
      if (s.mode !== 'EMERGENCY') {
        if (s.mode === 'MANUAL') {
          log(s, ctx, 'MANUAL_SUSPENDED_BY_EMERGENCY', { data: { manual: s.manual } });
          s.manual = null;
        }
        setMode(s, ctx, 'EMERGENCY', 'emergency vehicle present');
        log(s, ctx, 'EMERGENCY_PREEMPT', { data: { axis: em } });
      }
    } else if (s.mode === 'EMERGENCY') {
      setMode(s, ctx, 'AUTOMATIC', 'no emergency vehicles left');
      log(s, ctx, 'EMERGENCY_CLEARED');
    }
    if (s.mode === 'MANUAL' && now >= s.manual.expiresAt) {
      log(s, ctx, 'MANUAL_EXPIRED', { data: { manual: s.manual } });
      s.manual = null;
      setMode(s, ctx, 'AUTOMATIC', 'manual override expired');
    }
    // Defensive divergence check: no outstanding command but desired != actual.
    if (!s.pending && !signalsEqual(s.desired, s.actual)) failure(s, ctx, 'DIVERGENCE');
  }

  /* 3. phase machine */
  const target = targetAxis(s); // axis demanded by EMERGENCY / MANUAL, or null (automatic)

  if (SAFE_MODES.includes(s.mode)) {
    // Wind down through the legal sequence and hold ALL_RED. Never GREEN.
    if (s.phase === PHASES.GREEN) startYellow(s, ctx, null, `wind-down (${s.mode})`);
    else if (s.phase === PHASES.YELLOW && now >= s.phaseDeadline) startAllRed(s, ctx, `wind-down (${s.mode})`);
    else if (s.needsResync && s.mode === 'DEGRADED' && !s.pending) {
      s.needsResync = false;
      sendCommand(s, ctx, 'SAFE'); // re-assert the safe desired state, wait for confirmation
    }
    return;
  }

  switch (s.phase) {
    case PHASES.GREEN: {
      if (target && target !== s.axis) {
        startYellow(s, ctx, target, `${s.mode} demands ${target}`);
      } else if (s.mode === 'AUTOMATIC' && now - s.phaseStartedAt >= cfg.minGreenMs) {
        const scores = scoreAll(s, cfg, now);
        const other = oppositeAxis(s.axis);
        if (scores[other].total > scores[s.axis].total) {
          startYellow(s, ctx, other, `score ${scores[other].total} > ${scores[s.axis].total}`);
        }
      }
      break;
    }
    case PHASES.YELLOW: {
      if (target) s.nextAxis = target; // retarget; YELLOW itself is never cut short
      if (now >= s.phaseDeadline) startAllRed(s, ctx, 'yellow elapsed');
      break;
    }
    case PHASES.ALL_RED: {
      if (target) s.nextAxis = target;
      // GREEN needs: clearance time elapsed AND controller has CONFIRMED all-red (desired vs actual).
      if (now >= s.phaseDeadline && isAllRed(s.actual) && !s.pending) {
        const axis = s.nextAxis ?? pickAxisByScore(s, cfg, now, s.axis);
        startGreen(s, ctx, axis, 'clearance elapsed and ALL_RED confirmed');
      }
      break;
    }
  }
}

function targetAxis(s) {
  if (s.mode === 'EMERGENCY') return emergencyAxis(s);
  if (s.mode === 'MANUAL') return s.manual.axis;
  return null;
}

/* ------------------------------------------------------------------ */
/* Controller feedback                                                 */
/* ------------------------------------------------------------------ */

function checkAckTimeout(s, ctx) {
  if (s.pending && ctx.now >= s.pending.deadline) {
    const id = s.pending.id;
    log(s, ctx, 'CONTROLLER_TIMEOUT', { data: { command_id: id, kind: s.pending.kind } });
    s.controller = { ...s.controller, status: 'UNRESPONSIVE', lastError: 'ACK_TIMEOUT' };
    retire(s, id, 'TIMED_OUT');
    s.pending = null;
    failure(s, ctx, 'ACK_TIMEOUT', true);
  }
}

/**
 * Escalation ladder:  normal operation --(fault)--> DEGRADED --(2nd consecutive fault)--> FAIL_SAFE.
 * In both, desired state is forced through the legal wind-down to ALL_RED. Only an operator
 * RETURN_TO_AUTOMATIC (or boot recovery) leaves them.
 */
function failure(s, ctx, reason, pendingAlreadyCleared = false) {
  if (s.pending && !pendingAlreadyCleared) {
    retire(s, s.pending.id, `FAILED:${reason}`);
    s.pending = null;
  }
  s.manual = null;
  if (s.mode === 'FAIL_SAFE') return;
  if (s.mode === 'DEGRADED') {
    s.degradedReason = `${s.degradedReason ?? 'UNKNOWN'} -> ${reason}`;
    setMode(s, ctx, 'FAIL_SAFE', `second consecutive fault: ${reason}`);
    log(s, ctx, 'FAIL_SAFE_ENTERED', { data: { reason } });
    return;
  }
  s.degradedReason = reason;
  s.needsResync = true;
  setMode(s, ctx, 'DEGRADED', reason);
  log(s, ctx, 'DEGRADED_ENTERED', { data: { reason, desired: s.desired, actual: s.actual } });
}

function handleAck(s, ack, ctx) {
  const { now } = ctx;
  const id = ack.command_id ?? s.pending?.id ?? null;
  const status = ack.status;

  if (!s.pending || s.pending.id !== id) {
    const retiredEntry = s.retired.find((r) => r.id === id);
    const why = retiredEntry ? retiredEntry.reason : s.pending ? 'NOT_CURRENT_COMMAND' : 'NO_PENDING_COMMAND';
    log(s, ctx, status === 'ACK' ? 'LATE_ACK_IGNORED' : 'STALE_CONTROLLER_REPORT_IGNORED', { data: { command_id: id, status, why } });
    ctx.result = { outcome: 'IGNORED', reason: why };
    return;
  }

  const cmd = s.pending;
  if (status === 'ACK') {
    s.actual = { ...cmd.desired }; // the ONLY place actual_signals is written
    s.pending = null;
    s.controller = { status: 'ONLINE', lastAckAt: now, lastError: null };
    log(s, ctx, 'CONTROLLER_ACK', { data: { command_id: id, latency_ms: now - cmd.sentAt, actual: s.actual } });
    ctx.result = { outcome: 'APPLIED' };
  } else if (status === 'NACK') {
    s.controller = { ...s.controller, status: 'ONLINE', lastError: ack.reason || 'NACK' };
    log(s, ctx, 'CONTROLLER_NACK', { data: { command_id: id, reason: ack.reason || null } });
    ctx.result = { outcome: 'APPLIED', note: 'NACK handled' };
    failure(s, ctx, 'NACK');
  } else if (status === 'OFFLINE') {
    s.controller = { ...s.controller, status: 'OFFLINE', lastError: 'OFFLINE' };
    log(s, ctx, 'CONTROLLER_OFFLINE', { data: { command_id: id } });
    ctx.result = { outcome: 'APPLIED', note: 'OFFLINE handled' };
    failure(s, ctx, 'OFFLINE');
  }
}

/* ------------------------------------------------------------------ */
/* Telemetry                                                           */
/* ------------------------------------------------------------------ */

function applyTelemetry(s, ev, ctx) {
  const { now } = ctx;
  const id = ev.vehicle_id;
  const seen = s.seen[id];

  // Out-of-order / replayed sequence: anything not newer than what we already applied for this vehicle is stale.
  if (seen && ev.sequence_no <= seen.seq) {
    log(s, ctx, 'TELEMETRY_STALE', {
      direction: ev.direction,
      vehicle_id: id,
      data: { event_id: ev.event_id, event_type: ev.event_type, sequence_no: ev.sequence_no, last_applied_seq: seen.seq },
    });
    ctx.result = { outcome: 'IGNORED_STALE', last_applied_seq: seen.seq };
    return;
  }

  s.seen[id] = { seq: ev.sequence_no, at: now };

  if (ev.event_type === 'VEHICLE_ARRIVED') {
    const existing = s.vehicles[id];
    s.vehicles[id] = {
      direction: ev.direction,
      type: ev.vehicle_type,
      arrivedAt: existing && existing.direction === ev.direction ? existing.arrivedAt : now,
    };
    log(s, ctx, 'VEHICLE_ARRIVED', {
      direction: ev.direction,
      vehicle_id: id,
      data: { event_id: ev.event_id, vehicle_type: ev.vehicle_type, sequence_no: ev.sequence_no, event_timestamp: ev.timestamp, queue: queueCounts(s)[ev.direction] },
    });
    ctx.result = { outcome: 'APPLIED' };
  } else {
    const existing = s.vehicles[id];
    if (existing) {
      delete s.vehicles[id];
      log(s, ctx, 'VEHICLE_CLEARED', {
        direction: existing.direction,
        vehicle_id: id,
        data: { event_id: ev.event_id, sequence_no: ev.sequence_no, event_timestamp: ev.timestamp, queue: queueCounts(s)[existing.direction] },
      });
      ctx.result = { outcome: 'APPLIED' };
    } else {
      // CLEARED before ARRIVED (out of order) or for an unknown vehicle: remember the sequence so the
      // late ARRIVED (lower seq) is discarded; the queue is never decremented below zero.
      log(s, ctx, 'CLEARED_WITHOUT_ARRIVAL', {
        direction: ev.direction,
        vehicle_id: id,
        data: { event_id: ev.event_id, sequence_no: ev.sequence_no },
      });
      ctx.result = { outcome: 'APPLIED_NOOP', note: 'vehicle not in queue; sequence recorded' };
    }
  }
}

function pruneSeen(s, ctx) {
  const keys = Object.keys(s.seen);
  if (keys.length <= SEEN_PRUNE_AT) return;
  for (const k of keys) {
    if (!s.vehicles[k] && ctx.now - s.seen[k].at > ctx.cfg.seenRetentionMs) delete s.seen[k];
  }
}

/* ------------------------------------------------------------------ */
/* Operator commands + arbitration policy                              */
/* ------------------------------------------------------------------ */

function reject(s, ctx, command, code, message) {
  log(s, ctx, 'COMMAND_REJECTED', { data: { command, code, message } });
  ctx.result = { outcome: 'REJECTED', code, message };
}

function handleCommand(s, cmd, ctx) {
  const { now, cfg } = ctx;

  if (cmd.type === 'MANUAL_GREEN_REQUEST') {
    const axis = cmd.axis ?? axisOf(cmd.direction);
    const operator = cmd.operator_id || 'anonymous';
    const ttl = Math.min(cmd.ttl_ms ?? cfg.manualTtlMs, cfg.manualMaxTtlMs);

    if (s.mode === 'EMERGENCY') return reject(s, ctx, cmd, 'EMERGENCY_ACTIVE', 'Emergency preemption in progress; manual override refused.');
    if (SAFE_MODES.includes(s.mode)) return reject(s, ctx, cmd, 'JUNCTION_DEGRADED', `Junction is ${s.mode}; recover with RETURN_TO_AUTOMATIC first.`);
    if (s.mode === 'MANUAL' && s.manual.operatorId !== operator && s.manual.axis !== axis && now < s.manual.expiresAt) {
      return reject(s, ctx, cmd, 'MANUAL_LOCKED', `Manual override held by "${s.manual.operatorId}" for ${s.manual.axis} until ${new Date(s.manual.expiresAt).toISOString()}.`);
    }
    const previous = s.manual;
    s.manual = { axis, operatorId: previous && previous.operatorId !== operator && previous.axis === axis ? previous.operatorId : operator, since: previous?.since ?? now, expiresAt: now + ttl };
    setMode(s, ctx, 'MANUAL', `manual green request for ${axis}`);
    log(s, ctx, 'COMMAND_ACCEPTED', { direction: cmd.direction ?? null, data: { command: { ...cmd, axis }, expires_at: s.manual.expiresAt, previous } });
    ctx.result = { outcome: 'ACCEPTED', axis, expires_at: s.manual.expiresAt };
    return;
  }

  if (cmd.type === 'RETURN_TO_AUTOMATIC') {
    if (s.mode === 'EMERGENCY') return reject(s, ctx, cmd, 'EMERGENCY_ACTIVE', 'Emergency active; the junction returns to AUTOMATIC by itself when it clears.');
    if (s.mode === 'AUTOMATIC') {
      log(s, ctx, 'COMMAND_ACCEPTED', { data: { command: cmd, note: 'already AUTOMATIC' } });
      ctx.result = { outcome: 'ACCEPTED', note: 'already AUTOMATIC' };
      return;
    }
    if (s.mode === 'MANUAL') {
      s.manual = null;
      setMode(s, ctx, 'AUTOMATIC', 'operator RETURN_TO_AUTOMATIC');
      log(s, ctx, 'COMMAND_ACCEPTED', { data: { command: cmd } });
      ctx.result = { outcome: 'ACCEPTED' };
      return;
    }
    // DEGRADED / FAIL_SAFE: allowed only after the wind-down finished (desired is ALL_RED, no command pending).
    if (s.phase !== PHASES.ALL_RED || s.pending) {
      return reject(s, ctx, cmd, 'NOT_SAFE_YET', 'Wind-down to ALL_RED is still in progress; retry when the junction is ALL_RED.');
    }
    s.actual = { ...UNKNOWN_SIGNALS }; // we no longer trust what we believe is displayed
    s.degradedReason = null;
    s.needsResync = false;
    s.phaseStartedAt = now;
    s.phaseDeadline = now + cfg.allRedMs; // fresh clearance period
    setMode(s, ctx, 'AUTOMATIC', 'operator RETURN_TO_AUTOMATIC after fault');
    sendCommand(s, ctx, 'NORMAL'); // resync: controller must confirm ALL_RED before any GREEN
    log(s, ctx, 'COMMAND_ACCEPTED', { data: { command: cmd, note: 'recovering; GREEN withheld until controller confirms ALL_RED' } });
    ctx.result = { outcome: 'ACCEPTED', note: 'recovering' };
    return;
  }

  reject(s, ctx, cmd, 'UNKNOWN_COMMAND', `Unsupported command type ${cmd.type}`);
}

/* ------------------------------------------------------------------ */
/* Crash recovery                                                      */
/* ------------------------------------------------------------------ */

/**
 * Called once per junction when the process starts. We only know what we PERSISTED, not what the
 * physical controller did meanwhile, so: distrust actual_signals, cancel manual sessions, drop the
 * in-flight command, and re-drive the junction to a confirmed ALL_RED through the legal sequence.
 * Queues survive (they are the persisted vehicle map). Auto-resumes to AUTOMATIC once ALL_RED is ACKed.
 */
function recoverOnBoot(s, ctx) {
  const { now, cfg } = ctx;
  const snapshot = { mode: s.mode, phase: s.phase, axis: s.axis, desired: s.desired, pending: s.pending?.id ?? null, manual: s.manual };
  if (s.pending) retire(s, s.pending.id, 'CRASH');
  s.pending = null;
  s.manual = null;
  s.actual = { ...UNKNOWN_SIGNALS };
  s.degradedReason = 'RESTART_RECOVERY';
  s.needsResync = false;
  s.mode = 'DEGRADED';
  log(s, ctx, 'RECOVERY_STARTED', { data: { persisted: snapshot } });

  if (s.phase === PHASES.GREEN) {
    startYellow(s, ctx, null, 'restart recovery wind-down'); // never jump GREEN -> ALL_RED
  } else if (s.phase === PHASES.YELLOW) {
    s.phaseDeadline = Math.max(s.phaseDeadline ?? now, now);
    sendCommand(s, ctx, 'SAFE'); // re-assert YELLOW; progress() moves on at the deadline
  } else {
    s.phaseStartedAt = now;
    s.phaseDeadline = now + cfg.allRedMs;
    sendCommand(s, ctx, 'SAFE'); // re-assert ALL_RED, fresh clearance
  }
  ctx.result = { outcome: 'RECOVERING', from: snapshot };
}
