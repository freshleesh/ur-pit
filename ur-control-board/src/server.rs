//! A small HTTP/1.1 server (std only): the page, a JSON API and a server-sent event stream.
//!
//! | Route | |
//! |---|---|
//! | `GET /` | the board page |
//! | `GET /api/state` | full state (modules, edges, topics, bridge, events) |
//! | `GET /api/stream` | the same state as server-sent events, every 0.5 s |
//! | `GET /api/static` | what does not change: modules, layers, edges, actions (viewers fetch it once) |
//! | `GET /api/lite` | live values only, as events when they change (≤ 1/s), keepalive every 5 s |
//! | `GET /api/impact?op=stop|start&id=M` | what stopping M breaks / what starting M needs |
//! | `POST /api/module/M/start|stop|restart` | `{"token", "with_deps", "cascade"}` |
//! | `GET /api/log/M?n=200` | last output lines of a module |
//! | `POST /api/action/A` | `{"token"}`: publish the action's message |
//! | `POST /api/bridge` | `{"topics": [...]}`: the bridge selection |
//! | `GET /api/ping`, `GET /api/probe?kb=N` | link latency and throughput test |

use crate::board::Board;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const PAGE: &str = include_str!("../ui/index.html");
/// UNICORN Racing brand marks (pitwall/assets/brand), served with the page.
const LOGO: &[u8] = include_bytes!("../../assets/brand/logo_dark_mark.png");
const ICON: &[u8] = include_bytes!("../../assets/brand/app_icon.png");

