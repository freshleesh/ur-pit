import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {
    httpPort: 7600,
    wsPort: 7400,
    externalWsPort: null,
    proxyApi: null,
    dist: null,
    replay: null,
    token: 'unicorn',
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--http-port' && args[i + 1]) out.httpPort = Number(args[++i]);
    else if (args[i] === '--ws-port' && args[i + 1]) out.wsPort = Number(args[++i]);
    else if (args[i] === '--external-ws-port' && args[i + 1]) out.externalWsPort = Number(args[++i]);
    else if (args[i] === '--proxy-api' && args[i + 1]) out.proxyApi = args[++i].replace(/\/$/, '');
    else if (args[i] === '--dist' && args[i + 1]) out.dist = path.resolve(webRoot, args[++i]);
    else if (args[i] === '--replay' && args[i + 1]) out.replay = path.resolve(args[++i]);
    else if (args[i] === '--token' && args[i + 1]) out.token = args[++i];
  }
  return out;
}

const cfg = parseArgs();

// Compile src/protocol/postcard.ts once so mock server emits exact Rust-compatible postcard frames.
const compiledCodec = await esbuild.build({
  entryPoints: [path.join(webRoot, 'src/protocol/postcard.ts')],
  bundle: true,
  format: 'esm',
  write: false,
});
const codec = await import(
  'data:text/javascript;base64,' + Buffer.from(compiledCodec.outputFiles[0].text).toString('base64')
);

// Build synthetic closed racetrack (kidney / chicane circuit ~54 m)
function buildSyntheticTrack() {
  const N = 240;
  const raceline = [];
  const left = [];
  const right = [];
  const halfW = 1.25;
  const pts = [];
  for (let i = 0; i < N; i++) {
    const th = (i / N) * Math.PI * 2;
    const x = 6.8 * Math.cos(th) + 1.4 * Math.cos(2 * th);
    const y = 4.2 * Math.sin(th) + 0.9 * Math.sin(3 * th);
    pts.push([x, y]);
  }
  let s = 0;
  for (let i = 0; i < N; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % N];
    const dx = x1 - x0;
    const dy = y1 - y0;
    const ds = Math.hypot(dx, dy);
    const nx = -dy / Math.max(ds, 1e-6);
    const ny = dx / Math.max(ds, 1e-6);
    const [xp, yp] = pts[(i - 1 + N) % N];
    const yaw0 = Math.atan2(y0 - yp, x0 - xp);
    const yaw1 = Math.atan2(dy, dx);
    let dyaw = yaw1 - yaw0;
    while (dyaw > Math.PI) dyaw -= 2 * Math.PI;
    while (dyaw < -Math.PI) dyaw += 2 * Math.PI;
    const curv = Math.abs(dyaw) / Math.max(ds, 0.05);
    const vRef = Math.max(2.6, Math.min(6.4, 5.8 - curv * 6.0));
    raceline.push([x0, y0, s, vRef]);
    left.push([x0 + nx * halfW, y0 + ny * halfW]);
    right.push([x0 - nx * halfW, y0 - ny * halfW]);
    s += ds;
  }
  const mapRes = 0.15;
  const ox = -11.0;
  const oy = -8.0;
  const width = 148;
  const height = 108;
  const grid = new Uint8Array(width * height);
  grid.fill(255);
  for (let gy = 0; gy < height; gy++) {
    const wy = oy + gy * mapRes;
    for (let gx = 0; gx < width; gx++) {
      const wx = ox + gx * mapRes;
      let minD = 999;
      for (let k = 0; k < raceline.length; k += 2) {
        const d = Math.hypot(wx - raceline[k][0], wy - raceline[k][1]);
        if (d < minD) minD = d;
      }
      if (minD < halfW - 0.12) grid[gy * width + gx] = 0;
      else if (minD < halfW + 0.25) grid[gy * width + gx] = 100;
    }
  }
  const rle = [];
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i];
    if (rle.length > 0 && rle[rle.length - 1][0] === v) rle[rle.length - 1][1]++;
    else rle.push([v, 1]);
  }
  return {
    track: {
      name: 'hall_v2',
      raceline,
      left,
      right,
      length: s,
      sectors: [
        { s0: 4.0, s1: 16.0, kind: 0, flag: true },
        { s0: 26.0, s1: 37.0, kind: 0, flag: true },
        { s0: 18.0, s1: 24.0, kind: 1, flag: true },
      ],
      boxes: [
        [2.2, 4.1, 0.2, 0.55, 0.32],
        [-3.4, -3.5, -0.4, 0.55, 0.32],
      ],
    },
    map: {
      resolution: mapRes,
      origin: [ox, oy, 0],
      width,
      height,
      rle,
    },
  };
}

const simWorld = buildSyntheticTrack();
let replayMessages = null;
if (cfg.replay && fs.existsSync(cfg.replay)) {
  const buf = fs.readFileSync(cfg.replay);
  replayMessages = codec.parseUrtel(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)).messages;
  console.log(`[mock] Loaded replay ${cfg.replay}: ${replayMessages.length} frames`);
}

