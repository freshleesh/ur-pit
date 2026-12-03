# UR-Pit v2 Design & Contract (`ur-pit`, formerly `pitwall`)

**Goal:** A standard ROS 2, zero-install, OS-independent race-engineering viewer, control board, live tuning suite, and AI-agent-friendly diagnostic platform for 1:10 RoboRacer (F1TENTH) autonomous cars.

This document is the shared implementation contract for **Track A (Rust car backend + standard ROS 2 nodes + CLI)** and **Track B (Web GUI + mock server)** on `feat/v2-web`.

---

## 1. Hard Non-Negotiable Invariants

1. **Zero stack impact from remote clients.**
   - Car CPU, RAM, and GPU usage must be completely independent of how many browser tabs open, what UI view (`RACE`, `3D`, `CONTROL BOARD`, `TUNE`) is active, or how complex the remote laptop rendering is.
   - The car serves the pre-built, gzip-compressed Web SPA (`web/dist/`) **once** over `http://` with immutable asset caching; **100% of 2D/3D rendering runs on the remote browser**.
2. **ROS 2 isolation on the car.**
   - All car ROS 2 nodes talk over **loopback-only DDS** (`cyclonedds-local.xml`, `127.0.0.1`, multicast off). No ROS/DDS discovery or topic traffic leaves the car over WiFi.
   - **All streaming ROS 2 subscriptions** in `ur-pit-bridge` and `ur-pit-board` MUST use **`Best-Effort` + `KeepLast(1)`**. Only explicitly `latched: true` static topics (such as `/map` or `/global_waypoints`) use `Reliable + TransientLocal`.
   - **`watch_mode: manifest` by default:** `ur-pit-board` discovers the ROS graph name/type list via passive `get_topic_names_and_types()` (zero subscription cost) and subscribes **only** to topics declared in `ur-pit.yaml`. Extra non-manifest topics are only sampled on explicit user request (e.g., 2 s probe) and heavy types (`sensor_msgs/msg/Image`, `sensor_msgs/msg/CompressedImage`, `sensor_msgs/msg/PointCloud2`) are never auto-subscribed by the board.
   - **Unsubscribe when disabled:** Turning off a telemetry channel (`scan`, `pointcloud3d`, `overlays`, `metrics`, `tf`) immediately drops its ROS 2 subscription in `ur-pit-bridge` (0% CPU/DDS overhead).
   - **OS scheduling isolation:** Both car processes run at `nice -n 15` (and optional `UR_PIT_CPUS` affinity / Docker `--cpus` cap).
   - **Per-viewer bounded memory & credit flow control:** Single `latest-wins` slot per channel per viewer + bounded event FIFO + 16 KiB unacked `Credit(u64)` window (reused identically over WebSocket binary frames and raw TCP). Slow WiFi drops stale frames rather than buffering latency.
3. **Standard ROS 2 only in `ur-pit`.**
   - `ur-pit` has **zero dependency** on `ur_msgs`, `unicorn_core`, or `racestack` internals. Any F1TENTH/ForzaETH/Isaac Sim stack works by editing one `ur-pit.yaml` manifest.
   - Team stacks with custom messages (like `racestack`) connect through a thin adapter node that republishes into standard ROS 2 messages (`nav_msgs/Path`, `visualization_msgs/MarkerArray`, `std_msgs/String` JSON).
4. **Stack independence & fail-safe operations.**
   - Closing the browser, dropping WiFi, or killing/restarting `ur-pit-board` or `ur-pit-bridge` leaves all running driving modules unaffected (`setsid` + log files, `adopt()` on restart).
   - Retiring the legacy `egui` desktop window (`ur-pitwall`): once the Web GUI reaches full parity, all human GUI features live in `web/`; Rust keeps only the lightweight headless/agent CLI (`ur-pit info`, `ur-pit record`, `ur-pit analyze --json`).

---

## 2. Network & Connectivity (Offline-First, No Tailscale)

`ur-pit` must work on tracks with **zero internet access**:

| Mode | When used | Browser URL |
|---|---|---|
| **1. Team WiFi router (5 GHz)** | Lab / pit area with router (primary) | `http://<car>.local:7600` *(or port 80 if forwarded/`CAP_NET_BIND_SERVICE`)* |
| **2. Car's own hotspot** | Offline track with no router (`ur-netpilot` fallback) | `http://10.42.0.1:7600` *(or `http://<car>.local:7600`)* |

