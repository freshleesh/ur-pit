//! The Control Board tab: the car's modules, their health and the drive chain, with start/stop.
//!
//! The car runs the board service (`ur-control-board`, racestack `ros/control_board.sh`,
//! default port 7600) next to the telemetry bridge. This tab is a separate, optional
//! connection to it, so:
//! - the telemetry stream stays read-only (docs/PITWALL.md) and is not slowed by the board;
//! - the board, this viewer, or the link can die at any time: the stack does not depend on any
//!   of them (docs/CONTROL_BOARD.md), and this tab just shows "offline" and reconnects;
//! - the board's structure (`/api/static`, ~7 kB) is read once per connection, then only live
//!   values arrive (`/api/lite`: events when something changes, about 0.1-0.7 kB/s).

use crate::theme::*;
use egui::epaint::CubicBezierShape;
use egui::{pos2, vec2, Align2, Color32, CornerRadius, Rect, Sense, Stroke, Ui};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Shared {
    stat: Option<Value>,
    lite: Option<Value>,
    online: bool,
    err: String,
    rx_bytes: u64,
    connected_at: Option<Instant>,
    last_rx: Option<Instant>,
    toast: Option<(String, bool, Instant)>,
    /// (op, module id, impact json) waiting for the user's confirmation.
    ask: Option<(String, String, Value)>,
}

pub struct BoardLink {
    pub addr: String,
    token: String,
    sh: Arc<Mutex<Shared>>,
    /// Selected module (detail panel).
    sel: Option<String>,
}

fn http(addr: &str, method: &str, path: &str, body: Option<&Value>, timeout: Duration) -> Result<Value, String> {
    let sa = addr.to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("no address")?;
    let mut s = TcpStream::connect_timeout(&sa, timeout).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(timeout)).ok();
    s.set_write_timeout(Some(timeout)).ok();
    let b = body.map(|v| v.to_string()).unwrap_or_default();
    write!(s, "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len())
        .map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&buf);
    let (head, body) = text.split_once("\r\n\r\n").ok_or("bad reply")?;
    let code: u16 = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    let v: Value = serde_json::from_str(body).unwrap_or(json!({}));
    if code >= 400 {
        return Err(v["error"].as_str().unwrap_or(head.lines().next().unwrap_or("error")).to_string());
    }
    Ok(v)
}

impl BoardLink {
    /// Starts the background connection (it retries forever, with back-off up to 10 s).
    pub fn spawn(addr: String, token: String) -> Self {
        let sh = Arc::new(Mutex::new(Shared::default()));
        let s2 = sh.clone();
        let a2 = addr.clone();
        std::thread::Builder::new()
            .name("control-board".into())
            .spawn(move || {
                let mut backoff = 1.0f64;
                loop {
                    match Self::session(&a2, &s2) {
                        Ok(()) => backoff = 1.0,
                        Err(e) => {
                            let mut g = s2.lock().unwrap();
                            g.online = false;
                            g.err = e;
                        }
                    }
                    std::thread::sleep(Duration::from_secs_f64(backoff));
                    backoff = (backoff * 1.6).min(10.0);
                }
            })
            .ok();
        Self { addr, token, sh, sel: None }
    }

    /// One connection: the structure once, then live values until the stream ends or goes quiet.
    fn session(addr: &str, sh: &Arc<Mutex<Shared>>) -> Result<(), String> {
        let stat = http(addr, "GET", "/api/static", None, Duration::from_secs(4))?;
        {
            let mut g = sh.lock().unwrap();
            g.stat = Some(stat);
            g.connected_at = Some(Instant::now());
        }
        let sa = addr.to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("no address")?;
        let mut s = TcpStream::connect_timeout(&sa, Duration::from_secs(4)).map_err(|e| e.to_string())?;
        // The board sends a keepalive every 5 s: 8 s of silence means the link or the board is gone.
        s.set_read_timeout(Some(Duration::from_secs(8))).ok();
        write!(s, "GET /api/lite HTTP/1.1\r\nHost: {addr}\r\nConnection: keep-alive\r\n\r\n").map_err(|e| e.to_string())?;
        let mut r = BufReader::new(s);
        let mut line = String::new();
        loop {
            line.clear();
            let n = r.read_line(&mut line).map_err(|e| format!("link lost ({e})"))?;
            if n == 0 {
                return Err("board closed the stream".into());
            }
            let mut g = sh.lock().unwrap();
            g.rx_bytes += n as u64;
            g.last_rx = Some(Instant::now());
            if let Some(d) = line.strip_prefix("data: ") {
                if let Ok(v) = serde_json::from_str::<Value>(d) {
                    g.lite = Some(v);
                    g.online = true;
                    g.err.clear();
                }
            }
        }
    }