const startTime = Date.now();
const state = {
  board: 'UNICORN3 · Mock Car (Bench)',
  mode: 'sim',
  host: '127.0.0.1',
  link_kind: 'LOCAL',
  motion_topic: '/vesc/ackermann_cmd',
  ws_port: cfg.externalWsPort ?? cfg.wsPort,
  token: cfg.token,
  vars: {
    map: 'hall_v2',
    raceline: 'hall_v2/global_waypoints.csv',
    ot_sectors: 'hall_v2/ot_sectors.yaml',
  },
  channels: {
    core: { enabled: true, max_hz: 50 },
    scan: { enabled: false, max_hz: 10, max_beams: 360 },
    pointcloud3d: { enabled: false, max_hz: 5, max_points: 4000, voxel_m: 0.05 },
    overlays: { enabled: true, max_hz: 10 },
    metrics: { enabled: true, max_hz: 20 },
    tf: { enabled: true, max_hz: 5 },
    map: { enabled: true },
  },
  rec: {
    recording: true,
    file: '2026-12-02_mock_hall_v2.urtel',
    frames: 0,
  },
  estopped: false,
  carSpeed: 3.4,
  slots: [
    {
      id: 'localization',
      name: 'Localization',
      layer: 'state',
      active: 'slam',
      variants: [
        {
          id: 'slam',
          name: '2D Lidar SLAM',
          description: 'Online 2D scan-matching odometry + loop closure',
          provides: [{ topic: '/car_state/odom', type: 'nav_msgs/msg/Odometry', hz: 40 }],
          requires: ['/scan', '/vesc/odom'],
        },
        {
          id: 'pf',
          name: 'Particle Filter',
          description: 'AMCL raycast MCL on static occupancy map',
          provides: [{ topic: '/car_state/odom', type: 'nav_msgs/msg/Odometry', hz: 40 }],
          requires: ['/scan', '/vesc/odom', '/map'],
        },
      ],
    },
    {
      id: 'controller',
      name: 'Path Tracker',
      layer: 'control',
      active: 'mppi',
      variants: [
        {
          id: 'pp',
          name: 'Pure Pursuit (L1)',
          description: 'Adaptive L1 geometric tracker with friction scaling',
          provides: [{ topic: '/vesc/high_level/ackermann_cmd', type: 'ackermann_msgs/msg/AckermannDriveStamped', hz: 40 }],
          requires: ['/car_state/odom', '/local_path'],
        },
        {
          id: 'mppi',
          name: 'MPPI Rollout',
          description: 'Sampling-based GPU/CPU receding-horizon controller',
          provides: [{ topic: '/vesc/high_level/ackermann_cmd', type: 'ackermann_msgs/msg/AckermannDriveStamped', hz: 40 }],
          requires: ['/car_state/odom', '/local_path'],
        },
      ],
    },
  ],
  layers: [
    { id: 'sources', name: 'Sources' },
    { id: 'state', name: 'State Estimation' },
    { id: 'perception', name: 'Detection & Prediction' },
    { id: 'planning', name: 'Planning & State' },
    { id: 'control', name: 'Control & Gate' },
    { id: 'tools', name: 'Tools', aside: true },
  ],
  modules: [
    {
      id: 'vesc',
      name: 'VESC Drive Base',
      layer: 'sources',
      description: 'Low-level motor telemetry & wheel odometry',
      managed: true,
      running: true,
      drives_car: true,
      provides: [{ topic: '/vesc/odom', type: 'nav_msgs/msg/Odometry', hz: 50 }],
      requires: [],
    },
    {
      id: 'lidar',
      name: '2D/3D LiDAR Driver',
      layer: 'sources',
      description: 'Hokuyo + Livox Mid-360 loopback publisher',
      managed: true,
      running: true,
      drives_car: true,
      provides: [
        { topic: '/scan', type: 'sensor_msgs/msg/LaserScan', hz: 40 },
        { topic: '/livox/lidar', type: 'sensor_msgs/msg/PointCloud2', hz: 10 },
      ],
      requires: [],
    },
    {
      id: 'localization',
      name: 'Localization',
      layer: 'state',
      description: 'Swappable Localization Slot (SLAM / PF)',
      managed: true,
      running: true,
      drives_car: true,
      slot: 'localization',
      provides: [{ topic: '/car_state/odom', type: 'nav_msgs/msg/Odometry', hz: 40 }],
      requires: ['/scan', '/vesc/odom'],
    },
    {
      id: 'perception',
      name: 'Obstacle Tracker',
      layer: 'perception',
      description: 'Cluster + Kalman opponent tracker',
      managed: true,
      running: true,
      drives_car: true,
      provides: [{ topic: '/perception/obstacles', type: 'visualization_msgs/msg/MarkerArray', hz: 20 }],
      requires: ['/scan', '/car_state/odom'],
    },
    {
      id: 'planner',
      name: 'Overtake Planner',
      layer: 'planning',
      description: 'Lattice/Spline local planner + state machine',
      managed: true,
      running: true,
      drives_car: true,
      provides: [
        { topic: '/local_path', type: 'nav_msgs/msg/Path', hz: 20 },
        { topic: '/stack/state', type: 'std_msgs/msg/String', hz: 0 },
      ],
      requires: ['/car_state/odom', '/perception/obstacles'],
    },
    {
      id: 'controller',
      name: 'Path Tracker',
      layer: 'control',
      description: 'Swappable Controller Slot (PP / MPPI)',
      managed: true,
      running: true,
      drives_car: true,
      slot: 'controller',
      provides: [{ topic: '/vesc/high_level/ackermann_cmd', type: 'ackermann_msgs/msg/AckermannDriveStamped', hz: 40 }],
      requires: ['/car_state/odom', '/local_path'],
    },
    {
      id: 'safety_gate',
      name: 'Safety Gate & MUX',
      layer: 'control',
      description: 'Velocity/TTC clamp and manual override gate',
      managed: true,
      running: true,
      drives_car: true,
      provides: [{ topic: '/vesc/ackermann_cmd', type: 'ackermann_msgs/msg/AckermannDriveStamped', hz: 40 }],
      requires: ['/vesc/high_level/ackermann_cmd', '/scan'],
    },
    {
      id: 'bridge',
      name: 'ur-pit-bridge',
      layer: 'tools',
      description: 'Standard ROS 2 data-plane WS/TCP bridge',
      managed: true,
      running: true,
      drives_car: false,
      provides: [],
      requires: [],
    },
  ],
  actions: [
    { id: 'engage', name: 'Engage Autodrive', description: 'Send joy autodrive engage pulse', tier: 'actuate', require_stopped: false, deadman_ms: 0 },
    { id: 'bench_steer', name: 'Bench Steer Sweep', description: 'Zero speed + left/right steer sweep', tier: 'actuate', require_stopped: true, deadman_ms: 250 },
    { id: 'estop', name: 'Emergency Stop', description: 'Zero speed & steer immediately', tier: 'actuate', bypass_confirm: true },
  ],
  tunable_params: [
    { id: 'speed_scale', node: '/controller_node', param: 'speed_scale', label: 'Speed Scale', type: 'float', min: 0.2, max: 1.5, step: 0.05, default: 1.0, value: 1.0, allow_while_moving: true, unit: 'x' },
    { id: 'l1_gain', node: '/controller_node', param: 'l1_gain', label: 'Lookahead Gain', type: 'float', min: 0.2, max: 2.0, step: 0.05, default: 0.85, value: 0.85, allow_while_moving: true },
    { id: 'mppi_temp', node: '/controller_node', param: 'lambda', label: 'MPPI Temperature', type: 'float', min: 0.05, max: 2.5, step: 0.05, default: 0.4, value: 0.4, allow_while_moving: true },
    { id: 'ot_margin', node: '/planner_node', param: 'overtake_margin_m', label: 'Overtake Lateral Margin', type: 'float', min: 0.2, max: 0.9, step: 0.05, default: 0.42, value: 0.42, allow_while_moving: true, unit: 'm' },
    { id: 'ttc_stop', node: '/safety_gate', param: 'ttc_threshold_s', label: 'TTC E-Brake Threshold', type: 'float', min: 0.15, max: 1.2, step: 0.05, default: 0.35, value: 0.35, allow_while_moving: false, unit: 's' },
    { id: 'wall_padding', node: '/planner_node', param: 'wall_padding_m', label: 'Wall Clearance Padding', type: 'float', min: 0.1, max: 0.6, step: 0.02, default: 0.24, value: 0.24, allow_while_moving: false, unit: 'm' },
  ],
  events: [
    { t: 0.1, level: 'info', text: 'ur-pit-board mock started (watch_mode=manifest, nice=+15)' },
    { t: 1.4, level: 'info', text: 'All driving chain modules healthy' },
  ],
  extraTopics: [
    { name: '/tf', type: 'tf2_msgs/msg/TFMessage', in_manifest: false, subscribed: true, hz: 100.0, bps: 9200, msg_bytes: 92, age_s: 0.01 },
    { name: '/imu/data', type: 'sensor_msgs/msg/Imu', in_manifest: false, subscribed: false, hz: 0, bps: 0, msg_bytes: 0, age_s: null },
    { name: '/diagnostics', type: 'diagnostic_msgs/msg/DiagnosticArray', in_manifest: false, subscribed: false, hz: 0, bps: 0, msg_bytes: 0, age_s: null },
    { name: '/camera/color/image_raw', type: 'sensor_msgs/msg/Image', in_manifest: false, subscribed: false, hz: 0, bps: 0, msg_bytes: 0, age_s: null },
  ],
  logs: new Map(),
};

