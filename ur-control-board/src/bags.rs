//! ROS bags on the car: `ros2 bag record` (mcap) of every topic (`-a`, the default since 2026-12-08: topics that appear
//! later are recorded too) or of chosen topics, one at a time, in `<bags_dir>/<name>`; list,
//! download (tar), delete. The recorder runs in its own process group so SIGINT stops it cleanly (metadata written).

use serde_json::{json, Value};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Default)]
pub struct Bags {
    running: Mutex<Option<(String, Child, Instant)>>,
}

pub fn valid_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 80 && !n.starts_with('.') && n.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}

fn dir_size(p: &Path) -> u64 {
    std::fs::read_dir(p).map(|rd| rd.flatten().map(|e| e.metadata().map(|m| if m.is_dir() { dir_size(&e.path()) } else { m.len() }).unwrap_or(0)).sum()).unwrap_or(0)
}

impl Bags {
    pub fn recording(&self) -> Option<String> {
        let mut g = self.running.lock().unwrap();
        // A recorder that exited by itself (error, disk full) is no longer recording.
        if let Some((_, c, _)) = g.as_mut() {
            if let Ok(Some(_)) = c.try_wait() {
                *g = None;
            }
        }
        g.as_ref().map(|(n, _, _)| n.clone())
    }

    /// `all`: `ros2 bag record -a` (every topic, also those that appear while recording); `topics` is ignored then.
    pub fn start(&self, dir: &Path, name: &str, topics: &[String], all: bool) -> Result<String, String> {
        if !valid_name(name) {
            return Err("bag names use letters, digits, - _ .".into());
        }
        if !all && topics.is_empty() || !all && topics.iter().any(|t| !t.starts_with('/') || !t.chars().all(|c| c.is_ascii_alphanumeric() || "/_~".contains(c))) {
            return Err("choose topics to record (names like /scan)".into());
        }
        if let Some(n) = self.recording() {
            return Err(format!("{n} is still recording: stop it first"));
        }
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let out = dir.join(name);
        if out.exists() {
            return Err(format!("{name} exists already"));
        }
        let log = std::fs::File::create(dir.join(format!("{name}.log"))).map_err(|e| e.to_string())?;
        let mut cmd = Command::new("ros2");
        cmd.args(["bag", "record", "-s", "mcap", "-o"]).arg(&out);
        if all {
            cmd.arg("-a");
        } else {
            cmd.args(topics);
        }
        cmd.stdin(Stdio::null()).stdout(log.try_clone().map_err(|e| e.to_string())?).stderr(log);
        // SAFETY: setsid in the child before exec: its own process group, so SIGINT reaches only the recorder.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let child = cmd.spawn().map_err(|e| format!("ros2 bag record: {e}"))?;
        *self.running.lock().unwrap() = Some((name.to_string(), child, Instant::now()));
        Ok(out.display().to_string())
    }

    /// SIGINT to the recorder's group, up to 10 s for it to write its metadata, then SIGKILL.
    pub fn stop(&self) -> Result<Value, String> {
        let Some((name, mut child, t0)) = self.running.lock().unwrap().take() else { return Err("nothing is recording".into()) };
        let pg = child.id() as i32;
        // SAFETY: plain signal to the recorder's own process group.
        unsafe {
            libc::kill(-pg, libc::SIGINT);
        }
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(10) {
            if let Ok(Some(_)) = child.try_wait() {
                return Ok(json!({"name": name, "seconds": t0.elapsed().as_secs_f64()}));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        unsafe {
            libc::kill(-pg, libc::SIGKILL);
        }
        let _ = child.wait();
        Ok(json!({"name": name, "seconds": t0.elapsed().as_secs_f64(), "note": "killed after 10 s; metadata may be missing"}))
    }

    pub fn list(&self, dir: &Path) -> Value {
        let rec = self.recording();
        let mut out = Vec::new();
        if let Ok(rd) = std::fs::read_dir(dir) {
            for e in rd.flatten() {
                let p = e.path();
                if !p.is_dir() {
                    continue;
                }
                let name = e.file_name().to_string_lossy().to_string();
                let meta: serde_yaml::Value = std::fs::read_to_string(p.join("metadata.yaml")).ok().and_then(|t| serde_yaml::from_str(&t).ok()).unwrap_or_default();
                let info = &meta["rosbag2_bagfile_information"];
                let secs = info["duration"]["nanoseconds"].as_f64().map(|n| n / 1e9);
                let count = info["message_count"].as_u64();
                let topics = info["topics_with_message_count"].as_sequence().map(|s| s.len());
                let mtime = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs());
                out.push(json!({"name": name, "bytes": dir_size(&p), "seconds": secs, "messages": count, "topics": topics,
                                "recording": rec.as_deref() == Some(name.as_str()), "modified": mtime}));
            }
        }
        out.sort_by(|a, b| b["modified"].as_u64().cmp(&a["modified"].as_u64()));
        json!({"dir": dir, "recording": rec, "bags": out})
    }

    pub fn delete(&self, dir: &Path, name: &str) -> Result<(), String> {
        if !valid_name(name) {
            return Err("bad name".into());
        }
        if self.recording().as_deref() == Some(name) {
            return Err("stop the recording first".into());
        }
        let p = dir.join(name);
        if !p.is_dir() {
            return Err(format!("{name}: no such bag"));
        }
        std::fs::remove_dir_all(&p).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(dir.join(format!("{name}.log")));
        Ok(())
    }
}

/// `tar -C parent -c name` of a folder, for downloads.
pub fn tar_of(parent: &Path, name: &str) -> Result<Child, String> {
    if !valid_name(name) || !parent.join(name).exists() {
        return Err(format!("{name}: not found"));
    }
    Command::new("tar").arg("-C").arg(parent).args(["-cf", "-", name]).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| format!("tar: {e}"))
}

pub fn bags_dir(recordings: Option<PathBuf>, state: &Path) -> PathBuf {
    recordings.map(|r| r.join("bags")).unwrap_or_else(|| state.join("bags"))
}