pub fn serve(board: Arc<Board>, bind: &str, stop: Arc<AtomicBool>) -> std::io::Result<()> {
    let listener = TcpListener::bind(bind)?;
    listener.set_nonblocking(true)?;
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((s, _)) => {
                let b = board.clone();
                let st = stop.clone();
                std::thread::spawn(move || {
                    crate::nice_board_thread();
                    let _ = s.set_nonblocking(false);
                    let _ = handle(s, &b, &st);
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(30)),
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }
    Ok(())
}

struct Req {
    method: String,
    path: String,
    query: Vec<(String, String)>,
    body: Vec<u8>,
    /// The browser accepts gzip (`Accept-Encoding`).
    gzip: bool,
    /// Every header, names in lower case.
    headers: Vec<(String, String)>,
}

impl Req {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

/// Percent-decoding of a query value (`%2Fodom` -> `/odom`, `+` -> space).
fn url_decode(v: &str) -> String {
    let b = v.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() && v.is_char_boundary(i + 1) && v.is_char_boundary(i + 3) => {
                match u8::from_str_radix(&v[i + 1..i + 3], 16) {
                    Ok(x) => {
                        out.push(x);
                        i += 2;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn read_req(s: &mut TcpStream) -> std::io::Result<Option<Req>> {
    s.set_read_timeout(Some(Duration::from_secs(10)))?;
    let mut r = BufReader::new(s.try_clone()?);
    let mut line = String::new();
    if r.read_line(&mut line)? == 0 {
        return Ok(None);
    }
    let mut it = line.split_whitespace();
    let method = it.next().unwrap_or("").to_string();
    let target = it.next().unwrap_or("/").to_string();
    let mut len = 0usize;
    let mut gzip = false;
    let mut headers = Vec::new();
    loop {
        let mut h = String::new();
        if r.read_line(&mut h)? == 0 || h == "\r\n" || h == "\n" {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
            if k.trim().eq_ignore_ascii_case("content-length") {
                len = v.trim().parse().unwrap_or(0).min(1 << 20);
            } else if k.trim().eq_ignore_ascii_case("accept-encoding") {
                gzip = v.contains("gzip");
            }
        }
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    let (path, q) = target.split_once('?').unwrap_or((&target, ""));
    let query = q.split('&').filter(|x| !x.is_empty()).map(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        (url_decode(k), url_decode(v))
    }).collect();
    Ok(Some(Req { method, path: path.to_string(), query, body, gzip, headers }))
}

fn respond(s: &mut TcpStream, code: u16, ctype: &str, body: &[u8]) -> std::io::Result<()> {
    let reason = match code { 200 => "OK", 202 => "Accepted", 400 => "Bad Request", 403 => "Forbidden", 404 => "Not Found", _ => "Error" };
    write!(s, "HTTP/1.1 {code} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", body.len())?;
    s.write_all(body)
}

/// The built web viewer (`web/dist`), when `UR_PIT_WEB_DIR` names it. Without it the board serves
/// its own single-page UI.
fn web_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("UR_PIT_WEB_DIR").map(std::path::PathBuf::from).filter(|p| p.join("index.html").is_file())
}

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "webmanifest" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Serves a file of the web build. Hashed files under `assets/` are cached for good; a
/// precompressed `<file>.gz` is sent when the browser accepts gzip. Unknown paths that are not
/// files get `index.html` (client-side routes). `None` when the path escapes the folder.
fn serve_web(s: &mut TcpStream, dir: &std::path::Path, path: &str, gzip: bool) -> Option<std::io::Result<()>> {
    let rel = path.trim_start_matches('/');
    if rel.split('/').any(|c| c == ".." || c.starts_with('.')) {
        return None;
    }
    let mut file = dir.join(if rel.is_empty() { "index.html" } else { rel });
    if !file.is_file() {
        file = dir.join("index.html");
    }
    let name = file.to_string_lossy().to_string();
    let cache = if rel.starts_with("assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    let gz = std::path::PathBuf::from(format!("{name}.gz"));
    let (body, enc) = if gzip && gz.is_file() {
        (std::fs::read(&gz).ok()?, Some("gzip"))
    } else {
        (std::fs::read(&file).ok()?, None)
    };
    Some((|| {
        write!(s, "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: {cache}\r\n{}Connection: close\r\n\r\n",
               mime(&name), body.len(), enc.map_or(String::new(), |e| format!("Content-Encoding: {e}\r\nVary: Accept-Encoding\r\n")))?;
        s.write_all(&body)
    })())
}

fn json_resp(s: &mut TcpStream, code: u16, v: &Value) -> std::io::Result<()> {
    respond(s, code, "application/json", v.to_string().as_bytes())
}

/// How the browser reached the board (DESIGN_V2 §2): `LOCAL` (same computer), `HOTSPOT` (the
/// car's own WiFi, NetworkManager's shared network 10.42.0.0/24) or `LAN` (a router).
fn link_kind(s: &TcpStream) -> &'static str {
    let peer = s.peer_addr().map(|a| a.ip());
    let local = s.local_addr().map(|a| a.ip());
    match (peer, local) {
        (Ok(p), _) if p.is_loopback() => "LOCAL",
        (_, Ok(std::net::IpAddr::V4(l))) if l.octets()[..3] == [10, 42, 0] => "HOTSPOT",
        _ => "LAN",
    }
}

/// Live streams (SSE) open now. Each costs a little WiFi; the cap is the manifest's
/// `bridge.max_viewers` (default 2) plus one spare for a reconnecting browser.
static STREAMS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn max_streams(b: &Board) -> usize {
    b.manifest().bridge.as_ref().and_then(|x| x["max_viewers"].as_u64()).unwrap_or(2) as usize + 1
}

struct StreamGuard;
impl StreamGuard {
    fn new() -> Self {
        STREAMS.fetch_add(1, Ordering::Relaxed);
        StreamGuard
    }
}
impl Drop for StreamGuard {
    fn drop(&mut self) {
        STREAMS.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Runs `ros2 <args>` (the board's environment: ROS sourced, the car's DDS settings), up to 10 s.
fn ros2_cli(args: &[&str]) -> Result<String, String> {
    let mut child = std::process::Command::new("ros2")
        .args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("ros2: {e}"))?;
    let t0 = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if t0.elapsed() > Duration::from_secs(10) => {
                let _ = child.kill();
                return Err("ros2 did not answer within 10 s".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(e) => return Err(e.to_string()),
        }
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// A ur-pit.yaml draft: one module per node that publishes (its topics as provides), bridge topics guessed by
/// type. Launch lines are left as TODO.
fn draft_manifest(graph: &Value, host: &str) -> String {
    use std::collections::BTreeMap;
    let skip = |t: &str| ["/rosout", "/parameter_events"].contains(&t) || t.starts_with("/ur_pit");
    let mut by_node: BTreeMap<String, Vec<(String, String, bool)>> = BTreeMap::new();
    let mut first_of: BTreeMap<String, String> = BTreeMap::new();
    for t in graph["topics"].as_array().cloned().unwrap_or_default() {
        let name = t["name"].as_str().unwrap_or("").to_string();
        let ty = t["types"][0].as_str().unwrap_or("").to_string();
        if skip(&name) {
            continue;
        }
        first_of.entry(ty.clone()).or_insert(name.clone());
        for p in t["publishers"].as_array().cloned().unwrap_or_default() {
            let node = p["node"].as_str().unwrap_or("").replace("//", "/");
            if node.contains("ur_pit") || node.contains("_ros2cli") {
                continue;
            }
            let latched = p["durability"].as_str() == Some("TransientLocal");
            by_node.entry(node).or_default().push((name.clone(), ty.clone(), latched));
        }
    }
    let id = |n: &str| n.trim_start_matches('/').replace('/', "_");
    let mut y = format!("# ur-pit.yaml draft from the running ROS graph of {host} (ur-pit init). Fill in each launch: with\n# the command that starts the node (several nodes of one launch file can be one module), set layers,\n# requires: (topics a module needs) and the motion_topic, then remove what you do not want on the board.\nboard: {host} · draft\nmode: real\n");
    let motion = by_node.values().flatten().find(|(_, ty, _)| ty.ends_with("AckermannDriveStamped") || ty.ends_with("/Twist")).map(|(n, _, _)| n.clone());
    if let Some(m) = &motion {
        y += &format!("motion_topic: {m}            # the command that moves the car (e-stop zeros it)\n");
    }
    y += "layers:\n  - {id: low_level, name: Low-level}\n  - {id: state, name: State estimation}\n  - {id: planning, name: Planning}\n  - {id: control, name: Control}\n  - {id: tools, name: Tools, aside: true}\nmodules:\n";
    for (node, topics) in &by_node {
        y += &format!("  - id: {}\n    name: {node}\n    layer: low_level\n    nodes: [{}]\n    launch: [TODO]\n    provides:\n", id(node), node.rsplit('/').next().unwrap_or(node));
        for (t, ty, latched) in topics {
            y += &format!("      - {{topic: {t}, type: {ty}{}}}\n", if *latched { ", latched: true" } else { "" });
        }
    }
    y += "bridge:\n  ws_port: 7401\n  topics:\n";
    for (key, ty) in [("ego_odom", "nav_msgs/msg/Odometry"), ("scan", "sensor_msgs/msg/LaserScan"), ("map", "nav_msgs/msg/OccupancyGrid"), ("pointcloud3d", "sensor_msgs/msg/PointCloud2"), ("cmd_applied", "ackermann_msgs/msg/AckermannDriveStamped")] {
        if let Some(t) = first_of.get(ty) {
            y += &format!("    {key}: {t}\n");
        }
    }
    let paths: Vec<&String> = first_of.iter().filter(|(ty, _)| ty.ends_with("/Path")).map(|(_, t)| t).collect();
    let all_paths: Vec<String> = graph["topics"].as_array().cloned().unwrap_or_default().iter().filter(|t| t["types"][0].as_str().is_some_and(|x| x.ends_with("/Path")) && !skip(t["name"].as_str().unwrap_or(""))).filter_map(|t| t["name"].as_str().map(String::from)).collect();
    let markers: Vec<String> = graph["topics"].as_array().cloned().unwrap_or_default().iter().filter(|t| t["types"][0].as_str().is_some_and(|x| x.ends_with("/MarkerArray"))).filter_map(|t| t["name"].as_str().map(String::from)).collect();
    if !paths.is_empty() {
        y += &format!("    overlay_paths: [{}]\n", all_paths.join(", "));
    }
    if !markers.is_empty() {
        y += &format!("    overlay_markers: [{}]\n", markers.join(", "));
    }
    y
}

fn preset_path(b: &Board, name: &str) -> Result<std::path::PathBuf, String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) || name.starts_with('.') {
        return Err("preset names use letters, digits, - _ .".into());
    }
    Ok(b.presets_dir().join(format!("{name}.yaml")))
}

/// `{node: {param: value}}` from a preset file (`{node: {ros__parameters: {...}}}`).
fn preset_read(b: &Board, name: &str) -> Result<Value, String> {
    let p = preset_path(b, name)?;
    let y: serde_yaml::Value = serde_yaml::from_str(&std::fs::read_to_string(&p).map_err(|e| format!("{}: {e}", p.display()))?).map_err(|e| e.to_string())?;
    let j: Value = serde_json::to_value(y).map_err(|e| e.to_string())?;
    let mut out = serde_json::Map::new();
    for (node, v) in j.as_object().cloned().unwrap_or_default() {
        out.insert(node, v["ros__parameters"].clone());
    }
    Ok(Value::Object(out))
}

fn preset_write(b: &Board, name: &str, params: &Value) -> Result<String, String> {
    let p = preset_path(b, name)?;
    let obj = params.as_object().ok_or("params must be {node: {param: value}}")?;
    let mut file = serde_json::Map::new();
    for (node, ps) in obj {
        file.insert(format!("/{}", node.trim_start_matches('/')), json!({"ros__parameters": ps}));
    }
    std::fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
    let text = serde_yaml::to_string(&Value::Object(file)).map_err(|e| e.to_string())?;
    std::fs::write(&p, format!("# ur-pit parameter preset; also loads with: ros2 param load <node> {name}.yaml\n{text}")).map_err(|e| e.to_string())?;
    Ok(p.display().to_string())
}

/// ROS ParameterValue (rcl_interfaces) from a JSON value.
fn param_value(v: &Value) -> Value {
    match v {
        Value::Bool(x) => json!({"type": 1, "bool_value": x}),
        Value::Number(n) if n.is_i64() || n.is_u64() => json!({"type": 2, "integer_value": n.as_i64().unwrap_or(0)}),
        Value::Number(n) => json!({"type": 3, "double_value": n.as_f64().unwrap_or(0.0)}),
        Value::String(x) => json!({"type": 4, "string_value": x}),
        Value::Array(a) if a.iter().all(|x| x.is_boolean()) => json!({"type": 6, "bool_array_value": a}),
        Value::Array(a) if a.iter().all(|x| x.is_i64()) => json!({"type": 7, "integer_array_value": a}),
        Value::Array(a) if a.iter().all(|x| x.is_number()) => json!({"type": 8, "double_array_value": a}),
        Value::Array(a) => json!({"type": 9, "string_array_value": a.iter().map(|x| x.as_str().map(String::from).unwrap_or_else(|| x.to_string())).collect::<Vec<_>>()}),
        _ => json!({"type": 0}),
    }
}

fn preset_apply(b: &Board, name: &str) -> Result<Value, String> {
    let w = b.ros_window().ok_or("no ROS window on this board")?;
    let params = preset_read(b, name)?;
    let mut applied = serde_json::Map::new();
    for (node, ps) in params.as_object().cloned().unwrap_or_default() {
        let ps = ps.as_object().cloned().unwrap_or_default();
        let names: Vec<String> = ps.keys().cloned().collect();
        b.param_change_ok(&node, &names)?;
        let req = json!({"parameters": ps.iter().map(|(k, v)| json!({"name": k, "value": param_value(v)})).collect::<Vec<_>>()});
        let r = w.call(&format!("{node}/set_parameters"), "rcl_interfaces/srv/SetParameters", req, Duration::from_secs(5))?;
        applied.insert(node.clone(), r["results"].clone());
    }
    b.event("info", format!("preset {name} applied"));
    Ok(Value::Object(applied))
}

/// Topics watched through the ROS window right now (each is one subscription on the car).
static WATCHES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
const MAX_WATCHES: usize = 12;

fn handle(mut s: TcpStream, b: &Arc<Board>, stop: &AtomicBool) -> std::io::Result<()> {
    let Some(req) = read_req(&mut s)? else { return Ok(()) };
    let q = |k: &str| req.query.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone());
    let parts: Vec<&str> = req.path.trim_matches('/').split('/').collect();
    let token_ok = |body: &Value| b.check_token(body["token"].as_str().unwrap_or(""));
    if req.method == "GET" && matches!(parts.as_slice(), ["api", "lite"] | ["api", "stream"]) && STREAMS.load(Ordering::Relaxed) >= max_streams(b) {
        return json_resp(&mut s, 503, &json!({"ok": false, "error": format!("too many viewers (at most {})", max_streams(b) - 1)}));
    }
    // Race lock: only stopping, logging in/out and unlocking go through (and reading, which changes nothing).
    let changes = req.method == "POST" || matches!(parts.as_slice(), ["api", "term"]);
    let allowed = matches!(parts.as_slice(), ["api", "estop"] | ["api", "login"] | ["api", "logout"] | ["api", "lock"] | ["api", "ping"] | ["api", "probe"]);
    if changes && !allowed && b.locked() {
        return json_resp(&mut s, 423, &json!({"ok": false, "error": "race lock is on: only E-STOP works (unlock on the board first)"}));
    }
    match (req.method.as_str(), parts.as_slice()) {
        ("POST", ["api", "planner", action]) => {
            let mut body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            // Never pass session credentials to a subprocess or its stored job request.
            if let Some(o) = body.as_object_mut() { o.remove("token"); o.remove("_apply_authorized"); }
            match b.planner(action, body) {
                Ok(v) => json_resp(&mut s, 200, &v),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "tools", id]) => {
            // {"token", "inputs": {...}}: runs a map tool; answers when it ends (up to its timeout).
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            match b.run_tool(id, &body["inputs"]) {
                Ok(v) => json_resp(&mut s, 200, &v),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "tune_lock"]) => {
            // {"token", "on": bool}: parameters cannot change while on (kept across restarts with state_file).
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            b.set_tune_lock(body["on"].as_bool().unwrap_or(true));
            json_resp(&mut s, 200, &json!({"ok": true, "tune_locked": b.tune_locked()}))
        }
        ("POST", ["api", "presets", name, "delete"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match preset_path(b, name).and_then(|p| std::fs::remove_file(&p).map_err(|e| format!("{}: {e}", p.display()))) {
                Ok(()) => {
                    b.event("info", format!("preset {name} deleted"));
                    json_resp(&mut s, 200, &json!({"ok": true}))
                }
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "lock"]) => {
            // {"token", "on": bool}. Unlocking needs a login like locking.
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            match b.set_lock(body["on"].as_bool().unwrap_or(true)) {
                Ok(()) => json_resp(&mut s, 200, &json!({"ok": true, "locked": b.locked()})),
                Err(e) => json_resp(&mut s, 500, &json!({"ok": false, "error": e})),
            }
        }
        ("GET", p) if p.first() != Some(&"api") && p != ["ca.crt"] && web_dir().is_some() => {
            let dir = web_dir().unwrap();
            match serve_web(&mut s, &dir, &req.path, req.gzip) {
                Some(r) => r,
                None => respond(&mut s, 404, "text/plain", b"not found"),
            }
        }
        ("GET", [""]) | ("GET", ["index.html"]) => respond(&mut s, 200, "text/html; charset=utf-8", PAGE.as_bytes()),
        ("GET", ["api", "maps"]) => json_resp(&mut s, 200, &b.maps()),
        ("GET", ["api", "recordings"]) => json_resp(&mut s, 200, &b.recordings()),
        ("GET", ["api", "recordings", name]) => {
            let bad = name.contains("..") || name.contains('/') || name.starts_with('.') || !name.ends_with(".urtel");
            match (bad, b.recordings_dir()) {
                (false, Some(d)) => match std::fs::read(d.join(name)) {
                    Ok(bytes) => {
                        write!(s, "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"{name}\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len())?;
                        s.write_all(&bytes)
                    }
                    Err(_) => json_resp(&mut s, 404, &json!({"ok": false, "error": "no such recording"})),
                },
                _ => json_resp(&mut s, 400, &json!({"ok": false, "error": "bad recording name"})),
            }
        }
        ("GET", ["api", "topics"]) => json_resp(&mut s, 200, &b.topics_info()),
        ("POST", ["api", "topics", "probe"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            let topic = body["topic"].as_str().unwrap_or("").to_string();
            if !topic.starts_with('/') {
                return json_resp(&mut s, 400, &json!({"ok": false, "error": "topic must start with /"}));
            }
            json_resp(&mut s, 200, &b.probe(&topic, body["duration_s"].as_f64().unwrap_or(2.0)))
        }
        ("GET", ["api", "bridge", "channels"]) => json_resp(&mut s, 200, &json!({"channels": b.channels()})),
        ("POST", ["api", "bridge", "channels"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match b.set_channels(body["channels"].clone()) {
                Ok(()) => json_resp(&mut s, 200, &json!({"ok": true})),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("GET", ["api", "params"]) => json_resp(&mut s, 200, &b.params()),
        ("POST", ["api", "params"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            let ups: Vec<(String, Value)> = body["updates"].as_array().cloned().unwrap_or_default().iter()
                .map(|u| (u["id"].as_str().unwrap_or("").to_string(), u["value"].clone())).collect();
            match b.set_params(&ups) {
                Ok(v) => json_resp(&mut s, 200, &v),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "params", "save"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match b.save_params() {
                Ok(v) => json_resp(&mut s, 200, &v),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("GET", ["logo.png"]) => respond(&mut s, 200, "image/png", LOGO),
        ("GET", ["favicon.png"]) | ("GET", ["favicon.ico"]) => respond(&mut s, 200, "image/png", ICON),
        ("GET", ["api", "state"]) => json_resp(&mut s, 200, &b.state(true)),
        ("GET", ["api", "manifest"]) => json_resp(&mut s, 200, &serde_json::to_value(&*b.manifest()).unwrap_or_default()),
        ("GET", ["api", "stream"]) => {
            let _g = StreamGuard::new();
            write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: keep-alive\r\n\r\n")?;
            while !stop.load(Ordering::Relaxed) {
                let st = b.state(true);
                write!(s, "data: {}\n\n", st)?;
                s.flush()?;
                std::thread::sleep(Duration::from_millis(500));
            }
            Ok(())
        }
        // ---- ROS window (inspector): graph, live messages while watched, service calls ----
        ("GET", ["api", "ros", "graph"]) => {
            if !b.view_ok(&q("token").unwrap_or_default()) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            match b.ros_window().map(|w| w.graph()) {
                Some(Ok(v)) => json_resp(&mut s, 200, &v),
                Some(Err(e)) => json_resp(&mut s, 500, &json!({"ok": false, "error": e})),
                None => json_resp(&mut s, 503, &json!({"ok": false, "error": "no ROS window on this board"})),
            }
        }
        ("GET", ["api", "ros", "watch"]) => {
            if !b.view_ok(&q("token").unwrap_or_default()) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            let topic = q("topic").unwrap_or_default();
            // 0 = every message (logs, diagnostics); otherwise at most hz per second
            let hz = q("hz").and_then(|v| v.parse::<f64>().ok()).unwrap_or(5.0);
            let hz = if hz <= 0.0 { 0.0 } else { hz.clamp(0.1, 50.0) };
            let limit: usize = q("arrays").and_then(|v| v.parse().ok()).unwrap_or(64);
            if WATCHES.fetch_add(1, Ordering::SeqCst) >= MAX_WATCHES {
                WATCHES.fetch_sub(1, Ordering::SeqCst);
                return json_resp(&mut s, 503, &json!({"ok": false, "error": format!("at most {MAX_WATCHES} topics watched at once")}));
            }
            struct Slot;
            impl Drop for Slot {
                fn drop(&mut self) {
                    WATCHES.fetch_sub(1, Ordering::SeqCst);
                }
            }
            let _slot = Slot;
            let rx = match b.ros_window().map(|w| w.watch(&topic, hz, limit)) {
                Some(Ok(rx)) => rx,
                Some(Err(e)) => return json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
                None => return json_resp(&mut s, 503, &json!({"ok": false, "error": "no ROS window on this board"})),
            };
            write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: keep-alive\r\n\r\n")?;
            let mut last_keep = Instant::now();
            loop {
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                match rx.recv_timeout(Duration::from_millis(500)) {
                    Ok(v) => {
                        if write!(s, "data: {}\n\n", v).is_err() {
                            break; // the viewer left: dropping rx ends the subscription
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if last_keep.elapsed() > Duration::from_secs(5) {
                            last_keep = Instant::now();
                            if s.write_all(b": keepalive\n\n").is_err() {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            Ok(())
        }
        // ---- ros2 CLI on demand (graph details r2r does not expose): fixed commands, checked arguments ----
        ("GET", ["api", "ros", "cli"]) => {
            if !b.view_ok(&q("token").unwrap_or_default()) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            let arg = q("arg").unwrap_or_default();
            let safe = !arg.is_empty() && arg.chars().all(|c| c.is_ascii_alphanumeric() || "/_~".contains(c));
            let args: Vec<&str> = match q("cmd").as_deref() {
                Some("nodes") => vec!["node", "list"],
                Some("node_info") if safe => vec!["node", "info", &arg],
                Some("services") => vec!["service", "list", "-t"],
                Some("proto") if safe => vec!["interface", "proto", &arg],
                _ => return json_resp(&mut s, 400, &json!({"ok": false, "error": "cmd: nodes | node_info&arg=/node | services | proto&arg=pkg/srv/Type"})),
            };
            match ros2_cli(&args) {
                Ok(out) => json_resp(&mut s, 200, &json!({"ok": true, "out": out})),
                Err(e) => json_resp(&mut s, 500, &json!({"ok": false, "error": e})),
            }
        }
        // ---- map tools publish goals / waypoints: geometry types only, never a drive command ----
        ("POST", ["api", "ros", "publish"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            let (topic, ty) = (body["topic"].as_str().unwrap_or(""), body["type"].as_str().unwrap_or(""));
            const ALLOWED: [&str; 4] = ["geometry_msgs/msg/PoseStamped", "geometry_msgs/msg/PointStamped", "geometry_msgs/msg/PoseArray", "nav_msgs/msg/Path"];
            let motion = b.manifest().motion_topic.clone().unwrap_or_default();
            let low = topic.to_ascii_lowercase();
            if !ALLOWED.contains(&ty) || topic.is_empty() || topic == motion || low.contains("cmd") || low.contains("ackermann") {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": format!("map tools publish only {} and never on drive-command topics", ALLOWED.join(", "))}));
            }
            match b.ros_window().map(|w| w.publish(topic, ty, body["msg"].clone())) {
                Some(Ok(())) => {
                    b.event("info", format!("published {ty} on {topic}"));
                    json_resp(&mut s, 200, &json!({"ok": true}))
                }
                Some(Err(e)) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
                None => json_resp(&mut s, 503, &json!({"ok": false, "error": "no ROS window on this board"})),
            }
        }
        // ---- camera: MJPEG (multipart/x-mixed-replace), an <img> plays it; one subscription while open ----
        ("GET", ["api", "ros", "image"]) => {
            if !b.view_ok(&q("token").unwrap_or_default()) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            let topic = q("topic").unwrap_or_default();
            let hz = q("hz").and_then(|v| v.parse::<f64>().ok()).unwrap_or(5.0).clamp(0.5, 15.0);
            if WATCHES.fetch_add(1, Ordering::SeqCst) >= MAX_WATCHES {
                WATCHES.fetch_sub(1, Ordering::SeqCst);
                return json_resp(&mut s, 503, &json!({"ok": false, "error": "too many watches"}));
            }
            struct Slot;
            impl Drop for Slot {
                fn drop(&mut self) {
                    WATCHES.fetch_sub(1, Ordering::SeqCst);
                }
            }
            let _slot = Slot;
            let rx = match b.ros_window().map(|w| w.image(&topic, hz)) {
                Some(Ok(rx)) => rx,
                Some(Err(e)) => return json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
                None => return json_resp(&mut s, 503, &json!({"ok": false, "error": "no ROS window on this board"})),
            };
            write!(s, "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=urpitframe\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")?;
            loop {
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                match rx.recv_timeout(Duration::from_secs(1)) {
                    Ok(jpg) => {
                        let head = format!("--urpitframe\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n", jpg.len());
                        if s.write_all(head.as_bytes()).and_then(|_| s.write_all(&jpg)).and_then(|_| s.write_all(b"\r\n")).is_err() {
                            break;
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(_) => break,
                }
            }
            Ok(())
        }
        ("POST", ["api", "ros", "call"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            let (Some(svc), Some(ty)) = (body["service"].as_str(), body["type"].as_str()) else {
                return json_resp(&mut s, 400, &json!({"ok": false, "error": "service and type are required"}));
            };
            // Parameter changes through the generic call obey the same rule as the parameter screen.
            if let Some(node) = svc.strip_suffix("/set_parameters").or_else(|| svc.strip_suffix("/set_parameters_atomically")) {
                let names: Vec<String> = body["request"]["parameters"].as_array().map(|a| a.iter().filter_map(|p| p["name"].as_str().map(String::from)).collect()).unwrap_or_default();
                if let Err(e) = b.param_change_ok(node, &names) {
                    return json_resp(&mut s, 403, &json!({"ok": false, "error": e}));
                }
            }
            match b.ros_window().map(|w| w.call(svc, ty, body["request"].clone(), Duration::from_secs(5))) {
                Some(Ok(v)) => {
                    b.event("info", format!("service call {svc} ({ty})"));
                    json_resp(&mut s, 200, &json!({"ok": true, "response": v}))
                }
                Some(Err(e)) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
                None => json_resp(&mut s, 503, &json!({"ok": false, "error": "no ROS window on this board"})),
            }
        }
        // ---- parameter presets: <presets_dir>/<name>.yaml in `ros2 param load` format ----
        ("GET", ["api", "presets"]) => {
            if !b.view_ok(&q("token").unwrap_or_default()) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            let dir = b.presets_dir();
            let mut names: Vec<String> = std::fs::read_dir(&dir).map(|rd| rd.flatten().filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".yaml")).map(String::from)).collect()).unwrap_or_default();
            names.sort();
            json_resp(&mut s, 200, &json!({"dir": dir, "presets": names}))
        }
        ("GET", ["api", "presets", name]) => {
            if !b.view_ok(&q("token").unwrap_or_default()) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            match preset_read(b, name) {
                Ok(v) => json_resp(&mut s, 200, &json!({"name": name, "params": v})),
                Err(e) => json_resp(&mut s, 404, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "presets", name]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match preset_write(b, name, &body["params"]) {
                Ok(p) => {
                    b.event("info", format!("preset {name} saved"));
                    json_resp(&mut s, 200, &json!({"ok": true, "file": p}))
                }
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "presets", name, "apply"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match preset_apply(b, name) {
                Ok(v) => json_resp(&mut s, 200, &json!({"ok": true, "applied": v})),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        // ---- ROS bags on the car ----
        ("GET", ["api", "bags"]) => {
            if !b.view_ok(&q("token").unwrap_or_default()) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            json_resp(&mut s, 200, &b.bags.list(&b.bags_dir()))
        }
        ("POST", ["api", "bags", "start"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            let topics: Vec<String> = body["topics"].as_array().map(|a| a.iter().filter_map(|t| t.as_str().map(String::from)).collect()).unwrap_or_default();
            let name = body["name"].as_str().map(String::from).unwrap_or_else(|| format!("bag_{}", SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)));
            // every topic unless the request lists topics and sets "all": false (2026-12-08: the default records all)
            let all = body["all"].as_bool().unwrap_or(topics.is_empty());
            match b.bags.start(&b.bags_dir(), &name, &topics, all) {
                Ok(path) => {
                    let what = if all { "all topics".to_string() } else { format!("{} topics", topics.len()) };
                    b.event("info", format!("ROS bag {name}: recording {what}"));
                    json_resp(&mut s, 200, &json!({"ok": true, "name": name, "path": path}))
                }
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "bags", "stop"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match b.bags.stop() {
                Ok(v) => {
                    b.event("info", format!("ROS bag {} stopped", v["name"].as_str().unwrap_or("")));
                    json_resp(&mut s, 200, &json!({"ok": true, "stopped": v}))
                }
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "bags", name, "delete"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match b.bags.delete(&b.bags_dir(), name) {
                Ok(()) => {
                    b.event("info", format!("ROS bag {name} deleted"));
                    json_resp(&mut s, 200, &json!({"ok": true}))
                }
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("GET", [kind @ ("bags" | "maps"), name, "download"]) | ("GET", ["api", kind @ ("bags" | "maps"), name, "download"]) => {
            if !b.view_ok(&q("token").unwrap_or_default()) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            let parent = if *kind == "bags" { Some(b.bags_dir()) } else { b.maps_path() };
            let Some(parent) = parent else { return json_resp(&mut s, 404, &json!({"ok": false, "error": "no maps_dir on this car"})) };
            match crate::bags::tar_of(&parent, name) {
                Ok(mut child) => {
                    write!(s, "HTTP/1.1 200 OK\r\nContent-Type: application/x-tar\r\nContent-Disposition: attachment; filename=\"{name}.tar\"\r\nConnection: close\r\n\r\n")?;
                    if let Some(mut out) = child.stdout.take() {
                        let _ = std::io::copy(&mut out, &mut s);
                    }
                    let _ = child.wait();
                    Ok(())
                }
                Err(e) => json_resp(&mut s, 404, &json!({"ok": false, "error": e})),
            }
        }
        // ---- a manifest draft from the running ROS graph (ur-pit init) ----
        ("GET", ["api", "init"]) => {
            if !b.view_ok(&q("token").unwrap_or_default()) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "log in first"}));
            }
            match b.ros_window().map(|w| w.graph()) {
                Some(Ok(g)) => respond(&mut s, 200, "text/yaml; charset=utf-8", draft_manifest(&g, &b.host).as_bytes()),
                Some(Err(e)) => json_resp(&mut s, 500, &json!({"ok": false, "error": e})),
                None => json_resp(&mut s, 503, &json!({"ok": false, "error": "no ROS window on this board"})),
            }
        }
        ("POST", ["api", "reload"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            if !token_ok(&body) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match b.reload() {
                Ok(v) => json_resp(&mut s, 200, &json!({"ok": true, "reload": v})),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("GET", ["api", "term"]) => {
            let loopback = s.peer_addr().map(|a| a.ip().is_loopback()).unwrap_or(false);
            if let Err(e) = crate::terminal::transport_ok(loopback, req.header("x-ur-https") == Some("1")) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": e}));
            }
            let Some(key) = req.header("sec-websocket-key") else {
                return json_resp(&mut s, 400, &json!({"ok": false, "error": "WebSocket upgrade expected"}));
            };
            write!(s, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
                   ur_telemetry::ws::accept_key(key))?;
            let who = req.header("x-forwarded-for").map(String::from)
                .unwrap_or_else(|| s.peer_addr().map(|a| a.ip().to_string()).unwrap_or_default());
            let bb = b.clone();
            crate::terminal::serve(s, |t| b.check_token(t), move |lvl, msg| bb.event(lvl, msg), who)
        }
        ("GET", ["ca.crt"]) => match crate::ca_cert_file().and_then(|f| std::fs::read(f).ok()) {
            Some(pem) => {
                write!(s, "HTTP/1.1 200 OK\r\nContent-Type: application/x-x509-ca-cert\r\nContent-Disposition: attachment; filename=\"ur-pit-{}-ca.crt\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                       b.manifest().board.split_whitespace().next().unwrap_or("car"), pem.len())?;
                s.write_all(&pem)
            }
            None => json_resp(&mut s, 404, &json!({"ok": false, "error": "no HTTPS CA on this car"})),
        },
        ("GET", ["api", "static"]) => {
            let mut v = b.static_info();
            if let (Some(o), Value::Object(extra)) = (v.as_object_mut(), b.static_v2()) {
                o.extend(extra);
                o.insert("link_kind".into(), json!(link_kind(&s)));
            }
            json_resp(&mut s, 200, &v)
        }
        ("GET", ["api", "snapshot"]) => json_resp(&mut s, 200, &b.snapshot()),
        // Password login (auth.rs): a nonce, then HMAC-SHA256(password, nonce) -> a session.
        ("GET", ["api", "login"]) => json_resp(&mut s, 200, &json!({"enabled": b.auth.enabled(), "nonce": b.auth.challenge()})),
        ("POST", ["api", "login"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            match b.auth.login(body["nonce"].as_str().unwrap_or(""), body["proof"].as_str().unwrap_or("")) {
                Ok((session, ttl)) => {
                    b.event("info", "login".into());
                    json_resp(&mut s, 200, &json!({"ok": true, "session": session, "expires_s": ttl}))
                }
                Err(e) => {
                    b.event("warn", format!("login refused: {e}"));
                    json_resp(&mut s, 403, &json!({"ok": false, "error": e}))
                }
            }
        }
        ("POST", ["api", "logout"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            b.auth.logout(body["token"].as_str().unwrap_or(""));
            json_resp(&mut s, 200, &json!({"ok": true}))
        }
        ("GET", ["api", "vars"]) => json_resp(&mut s, 200, &json!({"vars": b.public_vars(&b.manifest())})),
        ("POST", ["api", "vars"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !b.check_token(body["token"].as_str().unwrap_or("")) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            let vars: std::collections::BTreeMap<String, String> = body["vars"].as_object().map(|o| {
                o.iter().map(|(k, v)| (k.clone(), v.as_str().map(String::from).unwrap_or_else(|| v.to_string()))).collect()
            }).unwrap_or_default();
            match b.set_vars(&vars, body["restart_affected"].as_bool().unwrap_or(true)) {
                Ok(v) => json_resp(&mut s, 200, &v),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "slot", slot, "select"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !b.check_token(body["token"].as_str().unwrap_or("")) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match b.select_slot(slot, body["variant"].as_str().unwrap_or("")) {
                Ok(v) => json_resp(&mut s, 200, &v),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "estop"]) => {
            // Tier 2, but never refused for a read-only board: stopping is always allowed with the token.
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !b.check_token(body["token"].as_str().unwrap_or("")) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match b.estop() {
                Ok(v) => json_resp(&mut s, 200, &v),
                Err(e) => json_resp(&mut s, 500, &json!({"ok": false, "error": e})),
            }
        }
        ("GET", ["api", "lite"]) => {
            let _g = StreamGuard::new();
            // Low-bandwidth stream for viewers on a radio link: an event only when the live
            // values change (checked once a second), and a 3-byte keepalive every 5 s.
            write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: keep-alive\r\n\r\n")?;
            let mut last = String::new();
            let mut quiet = 0u32;
            while !stop.load(Ordering::Relaxed) {
                let mut lv = b.lite();
                lv["link_kind"] = json!(link_kind(&s));
                let now = lv.to_string();
                if now != last {
                    write!(s, "data: {now}\n\n")?;
                    last = now;
                    quiet = 0;
                } else {
                    quiet += 1;
                    if quiet >= 5 {
                        write!(s, ":\n\n")?;
                        quiet = 0;
                    }
                }
                s.flush()?;
                std::thread::sleep(Duration::from_millis(1000));
            }
            Ok(())
        }
        ("GET", ["api", "impact"]) => {
            let id = q("id").unwrap_or_default();
            let op = q("op").unwrap_or_else(|| "stop".into());
            json_resp(&mut s, 200, &b.impact(&op, &id))
        }
        ("GET", ["api", "log", id]) => {
            let n = q("n").and_then(|v| v.parse().ok()).unwrap_or(200);
            json_resp(&mut s, 200, &json!({"id": id, "lines": b.sup.log(id, n)}))
        }
        ("POST", ["api", "module", id, op]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            if !b.check_token(body["token"].as_str().unwrap_or("")) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match b.command(id, op, body["with_deps"].as_bool().unwrap_or(false), body["cascade"].as_bool().unwrap_or(false)) {
                Ok(()) => json_resp(&mut s, 202, &json!({"ok": true})),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "action", id]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            // Tier observe needs no token; operate and actuate do.
            if b.action_tier(id).as_deref() != Some("observe") && !b.check_token(body["token"].as_str().unwrap_or("")) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match b.action(id, body["hold"].as_bool()) {
                Ok(v) => json_resp(&mut s, 200, &v),
                Err(e) => json_resp(&mut s, 400, &json!({"ok": false, "error": e})),
            }
        }
        ("POST", ["api", "bridge"]) => {
            let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
            let topics: Vec<String> = body["topics"].as_array().cloned().unwrap_or_default()
                .iter().filter_map(|v| v.as_str().map(String::from)).collect();
            b.set_bridge(topics);
            json_resp(&mut s, 200, &json!({"ok": true}))
        }
        ("GET", ["api", "ping"]) => {
            let t = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
            json_resp(&mut s, 200, &json!({"t": t}))
        }
        ("GET", ["api", "probe"]) => {
            let kb: usize = q("kb").and_then(|v| v.parse().ok()).unwrap_or(512).min(16 * 1024);
            // Incompressible-looking bytes (no transport compression here anyway).
            let mut x: u32 = 0x9e3779b9;
            let data: Vec<u8> = (0..kb * 1024).map(|_| { x ^= x << 13; x ^= x >> 17; x ^= x << 5; x as u8 }).collect();
            respond(&mut s, 200, "application/octet-stream", &data)
        }
        _ => json_resp(&mut s, 404, &json!({"error": "not found"})),
    }
}

/// Sets the flag on SIGINT/SIGTERM.
pub fn install_signal_flag() -> Arc<AtomicBool> {
    static FLAG: AtomicBool = AtomicBool::new(false);
    extern "C" fn on_signal(_: libc::c_int) {
        FLAG.store(true, Ordering::Relaxed);
    }
    // SAFETY: the handler only stores to an atomic.
    unsafe {
        libc::signal(libc::SIGINT, on_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGTERM, on_signal as *const () as libc::sighandler_t);
    }
    let out = Arc::new(AtomicBool::new(false));
    let o = out.clone();
    std::thread::spawn(move || loop {
        if FLAG.load(Ordering::Relaxed) {
            o.store(true, Ordering::Relaxed);
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    });
    out
}
