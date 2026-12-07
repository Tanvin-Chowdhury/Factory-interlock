// Junction configuration. Nothing in the engine refers to "Junction A": everything is config-driven.

export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE']; // high -> low priority

export const DEFAULT_CONFIG = Object.freeze({
  yellowMs: 5000, // GREEN -> YELLOW (5s) per brief
  allRedMs: 2000, // YELLOW -> ALL_RED (2s) per brief
  minGreenMs: 10000, // anti-flapping: a green is held at least this long (not applied to emergency/manual)
  ackTimeoutMs: 3000, // controller must ACK a command within this window, else DEGRADED
  manualTtlMs: 60000, // default manual override lifetime
  manualMaxTtlMs: 300000,
  // scoring formula (see README)
  queueWeight: 1,
  waitWeight: 0.5, // points per second of the oldest waiting vehicle
  starvationAfterMs: 60000,
  starvationBonus: 50,
  weights: { EMERGENCY: 100, TRUCK: 5, FORKLIFT: 3, EMPLOYEE_VEHICLE: 1 },
  seenRetentionMs: 10 * 60 * 1000,
});

const FLOORS = { yellowMs: 5000, allRedMs: 2000 }; // the brief's clearance times are minimums

export function normalizeConfig(input = {}, { enforceFloors = true } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...input, weights: { ...DEFAULT_CONFIG.weights, ...(input.weights || {}) } };
  const errors = [];
  for (const key of ['yellowMs', 'allRedMs', 'minGreenMs', 'ackTimeoutMs', 'manualTtlMs', 'manualMaxTtlMs', 'starvationAfterMs', 'seenRetentionMs']) {
    if (!Number.isFinite(cfg[key]) || cfg[key] <= 0) errors.push(`${key} must be a positive number`);
  }
  for (const key of ['queueWeight', 'waitWeight', 'starvationBonus']) {
    if (!Number.isFinite(cfg[key]) || cfg[key] < 0) errors.push(`${key} must be a non-negative number`);
  }
  for (const t of VEHICLE_TYPES) {
    if (!Number.isFinite(cfg.weights[t]) || cfg.weights[t] < 0) errors.push(`weights.${t} must be a non-negative number`);
  }
  if (enforceFloors) {
    for (const [key, min] of Object.entries(FLOORS)) {
      if (cfg[key] < min) errors.push(`${key} must be >= ${min} (mandatory clearance time)`);
    }
  }
  if (cfg.manualTtlMs > cfg.manualMaxTtlMs) errors.push('manualTtlMs must be <= manualMaxTtlMs');
  if (errors.length) {
    const e = new Error(`Invalid junction config: ${errors.join('; ')}`);
    e.code = 'INVALID_CONFIG';
    e.details = errors;
    throw e;
  }
  return cfg;
}
