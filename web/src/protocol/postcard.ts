import type {
  ChannelConfig,
  ClientMsg,
  Cloud3D,
  MapImage,
  Msg,
  OverlayItem,
  OverlayKind,
  Sector,
  TfLink,
  Track,
} from './types';

export const URTEL_MAGIC = 'URTEL\0';
export const PROTOCOL_VERSION = 1;

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

export class PostcardReader {
  private readonly u8: Uint8Array;
  private readonly view: DataView;
  public pos = 0;

  constructor(bytes: Uint8Array) {
    this.u8 = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  remaining(): number {
    return this.u8.byteLength - this.pos;
  }

  private ensure(n: number): void {
    if (this.pos + n > this.u8.byteLength) {
      throw new RangeError(`postcard EOF at ${this.pos}, need ${n} bytes`);
    }
  }

  readU8(): number {
    this.ensure(1);
    return this.u8[this.pos++];
  }

  readBool(): boolean {
    const b = this.readU8();
    if (b === 0) return false;
    if (b === 1) return true;
    throw new Error(`invalid postcard bool ${b}`);
  }

  readVarUInt(): number {
    let result = 0;
    let shift = 0;
    while (true) {
      const byte = this.readU8();
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
      if (shift > 56) throw new Error('varint overflow');
    }
  }

  readVarU64(): number {
    let result = 0n;
    let shift = 0n;
    while (true) {
      const byte = BigInt(this.readU8());
      result |= (byte & 0x7fn) << shift;
      if ((byte & 0x80n) === 0n) return Number(result);
      shift += 7n;
      if (shift > 63n) throw new Error('u64 varint overflow');
    }
  }

  readZigzagI16(): number {
    const u = this.readVarUInt();
    const s = (u >>> 1) ^ -(u & 1);
    return (s << 16) >> 16;
  }

  readF32(): number {
    this.ensure(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readF64(): number {
    this.ensure(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  readString(): string {
    const len = this.readVarUInt();
    this.ensure(len);
    const s = textDecoder.decode(this.u8.subarray(this.pos, this.pos + len));
    this.pos += len;
    return s;
  }

  readBytes(): Uint8Array {
    const len = this.readVarUInt();
    this.ensure(len);
    const out = this.u8.slice(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  readVec<T>(fn: () => T): T[] {
    const len = this.readVarUInt();
    const out = new Array<T>(len);
    for (let i = 0; i < len; i++) out[i] = fn();
    return out;
  }

  readF32Pair(): [number, number] {
    return [this.readF32(), this.readF32()];
  }

  readF32Triple(): [number, number, number] {
    return [this.readF32(), this.readF32(), this.readF32()];
  }

  readF32Quad(): [number, number, number, number] {
    return [this.readF32(), this.readF32(), this.readF32(), this.readF32()];
  }

  readF32Five(): [number, number, number, number, number] {
    return [
      this.readF32(),
      this.readF32(),
      this.readF32(),
      this.readF32(),
      this.readF32(),
    ];
  }
}

export class PostcardWriter {
  private buf: Uint8Array;
  private view: DataView;
  private len = 0;

  constructor(cap = 256) {
    this.buf = new Uint8Array(cap);
    this.view = new DataView(this.buf.buffer);
  }

  private grow(extra: number): void {
    if (this.len + extra <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < this.len + extra) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  writeU8(v: number): void {
    this.grow(1);
    this.buf[this.len++] = v & 0xff;
  }

  writeBool(v: boolean): void {
    this.writeU8(v ? 1 : 0);
  }

  writeVarUInt(v: number): void {
    let n = Math.max(0, Math.floor(v));
    this.grow(10);
    while (n >= 0x80) {
      this.buf[this.len++] = (n & 0x7f) | 0x80;
      n = Math.floor(n / 128);
    }
    this.buf[this.len++] = n & 0x7f;
  }

  writeVarU64(v: number | bigint): void {
    let n = typeof v === 'bigint' ? v : BigInt(Math.max(0, Math.floor(v)));
    this.grow(10);
    while (n >= 0x80n) {
      this.buf[this.len++] = Number(n & 0x7fn) | 0x80;
      n >>= 7n;
    }
    this.buf[this.len++] = Number(n & 0x7fn);
  }

  writeZigzagI16(v: number): void {
    const i = (v << 16) >> 16;
    const u = ((i << 1) ^ (i >> 15)) & 0xffff;
    this.writeVarUInt(u);
  }

  writeF32(v: number): void {
    this.grow(4);
    this.view.setFloat32(this.len, v, true);
    this.len += 4;
  }

  writeF64(v: number): void {
    this.grow(8);
    this.view.setFloat64(this.len, v, true);
    this.len += 8;
  }

  writeString(s: string): void {
    const encoded = textEncoder.encode(s);
    this.writeVarUInt(encoded.byteLength);
    this.grow(encoded.byteLength);
    this.buf.set(encoded, this.len);
    this.len += encoded.byteLength;
  }

  writeBytes(bytes: Uint8Array): void {
    this.writeVarUInt(bytes.byteLength);
    this.grow(bytes.byteLength);
    this.buf.set(bytes, this.len);
    this.len += bytes.byteLength;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

export function decodeMsg(bytes: Uint8Array): Msg {
  const r = new PostcardReader(bytes);
  const tag = r.readVarUInt();
  switch (tag) {
    case 0:
      return {
        tag: 'Hello',
        data: {
          version: r.readVarUInt(),
          accepted: r.readBool(),
          reason: r.readString(),
          car: r.readString(),
          commands: r.readVec(() => r.readString()),
          authenticated: r.readBool(),
          server_t: r.readF64(),
        },
      };
    case 1:
      return {
        tag: 'Meta',
        data: {
          source: r.readString(),
          label: r.readString(),
          info: r.readString(),
        },
      };
    case 2: {
      const name = r.readString();
      const raceline = r.readVec(() => r.readF32Quad());
      const left = r.readVec(() => r.readF32Pair());
      const right = r.readVec(() => r.readF32Pair());
      const length = r.readF32();
      const sectors = r.readVec<Sector>(() => ({
        s0: r.readF32(),
        s1: r.readF32(),
        kind: r.readU8(),
        flag: r.readBool(),
      }));
      const boxes = r.readVec(() => r.readF32Five());
      const track: Track = { name, raceline, left, right, length, sectors, boxes };
      return { tag: 'Track', data: track };
    }
    case 3: {
      const resolution = r.readF32();
      const origin = r.readF32Triple();
      const width = r.readVarUInt();
      const height = r.readVarUInt();
      const rle = r.readVec<[number, number]>(() => [r.readU8(), r.readVarUInt()]);
      const map: MapImage = { resolution, origin, width, height, rle };
      return { tag: 'Map', data: map };
    }
    case 4:
      return {
        tag: 'Car',
        data: {
          t: r.readF64(),
          car: r.readString(),
          x: r.readF32(),
          y: r.readF32(),
          yaw: r.readF32(),
          vx: r.readF32(),
          vy: r.readF32(),
          r: r.readF32(),
          ax: r.readF32(),
          ay: r.readF32(),
          steer: r.readF32(),
          cmd_steer: r.readF32(),
          cmd_speed: r.readF32(),
          target_speed: r.readF32(),
          s: r.readF32(),
          d: r.readF32(),
        },
      };
    case 5:
      return {
        tag: 'Stack',
        data: {
          t: r.readF64(),
          car: r.readString(),
          state: r.readString(),
          local: r.readVec(() => r.readF32Triple()),
          avoid: r.readVec(() => r.readF32Pair()),
          recovery: r.readVec(() => r.readF32Pair()),
          pred: r.readVec(() => r.readF32Pair()),
          ego_pred: r.readVec(() => r.readF32Pair()),
        },
      };
    case 6:
      return {
        tag: 'Obstacles',
        data: {
          t: r.readF64(),
          car: r.readString(),
          dets: r.readVec(() => r.readF32Quad()),
        },
      };
    case 7:
      return {
        tag: 'Scan',
        data: {
          t: r.readF64(),
          car: r.readString(),
          angle_min: r.readF32(),
          angle_inc: r.readF32(),
          ranges_mm: r.readVec(() => r.readVarUInt()),
        },
      };
    case 8: {
      const t = r.readF64();
      const car = r.readString();
      const kind = r.readString();
      const text = r.readString();
      const hasVal = r.readU8();
      const value = hasVal === 0 ? null : hasVal === 1 ? r.readF64() : (() => { throw new Error('bad Option tag'); })();
      return { tag: 'Event', data: { t, car, kind, text, value } };
    }
    case 9:
      return {
        tag: 'Ack',
        data: {
          t: r.readF64(),
          id: r.readVarUInt(),
          ok: r.readBool(),
          message: r.readString(),
        },
      };
    case 10:
      return {
        tag: 'Pong',
        data: {
          client_t: r.readF64(),
          server_t: r.readF64(),
        },
      };
    case 11:
      return {
        tag: 'Stats',
        data: {
          t: r.readF64(),
          sent: r.readVarU64(),
          dropped: r.readVarU64(),
          bytes_per_s: r.readF64(),
          clients: r.readVarUInt(),
        },
      };
    case 12:
      return {
        tag: 'Metrics',
        data: {
          t: r.readF64(),
          car: r.readString(),
          values: r.readVec<[string, number]>(() => [r.readString(), r.readF32()]),
        },
      };
    case 13: {
      const t = r.readF64();
      const car = r.readString();
      const items = r.readVec<OverlayItem>(() => {
        const layer = r.readString();
        const frame = r.readString();
        const color: [number, number, number, number] = [r.readU8(), r.readU8(), r.readU8(), r.readU8()];
        const width = r.readF32();
        const kTag = r.readVarUInt();
        let kind: OverlayKind;
        switch (kTag) {
          case 0:
            kind = { kind: 'Polyline', points: r.readVec(() => r.readF32Pair()) };
            break;
          case 1:
            kind = { kind: 'Points', points: r.readVec(() => r.readF32Triple()) };
            break;
          case 2:
            kind = { kind: 'Circles', circles: r.readVec(() => r.readF32Triple()) };
            break;
          case 3:
            kind = { kind: 'Text', x: r.readF32(), y: r.readF32(), text: r.readString() };
            break;
          default:
            throw new Error(`unknown OverlayKind discriminant ${kTag}`);
        }
        return { layer, frame, color, width, kind };
      });
      return { tag: 'Overlay', data: { t, car, items } };
    }
    case 14: {
      const t = r.readF64();
      const car = r.readString();
      const frame = r.readString();
      const scale_mm = r.readVarUInt();
      const nx = r.readVarUInt();
      const x_mm = new Int16Array(nx);
      for (let i = 0; i < nx; i++) x_mm[i] = r.readZigzagI16();
      const ny = r.readVarUInt();
      const y_mm = new Int16Array(ny);
      for (let i = 0; i < ny; i++) y_mm[i] = r.readZigzagI16();
      const nz = r.readVarUInt();
      const z_mm = new Int16Array(nz);
      for (let i = 0; i < nz; i++) z_mm[i] = r.readZigzagI16();
      const intensity = r.readBytes();
      const cloud: Cloud3D = { t, car, frame, scale_mm, x_mm, y_mm, z_mm, intensity };
      return { tag: 'PointCloud3D', data: cloud };
    }
    case 15: {
      const t = r.readF64();
      const links = r.readVec<TfLink>(() => ({
        parent: r.readString(),
        child: r.readString(),
        tx: r.readF32Triple(),
        rpy: r.readF32Triple(),
        age_ms: r.readF32(),
        stamp_skew_ms: r.readF32(),
      }));
      return { tag: 'TfHealth', data: { t, links } };
    }
    default:
      throw new Error(`unknown Msg discriminant ${tag}`);
  }
}

export function encodeMsg(msg: Msg): Uint8Array {
  const w = new PostcardWriter(512);
  switch (msg.tag) {
    case 'Hello': {
      const d = msg.data;
      w.writeVarUInt(0);
      w.writeVarUInt(d.version);
      w.writeBool(d.accepted);
      w.writeString(d.reason);
      w.writeString(d.car);
      w.writeVarUInt(d.commands.length);
      for (const c of d.commands) w.writeString(c);
      w.writeBool(d.authenticated);
      w.writeF64(d.server_t);
      break;
    }
    case 'Meta':
      w.writeVarUInt(1);
      w.writeString(msg.data.source);
      w.writeString(msg.data.label);
      w.writeString(msg.data.info);
      break;
    case 'Track': {
      const d = msg.data;
      w.writeVarUInt(2);
      w.writeString(d.name);
      w.writeVarUInt(d.raceline.length);
      for (const p of d.raceline) {
        w.writeF32(p[0]);
        w.writeF32(p[1]);
        w.writeF32(p[2]);
        w.writeF32(p[3]);
      }
      w.writeVarUInt(d.left.length);
      for (const p of d.left) {
        w.writeF32(p[0]);
        w.writeF32(p[1]);
      }
      w.writeVarUInt(d.right.length);
      for (const p of d.right) {
        w.writeF32(p[0]);
        w.writeF32(p[1]);
      }
      w.writeF32(d.length);
      w.writeVarUInt(d.sectors.length);
      for (const s of d.sectors) {
        w.writeF32(s.s0);
        w.writeF32(s.s1);
        w.writeU8(s.kind);
        w.writeBool(s.flag);
      }
      w.writeVarUInt(d.boxes.length);
      for (const b of d.boxes) {
        w.writeF32(b[0]);
        w.writeF32(b[1]);
        w.writeF32(b[2]);
        w.writeF32(b[3]);
        w.writeF32(b[4]);
      }
      break;
    }
    case 'Map': {
      const d = msg.data;
      w.writeVarUInt(3);
      w.writeF32(d.resolution);
      w.writeF32(d.origin[0]);
      w.writeF32(d.origin[1]);
      w.writeF32(d.origin[2]);
      w.writeVarUInt(d.width);
      w.writeVarUInt(d.height);
      w.writeVarUInt(d.rle.length);
      for (const [val, cnt] of d.rle) {
        w.writeU8(val);
        w.writeVarUInt(cnt);
      }
      break;
    }
    case 'Car': {
      const d = msg.data;
      w.writeVarUInt(4);
      w.writeF64(d.t);
      w.writeString(d.car);
      w.writeF32(d.x);
      w.writeF32(d.y);
      w.writeF32(d.yaw);
      w.writeF32(d.vx);
      w.writeF32(d.vy);
      w.writeF32(d.r);
      w.writeF32(d.ax);
      w.writeF32(d.ay);
      w.writeF32(d.steer);
      w.writeF32(d.cmd_steer);
      w.writeF32(d.cmd_speed);
      w.writeF32(d.target_speed);
      w.writeF32(d.s);
      w.writeF32(d.d);
      break;
    }
    case 'Stack': {
      const d = msg.data;
      w.writeVarUInt(5);
      w.writeF64(d.t);
      w.writeString(d.car);
      w.writeString(d.state);
      w.writeVarUInt(d.local.length);
      for (const p of d.local) {
        w.writeF32(p[0]);
        w.writeF32(p[1]);
        w.writeF32(p[2]);
      }
      for (const poly of [d.avoid, d.recovery, d.pred, d.ego_pred]) {
        w.writeVarUInt(poly.length);
        for (const p of poly) {
          w.writeF32(p[0]);
          w.writeF32(p[1]);
        }
      }
      break;
    }
    case 'Obstacles': {
      const d = msg.data;
      w.writeVarUInt(6);
      w.writeF64(d.t);
      w.writeString(d.car);
      w.writeVarUInt(d.dets.length);
      for (const o of d.dets) {
        w.writeF32(o[0]);
        w.writeF32(o[1]);
        w.writeF32(o[2]);
        w.writeF32(o[3]);
      }
      break;
    }
    case 'Scan': {
      const d = msg.data;
      w.writeVarUInt(7);
      w.writeF64(d.t);
      w.writeString(d.car);
      w.writeF32(d.angle_min);
      w.writeF32(d.angle_inc);
      w.writeVarUInt(d.ranges_mm.length);
      for (const mm of d.ranges_mm) w.writeVarUInt(mm);
      break;
    }
    case 'Event': {
      const d = msg.data;
      w.writeVarUInt(8);
      w.writeF64(d.t);
      w.writeString(d.car);
      w.writeString(d.kind);
      w.writeString(d.text);
      if (d.value === null || d.value === undefined) {
        w.writeU8(0);
      } else {
        w.writeU8(1);
        w.writeF64(d.value);
      }
      break;
    }
    case 'Ack': {
      const d = msg.data;
      w.writeVarUInt(9);
      w.writeF64(d.t);
      w.writeVarUInt(d.id);
      w.writeBool(d.ok);
      w.writeString(d.message);
      break;
    }
    case 'Pong':
      w.writeVarUInt(10);
      w.writeF64(msg.data.client_t);
      w.writeF64(msg.data.server_t);
      break;
    case 'Stats': {
      const d = msg.data;
      w.writeVarUInt(11);
      w.writeF64(d.t);
      w.writeVarU64(d.sent);
      w.writeVarU64(d.dropped);
      w.writeF64(d.bytes_per_s);
      w.writeVarUInt(d.clients);
      break;
    }
    case 'Metrics': {
      const d = msg.data;
      w.writeVarUInt(12);
      w.writeF64(d.t);
      w.writeString(d.car);
      w.writeVarUInt(d.values.length);
      for (const [k, v] of d.values) {
        w.writeString(k);
        w.writeF32(v);
      }
      break;
    }
    case 'Overlay': {
      const d = msg.data;
      w.writeVarUInt(13);
      w.writeF64(d.t);
      w.writeString(d.car);
      w.writeVarUInt(d.items.length);
      for (const it of d.items) {
        w.writeString(it.layer);
        w.writeString(it.frame);
        w.writeU8(it.color[0]);
        w.writeU8(it.color[1]);
        w.writeU8(it.color[2]);
        w.writeU8(it.color[3]);
        w.writeF32(it.width);
        switch (it.kind.kind) {
          case 'Polyline':
            w.writeVarUInt(0);
            w.writeVarUInt(it.kind.points.length);
            for (const p of it.kind.points) {
              w.writeF32(p[0]);
              w.writeF32(p[1]);
            }
            break;
          case 'Points':
            w.writeVarUInt(1);
            w.writeVarUInt(it.kind.points.length);
            for (const p of it.kind.points) {
              w.writeF32(p[0]);
              w.writeF32(p[1]);
              w.writeF32(p[2]);
            }
            break;
          case 'Circles':
            w.writeVarUInt(2);
            w.writeVarUInt(it.kind.circles.length);
            for (const c of it.kind.circles) {
              w.writeF32(c[0]);
              w.writeF32(c[1]);
              w.writeF32(c[2]);
            }
            break;
          case 'Text':
            w.writeVarUInt(3);
            w.writeF32(it.kind.x);
            w.writeF32(it.kind.y);
            w.writeString(it.kind.text);
            break;
        }
      }
      break;
    }
    case 'PointCloud3D': {
      const d = msg.data;
      w.writeVarUInt(14);
      w.writeF64(d.t);
      w.writeString(d.car);
      w.writeString(d.frame);
      w.writeVarUInt(d.scale_mm);
      w.writeVarUInt(d.x_mm.length);
      for (let i = 0; i < d.x_mm.length; i++) w.writeZigzagI16(d.x_mm[i]);
      w.writeVarUInt(d.y_mm.length);
      for (let i = 0; i < d.y_mm.length; i++) w.writeZigzagI16(d.y_mm[i]);
      w.writeVarUInt(d.z_mm.length);
      for (let i = 0; i < d.z_mm.length; i++) w.writeZigzagI16(d.z_mm[i]);
      w.writeBytes(d.intensity);
      break;
    }
    case 'TfHealth': {
      const d = msg.data;
      w.writeVarUInt(15);
      w.writeF64(d.t);
      w.writeVarUInt(d.links.length);
      for (const l of d.links) {
        w.writeString(l.parent);
        w.writeString(l.child);
        w.writeF32(l.tx[0]);
        w.writeF32(l.tx[1]);
        w.writeF32(l.tx[2]);
        w.writeF32(l.rpy[0]);
        w.writeF32(l.rpy[1]);
        w.writeF32(l.rpy[2]);
        w.writeF32(l.age_ms);
        w.writeF32(l.stamp_skew_ms);
      }
      break;
    }
  }
  return w.finish();
}

function writeChannelConfig(w: PostcardWriter, c: ChannelConfig): void {
  w.writeBool(c.core.enabled);
  w.writeF32(c.core.max_hz);
  w.writeBool(c.scan.enabled);
  w.writeF32(c.scan.max_hz);
  w.writeVarUInt(c.scan.max_beams);
  w.writeBool(c.pointcloud3d.enabled);
  w.writeF32(c.pointcloud3d.max_hz);
  w.writeVarUInt(c.pointcloud3d.max_points);
  w.writeF32(c.pointcloud3d.voxel_m);
  w.writeBool(c.overlays.enabled);
  w.writeF32(c.overlays.max_hz);
  w.writeBool(c.metrics.enabled);
  w.writeF32(c.metrics.max_hz);
  w.writeBool(c.tf.enabled);
  w.writeF32(c.tf.max_hz);
  w.writeBool(c.map.enabled);
}

export function decodeChannelConfig(r: PostcardReader): ChannelConfig {
  return {
    core: { enabled: r.readBool(), max_hz: r.readF32() },
    scan: { enabled: r.readBool(), max_hz: r.readF32(), max_beams: r.readVarUInt() },
    pointcloud3d: {
      enabled: r.readBool(),
      max_hz: r.readF32(),
      max_points: r.readVarUInt(),
      voxel_m: r.readF32(),
    },
    overlays: { enabled: r.readBool(), max_hz: r.readF32() },
    metrics: { enabled: r.readBool(), max_hz: r.readF32() },
    tf: { enabled: r.readBool(), max_hz: r.readF32() },
    map: { enabled: r.readBool() },
  };
}

export function encodeClientMsg(msg: ClientMsg): Uint8Array {
  const w = new PostcardWriter(128);
  switch (msg.tag) {
    case 'Hello':
      w.writeVarUInt(0);
      w.writeVarUInt(msg.data.version);
      w.writeString(msg.data.client);
      w.writeString(msg.data.token);
      break;
    case 'Ping':
      w.writeVarUInt(1);
      w.writeF64(msg.data.client_t);
      break;
    case 'Command':
      w.writeVarUInt(2);
      w.writeVarUInt(msg.data.id);
      w.writeVarUInt(0); // SetInitialPose
      w.writeF32(msg.data.cmd.x);
      w.writeF32(msg.data.cmd.y);
      w.writeF32(msg.data.cmd.yaw);
      w.writeF32(msg.data.cmd.cov[0]);
      w.writeF32(msg.data.cmd.cov[1]);
      w.writeF32(msg.data.cmd.cov[2]);
      break;
    case 'Credit':
      w.writeVarUInt(3);
      w.writeVarU64(msg.data);
      break;
    case 'SetChannels':
      w.writeVarUInt(4);
      writeChannelConfig(w, msg.data);
      break;
    case 'RecordControl':
      w.writeVarUInt(5);
      w.writeString(msg.data.action);
      w.writeString(msg.data.label);
      break;
  }
  return w.finish();
}

export function decodeClientMsg(bytes: Uint8Array): ClientMsg {
  const r = new PostcardReader(bytes);
  const tag = r.readVarUInt();
  switch (tag) {
    case 0:
      return {
        tag: 'Hello',
        data: {
          version: r.readVarUInt(),
          client: r.readString(),
          token: r.readString(),
        },
      };
    case 1:
      return { tag: 'Ping', data: { client_t: r.readF64() } };
    case 2: {
      const id = r.readVarUInt();
      const cmdTag = r.readVarUInt();
      if (cmdTag !== 0) throw new Error(`unknown Command ${cmdTag}`);
      return {
        tag: 'Command',
        data: {
          id,
          cmd: {
            tag: 'SetInitialPose',
            x: r.readF32(),
            y: r.readF32(),
            yaw: r.readF32(),
            cov: r.readF32Triple(),
          },
        },
      };
    }
    case 3:
      return { tag: 'Credit', data: r.readVarU64() };
    case 4:
      return { tag: 'SetChannels', data: decodeChannelConfig(r) };
    case 5:
      return {
        tag: 'RecordControl',
        data: {
          action: r.readString() as 'start' | 'stop' | 'bookmark',
          label: r.readString(),
        },
      };
    default:
      throw new Error(`unknown ClientMsg ${tag}`);
  }
}

export interface UrtelParseResult {
  version: number;
  messages: Msg[];
  truncatedTail: boolean;
}

/** Parses `.urtel` recording buffer (`URTEL\0` + u16 LE version + u32 LE length-prefixed postcard frames). */
export function parseUrtel(buffer: ArrayBuffer): UrtelParseResult {
  const u8 = new Uint8Array(buffer);
  if (u8.byteLength < 8) {
    throw new Error('File too small to be a .urtel recording');
  }
  const magic = textDecoder.decode(u8.subarray(0, 6));
  if (magic !== URTEL_MAGIC) {
    throw new Error(`Invalid .urtel header magic: ${JSON.stringify(magic)}`);
  }
  const view = new DataView(buffer);
  const version = view.getUint16(6, true);
  if (version !== PROTOCOL_VERSION) {
    throw new Error(`Unsupported .urtel protocol version ${version} (expected ${PROTOCOL_VERSION})`);
  }
  const messages: Msg[] = [];
  let offset = 8;
  let truncatedTail = false;
  while (offset + 4 <= u8.byteLength) {
    const frameLen = view.getUint32(offset, true);
    offset += 4;
    if (frameLen > 16 << 20) {
      throw new Error(`Corrupt frame length ${frameLen} at offset ${offset - 4}`);
    }
    if (offset + frameLen > u8.byteLength) {
      // Truncated final frame is allowed per ur-telemetry/src/file.rs.
      truncatedTail = true;
      break;
    }
    const payload = u8.subarray(offset, offset + frameLen);
    offset += frameLen;
    messages.push(decodeMsg(payload));
  }
  if (offset < u8.byteLength && !truncatedTail) {
    truncatedTail = true;
  }
  return { version, messages, truncatedTail };
}
