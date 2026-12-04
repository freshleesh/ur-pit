//! Shared code of the ur-pit ROS 2 nodes: the bridge configuration (`bridge:` section of
//! `ur-pit.yaml`, DESIGN_V2 §4) and the conversions from standard ROS 2 data to telemetry, kept
//! free of ROS types so they can be tested on their own.

use serde::Deserialize;
use std::collections::BTreeMap;
use ur_telemetry::ChannelConfig;

/// `bridge:` of the manifest. Every topic is optional; a channel whose topic is absent does nothing.
#[derive(Debug, Clone, Deserialize)]
pub struct BridgeConfig {
    #[serde(default = "ws_port")]
    pub ws_port: u16,
    #[serde(default = "initial_pose_topic")]
    pub initial_pose_topic: String,
    #[serde(default = "initial_pose_max_speed")]
    pub initial_pose_max_speed: f64,
    /// At most this many viewers at once (each costs WiFi); more are refused with a reason.
    #[serde(default = "max_viewers")]
    pub max_viewers: usize,
    /// Viewers need the token even to watch (default true; false = anyone on the network may watch).
    #[serde(default = "yes")]
    pub viewer_token_required: bool,
    #[serde(default)]
    pub topics: Topics,
    /// Initial channel state; partial objects are merged onto the defaults.
    #[serde(default)]
    pub channels: serde_json::Value,
}

impl Default for BridgeConfig {
    fn default() -> Self {
        serde_json::from_str("{}").unwrap()
    }
}

fn ws_port() -> u16 {
    7400
}
fn initial_pose_topic() -> String {
    "/initialpose".into()
}
fn initial_pose_max_speed() -> f64 {
    0.3
}
fn max_viewers() -> usize {
    2
}
fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Topics {
    pub ego_odom: Option<String>,
    pub opp_odom: Option<String>,
    pub cmd_high: Option<String>,
    pub cmd_applied: Option<String>,
    pub map: Option<String>,
    pub raceline: Option<String>,
    pub scan: Option<String>,
    pub pointcloud3d: Option<String>,
    pub state_text: Option<String>,
    pub metrics_json: Option<String>,
    pub events_text: Option<String>,
    #[serde(default)]
    pub overlay_paths: Vec<String>,
    #[serde(default)]
    pub overlay_markers: Vec<String>,
    #[serde(default)]
    pub tf_frames: Vec<String>,
}

/// Merges a partial channel object (`{"scan": {"enabled": true}}`) onto `base`.
pub fn merge_channels(base: &ChannelConfig, partial: &serde_json::Value) -> ChannelConfig {
    let mut v = serde_json::to_value(base).unwrap_or_default();
    if let (Some(dst), Some(src)) = (v.as_object_mut(), partial.as_object()) {
        for (ch, fields) in src {
            if let (Some(d), Some(f)) = (dst.get_mut(ch).and_then(|x| x.as_object_mut()), fields.as_object()) {
                for (k, x) in f {
                    d.insert(k.clone(), x.clone());
                }
            }
        }
    }
    serde_json::from_value(v).unwrap_or(*base)
}

/// Yaw from a quaternion (x, y, z, w).
pub fn yaw(x: f64, y: f64, z: f64, w: f64) -> f64 {
    (2.0 * (w * z + x * y)).atan2(1.0 - 2.0 * (y * y + z * z))
}

/// Roll, pitch, yaw from a quaternion.
pub fn rpy(x: f64, y: f64, z: f64, w: f64) -> [f32; 3] {
    let roll = (2.0 * (w * x + y * z)).atan2(1.0 - 2.0 * (x * x + y * y));
    let pitch = (2.0 * (w * y - z * x)).clamp(-1.0, 1.0).asin();
    [roll as f32, pitch as f32, yaw(x, y, z, w) as f32]
}

/// Ego poses `(stamp, x, y, yaw)` of the last second, to place a scan with the pose of its own time.
#[derive(Default)]
pub struct PoseHistory(std::collections::VecDeque<(f64, f32, f32, f32)>);

