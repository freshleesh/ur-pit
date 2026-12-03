//! `ur_pit_board`: the control plane of ur-pit on ROS 2 (DESIGN_V2 §3.1, §6): the Control Board
//! (module supervisor, HTTP API and pages on :7600, beacon) plus what needs ROS:
//!
//! - topic measurement under the manifest's watch mode: raw (serialized) subscriptions to the
//!   watched topics only (`watch_mode: manifest`, heavy types only with `measure: true`) and to
//!   running probes; subscriptions no longer wanted are dropped; `watch_mode: all` measures every
//!   light topic of the graph;
//! - action / audit / e-stop publishing (untyped publishers, created on first use);
//! - tunable parameters through each node's `get_parameters` / `set_parameters` services, with
//!   the speed for the "only when stopped" interlock from `bridge.topics.ego_odom`.
//!
//! The ROS thread and the board's HTTP threads run at nice 15; the thread that starts modules
//! keeps the niceness the board started with (modules must not inherit 15).
//!
//! Parameters: `config` (ur-pit.yaml, required), `bind` (0.0.0.0:7600), `token`, `state_dir`
//! (/tmp/ur-control-board), `vars` ("k=v,k=v"), `autostart` (false), `autostart_only` ("a,b"),
//! `beacon` (7690, 0 = off), `car_name`, `stop_on_exit` (false).

use futures::executor::LocalPool;
use futures::task::LocalSpawnExt;
use futures::StreamExt;
use r2r::{ParameterValue, QosProfile};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use ur_control_board::board::{Board, ParamSink};
use ur_control_board::manifest::{Manifest, PublishSpec, HEAVY_TYPES};
use ur_control_board::topics::TopicTable;

type R<T> = Result<T, Box<dyn std::error::Error>>;

fn main() {
    if let Err(e) = run() {
        eprintln!("[ur_pit_board] {e}");
        std::process::exit(1);
    }
}

fn param(node: &r2r::Node, k: &str) -> Option<ParameterValue> {
    node.params.lock().unwrap().get(k).map(|p| p.value.clone())
}
fn p_str(node: &r2r::Node, k: &str, d: &str) -> String {
    match param(node, k) {
        Some(ParameterValue::String(s)) if !s.is_empty() => s,
        _ => d.into(),
    }
}
fn p_bool(node: &r2r::Node, k: &str, d: bool) -> bool {
    match param(node, k) {
        Some(ParameterValue::Bool(b)) => b,
        _ => d,
    }
}
fn p_int(node: &r2r::Node, k: &str, d: i64) -> i64 {
    match param(node, k) {
        Some(ParameterValue::Integer(i)) => i,
        _ => d,
    }
}

/// A parameter request handed to the ROS thread: (node, param, value to set or None to read).
type ParamReq = (String, String, Option<Value>, mpsc::Sender<Result<Value, String>>);

struct RosParams {
    tx: Mutex<mpsc::Sender<ParamReq>>,
    speed: Arc<Mutex<Option<(f64, Instant)>>>,
}

impl RosParams {
    fn ask(&self, node: &str, param: &str, v: Option<Value>) -> Result<Value, String> {
        let (tx, rx) = mpsc::channel();
        self.tx.lock().unwrap().send((node.into(), param.into(), v, tx)).map_err(|_| "ROS thread gone".to_string())?;
        rx.recv_timeout(Duration::from_secs(3)).map_err(|_| format!("{node}: no answer from its parameter service"))?
    }
}

impl ParamSink for RosParams {
    fn get(&self, node: &str, param: &str) -> Result<Value, String> {
        self.ask(node, param, None)
    }
    fn set(&self, node: &str, param: &str, value: &Value) -> Result<(), String> {
        self.ask(node, param, Some(value.clone())).map(|_| ())
    }
    fn speed(&self) -> Option<f64> {
        // An odometry older than 1 s says nothing: treat as unknown (no interlock).
        self.speed.lock().unwrap().filter(|(_, t)| t.elapsed() < Duration::from_secs(1)).map(|(v, _)| v)
    }
}

fn to_param_value(v: &Value) -> Option<r2r::rcl_interfaces::msg::ParameterValue> {
    let mut p = r2r::rcl_interfaces::msg::ParameterValue::default();
    match v {
        Value::Bool(b) => {
            p.type_ = 1;
            p.bool_value = *b;
        }
        Value::Number(n) if n.is_i64() => {
            p.type_ = 2;
            p.integer_value = n.as_i64()?;
        }
        Value::Number(n) => {
            p.type_ = 3;
            p.double_value = n.as_f64()?;
        }
        Value::String(s) => {
            p.type_ = 4;
            p.string_value = s.clone();
        }
        _ => return None,
    }
    Some(p)
}

