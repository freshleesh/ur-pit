import type { TelemetryRun } from '../protocol/store';
import type { CarState, MapImage, OverlayFrame } from '../protocol/types';

export interface LayerVisibility {
  map: boolean;
  raceline: boolean;
  sectors: boolean;
  scan: boolean;
  paths: boolean;
  trails: boolean;
  compare: boolean;
  hiddenOverlays: Set<string>;
}

export interface Camera2D {
  x: number;
  y: number;
  scale: number; // px per metre
  follow: boolean;
  /** View rotation (rad, counter-clockwise on screen; right-button drag). */
  rot?: number;
}

export interface Canvas2DOptions {
  run: TelemetryRun;
  compareRun: TelemetryRun | null;
  t: number; // absolute time
  cam: Camera2D;
  vis: LayerVisibility;
  poseDrag: { x0: number; y0: number; x1: number; y1: number } | null;
  /** Extra world-frame drawing (ROS display layers, TF axes), called after the cars. */
  extra?: (ctx: CanvasRenderingContext2D, toSx: (x: number) => number, toSy: (y: number) => number, scale: number) => void;
}

interface MapCache {
  rev: number;
  canvas: HTMLCanvasElement;
  map: MapImage;
}

function buildMapCanvas(map: MapImage): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(1, map.width);
  c.height = Math.max(1, map.height);
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  const img = ctx.createImageData(map.width, map.height);
  const data = img.data;
  let cellIdx = 0;
  const total = map.width * map.height;
  for (const [val, count] of map.rle) {
    let r = 10;
    let g = 16;
    let b = 28;
    let a = 0;
    if (val === 0) {
      r = 16;
      g = 24;
      b = 42;
      a = 200;
    } else if (val > 0 && val <= 100) {
      const k = val / 100;
      r = Math.round(55 + k * 145);
      g = Math.round(70 + k * 140);
      b = Math.round(100 + k * 140);
      a = 240;
    }
    const end = Math.min(total, cellIdx + count);
    for (let idx = cellIdx; idx < end; idx++) {
      const gx = idx % map.width;
      const gy = Math.floor(idx / map.width);
      const canvasY = map.height - 1 - gy;
      const p = (canvasY * map.width + gx) * 4;
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = a;
    }
    cellIdx = end;
    if (cellIdx >= total) break;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

function speedColor(v: number, vMin: number, vMax: number): string {
  const u = Math.max(0, Math.min(1, (v - vMin) / Math.max(0.5, vMax - vMin)));
  if (u < 0.5) {
    const k = u * 2;
    const r = 255;
    const g = Math.round(92 + k * 120);
    const b = Math.round(108 - k * 40);
    return `rgb(${r},${g},${b})`;
  }
  const k = (u - 0.5) * 2;
  const r = Math.round(255 - k * 194);
  const g = Math.round(212 + k * 16);
  const b = Math.round(68 + k * 84);
  return `rgb(${r},${g},${b})`;
}

export class RaceCanvas2D {
  private mapCache: MapCache | null = null;

  draw(canvas: HTMLCanvasElement, opts: Canvas2DOptions): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w === 0 || h === 0) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#060911';
    ctx.fillRect(0, 0, w, h);
    // View rotation: everything below is drawn in world-aligned screen coordinates, rotated about the centre.
    const rot = opts.cam.rot ?? 0;
    if (rot !== 0) {
      ctx.translate(w / 2, h / 2);
      ctx.rotate(-rot);
      ctx.translate(-w / 2, -h / 2);
    }

    const { run, compareRun, t, cam, vis, poseDrag } = opts;
    const primary = run.primaryCarName();
    const egoSeries = run.cars.get(primary);
    const egoNow = egoSeries?.carAt(t) ?? null;

    const camX = cam.follow && egoNow ? egoNow.x : cam.x;
    const camY = cam.follow && egoNow ? egoNow.y : cam.y;
    const s = cam.scale;
    const toSx = (wx: number) => w / 2 + (wx - camX) * s;
    const toSy = (wy: number) => h / 2 - (wy - camY) * s;

    // 1 m grid
    const gridStep = s > 28 ? 1 : s > 10 ? 2 : 5;
    ctx.strokeStyle = 'rgba(39, 51, 77, 0.45)';
    ctx.lineWidth = 1;
    const half = Math.hypot(w, h) / (2 * s); // covers the view at any rotation
    const xStart = Math.floor((camX - half) / gridStep) * gridStep;
    const xEnd = camX + half;
    const yStart = Math.floor((camY - half) / gridStep) * gridStep;
    const yEnd = camY + half;
    ctx.beginPath();
    for (let gx = xStart; gx <= xEnd; gx += gridStep) {
      const sx = toSx(gx);
      ctx.moveTo(sx, h / 2 - half * s);
      ctx.lineTo(sx, h / 2 + half * s);
    }
    for (let gy = yStart; gy <= yEnd; gy += gridStep) {
      const sy = toSy(gy);
      ctx.moveTo(w / 2 - half * s, sy);
      ctx.lineTo(w / 2 + half * s, sy);
    }
    ctx.stroke();

    // Map OccupancyGrid
    if (vis.map && run.map && run.map.width > 0 && run.map.height > 0) {
      if (!this.mapCache || this.mapCache.rev !== run.staticRev) {
        this.mapCache = { rev: run.staticRev, canvas: buildMapCanvas(run.map), map: run.map };
      }
      const m = this.mapCache.map;
      ctx.save();
      ctx.translate(toSx(m.origin[0]), toSy(m.origin[1]));
      ctx.rotate(-m.origin[2]);
      ctx.imageSmoothingEnabled = s < 15;
      ctx.scale(m.resolution * s, m.resolution * s);
      ctx.drawImage(this.mapCache.canvas, 0, -m.height, m.width, m.height);
      ctx.restore();
    }

    // Track walls, sectors, raceline
    if (run.track) {
      const tr = run.track;
      const drawPoly = (pts: [number, number][], color: string, lw: number, close = true) => {
        if (pts.length < 2) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = lw;
        ctx.beginPath();
        ctx.moveTo(toSx(pts[0][0]), toSy(pts[0][1]));
        for (let i = 1; i < pts.length; i++) ctx.lineTo(toSx(pts[i][0]), toSy(pts[i][1]));
        if (close) ctx.closePath();
        ctx.stroke();
      };
      drawPoly(tr.left, 'rgba(143, 168, 255, 0.55)', 2);
      drawPoly(tr.right, 'rgba(143, 168, 255, 0.55)', 2);

      for (const box of tr.boxes) {
        ctx.save();
        ctx.translate(toSx(box[0]), toSy(box[1]));
        ctx.rotate(-box[2]);
        ctx.fillStyle = 'rgba(255, 93, 108, 0.25)';
        ctx.strokeStyle = '#ff5d6c';
        ctx.lineWidth = 1.5;
        ctx.fillRect((-box[3] * s) / 2, (-box[4] * s) / 2, box[3] * s, box[4] * s);
        ctx.strokeRect((-box[3] * s) / 2, (-box[4] * s) / 2, box[3] * s, box[4] * s);
        ctx.restore();
      }

      if (vis.sectors && tr.raceline.length > 1) {
        for (const sec of tr.sectors) {
          ctx.strokeStyle = sec.kind === 0 ? 'rgba(61, 220, 151, 0.28)' : 'rgba(255, 181, 71, 0.28)';
          ctx.lineWidth = Math.max(4, 0.45 * s);
          ctx.beginPath();
          let started = false;
          for (const pt of tr.raceline) {
            const inside = sec.s0 <= sec.s1 ? pt[2] >= sec.s0 && pt[2] <= sec.s1 : pt[2] >= sec.s0 || pt[2] <= sec.s1;
            if (inside) {
              if (!started) {
                ctx.moveTo(toSx(pt[0]), toSy(pt[1]));
                started = true;
              } else {
                ctx.lineTo(toSx(pt[0]), toSy(pt[1]));
              }
            } else {
              started = false;
            }
          }
          ctx.stroke();
        }
      }

      if (vis.raceline && tr.raceline.length > 1) {
        let vMin = Infinity;
        let vMax = -Infinity;
        for (const pt of tr.raceline) {
          if (pt[3] < vMin) vMin = pt[3];
          if (pt[3] > vMax) vMax = pt[3];
        }
        ctx.lineWidth = 2.2;
        for (let i = 0; i < tr.raceline.length; i++) {
          const a = tr.raceline[i];
          const b = tr.raceline[(i + 1) % tr.raceline.length];
          ctx.strokeStyle = speedColor(a[3], vMin, vMax);
          ctx.beginPath();
          ctx.moveTo(toSx(a[0]), toSy(a[1]));
          ctx.lineTo(toSx(b[0]), toSy(b[1]));
          ctx.stroke();
        }
      }
    }

    // Compare overlay run (relative time aligned!)
    if (vis.compare && compareRun && compareRun.t0 !== null && run.t0 !== null) {
      const cmpT = compareRun.t0 + (t - run.t0);
      const cmpPrimary = compareRun.primaryCarName();
      const cmpSeries = compareRun.cars.get(cmpPrimary);
      if (cmpSeries) {
        const frames = cmpSeries.windowFrames(cmpT - 6.0, cmpT);
        if (frames.length > 1) {
          ctx.save();
          ctx.setLineDash([6, 4]);
          ctx.strokeStyle = 'rgba(180, 140, 255, 0.85)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(toSx(frames[0].x), toSy(frames[0].y));
          for (let i = 1; i < frames.length; i++) ctx.lineTo(toSx(frames[i].x), toSy(frames[i].y));
          ctx.stroke();
          ctx.restore();
        }
        const cmpCar = cmpSeries.carAt(cmpT);
        if (cmpCar) this.drawCar(ctx, cmpCar, toSx, toSy, s, '#b48cff', 'CMP');
      }
    }

    // Per-car trails, stack splines, overlays, scans & vehicles
    for (const [carId, series] of run.cars.entries()) {
      const isEgo = carId === primary;
      const baseColor = isEgo ? '#3ee0ff' : '#ffb547';
      const now = series.carAt(t);

      if (vis.trails) {
        const trail = series.windowFrames(t - 4.0, t);
        if (trail.length > 1) {
          ctx.strokeStyle = isEgo ? 'rgba(62, 224, 255, 0.5)' : 'rgba(255, 181, 71, 0.45)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(toSx(trail[0].x), toSy(trail[0].y));
          for (let i = 1; i < trail.length; i++) ctx.lineTo(toSx(trail[i].x), toSy(trail[i].y));
          ctx.stroke();
        }
      }

      if (vis.paths) {
        const st = series.stackAt(t);
        if (st) {
          const pathLine = (pts: [number, number][], color: string, dashed = false) => {
            if (pts.length < 2) return;
            ctx.save();
            if (dashed) ctx.setLineDash([4, 4]);
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(toSx(pts[0][0]), toSy(pts[0][1]));
            for (let i = 1; i < pts.length; i++) ctx.lineTo(toSx(pts[i][0]), toSy(pts[i][1]));
            ctx.stroke();
            ctx.restore();
          };
          pathLine(st.local.map((p) => [p[0], p[1]]), '#3ddc97');
          pathLine(st.avoid, '#ffb547');
          pathLine(st.recovery, '#ff5d6c');
          pathLine(st.ego_pred, '#8fa8ff', true);
          pathLine(st.pred, 'rgba(255, 181, 71, 0.65)', true);
        }

        const obs = series.obstaclesAt(t);
        if (obs) {
          for (const det of obs.dets) {
            ctx.strokeStyle = det[3] > 0.5 ? '#ff5d6c' : '#ffb547';
            ctx.fillStyle = det[3] > 0.5 ? 'rgba(255, 93, 108, 0.2)' : 'rgba(255, 181, 71, 0.18)';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(toSx(det[0]), toSy(det[1]), Math.max(4, det[2] * s * 0.5), 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
        }
      }

      // Dynamic OverlayFrame layers
      const ov = series.overlayAt(t);
      if (ov) {
        this.drawOverlay(ctx, ov, now, vis.hiddenOverlays, toSx, toSy, s);
      }

      // LaserScan points
      if (vis.scan && now) {
        const scan = series.scanAt(t);
        if (scan) {
          // Place the scan with the car pose it was sent against (the last car frame before it; the bridge
          // already moved the scan to that pose), not with the newest one: scans come at 10 Hz and car frames
          // at 50 Hz, so with `now` the last scan rode along with the car for up to 100 ms and slid along the
          // walls in fast turns (2026-12-04, nuc14).
          const at = series.carAt(scan.t) ?? now;
          ctx.fillStyle = 'rgba(255, 93, 108, 0.85)';
          const cos = Math.cos(at.yaw);
          const sin = Math.sin(at.yaw);
          for (let i = 0; i < scan.ranges_mm.length; i++) {
            const rm = scan.ranges_mm[i];
            if (rm === 0 || rm > 30000) continue;
            const r = rm / 1000;
            const a = scan.angle_min + i * scan.angle_inc;
            const lx = r * Math.cos(a);
            const ly = r * Math.sin(a);
            const wx = at.x + lx * cos - ly * sin;
            const wy = at.y + lx * sin + ly * cos;
            ctx.fillRect(toSx(wx) - 1.3, toSy(wy) - 1.3, 2.6, 2.6);
          }
        }
      }

      if (now) {
        this.drawCar(ctx, now, toSx, toSy, s, baseColor, carId.toUpperCase());
      }
    }

    if (opts.extra) {
      ctx.save();
      opts.extra(ctx, toSx, toSy, s);
      ctx.restore();
    }

    // Initial Pose click-drag arrow preview
    if (poseDrag) {
      const x0 = toSx(poseDrag.x0);
      const y0 = toSy(poseDrag.y0);
      const x1 = toSx(poseDrag.x1);
      const y1 = toSy(poseDrag.y1);
      ctx.strokeStyle = '#3ddc97';
      ctx.fillStyle = '#3ddc97';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x0, y0, 5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawOverlay(
    ctx: CanvasRenderingContext2D,
    ov: OverlayFrame,
    car: CarState | null,
    hidden: Set<string>,
    toSx: (x: number) => number,
    toSy: (y: number) => number,
    scale: number,
  ): void {
    for (const item of ov.items) {
      if (hidden.has(item.layer)) continue;
      const [r, g, b, a] = item.color;
      const rgba = `rgba(${r},${g},${b},${(a / 255).toFixed(2)})`;
      const xform = (px: number, py: number): [number, number] => {
        if (item.frame === 'base_link' && car) {
          const c = Math.cos(car.yaw);
          const s = Math.sin(car.yaw);
          return [car.x + px * c - py * s, car.y + px * s + py * c];
        }
        return [px, py];
      };
      ctx.strokeStyle = rgba;
      ctx.fillStyle = rgba;
      ctx.lineWidth = Math.max(1.2, item.width);

      if (item.kind.kind === 'Polyline' && item.kind.points.length > 1) {
        ctx.beginPath();
        const p0 = xform(item.kind.points[0][0], item.kind.points[0][1]);
        ctx.moveTo(toSx(p0[0]), toSy(p0[1]));
        for (let i = 1; i < item.kind.points.length; i++) {
          const p = xform(item.kind.points[i][0], item.kind.points[i][1]);
          ctx.lineTo(toSx(p[0]), toSy(p[1]));
        }
        ctx.stroke();
      } else if (item.kind.kind === 'Points') {
        for (const pt of item.kind.points) {
          const [wx, wy] = xform(pt[0], pt[1]);
          ctx.fillRect(toSx(wx) - 2, toSy(wy) - 2, 4, 4);
        }
      } else if (item.kind.kind === 'Circles') {
        for (const c of item.kind.circles) {
          const [wx, wy] = xform(c[0], c[1]);
          ctx.beginPath();
          ctx.arc(toSx(wx), toSy(wy), Math.max(3, c[2] * scale), 0, Math.PI * 2);
          ctx.stroke();
        }
      } else if (item.kind.kind === 'Text') {
        const [wx, wy] = xform(item.kind.x, item.kind.y);
        ctx.font = '11px monospace';
        ctx.fillText(item.kind.text, toSx(wx), toSy(wy));
      }
    }
  }

  private drawCar(
    ctx: CanvasRenderingContext2D,
    car: CarState,
    toSx: (x: number) => number,
    toSy: (y: number) => number,
    s: number,
    color: string,
    label: string,
  ): void {
    const len = Math.max(14, 0.52 * s);
    const wid = Math.max(8, 0.27 * s);
    ctx.save();
    ctx.translate(toSx(car.x), toSy(car.y));
    ctx.rotate(-car.yaw);

    // Body
    ctx.fillStyle = `${color}33`;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(-len * 0.45, -wid * 0.5, len, wid, 3);
    ctx.fill();
    ctx.stroke();

    // Forward nose chevron
    ctx.beginPath();
    ctx.moveTo(len * 0.55, 0);
    ctx.lineTo(len * 0.25, -wid * 0.35);
    ctx.lineTo(len * 0.25, wid * 0.35);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();

    // Front wheel steering hint
    const wL = Math.max(4, len * 0.22);
    const wW = Math.max(2, wid * 0.2);
    for (const side of [-1, 1]) {
      ctx.save();
      ctx.translate(len * 0.32, side * wid * 0.52);
      ctx.rotate(-car.steer);
      ctx.fillStyle = '#e8eef8';
      ctx.fillRect(-wL / 2, -wW / 2, wL, wW);
      ctx.restore();
    }
    ctx.restore();

    ctx.fillStyle = color;
    ctx.font = '700 10px monospace';
    ctx.fillText(label, toSx(car.x) + len * 0.4, toSy(car.y) - wid * 0.7);
  }
}