- Direct Ethernet / USB-LAN benching uses OS link-local `.local` (mDNS) automatically with zero extra configuration.
- Tailscale is explicitly **not** required or part of the core connection design (offline handshakes fail without internet).
- Serving the SPA directly from `ur-pit-board` over `http://` ensures `http://` + `ws://` works identically across Chrome, Safari, Edge, and Firefox on Ubuntu, Windows, macOS, and tablets without Mixed Content blocks or self-signed TLS prompts.
- `ur-pit-board` detects the active link path (`LOCAL`, `HOTSPOT`, `LAN`) from client/server socket addresses and exposes it in `/api/static` + `/api/lite` for the UI header badge.
- `scripts/netpilot/` stays outside `ur-pit`'s core runtime scope (host OS setup belongs in `roboracer-agent-kit` / car provisioning).

---

## 3. Process & Repository Layout

### 3.1 Car Runtime (2 Processes, 1 Config, 1 Token)

```text
Remote Browser (Ubuntu / Windows / macOS / Tablet)
  │  Static SPA (HTML/JS/WASM/CSS, gzip cached) + REST/SSE :7600
  │  Binary Telemetry (postcard over WebSocket + Credit)    :7400
  ▼
Car / Simulator Host (ROS 2 Jazzy, loopback DDS, nice +15)
  ├── [Process 1] ur-pit-board   (HTTP :7600 + UDP beacon :7690)
  │     • Serves embedded web/dist/ SPA
  │     • Supervises modules (start/stop/slot swap/adopt)
  │     • Watches manifest topics (Best-Effort) + on-demand graph probe
  │     • Proxies ROS 2 parameters + runs tiered Actions & E-Stop
  │     • Pushes dynamic ChannelConfig to ur-pit-bridge over loopback
  │
  └── [Process 2] ur-pit-bridge  (WS + TCP :7400 + .urtel recorder)
        • Subscribes ONLY to enabled channels using Best-Effort QoS
        • Standard ROS 2 topics -> postcard frames -> slots + .urtel
        • Publishes /initialpose (if enabled + velocity <= 0.3 m/s)
```

- Single config file (`ur-pit.yaml`) and single shared `token`. `ur-pit-board` can supervise `ur-pit-bridge` as a built-in/declared module so operators start one entrypoint.

### 3.2 Target Repository Layout (`unicorn-racing/ur-pit`)

```text
ur-pit/
├── Cargo.toml                 # ROS-free workspace: ur-telemetry, ur-control-board, ur-pit-cli, ur-telemetry-wasm
├── ur-telemetry/              # Message types, framing, .urtel v1+v1.1 I/O, TCP+WS server, client
│                              # Feature-gated so core codec compiles to wasm32-unknown-unknown
├── ur-telemetry-wasm/         # Thin wasm-bindgen wrapper: decode live WS frames & dropped .urtel files in browser
├── ur-control-board/          # Manifest parser, DAG, slot/variant manager, hardened supervisor, HTTP/SSE + SPA host
├── ur-pit-cli/                # Headless CLI (replaces egui window once parity is reached): record, info, analyze --json
├── ur-pitwall/                # Legacy egui viewer (kept until Phase 3 parity, then retired)
├── ros/                       # Standalone Cargo/colcon workspace using ONLY standard ROS 2 messages
│   ├── Cargo.toml
│   ├── Dockerfile             # Standalone standard ROS 2 Jazzy image (no racestack/ur_msgs required)
│   ├── config/                # Example manifests (generic_f1tenth.yaml, isaac_sim.yaml)
│   └── src/bin/
│       ├── ur_pit_bridge.rs   # Standard ROS 2 data-plane node (WS+TCP :7400)
│       └── ur_pit_board.rs    # Standard ROS 2 control-plane node (HTTP :7600 + param proxy + action pub)
├── web/                       # TypeScript + Vite + React + Canvas 2D + WebGL 2 SPA + PWA + mock dev server
└── sdk/
    └── python/ur_pit_log.py   # Optional ~30-line helper: log(name, val) / event(kind, text) -> standard ROS topics
```

