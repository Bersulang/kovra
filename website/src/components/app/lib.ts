// What the replicas of the app's window are made of: the app's icons (lucide) and its charts.
const P: Record<string, string> = {
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  activity: '<path d="M22 12h-2.5a2 2 0 0 0-1.9 1.5l-2.4 8.4a.25.25 0 0 1-.5 0L9.2 2.2a.25.25 0 0 0-.5 0l-2.3 8.3A2 2 0 0 1 4.5 12H2"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9L9.6 3.9A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  folderOpen: '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.2 10H20a2 2 0 0 1 1.9 2.5l-1.5 6a2 2 0 0 1-2 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.7.9l.8 1.2a2 2 0 0 0 1.7.9H18a2 2 0 0 1 2 2v2"/>',
  sliders: '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  panel: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  restart: '<path d="M21 12a9 9 0 1 1-9-9c2.5 0 4.9 1 6.7 2.7L21 8"/><path d="M21 3v5h-5"/>',
  stop: '<rect width="16" height="16" x="4" y="4" rx="2"/>',
  play: '<path d="M6 4.5a1.5 1.5 0 0 1 2.3-1.3l11.5 7.5a1.5 1.5 0 0 1 0 2.6L8.3 20.8A1.5 1.5 0 0 1 6 19.5z"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  left: '<path d="m15 18-6-6 6-6"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
};
export const ic = (n: string, s = 16, sw = 1.75) =>
  `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[n]}</svg>`;

/** A smooth line through values in 0..1, and the closed area under it, drawn into w x h; `from` is where the line starts (0..1). */
export function curve(v: number[], w: number, h: number, from = 0) {
  const pts = v.map((y, i) => [w * (from + (i / (v.length - 1)) * (1 - from)), h - 2 - y * (h - 6)] as const);
  let line = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    const m = ((x0 + x1) / 2).toFixed(1);
    line += `C${m},${y0.toFixed(1)} ${m},${y1.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
  }
  const end = pts[pts.length - 1];
  return { line, area: `${line}L${w},${h}L${pts[0][0].toFixed(1)},${h}Z`, x: end[0], y: end[1] };
}

/** The same "random" numbers on every build. */
function random(seed: number) {
  let a = seed * 0x9e3779b1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Memory: quickly up after the start (when the start is in the picture), then almost flat. */
export function memory(seed: number, level: number, started = false, n = 40) {
  const r = random(seed);
  const drift = (r() - 0.5) * 0.12;
  return Array.from({ length: n }, (_, i) => level * (started ? 1 - 0.3 * Math.exp(-i / 2.2) : 1) + drift * (i / n) + (r() - 0.5) * 0.003);
}
/** CPU: idle, with a peak now and then. */
export function cpu(seed: number, n = 60) {
  const r = random(seed);
  const v = Array.from({ length: n }, () => 0.2 + r() * 0.025);
  for (let i = 3 + Math.floor(r() * 6); i < n - 4; i += 9 + Math.floor(r() * 9)) {
    const p = 0.4 + r() * 0.5;
    v[i] += p * 0.3;
    v[i + 1] += p;
    v[i + 2] += p * 0.45;
  }
  return v;
}
