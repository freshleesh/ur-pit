//! Car vitals for the header: battery voltage (one number from a ROS topic, read through the ROS window at 1 Hz)
//! and the free space of the disk the recordings go to. Configured by `vitals:` in the manifest.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VitalsConfig {
    #[serde(default)]
    pub battery: Option<BatteryConfig>,
    /// Folder whose disk is watched (default: `recordings_dir`).
    #[serde(default)]
    pub disk: Option<String>,
    /// Free space under which the header warns (GB).
    #[serde(default = "disk_warn")]
    pub disk_warn_gb: f64,
}

fn disk_warn() -> f64 {
    10.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatteryConfig {
    pub topic: String,
    /// Path of the number in the message, e.g. `state.voltage_input`.
    pub field: String,
    /// Warn under this (V).
    pub warn: f64,
    /// Stop driving under this (V).
    pub low: f64,
}

#[derive(Default)]
pub struct Vitals {
    battery: Mutex<Option<(f64, Instant)>>,
    disk: Mutex<Option<(f64, f64)>>, // free GB, total GB
}

/// `a.b[2].c` in a JSON message.
pub fn value_at(v: &Value, path: &str) -> Option<f64> {
    let mut cur = v;
    for part in path.split('.') {
        let (name, idx) = match part.find('[') {
            Some(i) => (&part[..i], part[i + 1..].trim_end_matches(']').parse::<usize>().ok()),
            None => (part, None),
        };
        if !name.is_empty() {
            cur = cur.get(name)?;
        }
        if let Some(i) = idx {
            cur = cur.get(i)?;
        }
    }
    cur.as_f64()
}

pub fn disk_gb(path: &str) -> Option<(f64, f64)> {
    let c = std::ffi::CString::new(path).ok()?;
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: statvfs fills `s`; the path is a valid C string.
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return None;
    }
    let bs = s.f_frsize as f64;
    Some((s.f_bavail as f64 * bs / 1e9, s.f_blocks as f64 * bs / 1e9))
}

impl Vitals {
    /// Starts the watcher thread. `window` is polled: the ROS node attaches it after the board starts.
    pub fn start(self: &Arc<Self>, cfg: VitalsConfig, disk_path: Option<String>, window: impl Fn() -> Option<Arc<dyn crate::board::RosWindow>> + Send + 'static) {
        let me = self.clone();
        std::thread::spawn(move || {
            crate::nice_board_thread();
            let mut last_disk = Instant::now() - Duration::from_secs(60);
            let mut rx: Option<std::sync::mpsc::Receiver<Value>> = None;
            let mut retry = Instant::now();
            loop {
                if let Some(p) = &disk_path {
                    if last_disk.elapsed() > Duration::from_secs(10) {
                        *me.disk.lock().unwrap() = disk_gb(p);
                        last_disk = Instant::now();
                    }
                }
                match (&cfg.battery, &rx) {
                    (Some(b), None) if retry <= Instant::now() => {
                        if let Some(w) = window() {
                            match w.watch(&b.topic, 1.0, 4) {
                                Ok(r) => rx = Some(r),
                                Err(_) => retry = Instant::now() + Duration::from_secs(3),
                            }
                        }
                    }
                    (Some(b), Some(r)) => match r.recv_timeout(Duration::from_secs(1)) {
                        Ok(ev) => {
                            if let Some(v) = value_at(&ev["msg"], &b.field) {
                                *me.battery.lock().unwrap() = Some((v, Instant::now()));
                            }
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                        Err(_) => {
                            rx = None;
                            retry = Instant::now() + Duration::from_secs(3);
                        }
                    },
                    _ => {}
                }
                if rx.is_none() {
                    std::thread::sleep(Duration::from_millis(500));
                }
            }
        });
    }

    /// For /api/lite: values rounded so the stream only changes when they do.
    pub fn lite(&self, cfg: &VitalsConfig) -> Option<Value> {
        let mut out = json!({});
        if let Some(b) = &cfg.battery {
            out["bat"] = match *self.battery.lock().unwrap() {
                Some((v, t)) if t.elapsed() < Duration::from_secs(5) => {
                    let lvl = if v < b.low { "low" } else if v < b.warn { "warn" } else { "ok" };
                    json!({"v": (v * 10.0).round() / 10.0, "lvl": lvl})
                }
                _ => json!({"v": null, "lvl": "none"}),
            };
        }
        if let Some((free, total)) = *self.disk.lock().unwrap() {
            let lvl = if free < cfg.disk_warn_gb { "warn" } else { "ok" };
            out["disk"] = json!({"free_gb": free.round(), "total_gb": total.round(), "lvl": lvl});
        }
        (out.as_object().is_some_and(|o| !o.is_empty())).then_some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths_and_disk() {
        let m = json!({"state": {"voltage_input": 15.25, "a": [1.0, 2.5]}});
        assert_eq!(value_at(&m, "state.voltage_input"), Some(15.25));
        assert_eq!(value_at(&m, "state.a[1]"), Some(2.5));
        assert_eq!(value_at(&m, "state.nope"), None);
        let (free, total) = disk_gb("/").unwrap();
        assert!(total > 0.0 && free <= total);
    }
}