---

## 4. Unified `ur-pit.yaml` Manifest Schema

One YAML file configures both `ur-pit-board` and `ur-pit-bridge`:

```yaml
board: "UNICORN3 · Real Car"
mode: real                          # "sim" | "real" (mandatory)
motion_topic: /vesc/ackermann_cmd
events_topic: /ur_pit/events        # also mirrors /pitwall/events if configured
watch_mode: manifest                # "manifest" (default, low CPU) | "all"
maps_dir: /work/maps                # scanned for map/raceline/ot_sectors selection
recordings_dir: /work/runs          # .urtel output folder

vars:                               # mutable at runtime via POST /api/vars (restarts affected modules)
  map: hall_v2
  raceline: hall_v2/global_waypoints.csv
  ot_sectors: hall_v2/ot_sectors.yaml

layers:
  - { id: sources,    name: Sources }
  - { id: state,      name: State Estimation }
  - { id: perception, name: Detection & Prediction }
  - { id: planning,   name: Planning & State }
  - { id: control,    name: Control & Gate }
  - { id: tools,      name: Tools, aside: true }

# Mutually exclusive algorithm variants sharing a logical slot (1-click atomic swap)
slots:
  - id: localization
    name: Localization
    layer: state
    active: slam
    variants:
      - id: slam
        name: 2D Lidar SLAM
        launch: [ros2, launch, my_stack, slam.launch.xml, "map:=${map}"]
        grace_s: 12
        requires: [/scan, /vesc/odom]
        provides:
          - { topic: /car_state/odom, type: nav_msgs/msg/Odometry, hz: 40 }
      - id: pf
        name: Particle Filter
        launch: [ros2, launch, my_stack, pf.launch.xml, "map:=${map}"]
        grace_s: 8
        requires: [/scan, /vesc/odom, /map]
        provides:
          - { topic: /car_state/odom, type: nav_msgs/msg/Odometry, hz: 40 }

modules:
  - id: bridge
    name: Telemetry Bridge
    layer: tools
    autostart: true
    launch: [ros2, run, ur_pit_ros, ur_pit_bridge, "--ros-args", "-p", "config:=${config_path}"]
    provides: []
    requires: []
  # ... other standalone modules (sensors, perception, planner, controller, gate) ...

# Curated live-tunable ROS 2 parameters exposed in TUNE & MAPS
tunable_params:
  - id: speed_scale
    node: /controller_node
    param: speed_scale
    label: Speed Scale
    type: float
    min: 0.2
    max: 1.5
    step: 0.05
    allow_while_moving: true
  - id: lookahead_gain
    node: /controller_node
    param: l1_gain
    label: L1 Gain
    type: float
    min: 0.2
    max: 2.0
    step: 0.05
    allow_while_moving: true

# Tiered manual actions
actions:
  - id: engage
    name: Engage Autodrive
    tier: actuate                   # observe | operate | actuate
    require_stopped: false
    deadman_ms: 0                   # >0 requires continuous hold/heartbeat while active
    publish:
      topic: /joy
      type: sensor_msgs/msg/Joy
      msg: { buttons: [0, 0, 0, 0, 0, 1] }
      times: 10
      hz: 10
  - id: estop
    name: Emergency Stop
    tier: actuate
    bypass_confirm: true
    publish:
      topic: /vesc/ackermann_cmd
      type: ackermann_msgs/msg/AckermannDriveStamped
      msg: { drive: { speed: 0.0, steering_angle: 0.0 } }
      times: 20
      hz: 50

# Standard ROS 2 bridge topic mapping & initial channel state
bridge:
  ws_port: 7400                     # serves both raw TCP and WebSocket on :7400
  initial_pose_topic: /initialpose
  initial_pose_max_speed: 0.3
  topics:
    ego_odom:       /car_state/odom               # nav_msgs/Odometry
    opp_odom:       /opp_racecar/odom             # nav_msgs/Odometry (optional)
    cmd_high:       /vesc/high_level/ackermann_cmd # AckermannDriveStamped
    cmd_applied:    /vesc/ackermann_cmd           # AckermannDriveStamped
    map:            /map                          # nav_msgs/OccupancyGrid (latched)
    raceline:       /raceline                     # nav_msgs/Path (optional)
    scan:           /scan                         # sensor_msgs/LaserScan
    pointcloud3d:   /livox/lidar                  # sensor_msgs/PointCloud2
    state_text:     /stack/state                  # std_msgs/String
    metrics_json:   /ur_pit/metrics               # std_msgs/String JSON {"car":"ego","values":{"pid_err":0.12}}
    events_text:    /ur_pit/events                # std_msgs/String JSON or plain text
    overlay_paths:  [/local_path, /avoid_path, /recovery_path]  # nav_msgs/Path
    overlay_markers: [/obstacles_markers]         # visualization_msgs/MarkerArray
    tf_frames:      [map, odom, base_link, laser, imu]
  channels:
    core:         { enabled: true,  max_hz: 50 }
    scan:         { enabled: false, max_hz: 10, max_beams: 360 }
    pointcloud3d: { enabled: false, max_hz: 5,  max_points: 4000, voxel_m: 0.05 }
    overlays:     { enabled: true,  max_hz: 10 }
    metrics:      { enabled: true,  max_hz: 20 }
    tf:           { enabled: true,  max_hz: 5 }
    map:          { enabled: true }
```

