//! `ur-pit`: the headless side of ur-pit for people and AI agents (DESIGN_V2 §7.2).
//!
//!   ur-pit watch   --connect HOST[:PORT] [--token T] [--seconds 10] [--channels JSON] [--json]
//!   ur-pit record  --connect HOST[:PORT] --out RUN.urtel [--token T] [--seconds N]
//!   ur-pit rec     start|stop|bookmark --connect HOST[:PORT] --token T [--label L]   (car-side .urtel)
//!   ur-pit info    RUN.urtel [--json]
//!   ur-pit analyze RUN.urtel [--json]
//!
//! `watch` counts what arrives per message kind (rate, bytes); with `--channels` it first sends a
//! `SetChannels` (a partial JSON object merged onto the defaults, e.g. '{"scan":{"enabled":true}}';
//! needs the token). `analyze` summarises a recording: laps, state-machine shares, crashes with
//! the speed trace ±3 s, metrics statistics, parameter / audit events.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};
use ur_telemetry::client::{Client, ClientConfig};
use ur_telemetry::{ChannelConfig, Command, Msg};

fn usage() -> ! {
    eprintln!("{}", include_str!("main.rs").lines().skip(2).take(6).map(|l| l.trim_start_matches("//!")).collect::<Vec<_>>().join("\n"));
    std::process::exit(2)
}

fn kind(m: &Msg) -> &'static str {
    match m {
        Msg::Hello(_) => "hello",
        Msg::Meta(_) => "meta",
        Msg::Track(_) => "track",
        Msg::Map(_) => "map",
        Msg::Car(_) => "car",
        Msg::Stack(_) => "stack",
        Msg::Obstacles(_) => "obstacles",
        Msg::Scan(_) => "scan",
        Msg::Event(_) => "event",
        Msg::Ack(_) => "ack",
        Msg::Pong(_) => "pong",
        Msg::Stats(_) => "stats",
        Msg::Metrics(_) => "metrics",
        Msg::Overlay(_) => "overlay",
        Msg::PointCloud3D(_) => "pointcloud3d",
        Msg::TfHealth(_) => "tf",
    }
}

struct Args {
    rest: Vec<String>,
    opts: BTreeMap<String, String>,
    flags: Vec<String>,
}

fn parse(a: &[String]) -> Args {
    let (mut rest, mut opts, mut flags) = (Vec::new(), BTreeMap::new(), Vec::new());
    let mut it = a.iter().peekable();
    while let Some(x) = it.next() {
        if let Some(k) = x.strip_prefix("--") {
            if k == "json" {
                flags.push(k.to_string());
            } else {
                opts.insert(k.to_string(), it.next().cloned().unwrap_or_else(|| usage()));
            }
        } else {
            rest.push(x.clone());
        }
    }
    Args { rest, opts, flags }
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = a.first() else { usage() };
    let args = parse(&a[1..]);
    let r = match cmd.as_str() {
        "watch" => watch(&args),
        "record" => record(&args),
        "rec" => rec(&args),
        "info" => info(&args),
        "analyze" => analyze(&args),
        _ => usage(),
    };
    if let Err(e) = r {
        eprintln!("ur-pit {cmd}: {e}");
        std::process::exit(1);
    }
}

fn connect(args: &Args, name: &str) -> Result<Client, String> {
    let addr = args.opts.get("connect").ok_or("--connect HOST[:PORT] is required")?.clone();
    Ok(Client::connect(ClientConfig { addr, name: name.into(), token: args.opts.get("token").cloned().unwrap_or_default() }))
}

