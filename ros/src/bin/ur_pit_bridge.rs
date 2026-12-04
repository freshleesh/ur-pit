//! `ur_pit_bridge`: the data plane of ur-pit (DESIGN_V2 §3.1). Standard ROS 2 topics → telemetry
//! frames for viewers on TCP and WebSocket (`:7400`), and the car-side `.urtel` recorder.
//!
//! - Subscribes only to the topics of enabled channels, Best-Effort, depth 1 (latched map and
//!   raceline: Reliable + TransientLocal). Turning a channel off drops its subscriptions (r2r
//!   destroys a subscription whose stream was dropped when its next message arrives).
//! - Channels come from the manifest's `bridge.channels`, then `<state_dir>/bridge_channels.json`
//!   (written by the board's POST /api/bridge/channels), then `SetChannels` from an authenticated
//!   viewer (latest wins, written back to the same file).
//! - Runs at nice +15 (set before any other thread exists, so all its threads inherit it).
//! - Commands (token + allow list): `initial_pose` (refused above `initial_pose_max_speed`),
//!   `channels`, `record` (start / stop / bookmark).
//!
//! Parameters: `config` (ur-pit.yaml, required), `token`, `state_dir` (/tmp/ur-control-board),
//! `car` (ego), `bind` (0.0.0.0:<bridge.ws_port>).

use futures::executor::LocalPool;
use futures::task::LocalSpawnExt;
use futures::StreamExt;
use r2r::{ParameterValue, QosProfile};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use ur_pit_ros::*;
use ur_telemetry::server::{Rates, Server, ServerConfig};
use ur_telemetry::*;

type R<T> = Result<T, Box<dyn std::error::Error>>;

fn main() {
    // Before the bridge starts its own threads (they inherit it); threads that libraries started
    // before main (LTTng listeners) are set explicitly.
    nice_whole_process(15);
    if let Err(e) = run() {
        eprintln!("[ur_pit_bridge] {e}");
        std::process::exit(1);
    }
}

fn param_str(node: &r2r::Node, k: &str, d: &str) -> String {
    match node.params.lock().unwrap().get(k).map(|p| p.value.clone()) {
        Some(ParameterValue::String(s)) if !s.is_empty() => s,
        _ => d.to_string(),
    }
}

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn stamp_s(s: &r2r::builtin_interfaces::msg::Time) -> f64 {
    s.sec as f64 + s.nanosec as f64 * 1e-9
}

fn best_effort() -> QosProfile {
    QosProfile::default().best_effort().keep_last(1)
}

fn latched() -> QosProfile {
    QosProfile::default().reliable().transient_local().keep_last(1)
}

/// Everything the subscriptions share (single-threaded: the ROS executor thread).
struct St {
    srv: Server,
    ch: ChannelConfig,
    gate: RateGate,
    car: String,
    ego: Option<CarState>,
    /// Ego poses by stamp, and the last ego pose sent to the viewers (scans are drawn against it).
    ego_hist: ur_pit_ros::PoseHistory,
    ego_sent: Option<(f32, f32, f32)>,
    accel: Accel,
    cmd: (f32, f32),
    applied_steer: f32,
    mounts: BTreeMap<String, (f32, f32, f32)>,
    tf: BTreeMap<(String, String), (TfLink, Instant)>,
    overlays: BTreeMap<String, Vec<OverlayItem>>,
    rec: Option<(file::Writer, String)>,
    rec_dir: Option<std::path::PathBuf>,
    /// Latest Meta / Track / Map, written first into a recording started mid-run.
    statics: BTreeMap<&'static str, Msg>,
    /// Raceline `[x, y, v, s]` for s, d and target speed of the cars, and the last index per car.
    line: Vec<[f32; 4]>,
    line_idx: [usize; 2],
}

impl St {
    fn publish(&mut self, m: Msg) {
        match &m {
            Msg::Meta(_) => {
                self.statics.insert("meta", m.clone());
            }
            Msg::Track(t) => {
                self.line = t.raceline.clone();
                self.statics.insert("track", m.clone());
            }
            Msg::Map(_) => {
                self.statics.insert("map", m.clone());
            }
            _ => {}
        }
        if let Some((w, _)) = self.rec.as_mut() {
            let _ = w.write(&m);
        }
        self.srv.publish(&m);
    }