---

## 5. Telemetry Wire Protocol (`ur-telemetry` v1.1)

### 5.1 Backward Compatibility & Transport
- `.urtel` file format keeps magic `URTEL\0` + `PROTOCOL_VERSION = 1` (`u16` LE) + length-prefixed `postcard` frames (`u32` LE + payload).
- New `Msg` variants are **strictly appended to the end of `enum Msg`** (`postcard` encodes enum discriminants by index), so all existing v1 `.urtel` recordings decode with zero migration.
- **Dual listener on port `7400`:** `ur_telemetry::server` inspects the first bytes of an incoming TCP stream:
  - `GET ` → upgrades to **WebSocket** (RFC 6455, binary frames carrying `[Msg]` payloads; browser sends `[ClientMsg]` binary frames).
  - Otherwise → existing **raw framed TCP** (CLI `record`, legacy clients).
- Both transports share the exact same per-client `latest-wins` slot map, bounded event FIFO, and `Credit(u64)` 16 KiB unacked flow-control window.

### 5.2 Protocol Additions (`Msg` and `ClientMsg`)

```rust
// Appended to the end of Msg (after Metrics)
pub enum Msg {
    // ... existing variants 0..=12 (Hello..Metrics) unchanged ...
    Overlay(OverlayFrame),      // index 13: generic paths, points, circles, texts
    PointCloud3D(Cloud3D),      // index 14: voxel-downsampled quantized 3D points
    TfHealth(TfHealth),         // index 15: frame transforms & stamp skew
}

pub struct OverlayItem {
    pub layer: String,          // e.g. "local_path", "obstacles", "pred"
    pub frame: String,          // "map" | "base_link"
    pub color: [u8; 4],         // RGBA
    pub width: f32,             // metres or px hint
    pub kind: OverlayKind,      // Polyline(Vec<[f32;2]>) | Points(Vec<[f32;3]>) | Circles(Vec<[f32;3]>) | Text { x: f32, y: f32, text: String }
}

pub struct OverlayFrame {
    pub t: f64,
    pub car: String,
    pub items: Vec<OverlayItem>,
}

pub struct Cloud3D {
    pub t: f64,
    pub car: String,
    pub frame: String,          // e.g. "base_link" or "livox_frame"
    pub scale_mm: u16,          // 1 => 1 mm per unit (up to +-32.7 m)
    pub x_mm: Vec<i16>,         // SOA layout compresses well & maps straight to TypedArrays
    pub y_mm: Vec<i16>,
    pub z_mm: Vec<i16>,
    pub intensity: Vec<u8>,     // 7 bytes per point total (4,000 pts = 28 KB/frame)
}

pub struct TfLink {
    pub parent: String,
    pub child: String,
    pub tx: [f32; 3],           // x, y, z [m]
    pub rpy: [f32; 3],          // roll, pitch, yaw [rad]
    pub age_ms: f32,
    pub stamp_skew_ms: f32,     // recv_t - header.stamp [ms]
}

pub struct TfHealth {
    pub t: f64,
    pub links: Vec<TfLink>,
}

// Additions to ClientMsg
pub enum ClientMsg {
    // ... existing Hello, Ping, Command, Credit ...
    SetChannels(ChannelConfig),
    RecordControl { action: String /* "start" | "stop" | "bookmark" */, label: String },
}
```

