import React from 'react';

const LAMP = { RED: '#D64545', YELLOW: '#F2B705', GREEN: '#2E9E5B', UNKNOWN: '#9A9A94' };
const HEAD = { N: [200, 128], S: [200, 272], W: [128, 200], E: [272, 200] };
const QUEUE_DIR = { N: [0, -1], S: [0, 1], W: [-1, 0], E: [1, 0] };
const QUEUE_START = { N: [200, 100], S: [200, 300], W: [100, 200], E: [300, 200] };
const NAMES = { N: 'North', S: 'South', E: 'East', W: 'West' };

function Head({ dir, desired, actual }) {
  const [x, y] = HEAD[dir];
  const diverged = desired !== actual;
  return (
    <g>
      <title>{`${NAMES[dir]}: commanded ${desired}, confirmed ${actual}`}</title>
      <circle cx={x} cy={y} r="17" fill="#1F2328" />
      {/* outer ring = what the engine commanded (desired) */}
      <circle cx={x} cy={y} r="14" fill="none" stroke={LAMP[desired] ?? LAMP.UNKNOWN} strokeWidth="3" strokeDasharray={diverged ? '5 3' : undefined} />
      {/* inner lamp = what the controller confirmed (actual) */}
      <circle cx={x} cy={y} r="8" fill={LAMP[actual] ?? LAMP.UNKNOWN} />
    </g>
  );
}

function Queue({ dir, count }) {
  const [sx, sy] = QUEUE_START[dir];
  const [dx, dy] = QUEUE_DIR[dir];
  const shown = Math.min(count, 7);
  const horizontal = dx !== 0;
  return (
    <g>
      {Array.from({ length: shown }, (_, i) => (
        <rect key={i} x={sx + dx * i * 15 - (horizontal ? 6 : 8)} y={sy + dy * i * 15 - (horizontal ? 8 : 6)} width={horizontal ? 12 : 16} height={horizontal ? 16 : 12} rx="2" fill="#1D4E89" />
      ))}
      <text x={sx + dx * 118 + (horizontal ? 0 : 26)} y={sy + dy * 118 + (horizontal ? -14 : 5)} textAnchor="middle" className="queue-count">
        {count}
      </text>
    </g>
  );
}

export default function Intersection({ state }) {
  const d = state.desired_signals;
  const a = state.actual_signals;
  return (
    <svg viewBox="0 0 400 400" role="img" aria-label={`Intersection ${state.id}, mode ${state.mode}, phase ${state.phase}`} className="plan">
      <rect width="400" height="400" fill="#D9D6CE" />
      <rect x="160" y="0" width="80" height="400" fill="#4A4F55" />
      <rect x="0" y="160" width="400" height="80" fill="#4A4F55" />
      <rect x="160" y="160" width="80" height="80" fill="#5A5F66" />
      {/* hazard-striped conflict zone edge */}
      <rect x="160" y="160" width="80" height="80" fill="none" stroke="#F2B705" strokeWidth="2" strokeDasharray="8 6" />
      {/* lane centre lines */}
      <g stroke="#E9E6DE" strokeWidth="1.5" strokeDasharray="10 8">
        <line x1="200" y1="0" x2="200" y2="160" /><line x1="200" y1="240" x2="200" y2="400" />
        <line x1="0" y1="200" x2="160" y2="200" /><line x1="240" y1="200" x2="400" y2="200" />
      </g>
      {/* stop lines */}
      <g stroke="#E9E6DE" strokeWidth="4">
        <line x1="160" y1="156" x2="200" y2="156" /><line x1="200" y1="244" x2="240" y2="244" />
        <line x1="156" y1="200" x2="156" y2="240" /><line x1="244" y1="160" x2="244" y2="200" />
      </g>
      {['N', 'S', 'E', 'W'].map((dir) => (
        <React.Fragment key={dir}>
          <Queue dir={dir} count={state.queues[dir]} />
          <Head dir={dir} desired={d[dir]} actual={a[dir]} />
        </React.Fragment>
      ))}
      <g className="compass">
        <text x="200" y="16" textAnchor="middle">N</text><text x="200" y="394" textAnchor="middle">S</text>
        <text x="10" y="205" textAnchor="middle">W</text><text x="390" y="205" textAnchor="middle">E</text>
      </g>
    </svg>
  );
}