fn watch(args: &Args) -> Result<(), String> {
    let mut c = connect(args, "ur-pit-watch")?;
    let secs: f64 = args.opts.get("seconds").and_then(|s| s.parse().ok()).unwrap_or(10.0);
    let mut sent_channels = args.opts.get("channels").map(|_| false);
    let start = Instant::now();
    let mut counts: BTreeMap<&str, (u64, u64)> = BTreeMap::new();
    let mut acks = Vec::new();
    let mut extra = json!({});
    while start.elapsed().as_secs_f64() < secs {
        if sent_channels == Some(false) && c.status.lock().unwrap().connected {
            let partial: Value = serde_json::from_str(args.opts.get("channels").unwrap()).map_err(|e| format!("--channels: {e}"))?;
            let mut v = serde_json::to_value(ChannelConfig::default()).unwrap();
            if let (Some(d), Some(p)) = (v.as_object_mut(), partial.as_object()) {
                for (k, f) in p {
                    if let (Some(dd), Some(ff)) = (d.get_mut(k).and_then(|x| x.as_object_mut()), f.as_object()) {
                        for (kk, x) in ff {
                            dd.insert(kk.clone(), x.clone());
                        }
                    }
                }
            }
            let ch: ChannelConfig = serde_json::from_value(v).map_err(|e| format!("--channels: {e}"))?;
            c.command(Command::SetChannels(ch));
            sent_channels = Some(true);
        }
        match c.rx.recv_timeout(Duration::from_millis(100)) {
            Ok(m) => {
                let n = ur_telemetry::encode(&m).len() as u64;
                let e = counts.entry(kind(&m)).or_default();
                e.0 += 1;
                e.1 += n;
                match &m {
                    Msg::Ack(a) => acks.push(json!({"ok": a.ok, "message": a.message})),
                    Msg::PointCloud3D(p) => extra["pointcloud3d_points"] = json!(p.x_mm.len()),
                    Msg::Scan(s) => extra["scan_beams"] = json!(s.ranges_mm.len()),
                    Msg::Car(c) => extra[format!("car_{}", c.car)] = json!({"v": c.vx, "s": c.s, "d": c.d, "target": if c.target_speed.is_nan() { None } else { Some(c.target_speed) }}),
                    Msg::Overlay(o) => extra["overlay_items"] = json!(o.items.len()),
                    Msg::TfHealth(t) => extra["tf_links"] = json!(t.links.iter().map(|l| format!("{}->{}", l.parent, l.child)).collect::<Vec<_>>()),
                    _ => {}
                }
            }
            Err(_) => continue,
        }
    }
    let st = c.status.lock().unwrap().clone();
    let dt = start.elapsed().as_secs_f64();
    let kinds: BTreeMap<&str, Value> = counts.iter().map(|(k, (n, b))| (*k, json!({"count": n, "hz": (*n as f64 / dt * 10.0).round() / 10.0, "kB_s": (*b as f64 / dt / 102.4).round() / 10.0}))).collect();
    let out = json!({"connected": st.connected, "car": st.hello.as_ref().map(|h| h.car.clone()), "rtt_ms": st.rtt.map(|r| (r * 1e4).round() / 10.0),
                     "seconds": dt, "kinds": kinds, "acks": acks, "details": extra, "error": st.last_error});
    if args.flags.iter().any(|f| f == "json") {
        println!("{out}");
    } else {
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
    }
    Ok(())
}

fn record(args: &Args) -> Result<(), String> {
    let c = connect(args, "ur-pit-record")?;
    let out = args.opts.get("out").ok_or("--out RUN.urtel is required")?;
    let secs: f64 = args.opts.get("seconds").and_then(|s| s.parse().ok()).unwrap_or(f64::INFINITY);
    let mut w = ur_telemetry::file::Writer::create(std::path::Path::new(out)).map_err(|e| format!("{out}: {e}"))?;
    let start = Instant::now();
    let mut n = 0u64;
    while start.elapsed().as_secs_f64() < secs {
        if let Ok(m) = c.rx.recv_timeout(Duration::from_millis(200)) {
            if matches!(m, Msg::Hello(_) | Msg::Pong(_) | Msg::Stats(_) | Msg::Ack(_)) {
                continue;
            }
            w.write(&m).map_err(|e| e.to_string())?;
            n += 1;
        }
    }
    w.flush().map_err(|e| e.to_string())?;
    eprintln!("ur-pit record: {n} messages to {out}");
    Ok(())
}