### 5.3 Shared Rust ↔ WASM Codec (`ur-telemetry-wasm`)
- `ur-telemetry` puts `std::net` / server / client behind feature `net` (default enabled for native/ROS).
- `ur-telemetry-wasm` builds `ur-telemetry` (`default-features = false`) for `wasm32-unknown-unknown` and exports decode/encode functions to JS/TS (`decode_msg(bytes)`, `encode_client_msg(...)`, `parse_urtel(bytes)`).
- Result: **zero duplicate postcard schema code in TypeScript**; `.urtel` files dropped into the browser and live WebSocket frames use the exact same Rust types.

---

## 6. Control Plane HTTP/SSE API (`ur-pit-board`)

### 6.1 Endpoints (Shared by Web GUI & AI Agents)

| Method & Path | Tier | Purpose |
|---|---|---|
| `GET /` & `/assets/*` | 0 | Serves embedded gzipped Web SPA (`web/dist/`) |
| `GET /api/static` | 0 | Board metadata, layers, slots/variants, modules, edges, `tunable_params`, `actions`, `ws_port`, `link_kind` (`LOCAL` / `HOTSPOT` / `LAN`) |
| `GET /api/lite` | 0 | Low-bandwidth SSE stream (~0.1–0.7 kB/s): module health, active slot variants, active `vars`, quantized topic Hz, `drive_chain`, recording status, `link_kind`, 5 s keepalive |
| `GET /api/state` | 0 | Full current state (for web fallback / initial hydration) |
| **`GET /api/snapshot`** | **0** | **Single-shot AI-agent & CLI diagnostic JSON**: board mode, active variants & vars, unhealthy modules, drive chain status, last 30 lines of logs for failed/degraded modules, active bridge channels, param diffs vs defaults, recent events/laps |
| `GET /api/topics` | 0 | Passive graph topic list + types + measured rates (only for subscribed/probed topics) |
| `POST /api/topics/probe` | 1 | `{ "topic": "/...", "duration_s": 2.0 }` — temporarily measures Hz/bytes of a non-manifest topic |
| `GET /api/impact?op=stop\|start\|swap&id=...` | 0 | Computes downstream breakage / missing deps before execution |
| `POST /api/module/:id/start\|stop\|restart` | 1 | `{ "token", "with_deps", "cascade" }` |
| **`POST /api/slot/:slot/select`** | **1** | `{ "token", "variant": "pf" }` — atomically stops current active variant, starts selected variant + deps |
| `GET /api/maps` | 0 | Available maps/racelines/ot_sectors under `maps_dir` |
| **`POST /api/vars`** | **1** | `{ "token", "vars": {"map": "..."}, "restart_affected": true }` |
| `GET /api/log/:id?n=200` | 0 | Tail lines of module log (fetched on-demand when drawer opens) |
| `POST /api/bridge/channels` | 1 | `{ "token", "channels": ChannelConfig }` — persisted & forwarded to `ur-pit-bridge` |
| `GET /api/params` | 0 | Current values + defaults + bounds for `tunable_params` |
| **`POST /api/params`** | **1** | `{ "token", "updates": [{"id": "speed_scale", "value": 0.85}] }` — validates bounds/motion interlock, calls ROS `set_parameters`, emits `Event(kind="param")` |
| `POST /api/params/save` | 1 | Saves current param overrides to preset YAML |
| `GET /api/recordings` & `GET /api/recordings/:name` | 0 | List & HTTP download `.urtel` files stored on the car |
| `POST /api/action/:id` | 2 | `{ "token", "hold": bool }` — enforces `require_stopped` & `deadman_ms` |
| **`POST /api/estop`** | **2** | `{ "token" }` (or allowlisted local safety bypass if configured) — bypasses confirmation, immediately stops motion / sends zero command & emits audit event |
| `GET /api/ping` & `GET /api/probe?kb=N` | 0 | Link RTT & throughput measurement |

