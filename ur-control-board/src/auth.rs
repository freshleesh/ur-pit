//! Password login without sending the password (DESIGN_V2 §6.2, plain HTTP on the team WiFi):
//!
//! 1. `GET /api/login` → `{"nonce"}` (random, single use, 60 s).
//! 2. The client sends `{"nonce", "proof": hex(HMAC-SHA256(key = password, msg = nonce))}` to
//!    `POST /api/login` → `{"session", "expires_s"}`.
//! 3. Every command and the telemetry (`ur_pit_bridge`) use the session as their token.
//!
//! Someone listening on the WiFi sees nonces, proofs and sessions, never the password; a session
//! they copy works until it expires (12 h) or the password changes. The password lives in a file
//! readable by the car's user only (`ur-pit password` writes it); sessions are kept in
//! `<state_dir>/sessions.json` (0600) so the bridge accepts them too.
//!
//! SHA-256 and HMAC are implemented here (no dependency); tested against FIPS / RFC 4231 vectors.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const SESSION_TTL: Duration = Duration::from_secs(12 * 3600);
const NONCE_TTL: Duration = Duration::from_secs(60);

pub fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
        0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
        0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
        0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
        0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let mut m = data.to_vec();
    let bits = (data.len() as u64).wrapping_mul(8);
    m.push(0x80);
    while m.len() % 64 != 56 {
        m.push(0);
    }
    m.extend_from_slice(&bits.to_be_bytes());
    for c in m.chunks(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([c[4 * i], c[4 * i + 1], c[4 * i + 2], c[4 * i + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let mut v = h;
        for i in 0..64 {
            let s1 = v[4].rotate_right(6) ^ v[4].rotate_right(11) ^ v[4].rotate_right(25);
            let ch = (v[4] & v[5]) ^ (!v[4] & v[6]);
            let t1 = v[7].wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = v[0].rotate_right(2) ^ v[0].rotate_right(13) ^ v[0].rotate_right(22);
            let maj = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]);
            let t2 = s0.wrapping_add(maj);
            v = [t1.wrapping_add(t2), v[0], v[1], v[2], v[3].wrapping_add(t1), v[4], v[5], v[6]];
        }
        for (x, y) in h.iter_mut().zip(v) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = [0u8; 32];
    for (i, x) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&x.to_be_bytes());
    }
    out
}

pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..32].copy_from_slice(&sha256(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = k.iter().map(|b| b ^ 0x36).collect::<Vec<u8>>();
    inner.extend_from_slice(msg);
    let mut outer = k.iter().map(|b| b ^ 0x5c).collect::<Vec<u8>>();
    outer.extend_from_slice(&sha256(&inner));
    sha256(&outer)
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// 16 random bytes as hex (from /dev/urandom).
pub fn random_hex() -> String {
    let mut b = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut b);
    }
    hex(&b)
}

fn now_s() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Constant-time comparison of two strings.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Reads a password file: the first line, trimmed. None if missing or empty.
pub fn read_password(path: &Path) -> Option<String> {
    let t = std::fs::read_to_string(path).ok()?;
    let p = t.lines().next()?.trim().to_string();
    (!p.is_empty()).then_some(p)
}

/// Key of `sessions.json` holding the fingerprint of the password the sessions were made with.
const PW_KEY: &str = "_pw";

/// A short fingerprint of the password (not reversible to it in practice; the file is 0600 next to
/// the password file anyway). Sessions made with another password are not accepted, so changing the
/// password logs everyone out at once, on the board and on the bridge.
pub fn password_fingerprint(pw: &str) -> u64 {
    let h = hmac_sha256(pw.as_bytes(), b"ur-pit sessions");
    u64::from_le_bytes(h[..8].try_into().unwrap())
}

/// Sessions shared with the bridge through `<state_dir>/sessions.json`: `{session: expires_unix,
/// "_pw": fingerprint}`. Returns the sessions and the fingerprint they were made with.
pub fn load_sessions(path: &Path) -> (BTreeMap<String, u64>, Option<u64>) {
    let mut m: BTreeMap<String, u64> = std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let fp = m.remove(PW_KEY);
    (m, fp)
}

/// True when `token` is a live session in `sessions_file` made with the current password in
/// `password_file` (used by the bridge).
pub fn session_valid(sessions_file: &Path, password_file: Option<&Path>, token: &str) -> bool {
    let Some(pw) = password_file.and_then(read_password) else { return false };
    let (m, fp) = load_sessions(sessions_file);
    let now = now_s();
    !token.is_empty() && fp == Some(password_fingerprint(&pw)) && m.iter().any(|(s, exp)| *exp > now && same(s, token))
}

pub struct Auth {
    password_file: Option<PathBuf>,
    sessions_file: PathBuf,
    nonces: Mutex<BTreeMap<String, u64>>,
    /// Sessions and the fingerprint of the password they were made with.
    sessions: Mutex<(BTreeMap<String, u64>, Option<u64>)>,
    /// Failed logins in the last minute (slows guessing: at most 10 per minute).
    failures: Mutex<Vec<u64>>,
}

impl Auth {
    pub fn new(password_file: Option<PathBuf>, state_dir: &Path) -> Self {
        let sessions_file = state_dir.join("sessions.json");
        let now = now_s();
        let (sessions, fp) = load_sessions(&sessions_file);
        let sessions = sessions.into_iter().filter(|(_, e)| *e > now).collect();
        Self { password_file, sessions_file, nonces: Mutex::default(), sessions: Mutex::new((sessions, fp)), failures: Mutex::default() }
    }

