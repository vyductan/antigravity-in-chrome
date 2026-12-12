import type { TabGroupColor } from './protocol.js';

export const DEFAULT_TAB_GROUP_TITLE = 'Antigravity';

export const SESSION_GROUP_COLORS: readonly TabGroupColor[] = [
  'blue',
  'cyan',
  'purple',
  'green',
  'orange',
  'pink',
  'yellow',
  'red',
  'grey'
];

export const GROUP_STATUS_PREFIX_RX = /^(?:\s*(?:⌛|🔔|✅))+\s*/u;

export function sanitizeGroupTitle(raw?: string): string {
  if (!raw || typeof raw !== 'string') return DEFAULT_TAB_GROUP_TITLE;
  const cleaned = raw.replace(GROUP_STATUS_PREFIX_RX, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return DEFAULT_TAB_GROUP_TITLE;
  return cleaned.length > 28 ? `${cleaned.slice(0, 27).trimEnd()}…` : cleaned;
}

export function formatGroupTitleWithStatus(
  baseTitle: string,
  status: 'idle' | 'working' | 'waiting_human' | 'finished'
): string {
  const clean = sanitizeGroupTitle(baseTitle);
  switch (status) {
    case 'working':
      return `⌛ ${clean}`;
    case 'waiting_human':
      return `🔔 ${clean}`;
    case 'finished':
      return `✅ ${clean}`;
    default:
      return clean;
  }
}

export function pickSessionGroupColor(
  preferred: TabGroupColor,
  usedColors: Iterable<TabGroupColor>
): TabGroupColor {
  const used = new Set<TabGroupColor>(usedColors);
  if (!used.has(preferred)) return preferred;
  for (const color of SESSION_GROUP_COLORS) {
    if (!used.has(color)) return color;
  }
  return preferred;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface CursorTrajectory {
  durationMs: number;
  points: Point2D[];
  anglesDeg: number[];
}

function quinticSmoothstep(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return t * t * t * (10 - 15 * t + 6 * t * t);
}

/**
 * Computes a natural Fitts's Law cursor path with a gentle arc, subtle overshoot,
 * and velocity-based pointer tilt.
 */
export function computeCursorTrajectory(
  from: Point2D,
  to: Point2D,
  opts?: { reducedMotion?: boolean; steps?: number }
): CursorTrajectory {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);

  if (opts?.reducedMotion || dist < 1) {
    return {
      durationMs: 0,
      points: [{ x: to.x, y: to.y }],
      anglesDeg: [0]
    };
  }

  const rawMs = Math.round(80 + 70 * Math.log2(dist / 24 + 1));
  const durationMs = Math.max(140, Math.min(380, rawMs));
  const steps = Math.max(4, Math.min(32, opts?.steps ?? 16));

  const mainEnds = 0.8;
  const fixStarts = 0.66;
  const overshootPx = Math.min(0.03 * dist, 4);
  const arcSign = dx * 0.8 - dy * 0.6 > 0 ? -1 : 1;
  const arcPx = arcSign * Math.min(0.1 * dist, 28);

  const ux = dx / dist;
  const uy = dy / dist;
  const nx = -uy;
  const ny = ux;

  const points: Point2D[] = [];
  for (let i = 0; i <= steps; i++) {
    if (i === 0) {
      points.push({ x: from.x, y: from.y });
      continue;
    }
    if (i === steps) {
      points.push({ x: to.x, y: to.y });
      continue;
    }
    const p = i / steps;
    const mainProgress = quinticSmoothstep(Math.min(1, p / mainEnds));
    const fixProgress = quinticSmoothstep(Math.max(0, (p - fixStarts) / (1 - fixStarts)));
    const u = ((dist + overshootPx) * mainProgress - overshootPx * fixProgress) / dist;
    const arcOffset = arcPx * Math.sin(Math.PI * Math.max(0, Math.min(1, u)));

    points.push({
      x: Number((from.x + dx * u + nx * arcOffset).toFixed(2)),
      y: Number((from.y + dy * u + ny * arcOffset).toFixed(2))
    });
  }

  const anglesDeg: number[] = points.map((_pt, i) => {
    if (i === 0 || i === steps) return 0;
    const prev = points[i - 1];
    const next = points[i + 1];
    const dt = (2 * durationMs) / steps;
    const projectedVel = ((next.x - prev.x - (next.y - prev.y)) * Math.SQRT1_2) / Math.max(dt, 1);
    return Number((9 * Math.tanh(projectedVel / 1.8)).toFixed(2));
  });

  return { durationMs, points, anglesDeg };
}

export const WINDOW_SIZE_PRESETS = {
  mobile: { width: 390, height: 844 },
  tablet: { width: 820, height: 1180 },
  desktop: { width: 1440, height: 900 }
} as const;

export type WindowSizePreset = keyof typeof WINDOW_SIZE_PRESETS;

export function resolveWindowSize(opts: {
  width?: number;
  height?: number;
  preset?: WindowSizePreset;
}): { width: number; height: number } {
  const base = opts.preset ? WINDOW_SIZE_PRESETS[opts.preset] : undefined;
  const rawW =
    typeof opts.width === 'number' && Number.isFinite(opts.width) ? opts.width : base?.width;
  const rawH =
    typeof opts.height === 'number' && Number.isFinite(opts.height) ? opts.height : base?.height;

  if (rawW === undefined || rawH === undefined) {
    throw new Error('Provide a preset ("mobile", "tablet", "desktop") or both width and height.');
  }

  return {
    width: Math.max(320, Math.min(3840, Math.round(rawW))),
    height: Math.max(320, Math.min(2400, Math.round(rawH)))
  };
}

/**
 * Only allow starting the silent Web Audio keep-alive after a user gesture on
 * the document so Chrome does not emit autoplay warnings into extension errors.
 */
export function canStartAudioKeepAlive(
  userActivation?: { hasBeenActive?: boolean } | null
): boolean {
  return userActivation?.hasBeenActive === true;
}
