// ROS display layers on the 2D map (RViz-style): any Path, Pose, Odometry, LaserScan, Marker(Array), Point or
// Polygon topic, moved into the map frame with the TF tree received in the browser (/tf, /tf_static).

export type To = (v: number) => number;

/** A 2D rigid transform (frame -> parent): x, y, yaw. */
interface T2 {
  x: number;
  y: number;
  yaw: number;
}

const yawOf = (q: { x: number; y: number; z: number; w: number }) => Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z));
const compose = (a: T2, b: T2): T2 => ({ x: a.x + Math.cos(a.yaw) * b.x - Math.sin(a.yaw) * b.y, y: a.y + Math.sin(a.yaw) * b.x + Math.cos(a.yaw) * b.y, yaw: a.yaw + b.yaw });
const apply = (t: T2, x: number, y: number): [number, number] => [t.x + Math.cos(t.yaw) * x - Math.sin(t.yaw) * y, t.y + Math.sin(t.yaw) * x + Math.cos(t.yaw) * y];

interface TfEdge extends T2 {
  parent: string;
  t: number;
  static: boolean;
}

/** The TF tree, flattened to the ground plane. */
export class TfBuffer {
  edges = new Map<string, TfEdge>();
  fixed = 'map';

  add(msg: unknown, isStatic: boolean, t: number) {
    const tr = (msg as { transforms?: { header: { frame_id: string }; child_frame_id: string; transform: { translation: { x: number; y: number }; rotation: { x: number; y: number; z: number; w: number } } }[] }).transforms ?? [];
    for (const x of tr) {
      const child = x.child_frame_id.replace(/^\//, '');
      this.edges.set(child, { parent: x.header.frame_id.replace(/^\//, ''), x: x.transform.translation.x, y: x.transform.translation.y, yaw: yawOf(x.transform.rotation), t, static: isStatic });
    }
    // The fixed frame: map if it exists, else odom, else the root of the first chain.
    const frames = new Set([...this.edges.keys(), ...[...this.edges.values()].map((e) => e.parent)]);
    this.fixed = frames.has('map') ? 'map' : frames.has('odom') ? 'odom' : this.fixed;
  }

  /** frame -> the map frame, or null when the chain does not reach it. The map frame is `map`; a tree without
   *  `map` (odometry-only stacks) has its root taken as the map. */
  lookup(frame: string): T2 | null {
    let f = frame.replace(/^\//, '') || 'map';
    let acc: T2 = { x: 0, y: 0, yaw: 0 };
    const hasMap = this.edges.has('map') || [...this.edges.values()].some((e) => e.parent === 'map');
    for (let i = 0; i < 32; i++) {
      if (f === 'map') return acc;
      const e = this.edges.get(f);
      if (!e) return hasMap ? null : acc;
      acc = compose(e, acc);
      f = e.parent;
    }
    return null;
  }

  frames(): string[] {
    return [...new Set([...this.edges.keys(), ...[...this.edges.values()].map((e) => e.parent)])].sort();
  }
}

export const SUPPORTED_TYPES = [
  'nav_msgs/msg/Path',
  'nav_msgs/msg/Odometry',
  'geometry_msgs/msg/PoseStamped',
  'geometry_msgs/msg/PoseWithCovarianceStamped',
  'geometry_msgs/msg/PointStamped',
  'geometry_msgs/msg/PolygonStamped',
  'sensor_msgs/msg/LaserScan',
  'visualization_msgs/msg/Marker',
  'visualization_msgs/msg/MarkerArray',
];

/** How often each type is worth refreshing on the map. */
export function layerHz(type: string): number {
  if (type.endsWith('/Path') || type.endsWith('/PolygonStamped')) return 2;
  if (type.endsWith('/LaserScan') || type.includes('Marker')) return 10;
  return 20;
}

export interface RosLayer {
  topic: string;
  type: string;
  color: string;
  visible: boolean;
  msg: unknown | null;
  trail: [number, number][];
  /** Frame of the last message that could not be placed (missing TF). */
  missingFrame?: string;
}

type Hdr = { header?: { frame_id?: string } };
type Pose = { position: { x: number; y: number; z?: number }; orientation: { x: number; y: number; z: number; w: number } };
type Rgba = { r: number; g: number; b: number; a: number };

const rgba = (c: Rgba | undefined, fallback: string) => (c && c.a > 0 ? `rgba(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)},${c.a})` : fallback);

function arrow(ctx: CanvasRenderingContext2D, X: To, Y: To, x: number, y: number, yaw: number, len: number, color: string) {
  const x1 = x + Math.cos(yaw) * len, y1 = y + Math.sin(yaw) * len;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(X(x), Y(y));
  ctx.lineTo(X(x1), Y(y1));
  ctx.stroke();
  const h = len * 0.3;
  ctx.beginPath();
  ctx.moveTo(X(x1), Y(y1));
  ctx.lineTo(X(x1 - Math.cos(yaw - 0.45) * h), Y(y1 - Math.sin(yaw - 0.45) * h));
  ctx.lineTo(X(x1 - Math.cos(yaw + 0.45) * h), Y(y1 - Math.sin(yaw + 0.45) * h));
  ctx.closePath();
  ctx.fill();
}

function drawMarker(ctx: CanvasRenderingContext2D, X: To, Y: To, s: number, m: Record<string, unknown>, tf: TfBuffer, fallback: string, layer: RosLayer) {
  const frame = (m.header as { frame_id?: string } | undefined)?.frame_id ?? '';
  const base = tf.lookup(frame);
  if (!base) {
    layer.missingFrame = frame;
    return;
  }
  const pose = m.pose as Pose;
  const T = compose(base, { x: pose.position.x, y: pose.position.y, yaw: yawOf(pose.orientation) });
  const sc = m.scale as { x: number; y: number; z: number };
  const color = rgba(m.color as Rgba, fallback);
  const pts = (m.points as { x: number; y: number }[] | undefined) ?? [];
  const cols = (m.colors as Rgba[] | undefined) ?? [];
  const P = (p: { x: number; y: number }): [number, number] => apply(T, p.x, p.y);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(1, (sc?.x ?? 0.05) * s);
  switch (m.type as number) {
    case 0: // ARROW
      if (pts.length >= 2) {
        const [a, b] = [P(pts[0]), P(pts[1])];
        arrow(ctx, X, Y, a[0], a[1], Math.atan2(b[1] - a[1], b[0] - a[0]), Math.hypot(b[0] - a[0], b[1] - a[1]), color);
      } else arrow(ctx, X, Y, T.x, T.y, T.yaw, sc?.x || 0.5, color);
      break;
    case 1: // CUBE
    case 3: // CYLINDER
    case 2: { // SPHERE
      const w = sc?.x || 0.1, h = sc?.y || 0.1;
      ctx.save();
      ctx.translate(X(T.x), Y(T.y));
      ctx.rotate(-T.yaw);
      ctx.beginPath();
      if (m.type === 1) ctx.rect((-w / 2) * s, (-h / 2) * s, w * s, h * s);
      else ctx.ellipse(0, 0, (w / 2) * s, (h / 2) * s, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      break;
    }
    case 4: // LINE_STRIP
    case 5: { // LINE_LIST
      ctx.lineWidth = Math.max(1, (sc?.x || 0.03) * s);
      ctx.beginPath();
      pts.forEach((p, i) => {
        const [x, y] = P(p);
        if (m.type === 4 ? i === 0 : i % 2 === 0) ctx.moveTo(X(x), Y(y));
        else ctx.lineTo(X(x), Y(y));
      });
      ctx.stroke();
      break;
    }
    case 6: // CUBE_LIST
    case 7: // SPHERE_LIST
    case 8: { // POINTS
      const r = Math.max(1.5, ((sc?.x || 0.05) * s) / 2);
      pts.forEach((p, i) => {
        const [x, y] = P(p);
        ctx.fillStyle = cols[i] ? rgba(cols[i], color) : color;
        ctx.beginPath();
        if (m.type === 6) ctx.rect(X(x) - r, Y(y) - r, 2 * r, 2 * r);
        else ctx.arc(X(x), Y(y), r, 0, Math.PI * 2);
        ctx.fill();
      });
      break;
    }
    case 9: // TEXT_VIEW_FACING
      ctx.font = `${Math.max(10, Math.min(28, (sc?.z || 0.3) * s))}px monospace`;
      ctx.fillText(String(m.text ?? ''), X(T.x), Y(T.y));
      break;
    case 11: { // TRIANGLE_LIST
      for (let i = 0; i + 2 < pts.length; i += 3) {
        const [a, b, c] = [P(pts[i]), P(pts[i + 1]), P(pts[i + 2])];
        ctx.fillStyle = cols[i] ? rgba(cols[i], color) : color;
        ctx.beginPath();
        ctx.moveTo(X(a[0]), Y(a[1]));
        ctx.lineTo(X(b[0]), Y(b[1]));
        ctx.lineTo(X(c[0]), Y(c[1]));
        ctx.fill();
      }
      break;
    }
    case 10: { // MESH_RESOURCE: its footprint
      const w = sc?.x || 0.3, h = sc?.y || 0.3;
      ctx.save();
      ctx.translate(X(T.x), Y(T.y));
      ctx.rotate(-T.yaw);
      ctx.setLineDash([4, 3]);
      ctx.strokeRect((-w / 2) * s, (-h / 2) * s, w * s, h * s);
      ctx.restore();
      break;
    }
  }
}

/** Draws one layer in the map frame. */
export function drawLayer(ctx: CanvasRenderingContext2D, X: To, Y: To, s: number, layer: RosLayer, tf: TfBuffer) {
  const msg = layer.msg as Record<string, unknown> & Hdr;
  if (!layer.visible || !msg) return;
  layer.missingFrame = undefined;
  const c = layer.color;
  const place = (frame: string | undefined) => {
    const t = tf.lookup(frame ?? '');
    if (!t) layer.missingFrame = frame;
    return t;
  };
  const ty = layer.type;
  if (ty.endsWith('/Path')) {
    const poses = (msg.poses as ({ pose: Pose } & Hdr)[]) ?? [];
    const t = place(msg.header?.frame_id);
    if (!t) return;
    ctx.strokeStyle = c;
    ctx.lineWidth = 2;
    ctx.beginPath();
    poses.forEach((p, i) => {
      const [x, y] = apply(t, p.pose.position.x, p.pose.position.y);
      if (i === 0) ctx.moveTo(X(x), Y(y));
      else ctx.lineTo(X(x), Y(y));
    });
    ctx.stroke();
  } else if (ty.endsWith('/Odometry') || ty.endsWith('/PoseStamped') || ty.endsWith('/PoseWithCovarianceStamped')) {
    const pose = (ty.endsWith('/PoseStamped') ? msg.pose : (msg.pose as { pose: Pose }).pose) as Pose;
    const t = place(msg.header?.frame_id);
    if (!t) return;
    const T = compose(t, { x: pose.position.x, y: pose.position.y, yaw: yawOf(pose.orientation) });
    if (ty.endsWith('/Odometry')) {
      const last = layer.trail[layer.trail.length - 1];
      if (!last || Math.hypot(last[0] - T.x, last[1] - T.y) > 0.05) layer.trail.push([T.x, T.y]);
      if (layer.trail.length > 600) layer.trail.shift();
      ctx.strokeStyle = c;
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      layer.trail.forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y))));
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    arrow(ctx, X, Y, T.x, T.y, T.yaw, 0.6, c);
  } else if (ty.endsWith('/PointStamped')) {
    const t = place(msg.header?.frame_id);
    if (!t) return;
    const p = msg.point as { x: number; y: number };
    const [x, y] = apply(t, p.x, p.y);
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.arc(X(x), Y(y), 5, 0, Math.PI * 2);
    ctx.fill();
  } else if (ty.endsWith('/PolygonStamped')) {
    const t = place(msg.header?.frame_id);
    if (!t) return;
    const pts = ((msg.polygon as { points: { x: number; y: number }[] }).points ?? []).map((p) => apply(t, p.x, p.y));
    ctx.strokeStyle = c;
    ctx.lineWidth = 2;
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y))));
    ctx.closePath();
    ctx.stroke();
  } else if (ty.endsWith('/LaserScan')) {
    const t = place(msg.header?.frame_id);
    if (!t) return;
    const r = msg.ranges as number[];
    const a0 = msg.angle_min as number, da = msg.angle_increment as number;
    const rmax = (msg.range_max as number) || 1e9;
    ctx.fillStyle = c;
    for (let i = 0; i < r.length; i++) {
      const d = r[i];
      if (!(d > 0) || d > rmax || !Number.isFinite(d)) continue;
      const [x, y] = apply(t, d * Math.cos(a0 + i * da), d * Math.sin(a0 + i * da));
      ctx.fillRect(X(x) - 1, Y(y) - 1, 2, 2);
    }
  } else if (ty.endsWith('/MarkerArray')) {
    for (const m of (msg.markers as Record<string, unknown>[]) ?? []) {
      if (m.action === 3) continue; // DELETEALL
      if (m.action === 2) continue; // DELETE
      drawMarker(ctx, X, Y, s, m, tf, c, layer);
    }
  } else if (ty.endsWith('/Marker')) {
    if (msg.action !== 2 && msg.action !== 3) drawMarker(ctx, X, Y, s, msg, tf, c, layer);
  }
}

