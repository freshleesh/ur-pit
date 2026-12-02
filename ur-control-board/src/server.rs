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
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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
    loop {
        let mut h = String::new();
        if r.read_line(&mut h)? == 0 || h == "\r\n" || h == "\n" {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                len = v.trim().parse().unwrap_or(0).min(1 << 20);
            }
        }
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    let (path, q) = target.split_once('?').unwrap_or((&target, ""));
    let query = q.split('&').filter(|x| !x.is_empty()).map(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        (k.to_string(), v.to_string())
    }).collect();
    Ok(Some(Req { method, path: path.to_string(), query, body }))
}

fn respond(s: &mut TcpStream, code: u16, ctype: &str, body: &[u8]) -> std::io::Result<()> {
    let reason = match code { 200 => "OK", 202 => "Accepted", 400 => "Bad Request", 403 => "Forbidden", 404 => "Not Found", _ => "Error" };
    write!(s, "HTTP/1.1 {code} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", body.len())?;
    s.write_all(body)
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

fn handle(mut s: TcpStream, b: &Arc<Board>, stop: &AtomicBool) -> std::io::Result<()> {
    let Some(req) = read_req(&mut s)? else { return Ok(()) };
    let q = |k: &str| req.query.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone());
    let parts: Vec<&str> = req.path.trim_matches('/').split('/').collect();
    match (req.method.as_str(), parts.as_slice()) {
        ("GET", [""]) | ("GET", ["index.html"]) => respond(&mut s, 200, "text/html; charset=utf-8", PAGE.as_bytes()),
        ("GET", ["logo.png"]) => respond(&mut s, 200, "image/png", LOGO),
        ("GET", ["favicon.png"]) | ("GET", ["favicon.ico"]) => respond(&mut s, 200, "image/png", ICON),
        ("GET", ["api", "state"]) => json_resp(&mut s, 200, &b.state(true)),
        ("GET", ["api", "manifest"]) => json_resp(&mut s, 200, &serde_json::to_value(&*b.manifest()).unwrap_or_default()),
        ("GET", ["api", "stream"]) => {
            write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: keep-alive\r\n\r\n")?;
            while !stop.load(Ordering::Relaxed) {
                let st = b.state(true);
                write!(s, "data: {}\n\n", st)?;
                s.flush()?;
                std::thread::sleep(Duration::from_millis(500));
            }
            Ok(())
        }
        ("GET", ["api", "static"]) => {
            let mut v = b.static_info();
            if let (Some(o), Value::Object(extra)) = (v.as_object_mut(), b.static_v2()) {
                o.extend(extra);
                o.insert("link_kind".into(), json!(link_kind(&s)));
            }
            json_resp(&mut s, 200, &v)
        }
        ("GET", ["api", "snapshot"]) => json_resp(&mut s, 200, &b.snapshot()),
        ("GET", ["api", "vars"]) => json_resp(&mut s, 200, &json!({"vars": b.manifest().vars})),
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
            // Low-bandwidth stream for viewers on a radio link: an event only when the live
            // values change (checked once a second), and a 3-byte keepalive every 5 s.
            write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: keep-alive\r\n\r\n")?;
            let mut last = String::new();
            let mut quiet = 0u32;
            while !stop.load(Ordering::Relaxed) {
                let now = b.lite().to_string();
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
            if !b.check_token(body["token"].as_str().unwrap_or("")) {
                return json_resp(&mut s, 403, &json!({"ok": false, "error": "wrong token"}));
            }
            match b.action(id) {
                Ok(()) => json_resp(&mut s, 200, &json!({"ok": true})),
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