    fn event(&mut self, kind: &str, text: String) {
        let car = self.car.clone();
        self.publish(Msg::Event(Event { t: now(), car, kind: kind.into(), text, value: None }));
    }
}

/// A subscription that ends when its `alive` flag is cleared (the next message drops the stream).
fn subscribe<T, F>(node: &mut r2r::Node, sp: &futures::executor::LocalSpawner, topic: &str, qos: QosProfile, alive: Rc<std::cell::Cell<bool>>, mut f: F) -> R<()>
where
    T: r2r::WrappedTypesupport + 'static,
    F: FnMut(T) + 'static,
{
    let mut s = node.subscribe::<T>(topic, qos)?;
    sp.spawn_local(async move {
        while let Some(m) = s.next().await {
            if !alive.get() {
                break;
            }
            f(m);
        }
    })?;
    Ok(())
}

fn run() -> R<()> {
    let ctx = r2r::Context::create()?;
    let mut node = r2r::Node::create(ctx, "ur_pit_bridge", "")?;
    let cfg_path = param_str(&node, "config", "");
    if cfg_path.is_empty() {
        return Err("parameter `config` (ur-pit.yaml) is required".into());
    }
    let text = std::fs::read_to_string(&cfg_path).map_err(|e| format!("{cfg_path}: {e}"))?;
    let manifest = ur_control_board::manifest::Manifest::from_yaml(&text).map_err(|e| format!("{cfg_path}: {e}"))?;
    let bcfg: BridgeConfig = manifest.bridge.clone().map(serde_json::from_value).transpose()?.unwrap_or_default();
    let state_dir = std::path::PathBuf::from(param_str(&node, "state_dir", "/tmp/ur-control-board"));
    let ch_file = state_dir.join("bridge_channels.json");
    let token = param_str(&node, "token", "");
    // Password logins (board POST /api/login): sessions in <state_dir>/sessions.json are accepted.
    let password_file = ur_control_board::password_file();
    let password = password_file.as_deref().and_then(ur_control_board::auth::read_password).is_some();
    let sessions_file = state_dir.join("sessions.json");
    let car = param_str(&node, "car", "ego");
    let bind = param_str(&node, "bind", &format!("0.0.0.0:{}", bcfg.ws_port));

    let base = merge_channels(&ChannelConfig::default(), &bcfg.channels);
    let read_file = |base: &ChannelConfig| -> ChannelConfig {
        std::fs::read_to_string(&ch_file).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()).map(|v| merge_channels(base, &v)).unwrap_or(*base)
    };
    let ch = read_file(&base);

    let (srv, cmd_rx) = Server::start(ServerConfig {
        bind: bind.clone(),
        car: manifest.board.clone(),
        token: token.clone(),
        allow_commands: vec!["initial_pose".into(), "channels".into(), "record".into()],
        max_clients: bcfg.max_viewers.max(1),
        telemetry_needs_token: bcfg.viewer_token_required && (!token.is_empty() || password),
        // The bridge rate-limits per channel; the server only keeps latest-wins slots.
        rates: Rates { car: 1000.0, stack: 1000.0, obstacles: 1000.0, scan: 1000.0 },
        ..Default::default()
    })?;
    srv.set_auth(ur_telemetry::server::TokenCheck(Arc::new(move |t: &str| ur_control_board::auth::session_valid(&sessions_file, password_file.as_deref(), t))));
    eprintln!("[ur_pit_bridge] {} on {bind} (TCP + WebSocket), at most {} viewers, token {}, channels {:?}", manifest.board, bcfg.max_viewers,
              if bcfg.viewer_token_required && (!token.is_empty() || password) { "required to watch" } else { "for commands only" }, ch);

    let st = Rc::new(RefCell::new(St {
        srv,
        ch,
        gate: RateGate::default(),
        car: car.clone(),
        ego: None,
        ego_hist: Default::default(),
        ego_sent: None,
        accel: Accel::default(),
        cmd: (0.0, 0.0),
        applied_steer: 0.0,
        mounts: BTreeMap::new(),
        tf: BTreeMap::new(),
        overlays: BTreeMap::new(),
        rec: None,
        rec_dir: manifest.recordings_dir.as_ref().map(std::path::PathBuf::from),
        statics: BTreeMap::new(),
        line: Vec::new(),
        line_idx: [0, 0],
    }));
    st.borrow_mut().publish(Msg::Meta(Meta { source: "ros".into(), label: manifest.board.clone(), info: serde_json::json!({"mode": manifest.mode}).to_string() }));

    let pose_pub = node.create_publisher::<r2r::geometry_msgs::msg::PoseWithCovarianceStamped>(&bcfg.initial_pose_topic, QosProfile::default())?;
    let mut pool = LocalPool::new();
    let sp = pool.spawner();
    // One alive flag per channel; replaced on every (re)subscribe.
    let mut alive: BTreeMap<&'static str, Rc<std::cell::Cell<bool>>> = BTreeMap::new();
    let mut subscribed: Option<ChannelConfig> = None;
    let stop = Arc::new(AtomicBool::new(false));
    {
        let s = stop.clone();
        let _ = std::thread::spawn(move || {
            // SIGINT/SIGTERM end the loop (r2r does not install a handler for us).
            let mut set: libc::sigset_t = unsafe { std::mem::zeroed() };
            unsafe {
                libc::sigemptyset(&mut set);
                libc::sigaddset(&mut set, libc::SIGINT);
                libc::sigaddset(&mut set, libc::SIGTERM);
                let mut sig = 0;
                libc::sigwait(&set, &mut sig);
            }
            s.store(true, Ordering::Relaxed);
        });
        // Block the signals in this (and future) threads so the waiter receives them.
        unsafe {
            let mut set: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut set);
            libc::sigaddset(&mut set, libc::SIGINT);
            libc::sigaddset(&mut set, libc::SIGTERM);
            libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        }
    }
    // /tf_static once, for the whole run: scan mounts and the TF table need it, and it is latched
    // (a few messages at start, no stream).
    {
        let st2 = st.clone();
        subscribe::<r2r::tf2_msgs::msg::TFMessage, _>(&mut node, &sp, "/tf_static", QosProfile::default().reliable().transient_local().keep_last(100), Rc::new(std::cell::Cell::new(true)), move |m| on_tf(&st2, &m, true))?;
    }
    let mut last_file_check = Instant::now();
    let mut file_mtime = None;
    let mut last_tf = Instant::now();
    let mut last_status = Instant::now();
    let status_file = state_dir.join("bridge_status.json");

    while !stop.load(Ordering::Relaxed) {
        // (Re)subscribe when the channel set changed.
        let want = st.borrow().ch;
        if subscribed != Some(want) {
            for (_, a) in alive.iter() {
                a.set(false);
            }
            alive.clear();
            let t = &bcfg.topics;
            let flag = |alive: &mut BTreeMap<&'static str, Rc<std::cell::Cell<bool>>>, k: &'static str| {
                let f = Rc::new(std::cell::Cell::new(true));
                alive.insert(k, f.clone());
                f
            };
            let mut n_subs = 0;
            if want.core.enabled {
                let a = flag(&mut alive, "core");
                if let Some(tp) = &t.ego_odom {
                    let st2 = st.clone();
                    subscribe::<r2r::nav_msgs::msg::Odometry, _>(&mut node, &sp, tp, best_effort(), a.clone(), move |m| on_odom(&st2, &m, true))?;
                    n_subs += 1;
                }
                if let Some(tp) = &t.opp_odom {
                    let st2 = st.clone();
                    subscribe::<r2r::nav_msgs::msg::Odometry, _>(&mut node, &sp, tp, best_effort(), a.clone(), move |m| on_odom(&st2, &m, false))?;
                    n_subs += 1;
                }
                for (tp, high) in [(&t.cmd_high, true), (&t.cmd_applied, false)] {
                    if let Some(tp) = tp {
                        let st2 = st.clone();
                        subscribe::<r2r::ackermann_msgs::msg::AckermannDriveStamped, _>(&mut node, &sp, tp, best_effort(), a.clone(), move |m| {
                            let mut s = st2.borrow_mut();
                            if high {
                                s.cmd = (m.drive.steering_angle, m.drive.speed);
                            } else {
                                s.applied_steer = m.drive.steering_angle;
                            }
                        })?;
                        n_subs += 1;
                    }
                }
                if let Some(tp) = &t.state_text {
                    let st2 = st.clone();
                    subscribe::<r2r::std_msgs::msg::String, _>(&mut node, &sp, tp, best_effort(), a.clone(), move |m| {
                        let mut s = st2.borrow_mut();
                        // State text changes rarely but may be published at the planner's rate: 10 Hz is plenty.
                        let hz = s.ch.core.max_hz.min(10.0);
                        if !s.gate.allow("stack", hz) {
                            return;
                        }
                        let car = s.car.clone();
                        s.publish(Msg::Stack(StackState { t: now(), car, state: m.data, ..Default::default() }));
                    })?;
                    n_subs += 1;
                }
                if let Some(tp) = &t.events_text {
                    let st2 = st.clone();
                    // Events are rare and must arrive: reliable, a few deep.
                    subscribe::<r2r::std_msgs::msg::String, _>(&mut node, &sp, tp, QosProfile::default().keep_last(20), a.clone(), move |m| {
                        // {"kind", "text", "value"} (the racestack adapter, ur_pit_log.event) or plain text.
                        let (kind, text, value) = match serde_json::from_str::<serde_json::Value>(&m.data) {
                            Ok(v) if v.is_object() => (
                                v["kind"].as_str().unwrap_or("note").to_string(),
                                v["text"].as_str().map(String::from).unwrap_or_else(|| m.data.clone()),
                                v["value"].as_f64(),
                            ),
                            _ => ("note".to_string(), m.data.clone(), None),
                        };
                        let mut s = st2.borrow_mut();
                        let car = s.car.clone();
                        s.publish(Msg::Event(Event { t: now(), car, kind, text, value }));
                    })?;
                    n_subs += 1;
                }
            }
            if want.map.enabled {
                let a = flag(&mut alive, "map");
                if let Some(tp) = &t.map {
                    let st2 = st.clone();
                    subscribe::<r2r::nav_msgs::msg::OccupancyGrid, _>(&mut node, &sp, tp, latched(), a.clone(), move |m| {
                        let cells: Vec<u8> = m.data.iter().map(|&v| if v < 0 { 255 } else { v.min(100) as u8 }).collect();
                        let o = &m.info.origin;
                        let yw = yaw(o.orientation.x, o.orientation.y, o.orientation.z, o.orientation.w) as f32;
                        let img = MapImage::encode(m.info.resolution, [o.position.x as f32, o.position.y as f32, yw], m.info.width, m.info.height, &cells);
                        st2.borrow_mut().publish(Msg::Map(img));
                    })?;
                    n_subs += 1;
                }
                if let Some(tp) = &t.raceline {
                    let st2 = st.clone();
                    subscribe::<r2r::nav_msgs::msg::Path, _>(&mut node, &sp, tp, latched(), a.clone(), move |m| {
                        let mut len = 0.0f32;
                        let mut prev: Option<(f32, f32)> = None;
                        let raceline: Vec<[f32; 4]> = m.poses.iter().map(|p| {
                            let (x, y) = (p.pose.position.x as f32, p.pose.position.y as f32);
                            if let Some((px, py)) = prev {
                                len += (x - px).hypot(y - py);
                            }
                            prev = Some((x, y));
                            // The speed may be carried in position.z (common in race stacks); 0 otherwise.
                            [x, y, p.pose.position.z as f32, len]
                        }).collect();
                        st2.borrow_mut().publish(Msg::Track(Track { name: "raceline".into(), raceline, length: len, ..Default::default() }));
                    })?;
                    n_subs += 1;
                }
            }
            if want.scan.enabled {
                let a = flag(&mut alive, "scan");
                if let Some(tp) = &t.scan {
                    let st2 = st.clone();
                    subscribe::<r2r::sensor_msgs::msg::LaserScan, _>(&mut node, &sp, tp, best_effort(), a.clone(), move |m| {
                        let mut s = st2.borrow_mut();
                        let (hz, beams) = (s.ch.scan.max_hz, s.ch.scan.max_beams as usize);
                        if !s.gate.allow("scan", hz) {
                            return;
                        }
                        let mut mount = s.mounts.get(m.header.frame_id.trim_start_matches('/')).copied().unwrap_or((0.0, 0.0, 0.0));
                        // the scan as seen from the last pose the viewers got, not from a newer one (mid-scan time)
                        let t_scan = stamp_s(&m.header.stamp) + 0.5 * f64::from(m.scan_time.max(0.0));
                        if let (Some(shown), Some(at)) = (s.ego_sent, s.ego_hist.at(t_scan)) {
                            mount = ur_pit_ros::mount_at(shown, at, mount);
                        }
                        let (amin, inc, r) = scan_to_base(&m.ranges, m.angle_min, m.angle_increment, m.range_min, m.range_max, mount, beams);
                        let car = s.car.clone();
                        s.publish(Msg::Scan(Scan { t: now(), car, angle_min: amin, angle_inc: inc, ranges_mm: r }));
                    })?;
                    n_subs += 1;
                }
            }
            if want.pointcloud3d.enabled {
                let a = flag(&mut alive, "pointcloud3d");
                if let Some(tp) = &t.pointcloud3d {
                    let st2 = st.clone();
                    subscribe::<r2r::sensor_msgs::msg::PointCloud2, _>(&mut node, &sp, tp, best_effort(), a.clone(), move |m| {
                        let mut s = st2.borrow_mut();
                        let c = s.ch.pointcloud3d;
                        if !s.gate.allow("pointcloud3d", c.max_hz) {
                            return;
                        }
                        let off = |n: &str| m.fields.iter().find(|f| f.name == n && f.datatype == 7).map(|f| f.offset as usize);
                        let (Some(x), Some(y), Some(z)) = (off("x"), off("y"), off("z")) else { return };
                        let lay = CloudLayout { x, y, z, intensity: off("intensity"), point_step: m.point_step as usize, big_endian: m.is_bigendian };
                        let n = (m.width * m.height) as usize;
                        let (xs, ys, zs, is) = voxel_quantize(&m.data, n, &lay, c.voxel_m, c.max_points as usize);
                        let car = s.car.clone();
                        s.publish(Msg::PointCloud3D(Cloud3D { t: now(), car, frame: m.header.frame_id.clone(), scale_mm: 1, x_mm: xs, y_mm: ys, z_mm: zs, intensity: is }));
                    })?;
                    n_subs += 1;
                }
            }
            if want.overlays.enabled {
                let a = flag(&mut alive, "overlays");
                for tp in &t.overlay_paths {
                    let st2 = st.clone();
                    let layer = tp.trim_start_matches('/').to_string();
                    subscribe::<r2r::nav_msgs::msg::Path, _>(&mut node, &sp, tp, best_effort(), a.clone(), move |m| {
                        let pts: Vec<[f32; 2]> = m.poses.iter().map(|p| [p.pose.position.x as f32, p.pose.position.y as f32]).collect();
                        let frame = if m.header.frame_id.is_empty() { "map".to_string() } else { m.header.frame_id.clone() };
                        let item = OverlayItem { layer: layer.clone(), frame, color: [110, 139, 255, 255], width: 2.0, kind: OverlayKind::Polyline(pts) };
                        overlay_update(&st2, &layer, vec![item]);
                    })?;
                    n_subs += 1;
                }
                for tp in &t.overlay_markers {
                    let st2 = st.clone();
                    let layer = tp.trim_start_matches('/').to_string();
                    subscribe::<r2r::visualization_msgs::msg::MarkerArray, _>(&mut node, &sp, tp, best_effort(), a.clone(), move |m| {
                        let items = markers_to_items(&layer, &m);
                        overlay_update(&st2, &layer, items);
                    })?;
                    n_subs += 1;
                }
            }
            if want.metrics.enabled {
                let a = flag(&mut alive, "metrics");
                if let Some(tp) = &t.metrics_json {
                    let st2 = st.clone();
                    subscribe::<r2r::std_msgs::msg::String, _>(&mut node, &sp, tp, best_effort(), a.clone(), move |m| {
                        let mut s = st2.borrow_mut();
                        let hz = s.ch.metrics.max_hz;
                        if !s.gate.allow("metrics", hz) {
                            return;
                        }
                        let Ok(v) = serde_json::from_str::<serde_json::Value>(&m.data) else { return };
                        let car = v["car"].as_str().map(String::from).unwrap_or_else(|| s.car.clone());
                        let values: Vec<(String, f32)> = v["values"].as_object().map(|o| o.iter().filter_map(|(k, x)| x.as_f64().map(|f| (k.clone(), f as f32))).collect()).unwrap_or_default();
                        s.publish(Msg::Metrics(Metrics { t: now(), car, values }));
                    })?;
                    n_subs += 1;
                }
            }
            // Dynamic /tf only with the tf channel (/tf_static is subscribed once, above the loop).
            if want.tf.enabled && !t.tf_frames.is_empty() {
                let a = flag(&mut alive, "tf");
                let st2 = st.clone();
                subscribe::<r2r::tf2_msgs::msg::TFMessage, _>(&mut node, &sp, "/tf", best_effort(), a, move |m| on_tf(&st2, &m, false))?;
                n_subs += 1;
            }
            eprintln!("[ur_pit_bridge] channels applied: {n_subs} subscriptions");
            subscribed = Some(want);
        }

        node.spin_once(Duration::from_millis(20));
        pool.run_until_stalled();

        // Commands from viewers.
        while let Ok(c) = cmd_rx.try_recv() {
            let (ok, msg) = match &c.cmd {
                Command::SetInitialPose { x, y, yaw: th, cov } => {
                    let speed = st.borrow().ego.as_ref().map_or(0.0, |e| e.vx.abs());
                    // Race lock (board POST /api/lock): no initial pose; channels and recording stay.
                    if state_dir.join("race_lock").exists() {
                        (false, "refused: race lock is on".to_string())
                    } else if speed as f64 > bcfg.initial_pose_max_speed {
                        (false, format!("refused: the car moves at {speed:.2} m/s"))
                    } else {
                        let mut m = r2r::geometry_msgs::msg::PoseWithCovarianceStamped::default();
                        m.header.frame_id = "map".into();
                        let t = now();
                        m.header.stamp.sec = t as i32;
                        m.header.stamp.nanosec = ((t.fract()) * 1e9) as u32;
                        m.pose.pose.position.x = *x as f64;
                        m.pose.pose.position.y = *y as f64;
                        m.pose.pose.orientation.z = (*th as f64 / 2.0).sin();
                        m.pose.pose.orientation.w = (*th as f64 / 2.0).cos();
                        m.pose.covariance[0] = cov[0] as f64;
                        m.pose.covariance[7] = cov[1] as f64;
                        m.pose.covariance[35] = cov[2] as f64;
                        match pose_pub.publish(&m) {
                            Ok(()) => (true, format!("initial pose {x:.2}, {y:.2}, {:.0}°", th.to_degrees())),
                            Err(e) => (false, e.to_string()),
                        }
                    }
                }
                Command::SetChannels(ch) => {
                    st.borrow_mut().ch = *ch;
                    let _ = std::fs::create_dir_all(&state_dir);
                    let _ = std::fs::write(&ch_file, serde_json::to_string_pretty(ch).unwrap_or_default());
                    (true, "channels applied".into())
                }
                Command::RecordControl { action, label } => record(&st, action, label),
            };
            st.borrow().srv.ack(&c, ok, &msg);
        }

        // Channel changes written by the board.
        if last_file_check.elapsed() > Duration::from_secs(1) {
            last_file_check = Instant::now();
            let mt = std::fs::metadata(&ch_file).and_then(|m| m.modified()).ok();
            if mt.is_some() && mt != file_mtime {
                file_mtime = mt;
                let c = read_file(&base);
                if c != st.borrow().ch {
                    st.borrow_mut().ch = c;
                }
            }
        }
        // Status for the board (recording, viewers), once a second.
        if last_status.elapsed() >= Duration::from_secs(1) {
            last_status = Instant::now();
            let s = st.borrow();
            // Viewers logged out or holding a session of an old password are disconnected (they
            // reconnect and are asked to log in again).
            s.srv.recheck_auth();
            let stats = s.srv.stats();
            let v = serde_json::json!({
                "t": now(), "recording": s.rec.as_ref().map(|r| r.1.clone()), "viewers": stats.clients,
                "viewer_names": stats.per_client.iter().map(|c| c.0.clone()).collect::<Vec<_>>(),
                "max_viewers": bcfg.max_viewers, "channels": s.ch,
            });
            let _ = std::fs::create_dir_all(&state_dir);
            let tmp = state_dir.join("bridge_status.json.tmp");
            if std::fs::write(&tmp, v.to_string()).is_ok() {
                let _ = std::fs::rename(&tmp, &status_file);
            }
        }
        // TF health at its rate, overlays at theirs.
        let tf_hz = st.borrow().ch.tf.max_hz.max(0.1);
        if st.borrow().ch.tf.enabled && last_tf.elapsed().as_secs_f32() >= 1.0 / tf_hz {
            last_tf = Instant::now();
            let mut s = st.borrow_mut();
            let links: Vec<TfLink> = s.tf.values().map(|(l, at)| TfLink { age_ms: at.elapsed().as_secs_f32() * 1000.0, ..l.clone() }).collect();
            if !links.is_empty() {
                s.publish(Msg::TfHealth(TfHealth { t: now(), links }));
            }
        }
    }
    if let Some((mut w, _)) = st.borrow_mut().rec.take() {
        let _ = w.flush();
    }
    Ok(())
}