for (const m of state.modules) {
  state.logs.set(m.id, [
    `[00:00.12] [INFO] [${m.id}] Spawned in setsid group (nice +15)`,
    `[00:00.45] [INFO] [${m.id}] Loopback DDS domain=0 local_only=true`,
    `[00:01.10] [INFO] [${m.id}] QoS profile: BestEffort KeepLast(1)`,
    `[00:01.85] [INFO] [${m.id}] Module ready`,
  ]);
}

function logPush(id, line) {
  const arr = state.logs.get(id) ?? [];
  const t = ((Date.now() - startTime) / 1000).toFixed(2);
  arr.push(`[${t}s] ${line}`);
  if (arr.length > 300) arr.shift();
  state.logs.set(id, arr);
}

function boardEvent(level, text) {
  state.events.push({ t: (Date.now() - startTime) / 1000, level, text });
  if (state.events.length > 200) state.events.shift();
}

function deriveEdges() {
  const prov = new Map();
  for (const m of state.modules) {
    for (const p of m.provides) prov.set(p.topic, m.id);
  }
  const edges = [];
  for (const m of state.modules) {
    for (const req of m.requires) {
      const from = prov.get(req);
      if (from) edges.push({ from, to: m.id, topic: req });
    }
  }
  return edges;
}

function computeLite() {
  const byId = new Map(state.modules.map((m) => [m.id, m]));
  const topicAlive = (topic) => {
    for (const m of state.modules) {
      if (m.running && m.provides.some((p) => p.topic === topic)) return true;
    }
    return false;
  };
  const mods = state.modules.map((m) => {
    const reqs = m.requires.map((t) => (topicAlive(t) ? 1 : 0));
    const inputsOk = reqs.every((x) => x === 1);
    const h = !m.running ? 'stopped' : !inputsOk ? 'blocked' : 'running';
    const pr = m.provides.map((p) => (m.running ? p.hz || 1 : 0));
    const slotObj = m.slot ? state.slots.find((s) => s.id === m.slot) : null;
    return {
      id: m.id,
      h,
      pr,
      rq: reqs,
      tx: slotObj ? `slot:${slotObj.active}` : undefined,
    };
  });
  const modHealth = new Map(mods.map((x) => [x.id, x.h]));
  const broken = state.modules
    .filter((m) => m.drives_car && modHealth.get(m.id) !== 'running')
    .map((m) => m.name);
  const gateMod = byId.get('safety_gate');
  return {
    m: mods,
    mo: {
      ok: broken.length === 0 && !state.estopped,
      fl: Boolean(gateMod?.running) && !state.estopped,
      br: broken,
      hold: modHealth.get('safety_gate') === 'blocked' || state.estopped,
    },
    ev: state.events.length,
    last: state.events.at(-1)?.text ?? null,
    slots: Object.fromEntries(state.slots.map((s) => [s.id, s.active])),
    vars: state.vars,
    rec: state.rec,
    link_kind: state.link_kind,
  };
}

function checkToken(tok) {
  return !state.token || tok === state.token;
}