impl PoseHistory {
    pub fn push(&mut self, stamp: f64, x: f32, y: f32, yaw: f32) {
        if self.0.back().is_some_and(|b| stamp < b.0) {
            self.0.clear(); // clock went back (bag loop, sim reset)
        }
        self.0.push_back((stamp, x, y, yaw));
        while self.0.front().is_some_and(|f| stamp - f.0 > 1.0) {
            self.0.pop_front();
        }
    }

    /// Pose at `stamp`, interpolated; `None` outside the kept second.
    pub fn at(&self, stamp: f64) -> Option<(f32, f32, f32)> {
        let i = self.0.iter().position(|p| p.0 >= stamp)?;
        let b = self.0[i];
        if i == 0 {
            return (b.0 - stamp < 0.03).then_some((b.1, b.2, b.3));
        }
        let a = self.0[i - 1];
        let f = if b.0 > a.0 { ((stamp - a.0) / (b.0 - a.0)) as f32 } else { 0.0 };
        let dyaw = (b.3 - a.3 + std::f32::consts::PI).rem_euclid(std::f32::consts::TAU) - std::f32::consts::PI;
        Some((a.1 + f * (b.1 - a.1), a.2 + f * (b.2 - a.2), a.3 + f * dyaw))
    }
}

/// The scan mount as seen from the pose `shown` (what the viewer draws the car at) when the scan was taken at
/// pose `at`: `shown^-1 * at * mount`. Without it a scan is drawn with a newer pose than its own and slides
/// along the walls in fast turns (2026-12-04, nuc14: 7-10 cm and 1-2 deg at 2-5 m/s, 43 ms scan age).
pub fn mount_at(shown: (f32, f32, f32), at: (f32, f32, f32), mount: (f32, f32, f32)) -> (f32, f32, f32) {
    let (c, s) = (shown.2.cos(), shown.2.sin());
    let (dx, dy) = (at.0 - shown.0, at.1 - shown.1);
    let (rx, ry, rt) = (c * dx + s * dy, -s * dx + c * dy, at.2 - shown.2);
    let (c2, s2) = (rt.cos(), rt.sin());
    (rx + c2 * mount.0 - s2 * mount.1, ry + s2 * mount.0 + c2 * mount.1, rt + mount.2)
}

/// A scan moved into the base frame by its mount `(x, y, yaw)` and binned into `beams` sectors
/// over 360° (nearest return per sector), in mm (0 = none). Returns `(angle_min, angle_inc, ranges)`.
pub fn scan_to_base(ranges: &[f32], angle_min: f32, angle_inc: f32, range_min: f32, range_max: f32, mount: (f32, f32, f32), beams: usize) -> (f32, f32, Vec<u16>) {
    let beams = beams.max(8);
    let inc = std::f32::consts::TAU / beams as f32;
    let mut bins = vec![u16::MAX; beams];
    let (c, s) = (mount.2.cos(), mount.2.sin());
    for (i, &r) in ranges.iter().enumerate() {
        if !(r.is_finite() && r > range_min.max(0.01) && r < range_max) {
            continue;
        }
        let a = angle_min + i as f32 * angle_inc;
        let (lx, ly) = (r * a.cos(), r * a.sin());
        let (bx, by) = (mount.0 + c * lx - s * ly, mount.1 + s * lx + c * ly);
        let k = (((by.atan2(bx) + std::f32::consts::PI) / inc) as usize).min(beams - 1);
        bins[k] = bins[k].min((bx.hypot(by) * 1000.0).min(65534.0) as u16);
    }
    (-std::f32::consts::PI + inc / 2.0, inc, bins.into_iter().map(|v| if v == u16::MAX { 0 } else { v }).collect())
}

/// Reads `x, y, z, intensity` (float32 fields) of a PointCloud2 buffer.
pub struct CloudLayout {
    pub x: usize,
    pub y: usize,
    pub z: usize,
    pub intensity: Option<usize>,
    pub point_step: usize,
    pub big_endian: bool,
}