fn on_odom(st: &Rc<RefCell<St>>, m: &r2r::nav_msgs::msg::Odometry, ego: bool) {
    let mut s = st.borrow_mut();
    let core_hz = s.ch.core.max_hz;
    let key = if ego { "ego" } else { "opp" };
    let t = now();
    let p = &m.pose.pose;
    let (vx, vy, r) = (m.twist.twist.linear.x, m.twist.twist.linear.y, m.twist.twist.angular.z);
    let (ax, ay) = if ego { s.accel.update(t, vx, vy, r) } else { (0.0, 0.0) };
    let car = if ego { s.car.clone() } else { "opp".into() };
    let k = if ego { 0 } else { 1 };
    let fr = frenet(&s.line, p.position.x as f32, p.position.y as f32, s.line_idx[k]);
    if let Some(f) = fr {
        s.line_idx[k] = f.3;
    }
    let c = CarState {
        t,
        car,
        x: p.position.x as f32,
        y: p.position.y as f32,
        yaw: yaw(p.orientation.x, p.orientation.y, p.orientation.z, p.orientation.w) as f32,
        vx: vx as f32,
        vy: vy as f32,
        r: r as f32,
        ax: ax as f32,
        ay: ay as f32,
        steer: if ego { s.applied_steer } else { 0.0 },
        cmd_steer: if ego { s.cmd.0 } else { 0.0 },
        cmd_speed: if ego { s.cmd.1 } else { 0.0 },
        // From the raceline when there is one (target = its speed at the car's position; 0 if the
        // raceline carries no speed).
        target_speed: fr.map_or(f32::NAN, |f| if f.2 > 0.0 { f.2 } else { f32::NAN }),
        s: fr.map_or(0.0, |f| f.0),
        d: fr.map_or(0.0, |f| f.1),
    };
    if ego {
        s.ego_hist.push(stamp_s(&m.header.stamp), c.x, c.y, c.yaw);
        s.ego = Some(c.clone());
    }
    if s.gate.allow(key, core_hz) {
        if ego {
            s.ego_sent = Some((c.x, c.y, c.yaw));
        }
        s.publish(Msg::Car(c));
    }
}