    /// Asks the board what an operation would do; the answer opens the confirmation dialog.
    fn ask(&self, op: &str, id: &str) {
        let (addr, sh, op, id) = (self.addr.clone(), self.sh.clone(), op.to_string(), id.to_string());
        std::thread::spawn(move || match http(&addr, "GET", &format!("/api/impact?op={op}&id={id}"), None, Duration::from_secs(4)) {
            Ok(v) => {
                // Nothing missing for a start: go ahead without a dialog, as the web board does.
                let now = op == "start" && v["missing"].as_array().is_some_and(|a| a.is_empty());
                sh.lock().unwrap().ask = Some((if now { "start_now".into() } else { op }, id, v));
            }
            Err(e) => sh.lock().unwrap().toast = Some((format!("board: {e}"), true, Instant::now())),
        });
    }

    fn command(&self, path: String, body: Value, label: String) {
        let (addr, sh) = (self.addr.clone(), self.sh.clone());
        let mut body = body;
        body["token"] = json!(self.token);
        std::thread::spawn(move || {
            let r = http(&addr, "POST", &path, Some(&body), Duration::from_secs(6));
            sh.lock().unwrap().toast = Some(match r {
                Ok(_) => (label, false, Instant::now()),
                Err(e) => (e, true, Instant::now()),
            });
        });
    }

    /// Short status for the header tab.
    pub fn summary(&self) -> (Color32, String) {
        let g = self.sh.lock().unwrap();
        if !g.online {
            return (TEXT_FAINT, "offline".into());
        }
        let ok = g.lite.as_ref().and_then(|l| l["mo"]["ok"].as_bool()).unwrap_or(false);
        if ok { (GOOD, "drive chain OK".into()) } else { (BAD, "drive chain broken".into()) }
    }
}

fn health_color(h: &str) -> Color32 {
    match h {
        "running" => GOOD,
        "starting" | "stopping" => ACCENT_BRIGHT,
        "blocked" | "degraded" => TARGET,
        "failed" => BAD,
        "external" => PURPLE,
        _ => TEXT_FAINT,
    }
}

const CARD_H: f32 = 92.0;