fn from_param_value(p: &r2r::rcl_interfaces::msg::ParameterValue) -> Result<Value, String> {
    Ok(match p.type_ {
        1 => json!(p.bool_value),
        2 => json!(p.integer_value),
        3 => json!(p.double_value),
        4 => json!(p.string_value),
        0 => return Err("parameter not set on the node".into()),
        t => return Err(format!("parameter type {t} not supported")),
    })
}

fn run() -> R<()> {
    let ctx = r2r::Context::create()?;
    let mut node = r2r::Node::create(ctx, "ur_pit_board", "")?;
    let path = p_str(&node, "config", "");
    if path.is_empty() {
        return Err("parameter `config` (ur-pit.yaml) is required".into());
    }
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
    let vars: Vec<(String, String)> = p_str(&node, "vars", "")
        .split(',')
        .filter_map(|kv| kv.split_once('=').map(|(k, v)| (k.trim().into(), v.trim().into())))
        .collect();
    let manifest = Manifest::with_vars(&text, &vars).map_err(|e| format!("{path}: {e}"))?;
    let odom_topic = manifest.bridge.as_ref().and_then(|b| b["topics"]["ego_odom"].as_str().map(String::from));
    let opt = ur_control_board::Options {
        bind: p_str(&node, "bind", "0.0.0.0:7600"),
        token: p_str(&node, "token", ""),
        commands: None,
        bridge_file: None,
        autostart: p_bool(&node, "autostart", false),
        state_dir: p_str(&node, "state_dir", "/tmp/ur-control-board").into(),
        stop_on_exit: p_bool(&node, "stop_on_exit", false),
        autostart_only: Some(p_str(&node, "autostart_only", "")).filter(|s| !s.is_empty()).map(|s| s.split(',').map(|x| x.trim().to_string()).collect()),
        beacon: match p_int(&node, "beacon", 7690) {
            0 => None,
            p => Some(p as u16),
        },
        car_name: Some(p_str(&node, "car_name", "")).filter(|s| !s.is_empty()),
    };
    // The board's HTTP / sparkline / beacon threads lower themselves; the thread that creates the
    // supervisor (and with it the module spawner) is the server thread below, started at nice 0.
    std::env::set_var("UR_PIT_BOARD_NICE", "15");

    let topics = Arc::new(TopicTable::new());
    let stop = ur_control_board::server::install_signal_flag();
    let (act_tx, act_rx) = mpsc::channel::<PublishSpec>();
    let act_tx = Mutex::new(act_tx);
    let (par_tx, par_rx) = mpsc::channel::<ParamReq>();
    let speed: Arc<Mutex<Option<(f64, Instant)>>> = Arc::default();
    let sink = Arc::new(RosParams { tx: Mutex::new(par_tx), speed: speed.clone() });
    let board_cell: Arc<Mutex<Option<Arc<Board>>>> = Arc::default();
    let cell = board_cell.clone();
    let srv = {
        let t = topics.clone();
        let s = stop.clone();
        std::thread::spawn(move || {
            let on_ready: Box<dyn FnOnce(Arc<Board>, Arc<std::sync::atomic::AtomicBool>) + Send> = Box::new(move |b, _| {
                b.set_action_sink(Box::new(move |spec: &PublishSpec| act_tx.lock().unwrap().send(spec.clone()).map_err(|e| e.to_string())));
                b.set_param_sink(sink);
                *cell.lock().unwrap() = Some(b);
            });
            ur_control_board::run_with(manifest, t, opt, Some(s), Some(on_ready))
        })
    };
    // Once the board (and its module spawner thread) exists, every other thread of this process
    // (this ROS thread, the DDS threads, the HTTP server) goes to nice 15. New threads inherit it
    // from their creators; HTTP handler threads lower themselves (UR_PIT_BOARD_NICE).
    let t_wait = Instant::now();
    while board_cell.lock().unwrap().is_none() && t_wait.elapsed() < Duration::from_secs(10) && !srv.is_finished() {
        std::thread::sleep(Duration::from_millis(20));
    }
    ur_pit_ros::nice_process_except(15, &["ur-cb-spawner"]);

    let mut pool = LocalPool::new();
    let sp = pool.spawner();
    let mut subs: BTreeMap<String, Rc<std::cell::Cell<bool>>> = BTreeMap::new();
    let mut failed: BTreeSet<String> = BTreeSet::new();
    let mut publishers: BTreeMap<String, r2r::PublisherUntyped> = BTreeMap::new();
    let mut get_clients: BTreeMap<String, r2r::Client<r2r::rcl_interfaces::srv::GetParameters::Service>> = BTreeMap::new();
    let mut set_clients: BTreeMap<String, r2r::Client<r2r::rcl_interfaces::srv::SetParameters::Service>> = BTreeMap::new();
    if let Some(t) = &odom_topic {
        let sp2 = speed.clone();
        let mut st = node.subscribe::<r2r::nav_msgs::msg::Odometry>(t, QosProfile::default().best_effort().keep_last(1))?;
        sp.spawn_local(async move {
            while let Some(m) = st.next().await {
                *sp2.lock().unwrap() = Some((m.twist.twist.linear.x, Instant::now()));
            }
        })?;
    }
    let mut last_scan = Instant::now() - Duration::from_secs(10);

    while !stop.load(Ordering::Relaxed) {
        node.spin_once(Duration::from_millis(10));
        pool.run_until_stalled();
        let board = board_cell.lock().unwrap().clone();

        // Actions, audits, e-stop zeros: published here, on the thread that owns the node.
        while let Ok(spec) = act_rx.try_recv() {
            if !publishers.contains_key(&spec.topic) {
                match node.create_publisher_untyped(&spec.topic, &spec.ty, QosProfile::default()) {
                    Ok(p) => {
                        publishers.insert(spec.topic.clone(), p);
                    }
                    Err(e) => {
                        if let Some(b) = &board {
                            b.event("error", format!("cannot publish {} ({}): {e}", spec.topic, spec.ty));
                        }
                        continue;
                    }
                }
            }
            if let Err(e) = publishers[&spec.topic].publish(spec.msg.clone()) {
                if let Some(b) = &board {
                    b.event("error", format!("publish {}: {e}", spec.topic));
                }
            }
        }

        // Parameter requests from the HTTP threads.
        while let Ok((target, name, value, reply)) = par_rx.try_recv() {
            let svc = target.trim_end_matches('/').to_string();
            match value {
                None => {
                    if !get_clients.contains_key(&svc) {
                        match node.create_client::<r2r::rcl_interfaces::srv::GetParameters::Service>(&format!("{svc}/get_parameters"), QosProfile::default()) {
                            Ok(c) => {
                                get_clients.insert(svc.clone(), c);
                            }
                            Err(e) => {
                                let _ = reply.send(Err(e.to_string()));
                                continue;
                            }
                        }
                    }
                    let req = r2r::rcl_interfaces::srv::GetParameters::Request { names: vec![name] };
                    match get_clients[&svc].request(&req) {
                        Ok(fut) => {
                            sp.spawn_local(async move {
                                let r = match fut.await {
                                    Ok(resp) => resp.values.first().map(from_param_value).unwrap_or(Err("no value returned".into())),
                                    Err(e) => Err(e.to_string()),
                                };
                                let _ = reply.send(r);
                            })?;
                        }
                        Err(e) => {
                            let _ = reply.send(Err(e.to_string()));
                        }
                    }
                }
                Some(v) => {
                    let Some(pv) = to_param_value(&v) else {
                        let _ = reply.send(Err("unsupported value".into()));
                        continue;
                    };
                    if !set_clients.contains_key(&svc) {
                        match node.create_client::<r2r::rcl_interfaces::srv::SetParameters::Service>(&format!("{svc}/set_parameters"), QosProfile::default()) {
                            Ok(c) => {
                                set_clients.insert(svc.clone(), c);
                            }
                            Err(e) => {
                                let _ = reply.send(Err(e.to_string()));
                                continue;
                            }
                        }
                    }
                    let req = r2r::rcl_interfaces::srv::SetParameters::Request { parameters: vec![r2r::rcl_interfaces::msg::Parameter { name, value: pv }] };
                    match set_clients[&svc].request(&req) {
                        Ok(fut) => {
                            sp.spawn_local(async move {
                                let r = match fut.await {
                                    Ok(resp) => match resp.results.first() {
                                        Some(x) if x.successful => Ok(Value::Null),
                                        Some(x) => Err(format!("refused by the node: {}", x.reason)),
                                        None => Err("no result".into()),
                                    },
                                    Err(e) => Err(e.to_string()),
                                };
                                let _ = reply.send(r);
                            })?;
                        }
                        Err(e) => {
                            let _ = reply.send(Err(e.to_string()));
                        }
                    }
                }
            }
        }

        // Every 2 s: subscribe to what the board wants measured, drop what it no longer wants.
        if let (Some(b), true) = (&board, last_scan.elapsed() >= Duration::from_secs(2)) {
            last_scan = Instant::now();
            let (all, mut wanted) = b.wanted_topics();
            if all {
                if let Ok(graph) = node.get_topic_names_and_types() {
                    for (name, types) in graph {
                        let Some(ty) = types.first() else { continue };
                        if ["/rosout", "/parameter_events"].contains(&name.as_str()) || HEAVY_TYPES.contains(&ty.as_str()) || wanted.iter().any(|w| w.0 == name) {
                            continue;
                        }
                        wanted.push((name, ty.clone(), false));
                    }
                }
            }
            let want_names: BTreeSet<&String> = wanted.iter().map(|w| &w.0).collect();
            subs.retain(|name, alive| {
                let keep = want_names.contains(name);
                if !keep {
                    alive.set(false);
                }
                keep
            });
            for (name, ty, latched) in &wanted {
                if subs.contains_key(name) || failed.contains(name) {
                    continue;
                }
                // An empty type (a probe of a topic not seen yet): take it from the graph.
                let ty = if ty.is_empty() {
                    match node.get_topic_names_and_types().ok().and_then(|g| g.get(name).and_then(|t| t.first().cloned())) {
                        Some(t) => t,
                        None => continue,
                    }
                } else {
                    ty.clone()
                };
                b.topics.declare(name, &ty);
                let qos = if *latched { QosProfile::default().reliable().transient_local().keep_last(1) } else { QosProfile::default().best_effort().keep_last(1) };
                let alive = Rc::new(std::cell::Cell::new(true));
                let (t, n, a) = (b.topics.clone(), name.clone(), alive.clone());
                let r = if ty == "std_msgs/msg/String" {
                    node.subscribe_untyped(name, &ty, qos).map(|mut st| {
                        let _ = sp.spawn_local(async move {
                            while let Some(Ok(v)) = st.next().await {
                                if !a.get() {
                                    break;
                                }
                                let s = v.get("data").and_then(|d| d.as_str()).unwrap_or("");
                                t.record(&n, s.len() + 8);
                                t.record_text(&n, s);
                            }
                        });
                    })
                } else if ty == "sensor_msgs/msg/PointCloud2" {
                    // Large messages through r2r's raw subscription arrived as nothing (a 520 KB Mid-360 cloud measured
                    // 0 Hz while it ran at 10 Hz, 2026-12-03); typed subscriptions receive them.
                    node.subscribe::<r2r::sensor_msgs::msg::PointCloud2>(name, qos).map(|mut st| {
                        let _ = sp.spawn_local(async move {
                            while let Some(m) = st.next().await {
                                if !a.get() {
                                    break;
                                }
                                t.record(&n, m.data.len() + 64);
                            }
                        });
                    })
                } else if ty == "sensor_msgs/msg/Image" {
                    node.subscribe::<r2r::sensor_msgs::msg::Image>(name, qos).map(|mut st| {
                        let _ = sp.spawn_local(async move {
                            while let Some(m) = st.next().await {
                                if !a.get() {
                                    break;
                                }
                                t.record(&n, m.data.len() + 64);
                            }
                        });
                    })
                } else if ty == "sensor_msgs/msg/CompressedImage" {
                    node.subscribe::<r2r::sensor_msgs::msg::CompressedImage>(name, qos).map(|mut st| {
                        let _ = sp.spawn_local(async move {
                            while let Some(m) = st.next().await {
                                if !a.get() {
                                    break;
                                }
                                t.record(&n, m.data.len() + 64);
                            }
                        });
                    })
                } else {
                    node.subscribe_raw(name, &ty, qos).map(|mut st| {
                        let _ = sp.spawn_local(async move {
                            while let Some(bytes) = st.next().await {
                                if !a.get() {
                                    break;
                                }
                                t.record(&n, bytes.len());
                            }
                        });
                    })
                };
                match r {
                    Ok(()) => {
                        subs.insert(name.clone(), alive);
                    }
                    Err(e) => {
                        b.event("warn", format!("cannot measure {name} ({ty}): {e}"));
                        failed.insert(name.clone());
                    }
                }
            }
            b.set_subscribed(subs.keys().cloned());
            b.set_unmeasurable(failed.iter().cloned());
        }
        if srv.is_finished() {
            break;
        }
    }
    stop.store(true, Ordering::Relaxed);
    match srv.join() {
        Ok(Err(e)) => Err(e.into()),
        _ => Ok(()),
    }
}