/// Voxel-downsamples a point cloud (one point per `voxel_m` cube, the first one met), keeps at
/// most `max_points` (evenly thinned), and quantises to millimetres as i16 (points beyond
/// ±32.767 m are dropped). Intensity is scaled to 0-255 assuming 0-255 input (Livox, Ouster).
pub fn voxel_quantize(data: &[u8], n_points: usize, lay: &CloudLayout, voxel_m: f32, max_points: usize) -> (Vec<i16>, Vec<i16>, Vec<i16>, Vec<u8>) {
    let f = |o: usize| -> f32 {
        let b = [data[o], data[o + 1], data[o + 2], data[o + 3]];
        if lay.big_endian { f32::from_be_bytes(b) } else { f32::from_le_bytes(b) }
    };
    let inv = 1.0 / voxel_m.max(0.005);
    let mut seen = std::collections::HashSet::with_capacity(n_points / 4);
    let mut pts: Vec<(i16, i16, i16, u8)> = Vec::new();
    for i in 0..n_points {
        let base = i * lay.point_step;
        if base + lay.point_step > data.len() {
            break;
        }
        let (x, y, z) = (f(base + lay.x), f(base + lay.y), f(base + lay.z));
        if !(x.is_finite() && y.is_finite() && z.is_finite()) || x.abs() > 32.7 || y.abs() > 32.7 || z.abs() > 32.7 {
            continue;
        }
        let key = ((x * inv).floor() as i32, (y * inv).floor() as i32, (z * inv).floor() as i32);
        if !seen.insert(key) {
            continue;
        }
        let it = lay.intensity.map(|o| f(base + o).clamp(0.0, 255.0) as u8).unwrap_or(128);
        pts.push(((x * 1000.0) as i16, (y * 1000.0) as i16, (z * 1000.0) as i16, it));
    }
    if pts.len() > max_points && max_points > 0 {
        let step = pts.len() as f64 / max_points as f64;
        pts = (0..max_points).map(|k| pts[(k as f64 * step) as usize]).collect();
    }
    let mut out = (Vec::with_capacity(pts.len()), Vec::with_capacity(pts.len()), Vec::with_capacity(pts.len()), Vec::with_capacity(pts.len()));
    for (x, y, z, i) in pts {
        out.0.push(x);
        out.1.push(y);
        out.2.push(z);
        out.3.push(i);
    }
    out
}

/// Sets every thread of this process (including ones libraries started before `main`, such as
/// LTTng listener threads) and every thread created later from them to `nice`.
pub fn nice_whole_process(nice: i32) {
    if let Ok(rd) = std::fs::read_dir("/proc/self/task") {
        for e in rd.flatten() {
            if let Ok(tid) = e.file_name().to_string_lossy().parse::<libc::id_t>() {
                // SAFETY: plain syscall; raising the niceness of our own threads needs no privilege.
                unsafe {
                    libc::setpriority(libc::PRIO_PROCESS, tid, nice);
                }
            }
        }
    }
}

/// Like [`nice_whole_process`], but leaves the threads whose name (`/proc/self/task/<tid>/comm`)
/// is in `keep` alone: the board keeps its module spawner at the start niceness so the modules it
/// starts do not inherit `nice`.
pub fn nice_process_except(nice: i32, keep: &[&str]) {
    if let Ok(rd) = std::fs::read_dir("/proc/self/task") {
        for e in rd.flatten() {
            let comm = std::fs::read_to_string(e.path().join("comm")).unwrap_or_default();
            if keep.contains(&comm.trim()) {
                continue;
            }
            if let Ok(tid) = e.file_name().to_string_lossy().parse::<libc::id_t>() {
                // SAFETY: plain syscall on our own thread.
                unsafe {
                    libc::setpriority(libc::PRIO_PROCESS, tid, nice);
                }
            }
        }
    }
}

