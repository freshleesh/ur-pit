import type {
  CarState,
  Cloud3D,
  CommandAck,
  LinkStats,
  MapImage,
  Meta,
  Metrics,
  Msg,
  Obstacles,
  OverlayFrame,
  RaceEvent,
  Scan,
  ServerHello,
  StackState,
  TfHealth,
  Track,
} from './types';

function upperBoundIndex<T extends { t: number }>(arr: T[], t: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

function sortedInsert<T extends { t: number }>(arr: T[], item: T, maxLen: number): void {
  const n = arr.length;
  if (n === 0 || arr[n - 1].t <= item.t) {
    arr.push(item);
  } else {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid].t <= item.t) lo = mid + 1;
      else hi = mid;
    }
    arr.splice(lo, 0, item);
  }
  if (maxLen > 0 && arr.length > maxLen) {
    arr.splice(0, Math.floor(maxLen * 0.2));
  }
}

/** One finished lap. errAvgCm / errMaxCm: mean and max lateral error to the raceline [cm]; iaeCmS: integral of the
 *  absolute lateral error over the lap time [cm·s]; null when not sent. */
export interface Lap {
  index: number;
  endT: number;
  lapTime: number;
  errAvgCm: number | null;
  errMaxCm: number | null;
  iaeCmS: number | null;
}

export class CarSeries {
  frames: CarState[] = [];
  stack: StackState[] = [];
  obstacles: Obstacles[] = [];
  scans: Scan[] = [];
  metrics: Metrics[] = [];
  overlays: OverlayFrame[] = [];
  metricNames = new Set<string>();

  carAt(t: number): CarState | null {
    const i = upperBoundIndex(this.frames, t);
    return i >= 0 ? this.frames[i] : null;
  }

  stackAt(t: number): StackState | null {
    const i = upperBoundIndex(this.stack, t);
    return i >= 0 ? this.stack[i] : null;
  }

  obstaclesAt(t: number): Obstacles | null {
    const i = upperBoundIndex(this.obstacles, t);
    return i >= 0 ? this.obstacles[i] : null;
  }

  scanAt(t: number): Scan | null {
    const i = upperBoundIndex(this.scans, t);
    return i >= 0 ? this.scans[i] : null;
  }

  overlayAt(t: number): OverlayFrame | null {
    const i = upperBoundIndex(this.overlays, t);
    return i >= 0 ? this.overlays[i] : null;
  }

  windowFrames(tMin: number, tMax: number): CarState[] {
    if (this.frames.length === 0) return [];
    let lo = 0;
    let hi = this.frames.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.frames[mid].t < tMin) lo = mid + 1;
      else hi = mid;
    }
    const start = lo;
    lo = start;
    hi = this.frames.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.frames[mid].t <= tMax) lo = mid + 1;
      else hi = mid;
    }
    return this.frames.slice(start, lo);
  }

  metricWindow(name: string, tMin: number, tMax: number, t0: number): [number, number][] {
    const out: [number, number][] = [];
    for (let i = 0; i < this.metrics.length; i++) {
      const m = this.metrics[i];
      if (m.t < tMin) continue;
      if (m.t > tMax) break;
      for (const [k, v] of m.values) {
        if (k === name && Number.isFinite(v)) {
          out.push([m.t - t0, v]);
          break;
        }
      }
    }
    return out;
  }
}

export class TelemetryRun {
  label: string;
  source = 'live';
  isLive: boolean;
  meta: Meta | null = null;
  track: Track | null = null;
  map: MapImage | null = null;
  cars = new Map<string, CarSeries>();
  events: RaceEvent[] = [];
  acks: CommandAck[] = [];
  cloud3d: Cloud3D | null = null;
  tfHealth: TfHealth | null = null;
  stats: LinkStats | null = null;
  hello: ServerHello | null = null;
  overlayLayers = new Set<string>();
  t0: number | null = null;
  latestT = 0;
  staticRev = 0;

  constructor(label = 'Live Stream', isLive = true) {
    this.label = label;
    this.isLive = isLive;
  }