### 6.2 Three-Tier Safety, Audit & Supervisor Hardening
- **Single token (`token`) + 3 tiers:**
  - **Tier 0 (Observe):** read-only metrics, logs, snapshot, recordings. (Supports optional separate `readonly_token` for untrusted/agent read-only clients.)
  - **Tier 1 (Operate):** module/slot/var changes, bridge channels, bounded params, `SetInitialPose` (interlock: car speed ≤ `initial_pose_max_speed`).
  - **Tier 2 (Actuate):** driving actions (`Engage`, bench wheel/steer tests with `stop_msg` + `max_duration_s` or 250 ms deadman heartbeat), plus immediate `POST /api/estop`.
- **Audit trail:** Every Tier 1 and Tier 2 call writes to board event log **and** publishes a structured JSON line onto `/ur_pit/events` so `ur-pit-bridge` records it directly inside the `.urtel` timeline.
- **Supervisor hardening (`ur-control-board/src/supervisor.rs`):**
  - Save `(pgid, start_time_ticks)` from `/proc/<pid>/stat` field 22 in `<state_dir>/<id>.json`; `adopt()` verifies the live `/proc/<pgid>/stat` start time matches before adopting (prevents PID-reuse false positives).
  - Rotating log writer per module: cap at 10 MB × 2 files (`<id>.log`, `<id>.log.1`) to avoid disk exhaustion on long runs.

---

## 7. Web GUI & AI Agent Tooling Specification

### 7.1 Web GUI (`web/`) — 4 Views + Persistent Header
- **Persistent Header:** Car name · `MODE` (`SIM` / `REAL` badge) · `DRIVE CHAIN` pill · `NET` badge (`LAN` / `HOTSPOT` / `LOCAL`, RTT ms, rx kB/s) · `REC` toggle + bookmark (`M`) button · red **`E-STOP`** button.
- **Tab 1 — `RACE` (Live & Offline `.urtel` Replay):**
  - **Canvas 2D primary viewport:** Occupancy map, raceline, overtaking sectors, ego/opponent pose & trails, dynamic `OverlayFrame` layers with per-layer toggle/color, 2D `LaserScan`, `INITIAL POSE` click-drag tool, follow-car toggle.
  - **Optional WebGL 2 3D toggle (`2D | 3D`):** Renders `Cloud3D` point clouds + pose/paths in 3D orbit/chase camera; turning `3D` on automatically requests the `pointcloud3d` channel (`5 Hz × 4,000 pts`) and turning it off unsubscribes on the car.
  - **Synchronized plots:** Lap timing table, G-G friction circle, speed/target-speed/steer traces, state-machine strip, and **multi-series `Metrics` plotter** (searchable `pitwall.log` channels synchronized on time/distance cursor, including param-change markers).
  - **Offline / Multi-run replay:** Drag & drop `.urtel` files directly into the browser (decoded by `ur-telemetry-wasm`) to scrub or overlay multiple runs.
- **Tab 2 — `CONTROL BOARD`:**
  - Left-to-right dependency DAG columns + aside Tools column.
  - **Slot cards** show active variant + 1-click variant switcher dropdown/pills (`SLAM` ↔ `PF`).
  - Clicking any module opens an **inline drawer** with live input/output topic Hz table, on-demand tailing logs (`GET /api/log/:id`, paused when drawer closes), and module start/stop/restart with impact preview.
- **Tab 3 — `BRIDGE`:**
  - Dynamic toggles & rate sliders (`core`, `scan`, `pointcloud3d`, `overlays`, `metrics`, `tf`, `map`) mapped straight to `ur-pit-bridge` subscriptions + live actual kB/s vs measured WiFi capacity bar.
  - Passive ROS graph inspector table with explicit 2 s **Probe** button per non-manifest topic.
- **Tab 4 — `TUNE & MAPS`:**
  - Map / raceline / sector selector (`GET /api/maps`, `POST /api/vars`).
  - Curated parameter sliders/steppers (`tunable_params`) with default-vs-live diff, reset, and save-preset button.
  - TF chain & header stamp skew (`recv_t - stamp_t` ms) diagnostic table.