/// Position along a closed raceline: nearest segment to `(x, y)`, searched around the last index
/// (`hint`) first and over the whole line when far from it. Returns `(s, d, target speed, index)`;
/// `d` is positive to the left of the driving direction. `line` is `[x, y, v, s]` per point.
pub fn frenet(line: &[[f32; 4]], x: f32, y: f32, hint: usize) -> Option<(f32, f32, f32, usize)> {
    let n = line.len();
    if n < 2 {
        return None;
    }
    let seg = |i: usize| -> (f32, f32, f32) {
        let (a, b) = (line[i], line[(i + 1) % n]);
        let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
        let l2 = (dx * dx + dy * dy).max(1e-9);
        let t = (((x - a[0]) * dx + (y - a[1]) * dy) / l2).clamp(0.0, 1.0);
        let (px, py) = (a[0] + t * dx, a[1] + t * dy);
        ((x - px).powi(2) + (y - py).powi(2), t, dx * (y - a[1]) - dy * (x - a[0]))
    };
    let best = |range: &mut dyn Iterator<Item = usize>| range.map(|i| (i, seg(i))).min_by(|a, b| a.1 .0.total_cmp(&b.1 .0));
    let local = best(&mut (0..40).map(|k| (hint + n - 10 + k) % n));
    let (i, (d2, t, cross)) = match local {
        Some(l) if l.1 .0 < 1.0 => l,
        _ => best(&mut (0..n))?,
    };
    let (a, b) = (line[i], line[(i + 1) % n]);
    let seg_len = (b[0] - a[0]).hypot(b[1] - a[1]);
    let s = a[3] + t * seg_len;
    let v = a[2] + t * (b[2] - a[2]);
    Some((s, d2.sqrt() * cross.signum(), v, i))
}

/// A raw camera image (rgb8, bgr8, rgba8, bgra8, mono8) as JPEG, scaled down (nearest pixel) to at most `max_w`
/// wide. None for other encodings.
pub fn image_to_jpeg(encoding: &str, w: usize, h: usize, step: usize, data: &[u8], max_w: usize) -> Option<Vec<u8>> {
    let (ch, order): (usize, [usize; 3]) = match encoding {
        "rgb8" => (3, [0, 1, 2]),
        "bgr8" => (3, [2, 1, 0]),
        "rgba8" => (4, [0, 1, 2]),
        "bgra8" => (4, [2, 1, 0]),
        "mono8" => (1, [0, 0, 0]),
        _ => return None,
    };
    if w == 0 || h == 0 || data.len() < step * h {
        return None;
    }
    let k = w.div_ceil(max_w.max(1)).max(1);
    let (ow, oh) = (w / k, h / k);
    let mut rgb = Vec::with_capacity(ow * oh * 3);
    for y in 0..oh {
        let row = &data[y * k * step..];
        for x in 0..ow {
            let px = &row[x * k * ch..];
            for &o in &order {
                rgb.push(px[o]);
            }
        }
    }
    let mut out = Vec::new();
    let enc = jpeg_encoder::Encoder::new(&mut out, 75);
    enc.encode(&rgb, ow as u16, oh as u16, jpeg_encoder::ColorType::Rgb).ok()?;
    Some(out)
}

/// Simple rate gate: true at most `hz` times per second (with 5 % slack).
#[derive(Default)]
pub struct RateGate {
    last: BTreeMap<String, std::time::Instant>,
}

impl RateGate {
    pub fn allow(&mut self, key: &str, hz: f32) -> bool {
        if hz <= 0.0 {
            return false;
        }
        let now = std::time::Instant::now();
        match self.last.get(key) {
            Some(t) if now.duration_since(*t).as_secs_f32() < 0.95 / hz => false,
            _ => {
                self.last.insert(key.to_string(), now);
                true
            }
        }
    }
}

/// Body-frame acceleration from successive velocities, low-pass filtered (τ = 0.1 s).
#[derive(Default)]
pub struct Accel {
    prev: Option<(f64, f64, f64)>,
    a: (f64, f64),
}

