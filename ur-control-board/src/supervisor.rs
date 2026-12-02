//! Starts and stops module processes, so that the stack never depends on the board:
//!
//! - Each module runs in its own session and process group (setsid). Its output goes to a log
//!   file, not to a pipe, so the board can exit, crash or be killed without the module noticing
//!   (no SIGHUP, no SIGPIPE).
//! - A state file per module (`<state_dir>/<id>.json`: process group, start time, command) lets a
//!   restarted board find and adopt the modules that are still running.
//! - Stopping a module: SIGINT to its process group, then SIGTERM, then SIGKILL if it still runs.
//!   The board stops modules only when asked; leaving the board leaves the stack as it is.
//! - Adoption checks the process start time (`/proc/<pgid>/stat`, field 22) saved at start, so a
//!   recycled process id is never mistaken for a module.
//! - Logs are capped: above `LOG_MAX` bytes a log is copied to `<id>.log.1` and truncated (the
//!   module writes with O_APPEND, so it simply continues at the new end). No pipe to the board.
//! - Modules run at the board's niceness at creation: they are spawned by a dedicated thread that
//!   is never reniced, so the board may lower the priority of its own HTTP/watch threads without
//!   the driving stack inheriting it (an unprivileged process cannot raise it back).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SIGINT_WAIT: Duration = Duration::from_secs(6);
const SIGTERM_WAIT: Duration = Duration::from_secs(3);
/// Log size that triggers a rotation (the module log then uses at most ~2 x this on disk).
pub const LOG_MAX: u64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProcState {
    Stopped,
    Running,
    Stopping,
    /// Exited on its own.
    Exited,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcView {
    pub state: ProcState,
    pub pid: Option<u32>,
    pub uptime_s: Option<f64>,
    pub exit_code: Option<i32>,
    pub restarts: u32,
    /// Found running when the board started (started by an earlier board).
    pub adopted: bool,
}

#[derive(Serialize, Deserialize)]
struct StateFile {
    pgid: i32,
    started_unix: f64,
    argv: Vec<String>,
    /// Start time of the group leader in clock ticks since boot (`/proc/<pid>/stat` field 22).
    /// Absent in state files written by older boards.
    #[serde(default)]
    start_ticks: Option<u64>,
}

/// Field 22 of `/proc/<pid>/stat` (start time in clock ticks since boot).
pub fn proc_start_ticks(pid: i32) -> Option<u64> {
    let s = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The command name (field 2) is in parentheses and may contain spaces: count after the last ')'.
    let rest = &s[s.rfind(')')? + 1..];
    rest.split_whitespace().nth(19)?.parse().ok()
}

/// Lowers (or sets) the niceness of the calling thread only. The board calls this on its HTTP and
/// watch threads; modules are spawned from the supervisor's own thread and are not affected.
pub fn nice_current_thread(nice: i32) -> std::io::Result<()> {
    // SAFETY: plain syscalls; on Linux PRIO_PROCESS with a thread id applies to that thread.
    unsafe {
        let tid = libc::syscall(libc::SYS_gettid) as libc::id_t;
        if libc::setpriority(libc::PRIO_PROCESS, tid, nice) != 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

type SpawnReq = (Command, std::sync::mpsc::Sender<std::io::Result<Child>>);

struct Proc {
    /// Present when this board started it (lets us reap it and read its exit code).
    child: Option<Child>,
    pgid: Option<i32>,
    started_unix: Option<f64>,
    state: ProcState,
    exit_code: Option<i32>,
    restarts: u32,
    adopted: bool,
}

impl Proc {
    fn new() -> Self {
        Self { child: None, pgid: None, started_unix: None, state: ProcState::Stopped, exit_code: None, restarts: 0, adopted: false }
    }
}

pub struct Supervisor {
    dir: PathBuf,
    procs: Mutex<BTreeMap<String, Proc>>,
    /// The thread that forks modules (keeps the board's niceness at creation).
    spawner: Mutex<std::sync::mpsc::Sender<SpawnReq>>,
}

fn now_unix() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn group_alive(pgid: i32) -> bool {
    // Reap members of the group that are our own exited children (zombies count as alive).
    // SAFETY: plain syscalls; waitpid on a group we have no children in just returns ECHILD.
    unsafe {
        while libc::waitpid(-pgid, std::ptr::null_mut(), libc::WNOHANG) > 0 {}
        libc::kill(-pgid, 0) == 0
    }
}

impl Supervisor {
    /// `dir` keeps the logs and state files; it survives the board (use a path in the stack's
    /// container or on the car, e.g. /tmp/ur-control-board).
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        let dir = dir.into();
        let _ = std::fs::create_dir_all(&dir);
        let (tx, rx) = std::sync::mpsc::channel::<SpawnReq>();
        std::thread::Builder::new()
            .name("ur-cb-spawner".into())
            .spawn(move || {
                for (mut cmd, reply) in rx {
                    let _ = reply.send(cmd.spawn());
                }
            })
            .expect("spawner thread");
        let s = Self { dir, procs: Mutex::new(BTreeMap::new()), spawner: Mutex::new(tx) };
        s.adopt();
        s
    }

    /// Folder of the logs and state files (also used for the board's own files).
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn log_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.log"))
    }
    fn state_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    fn note(&self, id: &str, line: &str) {
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(self.log_path(id)) {
            let _ = writeln!(f, "{line}");
        }
    }

    /// Picks up modules an earlier board started that still run.
    fn adopt(&self) {
        let Ok(rd) = std::fs::read_dir(&self.dir) else { return };
        let mut g = self.procs.lock().unwrap();
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("json") {
                continue;
            }
            let Some(id) = p.file_stem().and_then(|x| x.to_str()).map(String::from) else { continue };
            let Ok(text) = std::fs::read_to_string(&p) else { continue };
            let Ok(st) = serde_json::from_str::<StateFile>(&text) else { continue };
            // A recycled pid: the leader's start time differs from the one saved at start.
            let same = match st.start_ticks {
                Some(t) => proc_start_ticks(st.pgid) == Some(t),
                None => true,
            };
            if same && group_alive(st.pgid) {
                let mut pr = Proc::new();
                pr.pgid = Some(st.pgid);
                pr.started_unix = Some(st.started_unix);
                pr.state = ProcState::Running;
                pr.adopted = true;
                g.insert(id, pr);
            } else {
                let _ = std::fs::remove_file(&p);
            }
        }
    }

    pub fn start(&self, id: &str, argv: &[String]) -> Result<u32, String> {
        if argv.is_empty() {
            return Err(format!("{id} is external (no launch command); the board cannot start it"));
        }
        let mut g = self.procs.lock().unwrap();
        let p = g.entry(id.to_string()).or_insert_with(Proc::new);
        if matches!(p.state, ProcState::Running | ProcState::Stopping) {
            return Err(format!("{id} is already {:?}", p.state).to_lowercase());
        }
        let log = OpenOptions::new().create(true).append(true).open(self.log_path(id))
            .map_err(|e| format!("{id}: log file: {e}"))?;
        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..])
            .stdin(Stdio::null())
            .stdout(Stdio::from(log.try_clone().map_err(|e| e.to_string())?))
            .stderr(Stdio::from(log));
        // SAFETY: setsid is async-signal-safe and only affects the child. A new session also means
        // no controlling terminal: closing the board's terminal sends the module no SIGHUP.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        drop(g);
        self.note(id, &format!("[board] started: {}", argv.join(" ")));
        let (rtx, rrx) = std::sync::mpsc::channel();
        self.spawner.lock().unwrap().send((cmd, rtx)).map_err(|_| format!("{id}: spawner thread gone"))?;
        let child = rrx
            .recv()
            .map_err(|_| format!("{id}: spawner thread gone"))?
            .map_err(|e| format!("{id}: cannot start {}: {e}", argv[0]))?;
        let pid = child.id();
        let st = StateFile {
            pgid: pid as i32,
            started_unix: now_unix(),
            argv: argv.to_vec(),
            start_ticks: proc_start_ticks(pid as i32),
        };
        let _ = std::fs::write(self.state_path(id), serde_json::to_string(&st).unwrap_or_default());
        let mut g = self.procs.lock().unwrap();
        let p = g.entry(id.to_string()).or_insert_with(Proc::new);
        if p.started_unix.is_some() {
            p.restarts += 1;
        }
        p.child = Some(child);
        p.pgid = Some(pid as i32);
        p.started_unix = Some(st.started_unix);
        p.state = ProcState::Running;
        p.exit_code = None;
        p.adopted = false;
        Ok(pid)
    }

    /// True when the module's leader is gone (reaped if it is our child) and, for adopted
    /// modules, when the whole group is gone.
    fn leader_gone(&self, id: &str) -> bool {
        let mut g = self.procs.lock().unwrap();
        let Some(p) = g.get_mut(id) else { return true };
        if let Some(c) = p.child.as_mut() {
            match c.try_wait() {
                Ok(Some(st)) => {
                    p.exit_code = st.code();
                    p.child = None;
                    true
                }
                Ok(None) => false,
                Err(_) => true,
            }
        } else {
            p.pgid.map_or(true, |pg| !group_alive(pg))
        }
    }

    /// Stops the module's whole process group. Blocks until it has exited (at most ~10 s).
    pub fn stop(&self, id: &str) -> Result<(), String> {
        let pgid = {
            let mut g = self.procs.lock().unwrap();
            let p = g.get_mut(id).ok_or_else(|| format!("{id} is not running"))?;
            if p.state != ProcState::Running {
                return Err(format!("{id} is not running"));
            }
            p.state = ProcState::Stopping;
            p.pgid
        };
        let Some(pgid) = pgid else { return Ok(()) };
        self.note(id, "[board] stopping: SIGINT to the process group");
        let wait_for = |sig: i32, wait: Duration| -> bool {
            // SAFETY: plain syscall; a negative pid addresses the group.
            unsafe { libc::kill(-pgid, sig) };
            let t = Instant::now();
            while t.elapsed() < wait {
                if self.leader_gone(id) {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            false
        };
        if !wait_for(libc::SIGINT, SIGINT_WAIT) {
            self.note(id, "[board] still running: SIGTERM");
            if !wait_for(libc::SIGTERM, SIGTERM_WAIT) {
                self.note(id, "[board] still running: SIGKILL");
                wait_for(libc::SIGKILL, Duration::from_secs(2));
            }
        }
        // The leader may be gone while children of the group remain (a background child ignores
        // SIGINT): end what is left of the group.
        for (sig, wait) in [(libc::SIGTERM, SIGTERM_WAIT), (libc::SIGKILL, Duration::from_secs(1))] {
            if !group_alive(pgid) {
                break;
            }
            unsafe { libc::kill(-pgid, sig) };
            let t = Instant::now();
            while group_alive(pgid) && t.elapsed() < wait {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        let mut g = self.procs.lock().unwrap();
        if let Some(p) = g.get_mut(id) {
            p.state = ProcState::Stopped;
            p.child = None;
            p.pgid = None;
        }
        drop(g);
        let _ = std::fs::remove_file(self.state_path(id));
        self.note(id, "[board] stopped");
        Ok(())
    }

    /// Copies a log above `max` bytes to `<id>.log.1` and truncates it.
    fn rotate_log(&self, id: &str, max: u64) {
        let p = self.log_path(id);
        if std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0) <= max {
            return;
        }
        let old = self.dir.join(format!("{id}.log.1"));
        if std::fs::copy(&p, &old).is_ok() {
            if let Ok(f) = OpenOptions::new().write(true).open(&p) {
                let _ = f.set_len(0);
            }
            self.note(id, &format!("[board] log rotated (previous part in {id}.log.1)"));
        }
    }

    /// Notices modules that exited on their own, and keeps the logs below `LOG_MAX`.
    pub fn poll(&self) {
        let all: Vec<String> = self.procs.lock().unwrap().keys().cloned().collect();
        for id in &all {
            self.rotate_log(id, LOG_MAX);
        }
        let ids: Vec<String> = {
            let g = self.procs.lock().unwrap();
            g.iter().filter(|(_, p)| p.state == ProcState::Running).map(|(k, _)| k.clone()).collect()
        };
        for id in ids {
            let exited = {
                let mut g = self.procs.lock().unwrap();
                let Some(p) = g.get_mut(&id) else { continue };
                let pgid = p.pgid;
                let gone = match p.child.as_mut() {
                    Some(c) => match c.try_wait() {
                        Ok(Some(st)) => {
                            p.exit_code = st.code();
                            p.child = None;
                            true
                        }
                        _ => false,
                    },
                    None => pgid.map_or(true, |pg| !group_alive(pg)),
                };
                if gone {
                    p.state = ProcState::Exited;
                    if let Some(pg) = pgid {
                        // Leftover children of the group would keep publishing: end them too.
                        unsafe { libc::kill(-pg, libc::SIGTERM) };
                    }
                    p.pgid = None;
                    Some(p.exit_code)
                } else {
                    None
                }
            };
            if let Some(code) = exited {
                let _ = std::fs::remove_file(self.state_path(&id));
                self.note(&id, &format!("[board] exited on its own ({})", code.map_or("signal / unknown".into(), |c| c.to_string())));
            }
        }
    }

    pub fn view(&self, id: &str) -> ProcView {
        let g = self.procs.lock().unwrap();
        match g.get(id) {
            None => ProcView { state: ProcState::Stopped, pid: None, uptime_s: None, exit_code: None, restarts: 0, adopted: false },
            Some(p) => ProcView {
                state: p.state,
                pid: p.pgid.map(|x| x as u32),
                uptime_s: if p.state == ProcState::Running { p.started_unix.map(|t| (now_unix() - t).max(0.0)) } else { None },
                exit_code: p.exit_code,
                restarts: p.restarts,
                adopted: p.adopted,
            },
        }
    }

    /// Last `n` lines of the module's log file.
    pub fn log(&self, id: &str, n: usize) -> Vec<String> {
        tail(&self.log_path(id), n)
    }

    /// Stops every running module, in the given order (only on an explicit "stack down").
    pub fn stop_all(&self, order: &[String]) {
        for id in order {
            if self.view(id).state == ProcState::Running {
                let _ = self.stop(id);
            }
        }
    }
}

fn tail(path: &Path, n: usize) -> Vec<String> {
    let Ok(mut f) = std::fs::File::open(path) else { return Vec::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(64 * 1024);
    let _ = f.seek(SeekFrom::Start(start));
    let mut buf = String::new();
    let _ = f.read_to_string(&mut buf);
    let lines: Vec<&str> = buf.lines().collect();
    let skip = if start > 0 { 1 } else { 0 }; // first line may be cut
    let body = &lines[skip.min(lines.len())..];
    body[body.len().saturating_sub(n)..].iter().map(|s| s.to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ur-cb-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn start_stop_group() {
        let s = Supervisor::new(tmpdir("a"));
        let argv: Vec<String> = ["sh", "-c", "echo hello; sleep 30 & wait"].iter().map(|x| x.to_string()).collect();
        let pid = s.start("m", &argv).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(s.view("m").state, ProcState::Running);
        assert!(s.log("m", 10).iter().any(|l| l == "hello"));
        s.stop("m").unwrap();
        assert_eq!(s.view("m").state, ProcState::Stopped);
        let t = Instant::now();
        while group_alive(pid as i32) && t.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!group_alive(pid as i32), "process group still alive");
        assert!(s.start("x", &[]).is_err());
    }

    #[test]
    fn stale_state_file_with_another_start_time_is_not_adopted() {
        let dir = tmpdir("d");
        let _ = std::fs::create_dir_all(&dir);
        // Our own test process is alive: a state file naming it with a wrong start time is stale.
        let me = std::process::id() as i32;
        let st = StateFile { pgid: me, started_unix: 0.0, argv: vec![], start_ticks: Some(proc_start_ticks(me).unwrap() + 1) };
        std::fs::write(dir.join("ghost.json"), serde_json::to_string(&st).unwrap()).unwrap();
        let s = Supervisor::new(&dir);
        assert_eq!(s.view("ghost").state, ProcState::Stopped);
        assert!(!dir.join("ghost.json").exists(), "stale state file kept");
    }

    #[test]
    fn log_is_rotated_and_the_module_keeps_writing() {
        let s = Supervisor::new(tmpdir("e"));
        s.start("w", &["sh".into(), "-c".into(), "i=0; while [ $i -lt 400 ]; do echo line$i; i=$((i+1)); sleep 0.002; done; sleep 30".into()]).unwrap();
        std::thread::sleep(Duration::from_millis(400));
        s.rotate_log("w", 100);
        std::thread::sleep(Duration::from_millis(1500));
        let rotated = std::fs::read_to_string(s.dir.join("w.log.1")).unwrap();
        assert!(rotated.contains("line0"));
        let cur = std::fs::read_to_string(s.dir.join("w.log")).unwrap();
        assert!(cur.contains("line399"), "module stopped writing after rotation");
        assert!(!cur.contains("line0\n"), "log not truncated");
        assert!(!cur.starts_with('\0'), "truncation left a hole: file not opened with O_APPEND");
        s.stop("w").unwrap();
    }

    #[test]
    fn modules_do_not_inherit_a_reniced_thread() {
        let s = std::sync::Arc::new(Supervisor::new(tmpdir("f")));
        let s2 = s.clone();
        let pid = std::thread::spawn(move || {
            nice_current_thread(12).unwrap();
            s2.start("n", &["sh".into(), "-c".into(), "sleep 30".into()]).unwrap()
        })
        .join()
        .unwrap();
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
        let nice: i32 = stat[stat.rfind(')').unwrap() + 1..].split_whitespace().nth(16).unwrap().parse().unwrap();
        // SAFETY: plain syscall reading this thread's niceness.
        let mine = unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) };
        assert_eq!(nice, mine, "module inherited the reniced thread's priority");
        s.stop("n").unwrap();
    }

    #[test]
    fn exits_on_its_own() {
        let s = Supervisor::new(tmpdir("b"));
        s.start("e", &["sh".into(), "-c".into(), "exit 3".into()]).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        s.poll();
        let v = s.view("e");
        assert_eq!(v.state, ProcState::Exited);
        assert_eq!(v.exit_code, Some(3));
    }

    #[test]
    fn module_outlives_the_board_and_is_adopted() {
        let dir = tmpdir("c");
        let pid = {
            let s = Supervisor::new(&dir);
            s.start("m", &["sh".into(), "-c".into(), "sleep 30".into()]).unwrap()
            // the board (supervisor) goes away here without stopping anything
        };
        std::thread::sleep(Duration::from_millis(200));
        assert!(group_alive(pid as i32), "module died with the board");
        let s2 = Supervisor::new(&dir);
        let v = s2.view("m");
        assert_eq!(v.state, ProcState::Running);
        assert!(v.adopted);
        s2.stop("m").unwrap();
        let t = Instant::now();
        while group_alive(pid as i32) && t.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!group_alive(pid as i32));
    }
}