/** Every TF frame as small x (red) / y (green) axes with its name. */
export function drawTfAxes(ctx: CanvasRenderingContext2D, X: To, Y: To, tf: TfBuffer) {
  ctx.font = '10px monospace';
  // Frames at the same place (identity transforms) share one label.
  const labels = new Map<string, { x: number; y: number; names: string[] }>();
  for (const f of tf.frames()) {
    const t = tf.lookup(f);
    if (!t) continue;
    const L = 0.3;
    for (const [ang, col] of [[0, '#ff5c6c'], [Math.PI / 2, '#8ef0a0']] as [number, string][]) {
      ctx.strokeStyle = col;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(X(t.x), Y(t.y));
      ctx.lineTo(X(t.x + Math.cos(t.yaw + ang) * L), Y(t.y + Math.sin(t.yaw + ang) * L));
      ctx.stroke();
    }
    const key = `${Math.round(X(t.x) / 4)},${Math.round(Y(t.y) / 4)}`;
    const l = labels.get(key) ?? { x: X(t.x), y: Y(t.y), names: [] };
    l.names.push(f);
    labels.set(key, l);
  }
  ctx.fillStyle = 'rgba(200,211,245,0.85)';
  for (const l of labels.values()) ctx.fillText(l.names.join(', '), l.x + 4, l.y - 4);
}