### 7.2 AI Agent Integration (Zero Extra Car Overhead)
- Agents inspect live state via a single `GET /api/snapshot` call (or Tier 0 token) and analyze downloaded `.urtel` runs offline via `ur-pit analyze <run.urtel> --json` (outputs per-lap summaries, state shares, collision/wall-crash ±3 s trace windows, `Metrics` stats, and parameter change timestamps).

---

## 8. 2-Agent Parallel Work Split & Delivery Plan

Track A and Track B share only the contract in Sections 4–6 and touch **disjoint directories**:

| Track | Owned Directories | Scope | Verification |
|---|---|---|---|
| **Track A**<br>*(Rust Backend, Standard ROS 2, CLI)* | `ur-telemetry/`, `ur-telemetry-wasm/`, `ur-control-board/`, `ur-pit-cli/`, `ros/`, `sdk/` | • Protocol v1.1 + WS server + wasm build<br>• Hardened supervisor + slot/vars/param/snapshot/audit APIs<br>• Standalone `ros/` (`ur_pit_bridge` + `ur_pit_board` + `Dockerfile`, `Best-Effort`, `watch_mode: manifest`, `nice +15`, 3D voxel downsampler)<br>• `ur-pit-cli` (`record`, `info`, `analyze --json`) & `sdk/python/ur_pit_log.py` | • `cargo test --workspace` + wasm build check<br>• Standard ROS 2 sim end-to-end test (no `ur_msgs`), channel off → 0 ROS subscriptions, 40 Hz `/scan` zero latency penalty<br>• `ur-pit analyze` JSON test on existing `.urtel` |
| **Track B**<br>*(Web GUI + Mock Server)* | `web/` (plus `ur-control-board/src/server.rs` static embedding at integration) | • Vite + TS + React + PWA shell<br>• `ur-telemetry-wasm` integration + WS client with `Credit` flow control & `.urtel` drag-drop<br>• 4 views (`RACE` Canvas2D + WebGL2 3D + `Metrics` plotter, `CONTROL BOARD` + inline log drawer, `BRIDGE`, `TUNE & MAPS`)<br>• Node/Rust mock WS+HTTP server for standalone browser testing | • Typecheck + production bundle size check (gzipped < 500 KB target)<br>• Replay existing `.urtel` files (`view_race.urtel`) + mock 3D pointcloud & control board flow at 60 fps in headless browser |

### Phased Rollout
- **Phase 1:** Standalone `ros/` (`Best-Effort`, `watch_mode: manifest`, `nice +15`), hardened `supervisor.rs`, `ur-pit.yaml` schema + slots/vars, `GET /api/snapshot`, `POST /api/estop`.
- **Phase 2:** `ur-telemetry` v1.1 (`Overlay`, `PointCloud3D` voxel quantized, `TfHealth`, `SetChannels`), WebSocket + `Credit` transport on `:7400`, dynamic ROS unsubscribe/Hz control, `ur-telemetry-wasm`, `sdk/python/ur_pit_log.py`.
- **Phase 3:** Full Web GUI (`web/`) parity across all 4 tabs + PWA + `ur-pit-board` embedded static serving + `ur-pit-cli analyze --json`.
- **Phase 4:** Live ROS 2 param proxy & `TUNE & MAPS` integration, `racestack` thin `ur_msgs` adapter, real-car (`unicorn3`) + Isaac Sim end-to-end validation, retire `ur-pitwall` egui window, release `ur-pit v0.2.0` on `main`.

---

## 9. As built (2026-12-02): changes to the contract above

Agreed between Track A and Track B while implementing; the code follows these.

1. **Niceness.** `ur_pit_bridge` runs at nice 15 on every thread (also threads libraries start before `main`).
   `ur_pit_board` sets every thread to 15 **except the module spawner** (`ur-cb-spawner`): an unprivileged process
   cannot lower its niceness again, so modules (SLAM, controller, gate) must not inherit 15. Checked: modules start at 0.
2. **E-stop order.** `POST /api/estop` stops the module publishing `motion_topic`, then the modules feeding it outside
   the first layer, then publishes zeros on `motion_topic` for 0.5 s (a running gate would overwrite zeros published
   first). Synchronous; never blocked by a running action (the publisher is shared, measured 0.54 s).
