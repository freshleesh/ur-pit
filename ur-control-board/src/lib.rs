//! UR Control Board: start and stop the modules of a ROS 2 racing stack from a browser.
//!
//! - [`manifest`]: the rules a stack follows to appear on the board (docs/CONTROL_BOARD.md).
//! - [`topics`]: live rate and bandwidth per topic, fed by the ROS side.
//! - [`supervisor`]: module processes (one process group each).
//! - [`board`]: status, dependency impact, commands, bridge planner.
//! - [`server`]: the page and the HTTP API.
//!
//! ROS-free: racestack's `control_board` node (r2r) feeds [`topics::TopicTable`] and calls
//! [`run`]. The `ur-control-board` binary runs the same board with a synthetic topic feed
//! (`--demo`) for trying the page without ROS.

pub mod auth;
pub mod bags;
pub mod terminal;
pub mod beacon;
pub mod board;
pub mod manifest;
pub mod server;
pub mod supervisor;
pub mod topics;
pub mod vitals;
pub mod tools;
pub mod planner;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub struct Options {
    pub bind: String,
    pub token: String,
    /// Allow start/stop. Off by default when the board listens beyond loopback without a token.
    pub commands: Option<bool>,
    pub bridge_file: Option<std::path::PathBuf>,
    pub autostart: bool,
    /// Logs and module state files. Must outlive the board (so a new board adopts running modules).
    pub state_dir: std::path::PathBuf,
    /// Stop every module when the board exits. Off by default: the stack does not depend on the board.
    pub stop_on_exit: bool,
    /// Start only these modules at board start (overrides the manifest's `autostart` flags).
    pub autostart_only: Option<Vec<String>>,
    /// UDP port of the "here I am" beacon (`None`: off).
    pub beacon: Option<u16>,
    /// Name the beacon announces (default: the host name).
    pub car_name: Option<String>,
}

pub fn is_loopback(bind: &str) -> bool {
    bind.starts_with("127.") || bind.starts_with("localhost") || bind.starts_with("[::1]")
}

/// Builds the board, serves it until SIGINT/SIGTERM (or `stop`), then stops every module the
/// board started.
pub fn run(manifest: manifest::Manifest, topics: Arc<topics::TopicTable>, opt: Options,
           stop: Option<Arc<AtomicBool>>) -> Result<(), String> {
    run_with(manifest, topics, opt, stop, None)
}

/// Like [`run`], and calls `on_ready` with the board once it exists (the demo feed uses it).
/// The password file (`UR_PIT_PASSWORD_FILE`). When it holds a password, logins (auth.rs) replace the
/// shared token: commands and the telemetry need a session obtained with the password.
/// Port of an HTTPS front end (a TLS proxy such as Caddy forwarding to this board), from `UR_PIT_HTTPS_PORT`.
pub fn https_port() -> Option<u16> {
    std::env::var("UR_PIT_HTTPS_PORT").ok().and_then(|v| v.parse().ok())
}

/// The CA certificate of that HTTPS front end (`UR_PIT_CA_CERT`), served at `/ca.crt` for laptops to trust once.
pub fn ca_cert_file() -> Option<std::path::PathBuf> {
    std::env::var_os("UR_PIT_CA_CERT").map(std::path::PathBuf::from).filter(|p| p.is_file())
}

pub fn password_file() -> Option<std::path::PathBuf> {
    std::env::var_os("UR_PIT_PASSWORD_FILE").map(std::path::PathBuf::from)
}

/// Niceness for the board's own threads (HTTP handlers, sparkline, beacon), from
/// `UR_PIT_BOARD_NICE` (unset: unchanged). Modules are spawned by the supervisor's own thread and
/// keep the niceness the board started with.
pub fn nice_board_thread() {
    if let Some(n) = std::env::var("UR_PIT_BOARD_NICE").ok().and_then(|v| v.parse::<i32>().ok()) {
        let _ = supervisor::nice_current_thread(n);
    }
}

pub fn run_with(manifest: manifest::Manifest, topics: Arc<topics::TopicTable>, opt: Options,
                stop: Option<Arc<AtomicBool>>,
                on_ready: Option<Box<dyn FnOnce(Arc<board::Board>, Arc<AtomicBool>) + Send>>) -> Result<(), String> {
    // A password (UR_PIT_PASSWORD_FILE, see auth.rs) enables commands like a token does.
    let password = password_file().and_then(|p| auth::read_password(&p)).is_some();
    let commands = opt.commands.unwrap_or(is_loopback(&opt.bind) || !opt.token.is_empty() || password);
    if commands && !is_loopback(&opt.bind) && opt.token.is_empty() && !password {
        eprintln!("[control_board] WARNING: commands enabled on {} without a token or password", opt.bind);
    }
    if password {
        eprintln!("[control_board] password login on (UR_PIT_PASSWORD_FILE)");
    }
    let token_required = !opt.token.is_empty() || password;
    let board = Arc::new(board::Board::new(manifest, topics, opt.token.clone(), commands, opt.bridge_file.clone(), opt.state_dir.clone()));
    if let Some(cfg) = board.manifest().vitals.clone() {
        let disk = cfg.disk.clone().or_else(|| board.manifest().recordings_dir.clone());
        let w = Arc::downgrade(&board);
        board.vitals.start(cfg, disk, move || w.upgrade().and_then(|b| b.ros_window()));
    }
    let stop = stop.unwrap_or_else(server::install_signal_flag);
    eprintln!("[control_board] {} on http://{} (commands {})", board.manifest().board, opt.bind,
              if commands { "on" } else { "off (read-only)" });
    board.event("info", format!("board up, commands {}", if commands { "on" } else { "off" }));
    {
        // Sparkline points once a second, with or without a page open.
        let t = board.topics.clone();
        let s = stop.clone();
        std::thread::spawn(move || {
            nice_board_thread();
            while !s.load(Ordering::Relaxed) {
                t.snapshot(true);
                std::thread::sleep(std::time::Duration::from_millis(1000));
            }
        });
    }
    if let Some(f) = on_ready {
        f(board.clone(), stop.clone());
    }
    if let Some(port) = opt.beacon {
        let port_of = |a: &str| a.rsplit(':').next().and_then(|p| p.parse::<u16>().ok()).unwrap_or(7600);
        let info = serde_json::json!({
            "ur": 1, "car": opt.car_name.clone().unwrap_or_else(|| board.host.clone()),
            "board": port_of(&opt.bind), "pitwall": 7400, "mode": board.manifest().mode, "name": board.manifest().board,
            "token_required": token_required,
        });
        let s = stop.clone();
        std::thread::spawn(move || {
            nice_board_thread();
            beacon::run(info, port, s)
        });
    }
    if let Some(ids) = &opt.autostart_only {
        board.autostart_ids(ids.clone());
    } else if opt.autostart {
        board.autostart();
    }
    let srv = {
        let b = board.clone();
        let s = stop.clone();
        let bind = opt.bind.clone();
        std::thread::spawn(move || server::serve(b, &bind, s))
    };
    while !stop.load(Ordering::Relaxed) && !srv.is_finished() {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    stop.store(true, Ordering::Relaxed);
    if opt.stop_on_exit {
        eprintln!("[control_board] stop_on_exit: stopping the modules");
        board.shutdown();
    } else {
        eprintln!("[control_board] leaving; the modules keep running (state in {})", opt.state_dir.display());
    }
    match srv.join() {
        Ok(Err(e)) => Err(format!("server: {e}")),
        _ => Ok(()),
    }
}