function computeImpact(op, id) {
  const edges = deriveEdges();
  if (op === 'stop') {
    const visited = new Set();
    const queue = [id];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const e of edges) {
        if (e.from === cur && !visited.has(e.to)) {
          visited.add(e.to);
          queue.push(e.to);
        }
      }
    }
    const affected = Array.from(visited).map((mid) => {
      const m = state.modules.find((x) => x.id === mid);
      return {
        id: mid,
        name: m?.name ?? mid,
        topics: edges.filter((e) => e.to === mid).map((e) => e.topic),
      };
    });
    return {
      op: 'stop',
      id,
      name: state.modules.find((x) => x.id === id)?.name ?? id,
      affected,
      stops_car: affected.some((a) => a.id === 'safety_gate') || id === 'safety_gate',
      motion_topic: state.motion_topic,
      cascade: affected.map((a) => a.id),
    };
  }
  const mod = state.modules.find((x) => x.id === id);
  const missing = (mod?.requires ?? []).filter((t) => !state.modules.some((m) => m.running && m.provides.some((p) => p.topic === t)));
  return {
    op,
    id,
    name: mod?.name ?? id,
    missing: missing.map((t) => ({ topic: t })),
    chain: [],
  };
}

// Track live WS clients and push lite SSE updates
const sseClients = new Set();
function broadcastLite() {
  const payload = `data: ${JSON.stringify(computeLite())}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

// Minimal HTTP server
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};

const httpServer = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);

  if (cfg.proxyApi && parts[0] === 'api') {
    const target = new URL(req.url || '/', cfg.proxyApi);
    const proxyReq = http.request(
      target,
      {
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    req.pipe(proxyReq);
    return;
  }

  const sendJson = (code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(body);
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  const readBody = () =>
    new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
        } catch {
          resolve({});
        }
      });
    });

  if (req.method === 'GET' && parts[0] === 'api') {
    if (parts[1] === 'static') {
      return sendJson(200, {
        board: state.board,
        mode: state.mode,
        host: state.host,
        motion_topic: state.motion_topic,
        layers: state.layers,
        modules: state.modules.map((m) => ({
          id: m.id,
          name: m.name,
          layer: m.layer,
          description: m.description,
          managed: m.managed,
          drives_car: m.drives_car,
          provides: m.provides,
          requires: m.requires,
          slot: m.slot,
        })),
        slots: state.slots,
        edges: deriveEdges(),
        actions: state.actions,
        tunable_params: state.tunable_params,
        vars: state.vars,
        ws_port: state.ws_port,
        link_kind: state.link_kind,
        commands: true,
        token_required: Boolean(state.token),
        bridge_channels: state.channels,
      });
    }
    if (parts[1] === 'lite') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(`data: ${JSON.stringify(computeLite())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (parts[1] === 'ping') return sendJson(200, { t: Date.now() / 1000 });
    if (parts[1] === 'probe') {
      const kb = Math.min(8192, Math.max(16, Number(url.searchParams.get('kb') || 512)));
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(crypto.randomBytes(kb * 1024));
      return;
    }
    if (parts[1] === 'impact') {
      const op = url.searchParams.get('op') || 'stop';
      const id = url.searchParams.get('id') || '';
      return sendJson(200, computeImpact(op, id));
    }
    if (parts[1] === 'log' && parts[2]) {
      const n = Number(url.searchParams.get('n') || 200);
      const lines = (state.logs.get(parts[2]) || []).slice(-n);
      return sendJson(200, { id: parts[2], lines });
    }
    if (parts[1] === 'params') {
      return sendJson(200, { params: state.tunable_params });
    }
    if (parts[1] === 'vars') {
      return sendJson(200, { vars: state.vars });
    }
    if (parts[1] === 'maps') {
      return sendJson(200, {
        maps_dir: '/work/maps',
        maps: [
          { name: 'hall_v2', racelines: ['hall_v2/global_waypoints.csv', 'hall_v2/safe_line.csv'], ot_sectors: ['hall_v2/ot_sectors.yaml'] },
          { name: 'icra_2025', racelines: ['icra_2025/global_waypoints.csv', 'icra_2025/aggressive.csv'], ot_sectors: ['icra_2025/ot_sectors.yaml'] },
          { name: 'hangar_fast', racelines: ['hangar_fast/global_waypoints.csv'], ot_sectors: ['hangar_fast/ot_sectors.yaml'] },
        ],
        vars: state.vars,
      });
    }
    if (parts[1] === 'topics') {
      const manifestTopics = [];
      for (const m of state.modules) {
        for (const p of m.provides) {
          manifestTopics.push({
            name: p.topic,
            type: p.type,
            in_manifest: true,
            subscribed: true,
            hz: m.running ? p.hz || 1 : 0,
            bps: m.running ? Math.round((p.hz || 1) * 180) : 0,
            msg_bytes: 180,
            age_s: m.running ? 0.02 : null,
          });
        }
      }
      return sendJson(200, { watch_mode: 'manifest', topics: [...manifestTopics, ...state.extraTopics] });
    }
    if (parts[1] === 'recordings') {
      if (parts[2]) {
        if (cfg.replay && fs.existsSync(cfg.replay) && path.basename(cfg.replay) === parts[2]) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          fs.createReadStream(cfg.replay).pipe(res);
          return;
        }
        if (parts[2] === 'view_race.urtel' && fs.existsSync('/tmp/ur-verify/view_race.urtel')) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          fs.createReadStream('/tmp/ur-verify/view_race.urtel').pipe(res);
          return;
        }
        return sendJson(404, { error: 'recording not found' });
      }
      const list = [
        { name: 'mock_live_session.urtel', size_bytes: 512000, mtime_s: Date.now() / 1000 - 120, label: 'hall_v2 bench' },
      ];
      if (fs.existsSync('/tmp/ur-verify/view_race.urtel')) {
        const st = fs.statSync('/tmp/ur-verify/view_race.urtel');
        list.unshift({
          name: 'view_race.urtel',
          size_bytes: st.size,
          mtime_s: st.mtimeMs / 1000,
          label: 'mppi · static_obs3 · f',
        });
      }
      return sendJson(200, { recordings: list });
    }
    if (parts[1] === 'snapshot') {
      const lite = computeLite();
      return sendJson(200, {
        board: state.board,
        mode: state.mode,
        uptime_s: (Date.now() - startTime) / 1000,
        link_kind: state.link_kind,
        vars: state.vars,
        slots: lite.slots,
        drive_chain: lite.mo,
        unhealthy_modules: lite.m.filter((x) => x.h !== 'running').map((x) => ({ id: x.id, health: x.h })),
        failed_logs: {},
        bridge_channels: state.channels,
        param_diffs: state.tunable_params
          .filter((p) => p.value !== p.default)
          .map((p) => ({ id: p.id, value: p.value, default: p.default })),
        recent_events: state.events.slice(-15),
      });
    }
  }

  if (req.method === 'POST' && parts[0] === 'api') {
    readBody().then((body) => {
      if (parts[1] === 'estop') {
        state.estopped = true;
        state.carSpeed = 0;
        boardEvent('error', 'E-STOP triggered from web UI: zero command published');
        logPush('safety_gate', '[WARN] E-STOP engaged, clamping velocity to 0.0 m/s');
        broadcastLite();
        return sendJson(200, { ok: true });
      }
      if (!checkToken(body.token || '')) {
        return sendJson(403, { ok: false, error: 'wrong token' });
      }
      if (parts[1] === 'module' && parts[2] && parts[3]) {
        const mod = state.modules.find((m) => m.id === parts[2]);
        if (!mod) return sendJson(404, { ok: false, error: 'unknown module' });
        if (parts[3] === 'stop') {
          mod.running = false;
          if (body.cascade) {
            for (const c of computeImpact('stop', mod.id).cascade) {
              const cm = state.modules.find((x) => x.id === c);
              if (cm) cm.running = false;
            }
          }
          logPush(mod.id, '[INFO] Process stopped via board command');
        } else if (parts[3] === 'start') {
          mod.running = true;
          state.estopped = false;
          logPush(mod.id, '[INFO] Process started via board command');
        } else if (parts[3] === 'restart') {
          mod.running = true;
          state.estopped = false;
          logPush(mod.id, '[INFO] Process restarted cleanly');
        }
        boardEvent('info', `${mod.name}: ${parts[3]}`);
        broadcastLite();
        return sendJson(202, { ok: true });
      }
      if (parts[1] === 'slot' && parts[2] && parts[3] === 'select') {
        const slot = state.slots.find((s) => s.id === parts[2]);
        if (!slot) return sendJson(404, { ok: false, error: 'unknown slot' });
        const variant = slot.variants.find((v) => v.id === body.variant);
        if (!variant) return sendJson(400, { ok: false, error: 'unknown variant' });
        slot.active = variant.id;
        const mod = state.modules.find((m) => m.id === slot.id);
        if (mod) {
          mod.provides = variant.provides;
          mod.requires = variant.requires;
        }
        logPush(slot.id, `[INFO] Atomic slot swap -> ${variant.name} (${variant.id})`);
        boardEvent('info', `Slot ${slot.name} switched to ${variant.name}`);
        broadcastLite();
        return sendJson(200, { ok: true, active: variant.id });
      }
      if (parts[1] === 'vars') {
        state.vars = { ...state.vars, ...(body.vars || {}) };
        boardEvent('info', `Updated runtime vars: map=${state.vars.map}`);
        logPush('planner', `[INFO] Reloaded raceline ${state.vars.raceline}`);
        broadcastLite();
        return sendJson(200, { ok: true, vars: state.vars });
      }
      if (parts[1] === 'params' && parts[2] === 'save') {
        boardEvent('info', 'Saved parameter overrides to /work/config/ur-pit-preset.yaml');
        return sendJson(200, { ok: true, path: '/work/config/ur-pit-preset.yaml' });
      }
      if (parts[1] === 'params') {
        for (const upd of body.updates || []) {
          const p = state.tunable_params.find((x) => x.id === upd.id);
          if (!p) continue;
          if (!p.allow_while_moving && state.carSpeed > 0.25) {
            return sendJson(400, { ok: false, error: `${p.label} requires car stopped (<= 0.25 m/s)` });
          }
          p.value = upd.value;
          boardEvent('info', `param ${p.id}=${upd.value}`);
        }
        return sendJson(200, { ok: true, params: state.tunable_params });
      }
      if (parts[1] === 'bridge' && parts[2] === 'channels') {
        if (body.channels) {
          state.channels = body.channels;
          syncChannelsToWs();
        }
        return sendJson(200, { ok: true });
      }
      if (parts[1] === 'topics' && parts[2] === 'probe') {
        const entry = state.extraTopics.find((t) => t.name === body.topic);
        if (entry) {
          entry.hz = entry.name.includes('imu') ? 200.0 : entry.name.includes('image') ? 30.0 : 5.0;
          entry.msg_bytes = entry.name.includes('image') ? 48200 : 128;
          entry.bps = entry.hz * entry.msg_bytes;
          entry.age_s = 0.04;
          return sendJson(200, { ok: true, entry });
        }
        return sendJson(404, { ok: false, error: 'topic not in ROS graph' });
      }
      if (parts[1] === 'action' && parts[2]) {
        if (parts[2] === 'engage') {
          state.estopped = false;
          state.carSpeed = 3.6;
        }
        boardEvent('info', `action: ${parts[2]}`);
        broadcastLite();
        return sendJson(200, { ok: true });
      }
      return sendJson(404, { error: 'not found' });
    });
    return;
  }

  // Static SPA serving (when --dist is provided)
  if (cfg.dist && req.method === 'GET') {
    let rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    let filePath = path.join(cfg.dist, rel);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(cfg.dist, 'index.html');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      'Content-Type': mimeTypes[ext] || 'application/octet-stream',
      'Cache-Control': rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  sendJson(404, { error: 'not found' });
});