/// Draws the tab. `rtt_ms` comes from the telemetry link (no extra measuring traffic).
pub fn show(ui: &mut Ui, link: &mut BoardLink, rtt_ms: Option<f32>) {
    let full = ui.max_rect();
    ui.painter().rect_filled(full, CornerRadius::ZERO, BG);
    let (stat, lite, online, err, rx, conn_at, toast, ask) = {
        let mut g = link.sh.lock().unwrap();
        if g.toast.as_ref().is_some_and(|t| t.2.elapsed() > Duration::from_secs(4)) {
            g.toast = None;
        }
        (g.stat.clone(), g.lite.clone(), g.online, g.err.clone(), g.rx_bytes, g.connected_at, g.toast.clone(), g.ask.take())
    };
    let Some(stat) = stat else {
        ui.painter().text(full.center(), Align2::CENTER_CENTER,
            format!("Control Board offline · {} · retrying\n{}", link.addr, err), body(14.0), TEXT_MUTED);
        return;
    };
    let lite = lite.unwrap_or(json!({"m": []}));
    let live: std::collections::HashMap<String, Value> = lite["m"].as_array().cloned().unwrap_or_default()
        .into_iter().filter_map(|m| m["id"].as_str().map(|i| (i.to_string(), m.clone()))).collect();
    let modules = stat["modules"].as_array().cloned().unwrap_or_default();
    let layers: Vec<Value> = stat["layers"].as_array().cloned().unwrap_or_default()
        .into_iter().filter(|l| !l["aside"].as_bool().unwrap_or(false)
            && modules.iter().any(|m| m["layer"] == l["id"])).collect();
    let aside: Vec<String> = stat["layers"].as_array().cloned().unwrap_or_default().iter()
        .filter(|l| l["aside"].as_bool().unwrap_or(false)).filter_map(|l| l["id"].as_str().map(String::from)).collect();
    let health = |id: &str| -> String {
        if !online { return "offline".into(); }
        live.get(id).and_then(|m| m["h"].as_str()).unwrap_or("stopped").to_string()
    };

    // ---- top strip: mode, drive chain, link, actions
    let strip = Rect::from_min_size(full.min, vec2(full.width(), 46.0));
    let mut x = strip.left() + SP_L;
    let cy = strip.center().y;
    let chip = |ui: &mut Ui, x: &mut f32, text: &str, col: Color32, fill: Color32| {
        let g = ui.painter().layout_no_wrap(text.to_string(), semi(12.5), col);
        let r = Rect::from_min_size(pos2(*x, cy - 14.0), vec2(g.size().x + 22.0, 28.0));
        ui.painter().rect_filled(r, CornerRadius::same(14), fill);
        ui.painter().rect_stroke(r, CornerRadius::same(14), Stroke::new(1.0, col.gamma_multiply(0.6)), egui::StrokeKind::Inside);
        ui.painter().galley(pos2(r.left() + 11.0, cy - g.size().y / 2.0), g, col);
        *x = r.right() + SP_S;
    };
    if let Some(mode) = stat["mode"].as_str() {
        let real = mode == "real";
        chip(ui, &mut x, &mode.to_uppercase(), if real { BAD } else { ACCENT_BRIGHT }, if real { BAD.gamma_multiply(0.18) } else { ACCENT.gamma_multiply(0.35) });
    }
    let ok = lite["mo"]["ok"].as_bool().unwrap_or(false) && online;
    let flowing = lite["mo"]["fl"].as_bool().unwrap_or(false);
    let broken = lite["mo"]["br"].as_array().and_then(|a| a.first()).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let drive_text = if !online { "board offline · stack unaffected".to_string() }
        else if ok { "Drive chain OK".to_string() }
        else if lite["mo"]["hold"].as_bool().unwrap_or(false) { "Drive chain broken · gate holding the car stopped".to_string() }
        else if flowing { format!("Drive chain broken at {broken} · commands still flowing") }
        else { "Drive chain broken · no commands".to_string() };
    let dc = if !online { TEXT_FAINT } else if ok { GOOD } else { BAD };
    chip(ui, &mut x, &drive_text, dc, dc.gamma_multiply(0.16));
    let link_txt = format!("board link {} · {:.1} kB in {}", if online { "up" } else { "down" },
        rx as f64 / 1024.0, conn_at.map(|t| format!("{:.0} s", t.elapsed().as_secs_f64())).unwrap_or_default());
    chip(ui, &mut x, &link_txt, TEXT_MUTED, CARD);
    if let Some(r) = rtt_ms {
        chip(ui, &mut x, &format!("RTT {r:.0} ms"), TEXT_MUTED, CARD);
    }
    // actions on the right
    let mut ax = strip.right() - SP_L;
    let can = stat["commands"].as_bool().unwrap_or(false) && online;
    for a in stat["actions"].as_array().cloned().unwrap_or_default().iter().rev() {
        let name = format!("▶ {}", a["name"].as_str().unwrap_or("action"));
        let g = ui.painter().layout_no_wrap(name.clone(), semi(12.5), BG);
        let r = Rect::from_min_size(pos2(ax - g.size().x - 24.0, cy - 15.0), vec2(g.size().x + 24.0, 30.0));
        let resp = ui.interact(r, ui.scope_id().with(("act", a["id"].as_str())), Sense::click());
        let fill = if can { if resp.hovered() { EGO } else { ACCENT_BRIGHT } } else { HAIRLINE };
        ui.painter().rect_filled(r, CornerRadius::same(9), fill);
        ui.painter().galley(pos2(r.left() + 12.0, cy - g.size().y / 2.0), g, BG);
        if resp.clicked() && can {
            link.command(format!("/api/action/{}", a["id"].as_str().unwrap_or("")), json!({}), name.clone());
        }
        ax = r.left() - SP_S;
    }

    // ---- columns
    let detail_w = if link.sel.is_some() { 360.0 } else { 0.0 };
    let area = Rect::from_min_max(pos2(full.left(), strip.bottom() + 8.0), pos2(full.right() - detail_w, full.bottom()));
    let n = layers.len().max(1) as f32;
    let colw = (area.width() - 2.0 * SP_L) / n;
    let card_w = (colw - 54.0).clamp(150.0, 240.0);
    // depth inside a column = dependency order
    let edges = stat["edges"].as_array().cloned().unwrap_or_default();
    let mut depth: std::collections::HashMap<String, usize> = modules.iter().filter_map(|m| m["id"].as_str().map(|i| (i.to_string(), 0))).collect();
    for _ in 0..modules.len() {
        for e in &edges {
            let (f, t) = (e["from"].as_str().unwrap_or(""), e["to"].as_str().unwrap_or(""));
            let df = depth.get(f).copied().unwrap_or(0);
            if let Some(dt) = depth.get_mut(t) {
                if *dt <= df && df < modules.len() { *dt = df + 1; }
            }
        }
    }
    let mut pos: std::collections::HashMap<String, Rect> = std::collections::HashMap::new();
    let mut tallest = 0usize;
    for (i, l) in layers.iter().enumerate() {
        let mut ms: Vec<&Value> = modules.iter().filter(|m| m["layer"] == l["id"]).collect();
        ms.sort_by_key(|m| depth.get(m["id"].as_str().unwrap_or("")).copied().unwrap_or(0));
        tallest = tallest.max(ms.len());
        let x0 = area.left() + SP_L + i as f32 * colw;
        // lane label
        ui.painter().text(pos2(x0 + 4.0, area.top() + 6.0), Align2::LEFT_TOP,
            format!("{} · {}{}", i + 1, l["name"].as_str().unwrap_or("").to_uppercase(),
                if i == 0 { stat["mode"].as_str().map(|m| format!(" · {}", m.to_uppercase())).unwrap_or_default() } else { String::new() }),
            semi(10.5), TEXT_FAINT);
        if i > 0 {
            ui.painter().line_segment([pos2(x0 - 8.0, area.top()), pos2(x0 - 8.0, area.bottom())], Stroke::new(1.0, HAIRLINE.gamma_multiply(0.5)));
        }
        let total = ms.len() as f32 * (CARD_H + 22.0) - 22.0;
        let y0 = area.top() + 40.0 + ((area.height() - 160.0) * 0.45 - total / 2.0).max(0.0);
        for (k, m) in ms.iter().enumerate() {
            let id = m["id"].as_str().unwrap_or("").to_string();
            pos.insert(id, Rect::from_min_size(pos2(x0 + 4.0, y0 + k as f32 * (CARD_H + 22.0)), vec2(card_w, CARD_H)));
        }
    }
    // aside modules (tools): a row at the bottom
    let aside_mods: Vec<&Value> = modules.iter().filter(|m| aside.iter().any(|a| m["layer"] == json!(a))).collect();
    for (k, m) in aside_mods.iter().enumerate() {
        let id = m["id"].as_str().unwrap_or("").to_string();
        pos.insert(id, Rect::from_min_size(pos2(area.left() + SP_L + 4.0 + k as f32 * (card_w + 16.0), area.bottom() - CARD_H - SP_L), vec2(card_w, CARD_H)));
    }

    // ---- edges (behind the cards); a moving dot on live ones
    let t_anim = ui.input(|i| i.time) as f32;
    for e in &edges {
        let (f, t, topic) = (e["from"].as_str().unwrap_or(""), e["to"].as_str().unwrap_or(""), e["topic"].as_str().unwrap_or(""));
        let (Some(a), Some(b)) = (pos.get(f), pos.get(t)) else { continue };
        if aside_mods.iter().any(|m| m["id"] == f || m["id"] == t) { continue; }
        let consumer = modules.iter().find(|m| m["id"] == t);
        let idx = consumer.and_then(|m| m["requires"].as_array()).and_then(|r| r.iter().position(|x| x == topic));
        let alive_in = idx.and_then(|i| live.get(t).and_then(|m| m["rq"].get(i)).and_then(|v| v.as_u64())).unwrap_or(0) == 1 && online;
        let active = matches!(health(t).as_str(), "running" | "starting" | "blocked" | "degraded" | "external");
        let (p0, p3) = if (b.left() - a.right()).abs() < 1.0 || b.left() < a.right() {
            (a.center_bottom(), b.center_top())
        } else {
            (a.right_center(), b.left_center())
        };
        let dx = ((p3.x - p0.x) * 0.5).abs().max(30.0);
        let (p1, p2) = if p0.y < p3.y && (p3.x - p0.x).abs() < 1.0 { (p0 + vec2(0.0, 20.0), p3 - vec2(0.0, 20.0)) } else { (p0 + vec2(dx, 0.0), p3 - vec2(dx, 0.0)) };
        let col = if alive_in { TEAL } else if active { BAD } else { HAIRLINE };
        let shape = CubicBezierShape::from_points_stroke([p0, p1, p2, p3], false, Color32::TRANSPARENT, Stroke::new(if alive_in { 2.0 } else { 1.4 }, col.gamma_multiply(if alive_in { 0.85 } else { 0.7 })));
        if alive_in {
            for j in 0..2 {
                let s = (t_anim * 0.6 + j as f32 * 0.5 + (p0.x + p0.y) * 0.001).fract();
                ui.painter().circle_filled(shape.sample(s), 2.6, TEAL);
            }
        }
        ui.painter().add(shape);
        ui.painter().circle_filled(p3, 3.0, col);
    }

    // ---- cards
    for m in &modules {
        let id = m["id"].as_str().unwrap_or("");
        let Some(r) = pos.get(id).copied() else { continue };
        let h = health(id);
        let hc = health_color(&h);
        let lm = live.get(id);
        let sel = link.sel.as_deref() == Some(id);
        let resp = ui.interact(r, ui.scope_id().with(("card", id)), Sense::click());
        let fill = if resp.hovered() || sel { CARD_RAISED } else { CARD };
        ui.painter().rect_filled(r, CornerRadius::same(12), fill);
        ui.painter().rect_stroke(r, CornerRadius::same(12), Stroke::new(if sel { 2.0 } else { 1.0 }, if sel { ACCENT_BRIGHT } else { hc.gamma_multiply(0.55) }), egui::StrokeKind::Inside);
        let pulse = if h == "running" { 0.65 + 0.35 * ((t_anim * 2.2).sin() * 0.5 + 0.5) } else { 1.0 };
        ui.painter().circle_filled(pos2(r.left() + 14.0, r.top() + 16.0), 4.5, hc.gamma_multiply(pulse));
        ui.painter().text(pos2(r.left() + 26.0, r.top() + 16.0), Align2::LEFT_CENTER, m["name"].as_str().unwrap_or(id), semi(13.0), TEXT);
        let mut st = h.clone();
        if let Some(p) = lm.and_then(|l| l["p"].as_str()) { st = format!("{}…", p.replace("_queued", " (queued)")); }
        if lm.is_some_and(|l| l.get("ad").is_some()) { st.push_str(" · adopted"); }
        ui.painter().text(pos2(r.left() + 26.0, r.top() + 36.0), Align2::LEFT_CENTER, st, body(11.0), TEXT_MUTED);
        if m["drives_car"].as_bool().unwrap_or(false) {
            let tr = Rect::from_min_size(pos2(r.right() - 92.0, r.top() + 28.0), vec2(36.0, 16.0));
            ui.painter().rect_stroke(tr, CornerRadius::same(5), Stroke::new(1.0, TEAL.gamma_multiply(0.6)), egui::StrokeKind::Inside);
            ui.painter().text(tr.center(), Align2::CENTER_CENTER, "drive", body(10.0), TEAL);
        }
        // main topic and rate
        let provides = m["provides"].as_array().cloned().unwrap_or_default();
        let main_i = provides.iter().position(|p| p["hz"].as_f64().unwrap_or(0.0) > 0.0).or(if provides.is_empty() { None } else { Some(0) });
        if let Some(i) = main_i {
            let p = &provides[i];
            let hz = lm.and_then(|l| l["pr"].get(i)).and_then(|v| v.as_f64()).unwrap_or(0.0);
            let exp = p["hz"].as_f64().unwrap_or(0.0);
            ui.painter().text(pos2(r.left() + 14.0, r.bottom() - 30.0), Align2::LEFT_CENTER,
                format!("{}{}", p["topic"].as_str().unwrap_or(""), if provides.len() > 1 { format!("  +{}", provides.len() - 1) } else { String::new() }), mono(10.5), TEXT_FAINT);
            let rate = if exp > 0.0 { format!("≈{hz:.0} Hz") } else if hz > 0.0 { "seen".into() } else { "–".into() };
            ui.painter().text(pos2(r.left() + 14.0, r.bottom() - 13.0), Align2::LEFT_CENTER, rate, mono(12.0), TEXT);
            if exp > 0.0 {
                let bar = Rect::from_min_size(pos2(r.left() + 76.0, r.bottom() - 16.0), vec2(r.width() - 90.0, 5.0));
                ui.painter().rect_filled(bar, CornerRadius::same(3), HAIRLINE);
                let frac = (hz / exp).clamp(0.0, 1.0) as f32;
                ui.painter().rect_filled(Rect::from_min_size(bar.min, vec2(bar.width() * frac, 5.0)), CornerRadius::same(3), hc);
            }
        }
        // switch
        let managed = m["managed"].as_bool().unwrap_or(false);
        let on = matches!(h.as_str(), "running" | "starting" | "degraded" | "blocked");
        let sw = Rect::from_min_size(pos2(r.right() - 48.0, r.top() + 8.0), vec2(36.0, 20.0));
        let sresp = ui.interact(sw, ui.scope_id().with(("sw", id)), Sense::click());
        let enabled = managed && can && lm.and_then(|l| l["p"].as_str()).is_none();
        ui.painter().rect_filled(sw, CornerRadius::same(10), if on { GOOD.gamma_multiply(if enabled { 1.0 } else { 0.4 }) } else { HAIRLINE });
        ui.painter().circle_filled(pos2(if on { sw.right() - 10.0 } else { sw.left() + 10.0 }, sw.center().y), 7.0, if enabled { TEXT } else { TEXT_FAINT });
        if sresp.clicked() && enabled {
            link.ask(if on { "stop" } else { "start" }, id);
        } else if resp.clicked() {
            link.sel = if sel { None } else { Some(id.to_string()) };
        }
        let tip = if !managed { "external: start/stop it where it runs" } else if !can { "read-only board (or offline)" } else if on { "stop…" } else { "start…" };
        sresp.on_hover_text(tip);
    }
    if !aside_mods.is_empty() {
        ui.painter().text(pos2(area.left() + SP_L + 4.0, area.bottom() - CARD_H - SP_L - 16.0), Align2::LEFT_BOTTOM,
            stat["layers"].as_array().cloned().unwrap_or_default().iter().filter(|l| l["aside"].as_bool().unwrap_or(false))
                .filter_map(|l| l["name"].as_str().map(|s| s.to_uppercase())).collect::<Vec<_>>().join(" · "), semi(10.5), TEXT_FAINT);
    }

    // ---- detail panel
    if let Some(sid) = link.sel.clone() {
        if let Some(m) = modules.iter().find(|m| m["id"] == json!(sid)) {
            let pr = Rect::from_min_max(pos2(full.right() - detail_w, strip.bottom() + 8.0), pos2(full.right() - SP_S, full.bottom() - SP_S));
            ui.painter().rect_filled(pr, CornerRadius::same(12), CARD);
            ui.painter().rect_stroke(pr, CornerRadius::same(12), Stroke::new(1.0, HAIRLINE), egui::StrokeKind::Inside);
            let mut child = ui.new_child(egui::UiBuilder::new().max_rect(pr.shrink(SP_M)));
            let ui = &mut child;
            let h = health(&sid);
            ui.horizontal(|ui| {
                ui.label(egui::RichText::new(m["name"].as_str().unwrap_or("")).font(title_bold(18.0)).color(TEXT));
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    if ui.small_button("✕").clicked() { link.sel = None; }
                });
            });
            ui.label(egui::RichText::new(&h).font(semi(12.0)).color(health_color(&h)));
            ui.add_space(4.0);
            ui.label(egui::RichText::new(m["description"].as_str().unwrap_or("")).font(body(12.0)).color(TEXT_MUTED));
            ui.add_space(8.0);
            let lm = live.get(&sid);
            ui.label(egui::RichText::new("PROVIDES").font(semi(10.5)).color(TEXT_FAINT));
            for (i, p) in m["provides"].as_array().cloned().unwrap_or_default().iter().enumerate() {
                let hz = lm.and_then(|l| l["pr"].get(i)).and_then(|v| v.as_f64()).unwrap_or(0.0);
                let exp = p["hz"].as_f64().unwrap_or(0.0);
                let txt = if exp > 0.0 { format!("≈{hz:.1} / {exp} Hz") } else if hz > 0.0 { "seen".into() } else { "not seen".into() };
                ui.horizontal(|ui| {
                    ui.label(egui::RichText::new(p["topic"].as_str().unwrap_or("")).font(mono(11.5)).color(TEXT));
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| { ui.label(egui::RichText::new(txt).font(mono(11.0)).color(TEXT_MUTED)); });
                });
            }
            if let Some(tx) = lm.and_then(|l| l["tx"].as_str()) {
                ui.label(egui::RichText::new(format!("“{tx}”")).font(mono(11.0)).color(TEAL));
            }
            ui.add_space(6.0);
            ui.label(egui::RichText::new("REQUIRES").font(semi(10.5)).color(TEXT_FAINT));
            for (i, t) in m["requires"].as_array().cloned().unwrap_or_default().iter().enumerate() {
                let ok = lm.and_then(|l| l["rq"].get(i)).and_then(|v| v.as_u64()).unwrap_or(0) == 1;
                ui.horizontal(|ui| {
                    ui.label(egui::RichText::new(if ok { "●" } else { "○" }).color(if ok { GOOD } else { BAD }));
                    ui.label(egui::RichText::new(t.as_str().unwrap_or("")).font(mono(11.5)).color(TEXT));
                });
            }
            ui.add_space(6.0);
            ui.label(egui::RichText::new("NODES").font(semi(10.5)).color(TEXT_FAINT));
            ui.label(egui::RichText::new(m["nodes"].as_array().cloned().unwrap_or_default().iter().filter_map(|n| n.as_str()).collect::<Vec<_>>().join(", ")).font(mono(11.0)).color(TEXT_MUTED));
            if m["managed"].as_bool().unwrap_or(false) && can {
                ui.add_space(10.0);
                ui.horizontal(|ui| {
                    if ui.button("Start").clicked() { link.ask("start", &sid); }
                    if ui.button("Stop").clicked() { link.ask("stop", &sid); }
                    if ui.button("Restart").clicked() { link.command(format!("/api/module/{sid}/restart"), json!({}), "restart".into()); }
                });
            }
        }
    }

    // ---- confirmation dialog
    if let Some((op, id, imp)) = ask {
        if op == "start_now" {
            link.command(format!("/api/module/{id}/start"), json!({}), format!("{}: start", imp["name"].as_str().unwrap_or(&id)));
        } else {
            link.sh.lock().unwrap().ask = Some((op, id, imp));
        }
    }
    let pending_ask = link.sh.lock().unwrap().ask.clone();
    if let Some((op, id, imp)) = pending_ask {
        let mut close = false;
        let name = imp["name"].as_str().unwrap_or(&id).to_string();
        let modal = egui::Modal::new(ui.scope_id().with("cb_confirm")).show(ui.ctx(), |ui| {
            ui.set_width(460.0);
            if op == "stop" {
                ui.label(egui::RichText::new(format!("Stop {name}?")).font(title_bold(18.0)).color(TEXT));
                if imp["stops_car"].as_bool().unwrap_or(false) {
                    ui.label(egui::RichText::new("⚠ This breaks the car's command path. The drive gate will stop the car.").font(semi(12.5)).color(BAD));
                }
                let aff = imp["affected"].as_array().cloned().unwrap_or_default();
                if aff.is_empty() {
                    ui.label(egui::RichText::new("No running module depends on it.").color(GOOD));
                } else {
                    ui.label(egui::RichText::new("These running modules lose an input (they may keep publishing from stale data):").font(body(12.0)).color(TEXT_MUTED));
                    for a in &aff {
                        ui.label(egui::RichText::new(format!("● {}  — loses {}", a["name"].as_str().unwrap_or(""),
                            a["topics"].as_array().map(|t| t.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(", ")).unwrap_or_default()))
                            .font(body(12.0)).color(TARGET));
                    }
                }
                ui.add_space(10.0);
                ui.horizontal(|ui| {
                    if ui.button("Cancel").clicked() { close = true; }
                    let n = imp["cascade"].as_array().map(|a| a.len()).unwrap_or(0);
                    if n > 0 && ui.button(format!("Stop with downstream ({n})")).clicked() {
                        link.command(format!("/api/module/{id}/stop"), json!({"cascade": true}), format!("{name}: stop (+{n})"));
                        close = true;
                    }
                    if ui.button(egui::RichText::new("Stop only this").color(BAD)).clicked() {
                        link.command(format!("/api/module/{id}/stop"), json!({}), format!("{name}: stop"));
                        close = true;
                    }
                });
            } else {
                ui.label(egui::RichText::new(format!("Start {name}?")).font(title_bold(18.0)).color(TEXT));
                ui.label(egui::RichText::new("Some inputs are missing. Started alone, it waits as blocked until they arrive.").font(body(12.0)).color(TEXT_MUTED));
                for t in imp["missing"].as_array().cloned().unwrap_or_default() {
                    ui.label(egui::RichText::new(format!("○ {}  {}", t["topic"].as_str().unwrap_or(""),
                        t["provider_name"].as_str().map(|p| format!("(from {p}, not running)")).unwrap_or_else(|| "(no provider)".into())))
                        .font(mono(11.5)).color(TARGET));
                }
                ui.add_space(10.0);
                ui.horizontal(|ui| {
                    if ui.button("Cancel").clicked() { close = true; }
                    if ui.button("Start only this").clicked() {
                        link.command(format!("/api/module/{id}/start"), json!({}), format!("{name}: start"));
                        close = true;
                    }
                    let chain: Vec<String> = imp["chain"].as_array().cloned().unwrap_or_default().iter().filter_map(|c| c["name"].as_str().map(String::from)).collect();
                    if !chain.is_empty() && ui.button(egui::RichText::new(format!("Start with inputs ({} → {name})", chain.join(" → "))).color(GOOD)).clicked() {
                        link.command(format!("/api/module/{id}/start"), json!({"with_deps": true}), format!("{name}: start with inputs"));
                        close = true;
                    }
                });
            }
        });
        if close || modal.should_close() {
            link.sh.lock().unwrap().ask = None;
        }
    }

    // ---- toast
    if let Some((text, bad, _)) = toast {
        let g = ui.painter().layout_no_wrap(text, semi(12.5), if bad { BAD } else { TEXT });
        let r = Rect::from_min_size(pos2(full.right() - g.size().x - 40.0, full.bottom() - 48.0), vec2(g.size().x + 24.0, 32.0));
        ui.painter().rect_filled(r, CornerRadius::same(10), CARD_RAISED);
        ui.painter().galley(pos2(r.left() + 12.0, r.center().y - g.size().y / 2.0), g, TEXT);
    }
}
