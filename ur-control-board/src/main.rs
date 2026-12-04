//! `ur-control-board`: the board without ROS.
//!
//!     ur-control-board --manifest board.yaml [--bind 127.0.0.1:7600] [--token T] [--var map=f]
//!                      [--demo] [--autostart] [--bridge-file bridge.json]
//!
//! With `--demo` every managed module runs a placeholder process (`sleep`) and a synthetic feed
//! publishes a module's topics only while it runs and its required topics are alive, so the
//! dependency behaviour can be tried in a browser. On a stack, use the ROS node instead
//! (racestack: `ros2 run unicorn_nodes control_board`), which measures the real topics.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use ur_control_board::{board::Board, manifest::Manifest, supervisor::ProcState, topics::TopicTable, Options};

fn usage() -> ! {
    eprintln!("usage: ur-control-board --manifest FILE [--bind ADDR] [--token T] [--var k=v]... [--demo] [--autostart] [--bridge-file F] [--state-dir D] [--stop-on-exit]");
    std::process::exit(2)
}

/// Rough serialized size of a message type, for the demo feed.
fn demo_size(ty: &str) -> usize {
    match ty.rsplit('/').next().unwrap_or("") {
        "LaserScan" => 8_756,
        "PointCloud2" => 624_100,
        "Image" => 921_660,
        "Odometry" => 724,
        "Imu" => 324,
        "TFMessage" => 120,
        "OccupancyGrid" => 401_000,
        "AckermannDriveStamped" => 48,
        "WpntArray" => 46_000,
        "ObstacleArray" => 260,
        "BehaviorStrategy" => 12_000,
        _ => 64,
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let (mut manifest, mut bind, mut token, mut demo, mut autostart, mut bridge) =
        (None, "127.0.0.1:7600".to_string(), String::new(), false, false, None);
    let mut state_dir = std::env::temp_dir().join("ur-control-board");
    let mut stop_on_exit = false;
    let mut vars: Vec<(String, String)> = Vec::new();
    while let Some(a) = args.next() {
        match a.as_str() {
            "--manifest" => manifest = args.next(),
            "--bind" => bind = args.next().unwrap_or_else(|| usage()),
            "--token" => token = args.next().unwrap_or_else(|| usage()),
            "--var" => {
                let kv = args.next().unwrap_or_else(|| usage());
                let (k, v) = kv.split_once('=').unwrap_or_else(|| usage());
                vars.push((k.into(), v.into()));
            }
            "--demo" => demo = true,
            "--autostart" => autostart = true,
            "--bridge-file" => bridge = args.next().map(Into::into),
            "--state-dir" => state_dir = args.next().unwrap_or_else(|| usage()).into(),
            "--stop-on-exit" => stop_on_exit = true,
            "-h" | "--help" => usage(),
            _ => usage(),
        }
    }
    let path = manifest.unwrap_or_else(|| usage());
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        eprintln!("{path}: {e}");
        std::process::exit(1)
    });
    let mut m = Manifest::with_vars(&text, &vars).unwrap_or_else(|e| {
        eprintln!("{path}: {e}");
        std::process::exit(1)
    });
    let topics = Arc::new(TopicTable::new());
    let mut on_ready: Option<Box<dyn FnOnce(Arc<Board>, Arc<AtomicBool>) + Send>> = None;
    if demo {
        for md in &mut m.modules {
            md.grace_s = md.grace_s.min(4.0);
        }
        m.set_placeholder(vec!["sleep".into(), "1000000".into()]);
        let t2 = topics.clone();
        on_ready = Some(Box::new(move |b, stop| {
            b.set_param_sink(Arc::new(DemoParams(std::sync::Mutex::new(BTreeMap::new()))));
            std::thread::spawn(move || demo_feed(b, t2, stop));
        }));
    }
    if demo {
        // The demo's placeholder processes should not outlive it, and must not mix with a real board.
        state_dir = state_dir.join("demo");
        stop_on_exit = true;
    }
    let opt = Options { bind, token, commands: None, bridge_file: bridge, autostart, state_dir, stop_on_exit, autostart_only: None, beacon: None, car_name: None };
    if let Err(e) = ur_control_board::run_with(m, topics, opt, None, on_ready) {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

/// Parameters kept in memory, starting in the middle of their range (for testing the TUNE view).
struct DemoParams(std::sync::Mutex<BTreeMap<String, serde_json::Value>>);

impl ur_control_board::board::ParamSink for DemoParams {
    fn get(&self, node: &str, param: &str) -> Result<serde_json::Value, String> {
        let k = format!("{node}/{param}");
        Ok(self.0.lock().unwrap().get(&k).cloned().unwrap_or(serde_json::json!(0.5)))
    }
    fn set(&self, node: &str, param: &str, value: &serde_json::Value) -> Result<(), String> {
        self.0.lock().unwrap().insert(format!("{node}/{param}"), value.clone());
        Ok(())
    }
}

/// Publishes a module's topics while its placeholder process runs and its inputs are alive.
fn demo_feed(b: Arc<Board>, topics: Arc<TopicTable>, stop: Arc<AtomicBool>) {
    let tick = Duration::from_millis(5);
    let mut next: BTreeMap<String, Instant> = BTreeMap::new();
    let mut latched_done: BTreeMap<String, bool> = BTreeMap::new();
    let mut last_seen: BTreeMap<String, Instant> = BTreeMap::new();
    let mut seed: u64 = 0x2545F4914F6CDD1D;
    while !stop.load(Ordering::Relaxed) {
        let now = Instant::now();
        // The manifest can change (slot swap, vars): read it every tick.
        let m = b.manifest();
        b.set_subscribed(b.wanted_topics().1.into_iter().map(|t| t.0));
        for md in &m.modules {
            let running = md.launch.is_empty() || b.sup.view(&md.id).state == ProcState::Running;
            let inputs = md.requires.iter().all(|t| last_seen.get(t).map_or(false, |s| now.duration_since(*s) < Duration::from_millis(1200)));
            for p in &md.provides {
                if !(running && inputs) {
                    latched_done.remove(&p.topic);
                    continue;
                }
                let due = next.entry(p.topic.clone()).or_insert(now);
                if now < *due {
                    continue;
                }
                if p.latched || p.hz <= 0.0 {
                    if !p.latched || !latched_done.get(&p.topic).copied().unwrap_or(false) {
                        topics.record(&p.topic, demo_size(&p.ty));
                        latched_done.insert(p.topic.clone(), true);
                    }
                    last_seen.insert(p.topic.clone(), now);
                    *due = now + Duration::from_millis(if p.latched { 1000 } else { 700 });
                    continue;
                }
                seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17;
                let jitter = 0.9 + 0.2 * ((seed % 1000) as f64 / 1000.0);
                topics.record(&p.topic, (demo_size(&p.ty) as f64 * jitter) as usize);
                last_seen.insert(p.topic.clone(), now);
                *due += Duration::from_secs_f64(jitter / p.hz);
                if *due < now { *due = now; }
            }
        }
        std::thread::sleep(tick);
    }
}