// Pure-Node RFC 6455 WebSocket Server
const wsClients = new Set();

function wsEncodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function syncChannelsToWs() {
  for (const c of wsClients) {
    c.channels = JSON.parse(JSON.stringify(state.channels));
  }
}

function sendWsMsg(client, msgObj) {
  if (client.socket.destroyed) return;
  const bin = Buffer.from(codec.encodeMsg(msgObj));
  client.sentFrames++;
  client.bytesInInterval += bin.byteLength;
  client.socket.write(wsEncodeFrame(0x02, bin));
}

const wsServer = http.createServer((_req, res) => {
  res.writeHead(426, { 'Content-Type': 'text/plain' });
  res.end('Upgrade Required');
});

wsServer.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  const client = {
    socket,
    channels: JSON.parse(JSON.stringify(state.channels)),
    sentFrames: 0,
    bytesInInterval: 0,
    buf: Buffer.alloc(0),
    authenticated: false,
  };
  wsClients.add(client);

  socket.on('data', (chunk) => {
    client.buf = Buffer.concat([client.buf, chunk]);
    while (client.buf.length >= 2) {
      const b0 = client.buf[0];
      const b1 = client.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let plen = b1 & 0x7f;
      let offset = 2;
      if (plen === 126) {
        if (client.buf.length < 4) return;
        plen = client.buf.readUInt16BE(2);
        offset = 4;
      } else if (plen === 127) {
        if (client.buf.length < 10) return;
        plen = Number(client.buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (client.buf.length < offset + maskBytes + plen) return;
      const mask = masked ? client.buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(client.buf.subarray(offset + maskBytes, offset + maskBytes + plen));
      client.buf = client.buf.subarray(offset + maskBytes + plen);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      if (opcode === 0x08) {
        socket.end(wsEncodeFrame(0x08, Buffer.alloc(0)));
        wsClients.delete(client);
        return;
      }
      if (opcode === 0x09) {
        socket.write(wsEncodeFrame(0x0a, payload));
        continue;
      }
      if (opcode === 0x02) {
        try {
          const cmsg = codec.decodeClientMsg(new Uint8Array(payload));
          handleClientMsg(client, cmsg);
        } catch (err) {
          console.warn('[mock ws] client decode err:', err.message);
        }
      }
    }
  });

  socket.on('close', () => wsClients.delete(client));
  socket.on('error', () => wsClients.delete(client));

  // Initial snapshot burst on connect
  sendWsMsg(client, {
    tag: 'Meta',
    data: { source: 'mock', label: 'mock · mppi · hall_v2', info: '{"simulator":"mock"}' },
  });
  sendWsMsg(client, { tag: 'Track', data: simWorld.track });
  if (client.channels.map.enabled) {
    sendWsMsg(client, { tag: 'Map', data: simWorld.map });
  }
});