impl Accel {
    pub fn update(&mut self, t: f64, vx: f64, vy: f64, r: f64) -> (f64, f64) {
        if let Some((t0, vx0, vy0)) = self.prev {
            let dt = t - t0;
            if dt > 1e-4 && dt < 0.5 {
                let ax = (vx - vx0) / dt - vy * r;
                let ay = (vy - vy0) / dt + vx * r;
                let k = (dt / (0.1 + dt)).clamp(0.0, 1.0);
                self.a = (self.a.0 + k * (ax - self.a.0), self.a.1 + k * (ay - self.a.1));
            }
        }
        self.prev = Some((t, vx, vy));
        self.a
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_merge_keeps_other_fields() {
        let c = merge_channels(&ChannelConfig::default(), &serde_json::json!({"scan": {"enabled": true}, "bogus": 1}));
        assert!(c.scan.enabled);
        assert_eq!(c.scan.max_beams, 360);
        assert!(!c.pointcloud3d.enabled);
    }

    #[test]
    fn scan_mount_moves_points() {
        // One return 1 m straight ahead of a laser mounted 0.3 m ahead of base_link: 1.3 m ahead.
        let (amin, inc, r) = scan_to_base(&[1.0], 0.0, 0.01, 0.05, 30.0, (0.3, 0.0, 0.0), 360);
        let k = r.iter().position(|&v| v > 0).unwrap();
        assert_eq!(r[k], 1300);
        assert!((amin + k as f32 * inc).abs() < inc);
    }

    #[test]
    fn scan_placed_with_its_own_pose() {
        let mut h = PoseHistory::default();
        h.push(10.0, 0.0, 0.0, 0.0);
        h.push(10.1, 1.0, 0.0, 0.2);
        let at = h.at(10.05).unwrap();
        assert!((at.0 - 0.5).abs() < 1e-6 && (at.2 - 0.1).abs() < 1e-6);
        assert!(h.at(9.0).is_none() && h.at(10.2).is_none());
        // scan taken 1 m behind the shown pose, same heading: its mount moves 1 m back
        let m = mount_at((1.0, 0.0, 0.0), (0.0, 0.0, 0.0), (0.27, 0.0, 0.0));
        assert!((m.0 + 0.73).abs() < 1e-6 && m.1.abs() < 1e-6 && m.2.abs() < 1e-6);
        // shown pose turned +90 deg at the same place: a point ahead at scan time is on the right now
        let m = mount_at((0.0, 0.0, std::f32::consts::FRAC_PI_2), (0.0, 0.0, 0.0), (1.0, 0.0, 0.0));
        assert!(m.0.abs() < 1e-6 && (m.1 + 1.0).abs() < 1e-6);
    }

    #[test]
    fn frenet_on_a_square() {
        // 10 m square, counter-clockwise, speed 3 m/s.
        let pts = [[0.0f32, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]];
        let mut s = 0.0;
        let line: Vec<[f32; 4]> = pts.iter().enumerate().map(|(i, p)| {
            if i > 0 {
                s += 10.0;
            }
            [p[0], p[1], 3.0, s]
        }).collect();
        let (s, d, v, i) = frenet(&line, 4.0, 0.5, 0).unwrap();
        assert!((s - 4.0).abs() < 1e-4 && (d - 0.5).abs() < 1e-4 && (v - 3.0).abs() < 1e-6 && i == 0, "{s} {d}");
        let (s, d, _, i) = frenet(&line, 10.5, 3.0, 0).unwrap();
        assert!((s - 13.0).abs() < 1e-4 && (d + 0.5).abs() < 1e-4 && i == 1, "outside = right: {s} {d}");
    }

    #[test]
    fn voxel_and_quantize() {
        let mut data = Vec::new();
        for p in [[1.0f32, 2.0, 0.5, 10.0], [1.01, 2.01, 0.51, 20.0], [5.0, -3.0, 0.0, 200.0], [40.0, 0.0, 0.0, 1.0]] {
            for v in p {
                data.extend_from_slice(&v.to_le_bytes());
            }
        }
        let lay = CloudLayout { x: 0, y: 4, z: 8, intensity: Some(12), point_step: 16, big_endian: false };
        let (x, y, z, i) = voxel_quantize(&data, 4, &lay, 0.05, 100);
        assert_eq!(x, vec![1000, 5000], "same voxel merged, 40 m dropped");
        assert_eq!(y, vec![2000, -3000]);
        assert_eq!(z, vec![500, 0]);
        assert_eq!(i, vec![10, 200]);
    }
}