    /// The sessions, emptied first when the password changed since they were made.
    fn current(&self) -> (std::sync::MutexGuard<'_, (BTreeMap<String, u64>, Option<u64>)>, Option<u64>) {
        let fp = self.password().map(|p| password_fingerprint(&p));
        let mut g = self.sessions.lock().unwrap();
        if g.1 != fp {
            if !g.0.is_empty() {
                eprintln!("[control_board] the password changed: every session is logged out");
            }
            g.0.clear();
            g.1 = fp;
            self.save(&g);
        }
        (g, fp)
    }

    /// The password, re-read on every use (so `ur-pit password` takes effect without a restart).
    pub fn password(&self) -> Option<String> {
        self.password_file.as_deref().and_then(read_password)
    }

    pub fn enabled(&self) -> bool {
        self.password().is_some()
    }

    pub fn challenge(&self) -> String {
        let n = random_hex();
        let now = now_s();
        let mut g = self.nonces.lock().unwrap();
        g.retain(|_, t| now.saturating_sub(*t) < NONCE_TTL.as_secs());
        g.insert(n.clone(), now);
        n
    }

    /// Checks the proof for a nonce (single use) and returns a new session.
    pub fn login(&self, nonce: &str, proof: &str) -> Result<(String, u64), String> {
        let now = now_s();
        {
            let mut f = self.failures.lock().unwrap();
            f.retain(|t| now.saturating_sub(*t) < 60);
            if f.len() >= 10 {
                return Err("too many wrong passwords: wait a minute".into());
            }
        }
        let pw = self.password().ok_or("no password is set on the car (ur-pit password)")?;
        let fresh = self.nonces.lock().unwrap().remove(nonce).is_some_and(|t| now.saturating_sub(t) < NONCE_TTL.as_secs());
        if !fresh {
            return Err("login expired: try again".into());
        }
        if !same(&hex(&hmac_sha256(pw.as_bytes(), nonce.as_bytes())), &proof.to_lowercase()) {
            self.failures.lock().unwrap().push(now);
            return Err("wrong password".into());
        }
        let s = random_hex() + &random_hex();
        let exp = now + SESSION_TTL.as_secs();
        let (mut g, _) = self.current();
        g.0.retain(|_, e| *e > now);
        g.0.insert(s.clone(), exp);
        self.save(&g);
        Ok((s, SESSION_TTL.as_secs()))
    }

    pub fn logout(&self, session: &str) {
        let mut g = self.sessions.lock().unwrap();
        g.0.remove(session);
        self.save(&g);
    }

    /// A live session.
    pub fn check(&self, token: &str) -> bool {
        let now = now_s();
        if token.is_empty() {
            return false;
        }
        let (g, fp) = self.current();
        fp.is_some() && g.0.iter().any(|(s, e)| *e > now && same(s, token))
    }

    fn save(&self, g: &(BTreeMap<String, u64>, Option<u64>)) {
        use std::os::unix::fs::OpenOptionsExt;
        let tmp = self.sessions_file.with_extension("json.tmp");
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(&tmp) {
            use std::io::Write;
            let mut m = g.0.clone();
            if let Some(fp) = g.1 {
                m.insert(PW_KEY.into(), fp);
            }
            let _ = f.write_all(serde_json::to_string(&m).unwrap_or_default().as_bytes());
            let _ = std::fs::rename(&tmp, &self.sessions_file);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_and_hmac_vectors() {
        assert_eq!(hex(&sha256(b"abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(hex(&sha256(b"")), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        // RFC 4231 test case 2.
        assert_eq!(hex(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    #[test]
    fn login_flow() {
        let d = std::env::temp_dir().join(format!("ur-auth-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&d);
        let pw = d.join("password");
        std::fs::write(&pw, "s3cret\n").unwrap();
        let a = Auth::new(Some(pw.clone()), &d);
        let n = a.challenge();
        assert!(a.login(&n, "00").is_err(), "wrong proof");
        let n = a.challenge();
        let (s, _) = a.login(&n, &hex(&hmac_sha256(b"s3cret", n.as_bytes()))).unwrap();
        assert!(a.check(&s) && !a.check("x"));
        assert!(a.login(&n, &hex(&hmac_sha256(b"s3cret", n.as_bytes()))).is_err(), "a nonce is single use");
        let sf = d.join("sessions.json");
        assert!(session_valid(&sf, Some(&pw), &s), "the bridge sees the session");
        a.logout(&s);
        assert!(!a.check(&s) && !session_valid(&sf, Some(&pw), &s));
        // A new password logs everyone out, on the bridge before the board even looks.
        let n = a.challenge();
        let (s2, _) = a.login(&n, &hex(&hmac_sha256(b"s3cret", n.as_bytes()))).unwrap();
        assert!(a.check(&s2) && session_valid(&sf, Some(&pw), &s2));
        std::fs::write(&pw, "n3w-password\n").unwrap();
        assert!(!session_valid(&sf, Some(&pw), &s2), "bridge: old session refused after the change");
        assert!(!a.check(&s2), "board: old session refused after the change");
        let n = a.challenge();
        let (s3, _) = a.login(&n, &hex(&hmac_sha256(b"n3w-password", n.as_bytes()))).unwrap();
        assert!(a.check(&s3) && session_valid(&sf, Some(&pw), &s3), "the new password works at once, no restart");
        // A restarted board keeps sessions of the same password.
        assert!(Auth::new(Some(pw.clone()), &d).check(&s3));
    }
}