/// Car-side recording control (`RecordControl`): prints the car's answer.
fn rec(args: &Args) -> Result<(), String> {
    let action = args.rest.first().ok_or("start | stop | bookmark")?.clone();
    let mut c = connect(args, "ur-pit-rec")?;
    let t = Instant::now();
    while !c.status.lock().unwrap().connected {
        if t.elapsed() > Duration::from_secs(5) {
            return Err("cannot connect".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    c.command(Command::RecordControl { action, label: args.opts.get("label").cloned().unwrap_or_default() });
    while t.elapsed() < Duration::from_secs(8) {
        if let Ok(Msg::Ack(a)) = c.rx.recv_timeout(Duration::from_millis(200)) {
            println!("{}", json!({"ok": a.ok, "message": a.message}));
            return if a.ok { Ok(()) } else { Err(a.message) };
        }
    }
    Err("no answer from the car".into())
}

fn load(args: &Args) -> Result<(String, Vec<Msg>), String> {
    let f = args.rest.first().ok_or("a .urtel file is required")?.clone();
    let msgs = ur_telemetry::file::read_file(std::path::Path::new(&f)).map_err(|e| format!("{f}: {e}"))?;
    Ok((f, msgs))
}

fn info(args: &Args) -> Result<(), String> {
    let (f, msgs) = load(args)?;
    let mut counts: BTreeMap<&str, u64> = BTreeMap::new();
    for m in &msgs {
        *counts.entry(kind(m)).or_default() += 1;
    }
    let ts: Vec<f64> = msgs.iter().filter_map(|m| m.t()).collect();
    let dur = match (ts.iter().cloned().reduce(f64::min), ts.iter().cloned().reduce(f64::max)) {
        (Some(a), Some(b)) => b - a,
        _ => 0.0,
    };
    let label = msgs.iter().find_map(|m| if let Msg::Meta(x) = m { Some(x.label.clone()) } else { None });
    let out = json!({"file": f, "label": label, "messages": msgs.len(), "duration_s": (dur * 10.0).round() / 10.0, "kinds": counts});
    if args.flags.iter().any(|x| x == "json") {
        println!("{out}");
    } else {
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
    }
    Ok(())
}

fn analyze(args: &Args) -> Result<(), String> {
    let (f, msgs) = load(args)?;
    let t0 = msgs.iter().find_map(|m| m.t()).unwrap_or(0.0);
    // Laps: from lap events (value = lap time).
    let laps: Vec<Value> = msgs.iter().filter_map(|m| match m {
        Msg::Event(e) if e.kind == "lap" => Some(json!({"t": e.t - t0, "car": e.car, "lap_time_s": e.value, "text": e.text})),
        _ => None,
    }).collect();
    // State-machine shares, weighted by time between stack messages.
    let mut shares: BTreeMap<String, f64> = BTreeMap::new();
    let stacks: Vec<(f64, &str)> = msgs.iter().filter_map(|m| if let Msg::Stack(s) = m { Some((s.t, s.state.as_str())) } else { None }).collect();
    for w in stacks.windows(2) {
        *shares.entry(w[0].1.to_string()).or_default() += (w[1].0 - w[0].0).clamp(0.0, 1.0);
    }
    let total: f64 = shares.values().sum::<f64>().max(1e-9);
    let shares: BTreeMap<String, f64> = shares.into_iter().map(|(k, v)| (k, (1000.0 * v / total).round() / 10.0)).collect();
    // Ego trace for windows and speed stats.
    let ego: Vec<(f64, f32, f32)> = msgs.iter().filter_map(|m| if let Msg::Car(c) = m { if c.car != "opp" { Some((c.t, c.vx, c.cmd_speed)) } else { None } } else { None }).collect();
    let crashes: Vec<Value> = msgs.iter().filter_map(|m| match m {
        Msg::Event(e) if e.kind == "collision" || e.text.to_lowercase().contains("crash") || e.text.to_lowercase().contains("collision") => {
            let win: Vec<Value> = ego.iter().filter(|(t, _, _)| (t - e.t).abs() <= 3.0).map(|(t, v, c)| json!([((t - e.t) * 100.0).round() / 100.0, v, c])).collect();
            Some(json!({"t": e.t - t0, "text": e.text, "speed_window_dt_v_cmd": win}))
        }
        _ => None,
    }).collect();
    // Metrics statistics.
    let mut ms: BTreeMap<String, (f64, f64, f64, u64)> = BTreeMap::new();
    for m in &msgs {
        if let Msg::Metrics(x) = m {
            for (k, v) in &x.values {
                let e = ms.entry(k.clone()).or_insert((f64::INFINITY, f64::NEG_INFINITY, 0.0, 0));
                let v = *v as f64;
                e.0 = e.0.min(v);
                e.1 = e.1.max(v);
                e.2 += v;
                e.3 += 1;
            }
        }
    }
    let metrics: BTreeMap<String, Value> = ms.into_iter().map(|(k, (lo, hi, s, n))| (k, json!({"min": lo, "max": hi, "mean": s / n as f64, "n": n}))).collect();
    let changes: Vec<Value> = msgs.iter().filter_map(|m| match m {
        Msg::Event(e) if matches!(e.kind.as_str(), "param" | "audit" | "slot" | "vars" | "estop" | "bookmark" | "record") || e.text.starts_with("{\"kind\"") => Some(json!({"t": e.t - t0, "kind": e.kind, "text": e.text})),
        _ => None,
    }).collect();
    let vmax = ego.iter().map(|x| x.1).fold(0.0f32, f32::max);
    let out = json!({"file": f, "duration_s": msgs.iter().filter_map(|m| m.t()).last().map(|t| t - t0), "laps": laps,
                     "best_lap_s": laps.iter().filter_map(|l| l["lap_time_s"].as_f64()).reduce(f64::min),
                     "state_share_pct": shares, "max_speed_mps": vmax, "crashes": crashes, "metrics": metrics, "changes": changes});
    if args.flags.iter().any(|x| x == "json") {
        println!("{out}");
    } else {
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
    }
    Ok(())
}