function handleClientMsg(client, cmsg) {
  const nowS = (Date.now() - startTime) / 1000;
  switch (cmsg.tag) {
    case 'Hello': {
      client.authenticated = !state.token || cmsg.data.token === state.token;
      sendWsMsg(client, {
        tag: 'Hello',
        data: {
          version: 1,
          accepted: true,
          reason: 'ok',
          car: state.board,
          commands: client.authenticated ? ['initial_pose'] : [],
          authenticated: client.authenticated,
          server_t: nowS,
        },
      });
      break;
    }
    case 'Ping':
      sendWsMsg(client, { tag: 'Pong', data: { client_t: cmsg.data.client_t, server_t: nowS } });
      break;
    case 'SetChannels':
      if (state.token && !client.authenticated) {
        sendWsMsg(client, { tag: 'Ack', data: { t: nowS, id: 0, ok: false, message: 'channels: wrong token' } });
        break;
      }
      client.channels = cmsg.data;
      state.channels = cmsg.data;
      sendWsMsg(client, { tag: 'Ack', data: { t: nowS, id: 0, ok: true, message: 'channels updated' } });
      break;
    case 'RecordControl':
      if (state.token && !client.authenticated) {
        sendWsMsg(client, { tag: 'Ack', data: { t: nowS, id: 0, ok: false, message: 'record: wrong token' } });
        break;
      }
      if (cmsg.data.action === 'start') {
        state.rec.recording = true;
        boardEvent('info', `Recording started: ${cmsg.data.label || 'auto'}`);
      } else if (cmsg.data.action === 'stop') {
        state.rec.recording = false;
        boardEvent('info', 'Recording stopped');
      } else {
        boardEvent('info', `Bookmark: ${cmsg.data.label || 'marker'}`);
        for (const c of wsClients) {
          sendWsMsg(c, { tag: 'Event', data: { t: nowS, car: 'ego', kind: 'info', text: `Bookmark: ${cmsg.data.label || 'marker'}`, value: null } });
        }
      }
      sendWsMsg(client, { tag: 'Ack', data: { t: nowS, id: 0, ok: true, message: `record ${cmsg.data.action}` } });
      broadcastLite();
      break;
    case 'Command':
      if (!client.authenticated) {
        sendWsMsg(client, { tag: 'Ack', data: { t: nowS, id: cmsg.data.id, ok: false, message: 'wrong token' } });
      } else if (state.carSpeed > 0.3 && !state.estopped) {
        sendWsMsg(client, { tag: 'Ack', data: { t: nowS, id: cmsg.data.id, ok: false, message: 'car moving (>0.3 m/s)' } });
      } else {
        sendWsMsg(client, { tag: 'Ack', data: { t: nowS, id: cmsg.data.id, ok: true, message: 'published /initialpose' } });
      }
      break;
  }
}

// Synthetic race simulation loop (50 Hz)
let simTick = 0;
let egoIdx = 0;
let oppIdx = 48;
let lapCount = 0;
let lastLapTime = Date.now();
let replayCursor = 0;

