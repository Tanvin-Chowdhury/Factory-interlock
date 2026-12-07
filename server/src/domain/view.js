// Read model: turns internal state into the JSON the API/UI consume. Pure.
import { queueCounts } from './engine.js';
import { scoreAll } from './scoring.js';
import { signalsEqual } from './invariants.js';

export function toView(state, cfg, now) {
  const scores = scoreAll(state, cfg, now);
  return {
    id: state.junctionId,
    mode: state.mode,
    phase: state.phase,
    active_axis: state.axis,
    next_axis: state.nextAxis,
    desired_signals: state.desired,
    actual_signals: state.actual,
    signals_diverged: !signalsEqual(state.desired, state.actual),
    queues: queueCounts(state),
    vehicles: Object.entries(state.vehicles)
      .map(([id, v]) => ({ vehicle_id: id, direction: v.direction, vehicle_type: v.type, waiting_ms: now - v.arrivedAt }))
      .sort((a, b) => b.waiting_ms - a.waiting_ms),
    scores,
    phase_remaining_ms: state.phaseDeadline == null ? null : Math.max(0, state.phaseDeadline - now),
    phase_elapsed_ms: now - state.phaseStartedAt,
    manual: state.manual ? { ...state.manual, remaining_ms: Math.max(0, state.manual.expiresAt - now) } : null,
    pending_command: state.pending
      ? { id: state.pending.id, kind: state.pending.kind, phase: state.pending.phase, desired: state.pending.desired, ack_remaining_ms: Math.max(0, state.pending.deadline - now) }
      : null,
    controller: state.controller,
    degraded_reason: state.degradedReason,
    server_time: now,
  };
}