  private series(car: string): CarSeries {
    const key = car || 'ego';
    let s = this.cars.get(key);
    if (!s) {
      s = new CarSeries();
      this.cars.set(key, s);
    }
    return s;
  }

  push(m: Msg): void {
    const live = this.isLive;
    switch (m.tag) {
      case 'Hello':
        this.hello = m.data;
        if (m.data.car) this.label = m.data.car;
        break;
      case 'Meta':
        this.meta = m.data;
        if (m.data.label) this.label = m.data.label;
        if (m.data.source) this.source = m.data.source;
        break;
      case 'Track':
        this.track = m.data;
        this.staticRev++;
        break;
      case 'Map':
        this.map = m.data;
        this.staticRev++;
        break;
      case 'Car': {
        const d = m.data;
        if (this.t0 === null || d.t < this.t0) this.t0 = d.t;
        if (d.t > this.latestT) this.latestT = d.t;
        sortedInsert(this.series(d.car).frames, d, live ? 15000 : 0);
        break;
      }
      case 'Stack': {
        const d = m.data;
        sortedInsert(this.series(d.car).stack, d, live ? 3000 : 0);
        break;
      }
      case 'Obstacles': {
        const d = m.data;
        sortedInsert(this.series(d.car).obstacles, d, live ? 3000 : 0);
        break;
      }
      case 'Scan': {
        const d = m.data;
        sortedInsert(this.series(d.car).scans, d, live ? 1200 : 0);
        break;
      }
      case 'Event': {
        const d = m.data;
        if (this.t0 === null) this.t0 = d.t;
        if (d.t > this.latestT) this.latestT = d.t;
        this.events.push(d);
        if (live && this.events.length > 1000) {
          this.events.splice(0, 200);
        }
        break;
      }
      case 'Ack':
        this.acks.push(m.data);
        if (this.acks.length > 200) this.acks.shift();
        break;
      case 'Pong':
        break;
      case 'Stats':
        this.stats = m.data;
        break;
      case 'Metrics': {
        const d = m.data;
        const s = this.series(d.car);
        for (const [k] of d.values) s.metricNames.add(k);
        sortedInsert(s.metrics, d, live ? 6000 : 0);
        break;
      }
      case 'Overlay': {
        const d = m.data;
        for (const item of d.items) this.overlayLayers.add(item.layer);
        sortedInsert(this.series(d.car).overlays, d, live ? 1200 : 0);
        break;
      }
      case 'PointCloud3D':
        this.cloud3d = m.data;
        break;
      case 'TfHealth':
        this.tfHealth = m.data;
        break;
    }
  }

  duration(): number {
    if (this.t0 === null) return 0;
    return Math.max(0, this.latestT - this.t0);
  }

  primaryCarName(): string {
    if (this.cars.has('ego')) return 'ego';
    const first = this.cars.keys().next();
    return first.done ? 'ego' : first.value;
  }

  allMetricNames(car = this.primaryCarName()): string[] {
    const s = this.cars.get(car);
    if (!s) return [];
    return Array.from(s.metricNames).sort();
  }

  laps(car: string, upToT = Infinity): Lap[] {
    const t0 = this.t0 ?? 0;
    const out: Lap[] = [];
    for (const ev of this.events) {
      if (ev.car === car && ev.kind === 'lap' && ev.value !== null && ev.t <= upToT) {
        // lap error to the raceline, when the sender puts it in the text (ur_pit_adapter: "e avg 6.9 cm · max 18.9 cm")
        const m = /e avg ([-\d.]+) cm · max ([-\d.]+) cm/.exec(ev.text);
        const ie = /iae ([-\d.]+) cm·s/.exec(ev.text);
        out.push({
          index: out.length + 1,
          endT: ev.t - t0,
          lapTime: ev.value,
          errAvgCm: m ? parseFloat(m[1]) : null,
          errMaxCm: m ? parseFloat(m[2]) : null,
          iaeCmS: ie ? parseFloat(ie[1]) : null,
        });
      }
    }
    return out;
  }
}