function sampleTrack(fIdx) {
  const rl = simWorld.track.raceline;
  const n = rl.length;
  const idx = ((Math.floor(fIdx) % n) + n) % n;
  const nxt = (idx + 1) % n;
  const p = rl[idx];
  const q = rl[nxt];
  const yaw = Math.atan2(q[1] - p[1], q[0] - p[0]);
  return { x: p[0], y: p[1], s: p[2], vRef: p[3], yaw };
}

setInterval(() => {
  if (wsClients.size === 0) return;
  const t = (Date.now() - startTime) / 1000;

  if (replayMessages) {
    for (let i = 0; i < 4; i++) {
      const m = replayMessages[replayCursor % replayMessages.length];
      replayCursor++;
      for (const c of wsClients) sendWsMsg(c, m);
    }
    return;
  }

  simTick++;
  const speedScale = Number(state.tunable_params.find((p) => p.id === 'speed_scale')?.value ?? 1.0);
  const dt = 0.02;
  const rlLen = simWorld.track.raceline.length;
  const egoPose = sampleTrack(egoIdx);
  const oppPose = sampleTrack(oppIdx);

  const egoV = state.estopped ? 0.0 : egoPose.vRef * speedScale;
  state.carSpeed = egoV;
  const dsEgo = egoV * dt;
  const stepIdxEgo = (dsEgo / simWorld.track.length) * rlLen;
  const prevEgoIdx = egoIdx;
  egoIdx = (egoIdx + stepIdxEgo) % rlLen;
  oppIdx = (oppIdx + (3.2 * dt / simWorld.track.length) * rlLen) % rlLen;

  if (egoIdx < prevEgoIdx) {
    lapCount++;
    const lapSec = (Date.now() - lastLapTime) / 1000;
    lastLapTime = Date.now();
    for (const c of wsClients) {
      sendWsMsg(c, { tag: 'Event', data: { t, car: 'ego', kind: 'lap', text: `lap ${lapCount} · e avg ${(5 + 3 * Math.random()).toFixed(1)} cm · max ${(12 + 8 * Math.random()).toFixed(1)} cm · iae ${(40 + 25 * Math.random()).toFixed(1)} cm·s`, value: lapSec } });
    }
  }

  if (state.rec.recording) state.rec.frames++;

  const steer = Math.sin(t * 1.8) * 0.24;
  const dLat = Math.sin(t * 0.7) * 0.18;
  const nx = -Math.sin(egoPose.yaw);
  const ny = Math.cos(egoPose.yaw);
  const ex = egoPose.x + nx * dLat;
  const ey = egoPose.y + ny * dLat;
  const ay = Math.sin(t * 1.8) * Math.min(7.5, egoV * 1.4);

  const carMsg = {
    tag: 'Car',
    data: {
      t,
      car: 'ego',
      x: ex,
      y: ey,
      yaw: egoPose.yaw,
      vx: egoV,
      vy: Math.sin(t * 1.8) * 0.25,
      r: steer * 1.9,
      ax: Math.cos(t * 2.1) * 2.4,
      ay,
      steer,
      cmd_steer: steer * 1.04,
      cmd_speed: egoV,
      target_speed: egoPose.vRef * speedScale,
      s: egoPose.s,
      d: dLat,
    },
  };
  const oppMsg = {
    tag: 'Car',
    data: {
      t,
      car: 'opp',
      x: oppPose.x,
      y: oppPose.y,
      yaw: oppPose.yaw,
      vx: 3.2,
      vy: 0,
      r: 0.2,
      ax: 0,
      ay: 1.5,
      steer: 0.05,
      cmd_steer: 0.05,
      cmd_speed: 3.2,
      target_speed: 3.2,
      s: oppPose.s,
      d: -0.25,
    },
  };

  for (const c of wsClients) {
    if (c.channels.core.enabled) {
      sendWsMsg(c, carMsg);
      sendWsMsg(c, oppMsg);
    }
  }

  // 10 Hz Stack + Obstacles + Overlays + Scan
  if (simTick % 5 === 0) {
    const localPts = [];
    const egoPred = [];
    for (let k = 0; k < 18; k++) {
      const p = sampleTrack(egoIdx + k * 1.5);
      localPts.push([p.x, p.y, p.vRef * speedScale]);
      egoPred.push([p.x + Math.sin(k * 0.2) * 0.05, p.y]);
    }
    const modeName = state.estopped ? 'RECOVERY' : Math.abs(egoIdx - oppIdx) < 18 ? 'OVERTAKE' : 'GB_TRACK';
    const stackMsg = {
      tag: 'Stack',
      data: {
        t,
        car: 'ego',
        state: modeName,
        local: localPts,
        avoid: modeName === 'OVERTAKE' ? egoPred : [],
        recovery: [],
        pred: [
          [oppPose.x, oppPose.y],
          [oppPose.x + Math.cos(oppPose.yaw) * 1.5, oppPose.y + Math.sin(oppPose.yaw) * 1.5],
        ],
        ego_pred: egoPred,
      },
    };
    const obsMsg = {
      tag: 'Obstacles',
      data: { t, car: 'ego', dets: [[oppPose.x, oppPose.y, 0.35, 0]] },
    };
    const overlayMsg = {
      tag: 'Overlay',
      data: {
        t,
        car: 'ego',
        items: [
          {
            layer: 'mppi_samples',
            frame: 'map',
            color: [62, 224, 255, 190],
            width: 2.0,
            kind: { kind: 'Polyline', points: egoPred },
          },
          {
            layer: 'safety_tube',
            frame: 'map',
            color: [255, 181, 71, 200],
            width: 1.5,
            kind: { kind: 'Circles', circles: [[ex, ey, 0.52]] },
          },
          {
            layer: 'opp_margin',
            frame: 'map',
            color: [255, 93, 108, 220],
            width: 1.8,
            kind: { kind: 'Circles', circles: [[oppPose.x, oppPose.y, 0.45]] },
          },
        ],
      },
    };
    for (const c of wsClients) {
      if (c.channels.core.enabled) {
        sendWsMsg(c, stackMsg);
        sendWsMsg(c, obsMsg);
      }
      if (c.channels.overlays.enabled) {
        sendWsMsg(c, overlayMsg);
      }
      if (c.channels.scan.enabled) {
        const beams = c.channels.scan.max_beams || 180;
        const ranges_mm = [];
        for (let b = 0; b < beams; b++) {
          const a = -Math.PI + (b / beams) * Math.PI * 2;
          ranges_mm.push(Math.round(1400 + 800 * Math.cos(a * 2 + t)));
        }
        sendWsMsg(c, {
          tag: 'Scan',
          data: { t, car: 'ego', angle_min: -Math.PI, angle_inc: (Math.PI * 2) / beams, ranges_mm },
        });
      }
    }
  }

  // 20 Hz Metrics
  if (simTick % 3 === 0) {
    const metricsMsg = {
      tag: 'Metrics',
      data: {
        t,
        car: 'ego',
        values: [
          ['pid_err', Math.sin(t * 2.5) * 0.14],
          ['mu_est', 0.92 + 0.05 * Math.cos(t * 0.6)],
          ['l1_dist', 0.95 + 0.12 * egoV * 0.2],
          ['filter_ratio', modeNameFactor(t)],
          ['solve_ms', 3.4 + Math.abs(Math.sin(t * 3.1)) * 1.8],
        ],
      },
    };
    for (const c of wsClients) {
      if (c.channels.metrics.enabled) sendWsMsg(c, metricsMsg);
    }
  }

  // 5 Hz PointCloud3D (on-demand ONLY when channel enabled) + TfHealth
  if (simTick % 10 === 0) {
    for (const c of wsClients) {
      if (c.channels.tf.enabled) {
        sendWsMsg(c, {
          tag: 'TfHealth',
          data: {
            t,
            links: [
              { parent: 'map', child: 'odom', tx: [0.02, -0.01, 0.0], rpy: [0, 0, 0.004], age_ms: 8.2, stamp_skew_ms: 1.4 },
              { parent: 'odom', child: 'base_link', tx: [ex, ey, 0.0], rpy: [0, 0, egoPose.yaw], age_ms: 4.1, stamp_skew_ms: 0.9 },
              { parent: 'base_link', child: 'laser', tx: [0.21, 0.0, 0.14], rpy: [0, 0, 0], age_ms: 2.0, stamp_skew_ms: 0.4 },
              { parent: 'base_link', child: 'livox_frame', tx: [0.16, 0.0, 0.22], rpy: [0.02, 0.08, 0], age_ms: 11.4, stamp_skew_ms: 2.8 },
            ],
          },
        });
      }
      if (c.channels.pointcloud3d.enabled) {
        const nPts = Math.min(4000, c.channels.pointcloud3d.max_points || 4000);
        const x_mm = new Int16Array(nPts);
        const y_mm = new Int16Array(nPts);
        const z_mm = new Int16Array(nPts);
        const intensity = new Uint8Array(nPts);
        const cos = Math.cos(-egoPose.yaw);
        const sin = Math.sin(-egoPose.yaw);
        const rl = simWorld.track.raceline;
        for (let i = 0; i < nPts; i++) {
          const rIdx = i % rl.length;
          const wallSide = i % 2 === 0 ? 1.25 : -1.25;
          const pt = rl[rIdx];
          const nxt = rl[(rIdx + 1) % rl.length];
          const wYaw = Math.atan2(nxt[1] - pt[1], nxt[0] - pt[0]);
          const wx = pt[0] - Math.sin(wYaw) * wallSide - ex;
          const wy = pt[1] + Math.cos(wYaw) * wallSide - ey;
          const bx = wx * cos - wy * sin;
          const by = wx * sin + wy * cos;
          const layerZ = ((i * 73) % 140) * 0.008; // 0..1.12m barrier height
          x_mm[i] = Math.max(-32000, Math.min(32000, Math.round(bx * 1000)));
          y_mm[i] = Math.max(-32000, Math.min(32000, Math.round(by * 1000)));
          z_mm[i] = Math.max(-32000, Math.min(32000, Math.round((layerZ - 0.1) * 1000)));
          intensity[i] = Math.min(255, 60 + Math.round((layerZ / 1.12) * 190));
        }
        sendWsMsg(c, {
          tag: 'PointCloud3D',
          data: {
            t,
            car: 'ego',
            frame: 'base_link',
            scale_mm: 1,
            x_mm,
            y_mm,
            z_mm,
            intensity,
          },
        });
      }
    }
  }

  // 1 Hz LinkStats
  if (simTick % 50 === 0) {
    for (const c of wsClients) {
      sendWsMsg(c, {
        tag: 'Stats',
        data: {
          t,
          sent: c.sentFrames,
          dropped: 0,
          bytes_per_s: c.bytesInInterval,
          clients: wsClients.size,
        },
      });
      c.bytesInInterval = 0;
    }
  }
}, 20);

function modeNameFactor(t) {
  return Math.max(0, Math.sin(t * 0.9) > 0.7 ? 0.35 : 0.0);
}

httpServer.listen(cfg.httpPort, '0.0.0.0', () => {
  console.log(`[mock] ur-pit-board HTTP/SSE listening on http://127.0.0.1:${cfg.httpPort}${cfg.dist ? ` (serving ${cfg.dist})` : ''}`);
});
if (cfg.externalWsPort === null) {
  wsServer.listen(cfg.wsPort, '0.0.0.0', () => {
    console.log(`[mock] ur-pit-bridge WebSocket listening on ws://127.0.0.1:${cfg.wsPort}`);
  });
} else {
  console.log(`[mock] using external WebSocket on port ${cfg.externalWsPort}`);
}
