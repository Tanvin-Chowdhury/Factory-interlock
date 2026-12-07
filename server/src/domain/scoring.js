// Deterministic phase scoring. Pure: same (state, config, now) always gives the same scores.
//
//   score(axis) = queueWeight * vehiclesWaiting
//               + sum(priorityWeight[type])            // EMERGENCY 100 > TRUCK 5 > FORKLIFT 3 > EMPLOYEE_VEHICLE 1
//               + waitWeight * oldestWaitSeconds        // wait-time pressure
//               + (oldestWait >= starvationAfter ? starvationBonus : 0)   // starvation protection
//
// An axis only wins if it scores strictly higher than the current one (ties keep the current green).

import { AXES, axisOf, oppositeAxis } from './invariants.js';

export function scoreAxis(state, axis, cfg, now) {
  let queue = 0;
  let priority = 0;
  let oldestMs = 0;
  for (const v of Object.values(state.vehicles)) {
    if (axisOf(v.direction) !== axis) continue;
    queue += 1;
    priority += cfg.weights[v.type] ?? 0;
    oldestMs = Math.max(oldestMs, now - v.arrivedAt);
  }
  const wait = cfg.waitWeight * (oldestMs / 1000);
  const starvation = queue > 0 && oldestMs >= cfg.starvationAfterMs ? cfg.starvationBonus : 0;
  const total = cfg.queueWeight * queue + priority + wait + starvation;
  return {
    axis,
    total: Math.round(total * 100) / 100,
    queue,
    priority,
    wait: Math.round(wait * 100) / 100,
    starvation,
    oldestWaitMs: oldestMs,
  };
}

export function scoreAll(state, cfg, now) {
  return { NS: scoreAxis(state, 'NS', cfg, now), EW: scoreAxis(state, 'EW', cfg, now) };
}

/** Axis that should be served next according to score. Deterministic tie-break: alternate away from `current`, else NS. */
export function pickAxisByScore(state, cfg, now, current = null) {
  const s = scoreAll(state, cfg, now);
  if (s.NS.total > s.EW.total) return 'NS';
  if (s.EW.total > s.NS.total) return 'EW';
  return current ? oppositeAxis(current) : 'NS';
}

export { AXES };