3. **Watch mode.** `manifest`: the board measures the provides of the manifest, minus Image / CompressedImage /
   PointCloud2 unless `measure: true`. Event topics (hz 0) are measured (they carry state text). Heavy topics left out
   and topics whose type the board was not built with count as fine (`ok`), never as missing.
4. **Custom messages.** The nodes are built with standard messages; `ros/build.sh` with `UR_PIT_SOURCE`,
   `UR_PIT_EXTRA_MSGS` (and `UR_PIT_MOUNT`) adds a stack's own packages so the board measures them too.
   A stack's custom data reaches the viewer through a thin adapter that republishes standard messages
   (racestack: `ur_pit_adapter`).
5. **Wire.** No `ur-telemetry-wasm` for now: the web viewer decodes postcard in TypeScript, checked against
   `ur-telemetry/tests/vectors/` (one `.bin` + `.json` per variant; the Rust test fails on any wire change).
   WebSocket: one binary message = one postcard `Msg` / `ClientMsg`, no length prefix; text frames close; the first
   client message is `Hello`; `Credit` counts postcard payload bytes. `SetChannels` and `RecordControl` are routed as
   commands (`channels`, `record` in the allow list) and answered with an `Ack` (id 0).
6. **Viewers.** `bridge.max_viewers` (default 2) and `bridge.viewer_token_required` (default true): a third viewer or
   one without the token is refused with a reason. The board's live streams are capped at `max_viewers + 1`.
7. **Actions.** `tier: observe` needs no token. `require_stopped`: refused above 0.05 m/s, and on `mode: real` also
   when the speed is unknown. `deadman_ms > 0`: `POST /api/action/:id {"token", "hold": true}` at least every
   `deadman_ms` keeps it going; silence or `{"hold": false}` sends the stop message.
8. **Bridge status.** `ur_pit_bridge` writes `<state_dir>/bridge_status.json` each second (recording, viewers); the
   board adds `rec`, `viewers` to `/api/lite` and the snapshot, and `link_kind` per connection.
9. **Telemetry details.** Cars get `s`, `d` and the target speed from the raceline (`position.z` of the raceline
   `Path` = speed). Events on `events_text` may be JSON `{"kind", "text", "value"}`. State text is sent at most 10 Hz.
   A car-side recording starts with the latest Meta / Track / Map.
10. **Web build.** The board serves `UR_PIT_WEB_DIR` (index fallback, `assets/` immutable, `.gz` when accepted).
11. **Password login** (replaces the shared token for people; the token still works when no password is set).
    The car keeps its password in a 0600 file named by `UR_PIT_PASSWORD_FILE` (`ur-pit password set` writes
    `~/.config/ur-pit/password`). `GET /api/login` → `{enabled, nonce}` (one use, 60 s); `POST /api/login
    {nonce, proof}` with `proof = hex(HMAC-SHA256(password, nonce))` → `{session, expires_s}` (12 h); the session is
    then used wherever a token was (`"token"` in bodies, the telemetry `Hello`). `POST /api/logout {token}`. More than
    10 wrong proofs in a minute refuse every login for that minute. Sessions are shared with `ur_pit_bridge` through
    `<state_dir>/sessions.json` (0600). The password never crosses the network; a session does, in clear, as the
    token did (no HTTPS on the car's LAN, see below). The web asks for the password when `password_login` is true and
    stores only the session (localStorage when "remember", else sessionStorage); a 403 or a refused `Hello` asks again.
    `ur-pit login --board HOST` prints a session for scripts. Changing the password takes effect at the next login
    without a restart and ends every session: `sessions.json` carries a fingerprint of the password the sessions were
    made with (`_pw`), board and bridge refuse sessions of another one, and the bridge re-checks its viewers every
    second (`Server::recheck_auth`) and disconnects them (measured on unicorn3: browser asked again after 2.4 s).
    User guide: `docs/ACCESS.md`. HTTPS is left out for now: there is no public CA
    offline, so it would need a team CA installed on every laptop (or a certificate warning per device and port).

Verified end to end: `ros/test/fake_car.py` (standard topics), racestack's built-in simulator under `ur_pit_board`
on the 4080s and on unicorn3 (2 laps of 18.25 s in the bridge's recording), unicorn3's real IMU without battery.
Not yet: real driving (battery), Isaac Sim, the egui viewer's retirement, release on `main`.
