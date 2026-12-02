import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');

const compiled = await esbuild.build({
  entryPoints: [path.join(webRoot, 'src/protocol/postcard.ts')],
  bundle: true,
  format: 'esm',
  write: false,
});
const mod = await import(
  'data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64')
);

// 1. Verify v1.1 Msg roundtrip (Overlay, PointCloud3D, TfHealth)
const v11Msgs = [
  {
    tag: 'Overlay',
    data: {
      t: 12.5,
      car: 'ego',
      items: [
        {
          layer: 'mppi',
          frame: 'map',
          color: [62, 224, 255, 220],
          width: 2.5,
          kind: { kind: 'Polyline', points: [[1.0, 2.0], [3.5, 4.5]] },
        },
        {
          layer: 'pts',
          frame: 'base_link',
          color: [255, 93, 108, 255],
          width: 1.0,
          kind: { kind: 'Points', points: [[0.5, 0.2, 0.1]] },
        },
        {
          layer: 'circles',
          frame: 'map',
          color: [255, 181, 71, 200],
          width: 1.5,
          kind: { kind: 'Circles', circles: [[2.0, -1.0, 0.45]] },
        },
        {
          layer: 'txt',
          frame: 'map',
          color: [255, 255, 255, 255],
          width: 1.0,
          kind: { kind: 'Text', x: 1.5, y: 2.5, text: 'OVERTAKE' },
        },
      ],
    },
  },
  {
    tag: 'PointCloud3D',
    data: {
      t: 12.6,
      car: 'ego',
      frame: 'livox_frame',
      scale_mm: 1,
      x_mm: new Int16Array([-1234, 0, 5432, -32000]),
      y_mm: new Int16Array([200, -450, 1200, 32000]),
      z_mm: new Int16Array([-50, 100, 890, 0]),
      intensity: new Uint8Array([10, 120, 255, 42]),
    },
  },
  {
    tag: 'TfHealth',
    data: {
      t: 12.7,
      links: [
        {
          parent: 'map',
          child: 'odom',
          tx: [0.1, -0.2, 0.0],
          rpy: [0.0, 0.0, 0.05],
          age_ms: 4.5,
          stamp_skew_ms: 1.25,
        },
      ],
    },
  },
];

for (const orig of v11Msgs) {
  const bytes = mod.encodeMsg(orig);
  const decoded = mod.decodeMsg(bytes);
  assert.equal(decoded.tag, orig.tag);
  if (orig.tag === 'PointCloud3D') {
    assert.deepEqual(Array.from(decoded.data.x_mm), Array.from(orig.data.x_mm));
    assert.deepEqual(Array.from(decoded.data.y_mm), Array.from(orig.data.y_mm));
    assert.deepEqual(Array.from(decoded.data.z_mm), Array.from(orig.data.z_mm));
    assert.deepEqual(Array.from(decoded.data.intensity), Array.from(orig.data.intensity));
  } else if (orig.tag === 'TfHealth') {
    assert.equal(decoded.data.links[0].parent, 'map');
    assert.equal(decoded.data.links[0].child, 'odom');
  } else {
    assert.equal(decoded.data.items.length, 4);
    assert.equal(decoded.data.items[3].kind.text, 'OVERTAKE');
  }
}
console.log('PASS v1.1 Msg roundtrip (Overlay, PointCloud3D, TfHealth)');

// 2. Verify ClientMsg roundtrip (Hello, Ping, Command, Credit, SetChannels, RecordControl)
const clientMsgs = [
  { tag: 'Hello', data: { version: 1, client: 'test-web', token: 'unicorn' } },
  { tag: 'Ping', data: { client_t: 42.125 } },
  {
    tag: 'Command',
    data: {
      id: 99,
      cmd: { tag: 'SetInitialPose', x: 1.25, y: -2.5, yaw: 0.75, cov: [0.25, 0.25, 0.07] },
    },
  },
  { tag: 'Credit', data: 65536 },
  {
    tag: 'SetChannels',
    data: {
      core: { enabled: true, max_hz: 50 },
      scan: { enabled: true, max_hz: 10, max_beams: 360 },
      pointcloud3d: { enabled: true, max_hz: 5, max_points: 4000, voxel_m: 0.05 },
      overlays: { enabled: true, max_hz: 10 },
      metrics: { enabled: true, max_hz: 20 },
      tf: { enabled: true, max_hz: 5 },
      map: { enabled: true },
    },
  },
  { tag: 'RecordControl', data: { action: 'bookmark', label: 'turn_3' } },
];

for (const cm of clientMsgs) {
  const bytes = mod.encodeClientMsg(cm);
  const back = mod.decodeClientMsg(bytes);
  assert.equal(back.tag, cm.tag);
  if (cm.tag === 'Credit') assert.equal(back.data, 65536);
  if (cm.tag === 'SetChannels') {
    assert.equal(back.data.pointcloud3d.enabled, true);
    assert.equal(back.data.pointcloud3d.max_points, 4000);
  }
}
console.log('PASS ClientMsg roundtrip (Hello, Ping, Command, Credit, SetChannels, RecordControl)');

// 3. Verify real recording `/tmp/ur-verify/view_race.urtel` if present
const samplePath = '/tmp/ur-verify/view_race.urtel';
if (fs.existsSync(samplePath)) {
  const raw = fs.readFileSync(samplePath);
  const res = mod.parseUrtel(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  assert.equal(res.version, 1);
  assert.ok(res.messages.length > 4000, `expected >4000 messages, got ${res.messages.length}`);
  const tracks = res.messages.filter((m) => m.tag === 'Track');
  const cars = res.messages.filter((m) => m.tag === 'Car');
  const laps = res.messages.filter((m) => m.tag === 'Event' && m.data.kind === 'lap');
  assert.ok(tracks.length >= 1 && tracks[0].data.raceline.length > 0);
  assert.ok(cars.length > 1000);
  assert.ok(laps.length >= 3, `expected >=3 laps, got ${laps.length}`);
  console.log(
    `PASS real .urtel decode: ${res.messages.length} msgs, raceline=${tracks[0].data.raceline.length} pts, car=${cars.length}, laps=${laps.length}`,
  );
}