fn on_tf(st: &Rc<RefCell<St>>, m: &r2r::tf2_msgs::msg::TFMessage, is_static: bool) {
    let mut s = st.borrow_mut();
    let t = now();
    for x in &m.transforms {
        let parent = x.header.frame_id.trim_start_matches('/').to_string();
        let child = x.child_frame_id.trim_start_matches('/').to_string();
        let q = &x.transform.rotation;
        let v = &x.transform.translation;
        let rpy_ = rpy(q.x, q.y, q.z, q.w);
        if is_static && parent == "base_link" {
            s.mounts.insert(child.clone(), (v.x as f32, v.y as f32, rpy_[2]));
        }
        let link = TfLink {
            parent: parent.clone(),
            child: child.clone(),
            tx: [v.x as f32, v.y as f32, v.z as f32],
            rpy: rpy_,
            age_ms: 0.0,
            stamp_skew_ms: if is_static { 0.0 } else { ((t - stamp_s(&x.header.stamp)) * 1000.0) as f32 },
        };
        s.tf.insert((parent, child), (link, Instant::now()));
    }
}

fn overlay_update(st: &Rc<RefCell<St>>, layer: &str, items: Vec<OverlayItem>) {
    let mut s = st.borrow_mut();
    s.overlays.insert(layer.to_string(), items);
    let hz = s.ch.overlays.max_hz;
    if !s.gate.allow("overlays", hz) {
        return;
    }
    let items: Vec<OverlayItem> = s.overlays.values().flatten().cloned().collect();
    let car = s.car.clone();
    s.publish(Msg::Overlay(OverlayFrame { t: now(), car, items }));
}

