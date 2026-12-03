//! A shell in the browser (ur-pit's Terminal tab): `GET /api/term` upgrades to a WebSocket and runs a login
//! bash on a pseudo-terminal in the board's environment (ROS sourced, the car's DDS settings).
//!
//! Who may open it:
//! - only when the car enables it (`UR_PIT_TERMINAL=1`);
//! - only over HTTPS: the request must come from the TLS front end on this machine (peer 127.0.0.1 and the
//!   `X-UR-HTTPS` header it adds), unless `UR_PIT_TERMINAL_INSECURE=1` (tests);
//! - the first message must carry a valid login (`{"token": session, "cols", "rows"}`);
//! - one terminal at a time; closed after `IDLE` without input; opening and closing are board events.
//!
//! Wire: client → server binary frames are keystrokes, text frames are JSON control (`{"resize": [cols, rows]}`);
//! server → client binary frames are the terminal's output.

use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const IDLE: Duration = Duration::from_secs(30 * 60);
static BUSY: AtomicBool = AtomicBool::new(false);

pub fn enabled() -> bool {
    std::env::var("UR_PIT_TERMINAL").is_ok_and(|v| v == "1")
}

fn insecure_ok() -> bool {
    std::env::var("UR_PIT_TERMINAL_INSECURE").is_ok_and(|v| v == "1")
}

/// Whether this request may open a terminal (before the login check): enabled, and over HTTPS.
pub fn transport_ok(peer_loopback: bool, via_https: bool) -> Result<(), &'static str> {
    if !enabled() {
        return Err("the terminal is not enabled on this car (UR_PIT_TERMINAL=1)");
    }
    if !(insecure_ok() || (peer_loopback && via_https)) {
        return Err("the terminal opens only over HTTPS (https://<car>/)");
    }
    Ok(())
}

/// One client frame: (opcode, payload). Handles masking and fragments up to `max` bytes.
fn read_frame(r: &mut impl Read, max: usize) -> io::Result<(u8, Vec<u8>)> {
    let mut out = Vec::new();
    let mut opcode = 0u8;
    loop {
        let mut h = [0u8; 2];
        r.read_exact(&mut h)?;
        let fin = h[0] & 0x80 != 0;
        let op = h[0] & 0x0f;
        if op != 0 {
            opcode = op;
        }
        let masked = h[1] & 0x80 != 0;
        let mut len = u64::from(h[1] & 0x7f);
        if len == 126 {
            let mut b = [0u8; 2];
            r.read_exact(&mut b)?;
            len = u64::from(u16::from_be_bytes(b));
        } else if len == 127 {
            let mut b = [0u8; 8];
            r.read_exact(&mut b)?;
            len = u64::from_be_bytes(b);
        }
        if out.len() as u64 + len > max as u64 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
        }
        let mut mask = [0u8; 4];
        if masked {
            r.read_exact(&mut mask)?;
        }
        let start = out.len();
        out.resize(start + len as usize, 0);
        r.read_exact(&mut out[start..])?;
        if masked {
            for (i, b) in out[start..].iter_mut().enumerate() {
                *b ^= mask[i % 4];
            }
        }
        if fin {
            return Ok((opcode, out));
        }
    }
}

fn send_binary(w: &mut impl Write, payload: &[u8]) -> io::Result<()> {
    let mut buf = Vec::with_capacity(payload.len() + 10);
    ur_telemetry::ws::push_binary(payload, &mut buf);
    w.write_all(&buf)
}

fn send_close(w: &mut impl Write, reason: &str) {
    // Close frame with status 1008 (policy) and a short reason the browser shows.
    let r = reason.as_bytes();
    let n = r.len().min(120);
    let mut f = vec![0x88u8, (2 + n) as u8, 0x03, 0xf0];
    f.extend_from_slice(&r[..n]);
    let _ = w.write_all(&f);
}

fn set_size(fd: i32, cols: u16, rows: u16) {
    let ws = libc::winsize { ws_row: rows.max(1), ws_col: cols.max(1), ws_xpixel: 0, ws_ypixel: 0 };
    // SAFETY: ioctl on our own pty master with a valid winsize.
    unsafe {
        libc::ioctl(fd, libc::TIOCSWINSZ, &ws);
    }
}

