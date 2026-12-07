// Safety invariants. Pure functions, no I/O. Every state commit passes through these.

export const DIRECTIONS = ['N', 'S', 'E', 'W'];
export const AXES = { NS: ['N', 'S'], EW: ['E', 'W'] };
export const PHASES = { GREEN: 'GREEN', YELLOW: 'YELLOW', ALL_RED: 'ALL_RED' };

export class SafetyViolation extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SafetyViolation';
    this.details = details;
  }
}

export function axisOf(direction) {
  if (AXES.NS.includes(direction)) return 'NS';
  if (AXES.EW.includes(direction)) return 'EW';
  throw new Error(`Unknown direction: ${direction}`);
}

export function oppositeAxis(axis) {
  return axis === 'NS' ? 'EW' : 'NS';
}

/** The only legal way to build a signal set: from (phase, axis). Clients never write raw signals. */
export function signalsFor(phase, axis) {
  const s = { N: 'RED', S: 'RED', E: 'RED', W: 'RED' };
  if (phase === PHASES.ALL_RED) return s;
  for (const d of AXES[axis]) s[d] = phase; // GREEN or YELLOW
  return s;
}

export const ALL_RED_SIGNALS = Object.freeze(signalsFor(PHASES.ALL_RED));
export const UNKNOWN_SIGNALS = Object.freeze({ N: 'UNKNOWN', S: 'UNKNOWN', E: 'UNKNOWN', W: 'UNKNOWN' });

export function signalsEqual(a, b) {
  return DIRECTIONS.every((d) => a[d] === b[d]);
}

export function isAllRed(signals) {
  return DIRECTIONS.every((d) => signals[d] === 'RED');
}

/**
 * Invariant 1: No conflicting greens.
 * Stricter than the brief: if ANY direction on an axis is GREEN, every direction on the
 * crossing axis must be RED (so GREEN+YELLOW across axes is also rejected).
 */
export function assertSafe(signals, label = 'signals') {
  for (const [axis, dirs] of Object.entries(AXES)) {
    const other = AXES[oppositeAxis(axis)];
    if (dirs.some((d) => signals[d] === 'GREEN')) {
      const offenders = other.filter((d) => signals[d] !== 'RED');
      if (offenders.length) {
        throw new SafetyViolation(`Conflicting signals in ${label}: ${axis} is GREEN while ${offenders.join(',')} is not RED`, {
          signals,
        });
      }
    }
  }
  // Both directions of one axis must always show the same aspect.
  for (const dirs of Object.values(AXES)) {
    if (signals[dirs[0]] !== signals[dirs[1]]) {
      throw new SafetyViolation(`Inconsistent aspects on one axis in ${label}`, { signals });
    }
  }
  return true;
}

/** Invariant 2: mandatory clearance sequence GREEN -> YELLOW -> ALL_RED -> GREEN. */
const ALLOWED = {
  GREEN: ['YELLOW'],
  YELLOW: ['ALL_RED'],
  ALL_RED: ['GREEN', 'ALL_RED'], // ALL_RED -> ALL_RED = re-assertion / resync only
};

export function assertTransition(from, to) {
  if (!ALLOWED[from]?.includes(to)) {
    throw new SafetyViolation(`Forbidden phase transition ${from} -> ${to}`, { from, to });
  }
  return true;
}