/// visualization_msgs/Marker → overlay items (LINE_STRIP/LINE_LIST → polylines, SPHERE/CYLINDER/
/// CUBE → circles at the pose, POINTS/SPHERE_LIST/CUBE_LIST → points, TEXT → text). Poses are
/// taken as given in the marker's frame (no full TF chain).
fn markers_to_items(layer: &str, m: &r2r::visualization_msgs::msg::MarkerArray) -> Vec<OverlayItem> {
    let mut out = Vec::new();
    for k in &m.markers {
        if k.action != 0 {
            continue; // DELETE / DELETEALL: the next array replaces the layer anyway
        }
        let color = [(k.color.r * 255.0) as u8, (k.color.g * 255.0) as u8, (k.color.b * 255.0) as u8, (k.color.a.max(0.2) * 255.0) as u8];
        let frame = if k.header.frame_id.is_empty() { "map".into() } else { k.header.frame_id.clone() };
        let (px, py, pz) = (k.pose.position.x as f32, k.pose.position.y as f32, k.pose.position.z as f32);
        let pts2 = || k.points.iter().map(|p| [p.x as f32 + px, p.y as f32 + py]).collect::<Vec<_>>();
        let kind = match k.type_ {
            4 => OverlayKind::Polyline(pts2()),                                                     // LINE_STRIP
            5 => OverlayKind::Polyline(pts2()),                                                     // LINE_LIST (drawn as a strip)
            1 | 2 | 3 => OverlayKind::Circles(vec![[px, py, (k.scale.x as f32 / 2.0).max(0.05)]]), // CUBE, SPHERE, CYLINDER
            6 | 7 | 8 => OverlayKind::Points(k.points.iter().map(|p| [p.x as f32 + px, p.y as f32 + py, p.z as f32 + pz]).collect()),
            9 => OverlayKind::Text { x: px, y: py, text: k.text.clone() },
            _ => continue,
        };
        out.push(OverlayItem { layer: format!("{layer}/{}", k.ns), frame, color, width: (k.scale.x as f32).max(0.02), kind });
    }
    out
}