/// Runs a terminal session on an already-upgraded WebSocket. `check` validates the login token; `log` records
/// board events.
pub fn serve(mut s: TcpStream, check: impl Fn(&str) -> bool, log: impl Fn(&str, String), who: String) -> io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(15)))?;
    let (op, first) = match read_frame(&mut s, 4096) {
        Ok(f) => f,
        Err(_) => return Ok(()),
    };
    let hello: serde_json::Value = if op == 1 { serde_json::from_slice(&first).unwrap_or_default() } else { serde_json::Value::Null };
    if !check(hello["token"].as_str().unwrap_or("")) {
        send_close(&mut s, "log in first");
        return Ok(());
    }
    if BUSY.swap(true, Ordering::SeqCst) {
        send_close(&mut s, "another terminal is open (one at a time)");
        return Ok(());
    }
    struct Release;
    impl Drop for Release {
        fn drop(&mut self) {
            BUSY.store(false, Ordering::SeqCst);
        }
    }
    let _release = Release;

    // Pseudo-terminal and a login shell on it, in its own session (so closing kills the whole group).
    let (mut master, mut slave) = (0i32, 0i32);
    // SAFETY: openpty fills two new file descriptors.
    if unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null(), std::ptr::null()) } != 0 {
        send_close(&mut s, "no pty");
        return Ok(());
    }
    // SAFETY: both descriptors were just created and are owned here.
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
    set_size(master.as_raw_fd(), hello["cols"].as_u64().unwrap_or(100) as u16, hello["rows"].as_u64().unwrap_or(30) as u16);
    let cwd = ["/work/unicorn-rs", "/work"].into_iter().find(|p| std::path::Path::new(p).is_dir()).unwrap_or("/tmp");
    let mut cmd = Command::new("bash");
    cmd.arg("-l")
        .current_dir(cwd)
        .env("TERM", "xterm-256color")
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave));
    // SAFETY: setsid and TIOCSCTTY are async-signal-safe; run in the child before exec.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            libc::ioctl(0, libc::TIOCSCTTY, 0);
            Ok(())
        });
    }
    let mut child = cmd.spawn()?;
    let pgid = child.id() as i32;
    log("info", format!("terminal opened by {who}"));

    // Output: pty master → WebSocket.
    let done = Arc::new(AtomicBool::new(false));
    let mut out_sock = s.try_clone()?;
    let mut reader = std::fs::File::from(master.try_clone()?);
    let d2 = done.clone();
    let pump = std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        while !d2.load(Ordering::Relaxed) {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break, // shell exited (EIO on Linux)
                Ok(n) => {
                    if send_binary(&mut out_sock, &buf[..n]).is_err() {
                        break;
                    }
                }
            }
        }
        d2.store(true, Ordering::Relaxed);
        let _ = out_sock.shutdown(std::net::Shutdown::Both);
    });

    // Input: WebSocket → pty master; resize; idle timeout.
    let mut writer = std::fs::File::from(master.try_clone()?);
    s.set_read_timeout(Some(Duration::from_secs(1)))?;
    let mut last_input = Instant::now();
    let mut reason = "closed";
    while !done.load(Ordering::Relaxed) {
        match read_frame(&mut s, 1 << 20) {
            Ok((2, data)) => {
                last_input = Instant::now();
                if writer.write_all(&data).is_err() {
                    break;
                }
            }
            Ok((1, text)) => {
                let v: serde_json::Value = serde_json::from_slice(&text).unwrap_or_default();
                if let Some(r) = v["resize"].as_array() {
                    let c = r.first().and_then(|x| x.as_u64()).unwrap_or(100) as u16;
                    let rr = r.get(1).and_then(|x| x.as_u64()).unwrap_or(30) as u16;
                    set_size(master.as_raw_fd(), c, rr);
                }
            }
            Ok((8, _)) => break,
            Ok(_) => {}
            Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
                if last_input.elapsed() > IDLE {
                    reason = "idle for 30 min";
                    send_close(&mut s, "closed after 30 min without input");
                    break;
                }
            }
            Err(_) => break,
        }
    }
    done.store(true, Ordering::Relaxed);
    // SAFETY: signal the shell's process group (its own session) to hang up, then make sure it is gone.
    unsafe {
        libc::kill(-pgid, libc::SIGHUP);
    }
    std::thread::sleep(Duration::from_millis(200));
    let _ = child.kill();
    let _ = child.wait();
    let _ = s.shutdown(std::net::Shutdown::Both);
    let _ = pump.join();
    log("info", format!("terminal of {who} {reason}"));
    Ok(())
}
