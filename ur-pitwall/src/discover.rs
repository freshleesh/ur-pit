//! Finding cars without their address: the car's Control Board broadcasts a small "here I am"
//! datagram every 2 s on UDP 7690 (car name, board and telemetry ports, sim/real).

use serde_json::Value;
use std::net::UdpSocket;
use std::time::{Duration, Instant};

pub const PORT: u16 = 7690;

#[derive(Debug, Clone)]
pub struct Car {
    pub name: String,
    pub ip: String,
    pub board: u16,
    pub pitwall: u16,
    pub mode: String,
}

/// Listens for up to `secs` (stops early once `want` cars are seen, if given).
pub fn listen(secs: f64, want: Option<usize>) -> Result<Vec<Car>, String> {
    let sock = UdpSocket::bind(("0.0.0.0", PORT)).map_err(|e| format!("cannot listen on UDP {PORT}: {e}"))?;
    sock.set_read_timeout(Some(Duration::from_millis(250))).ok();
    let t0 = Instant::now();
    let mut cars: Vec<Car> = Vec::new();
    let mut buf = [0u8; 2048];
    while t0.elapsed().as_secs_f64() < secs {
        if let Ok((n, from)) = sock.recv_from(&mut buf) {
            let Ok(v) = serde_json::from_slice::<Value>(&buf[..n]) else { continue };
            if v["ur"].as_u64() != Some(1) {
                continue;
            }
            let ip = from.ip().to_string();
            if cars.iter().any(|c| c.ip == ip) {
                continue;
            }
            cars.push(Car {
                name: v["car"].as_str().unwrap_or("?").to_string(),
                ip,
                board: v["board"].as_u64().unwrap_or(7600) as u16,
                pitwall: v["pitwall"].as_u64().unwrap_or(7400) as u16,
                mode: v["mode"].as_str().unwrap_or("").to_string(),
            });
            if want.is_some_and(|w| cars.len() >= w) {
                break;
            }
        }
    }
    Ok(cars)
}

/// `auto` = the first car heard; a bare name = the car with that name. Anything else is an address.
pub fn resolve(target: &str) -> Result<Option<Car>, String> {
    let bare = !target.contains('.') && !target.contains(':') && target != "localhost";
    if target != "auto" && !bare {
        return Ok(None);
    }
    eprintln!("[pitwall] looking for {} on the network (UDP {PORT})…", if target == "auto" { "a car".to_string() } else { format!("car '{target}'") });
    let cars = listen(6.0, if target == "auto" { Some(1) } else { None })?;
    let pick = if target == "auto" { cars.into_iter().next() } else { cars.into_iter().find(|c| c.name == target) };
    match pick {
        Some(c) => {
            eprintln!("[pitwall] found {} at {} ({})", c.name, c.ip, c.mode);
            Ok(Some(c))
        }
        None => Err(format!("no car {} answered within 6 s (same network? board running?)", if target == "auto" { String::new() } else { format!("'{target}' ") })),
    }
}