fn record(st: &Rc<RefCell<St>>, action: &str, label: &str) -> (bool, String) {
    let mut s = st.borrow_mut();
    match action {
        "start" => {
            if s.rec.is_some() {
                return (false, "already recording".into());
            }
            let Some(dir) = s.rec_dir.clone() else { return (false, "no recordings_dir in the manifest".into()) };
            let _ = std::fs::create_dir_all(&dir);
            let stamp = chrono_like();
            let clean: String = label.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
            let name = if clean.is_empty() { format!("{stamp}.urtel") } else { format!("{stamp}_{clean}.urtel") };
            match file::Writer::create(&dir.join(&name)) {
                Ok(mut w) => {
                    for m in ["meta", "track", "map"].iter().filter_map(|k| s.statics.get(k)) {
                        let _ = w.write(m);
                    }
                    s.rec = Some((w, name.clone()));
                    drop(s);
                    st.borrow_mut().event("record", format!("recording started: {name}"));
                    (true, name)
                }
                Err(e) => (false, e.to_string()),
            }
        }
        "stop" => match s.rec.take() {
            Some((mut w, name)) => {
                let _ = w.flush();
                drop(s);
                st.borrow_mut().event("record", format!("recording stopped: {name}"));
                (true, name)
            }
            None => (false, "not recording".into()),
        },
        "bookmark" => {
            drop(s);
            st.borrow_mut().event("bookmark", if label.is_empty() { "bookmark".into() } else { label.to_string() });
            (true, "bookmark".into())
        }
        _ => (false, format!("unknown record action {action}")),
    }
}

/// `YYYYmmdd-HHMMSS` in UTC, without a date library.
fn chrono_like() -> String {
    let t = now() as i64;
    let (d, s) = (t.div_euclid(86400), t.rem_euclid(86400));
    // Civil from days (Howard Hinnant's algorithm).
    let z = d + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    format!("{year:04}{month:02}{day:02}-{:02}{:02}{:02}", s / 3600, (s / 60) % 60, s % 60)
}
