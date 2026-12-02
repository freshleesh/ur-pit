//! Serves a `.urtel` recording on the telemetry port as if it were a live car (TCP and WebSocket),
//! looping, at the recorded pace. For testing viewers without ROS or a car:
//!   cargo run -p ur-telemetry --example replay_server -- view_race.urtel [0.0.0.0:7400] [token]
use std::time::{Duration, Instant};
use ur_telemetry::server::{Server, ServerConfig};
use ur_telemetry::Msg;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let path = a.get(1).expect("usage: replay_server FILE.urtel [BIND] [TOKEN]");
    let msgs: Vec<Msg> = ur_telemetry::file::read_file(std::path::Path::new(path)).expect("read .urtel");
    let mut rates = ur_telemetry::server::Rates::default();
    rates.scan = 10.0;
    let (srv, cmds) = Server::start(ServerConfig {
        bind: a.get(2).cloned().unwrap_or_else(|| "127.0.0.1:7400".into()),
        car: "replay".into(),
        token: a.get(3).cloned().unwrap_or_default(),
        allow_commands: vec!["initial_pose".into(), "channels".into(), "record".into()],
        rates,
        ..Default::default()
    })
    .expect("bind");
    eprintln!("[replay] {} messages from {path} on {} (ws://{}/)", msgs.len(), srv.local_addr, srv.local_addr);
    std::thread::spawn(move || {
        for c in cmds {
            eprintln!("[replay] command from {}: {:?} (acknowledged, not applied)", c.client_name, c.cmd);
        }
    });
    loop {
        let t0 = msgs.iter().find_map(|m| m.t()).unwrap_or(0.0);
        let start = Instant::now();
        for m in &msgs {
            if let Some(t) = m.t() {
                let due = Duration::from_secs_f64((t - t0).max(0.0));
                if let Some(w) = due.checked_sub(start.elapsed()) {
                    std::thread::sleep(w);
                }
            }
            srv.publish(m);
        }
        eprintln!("[replay] end of file, looping");
    }
}
