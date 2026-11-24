//! "Here I am": every 2 s the board sends a small UDP datagram to the broadcast address of each
//! network interface (the team router's network, the car's own hotspot, a wired link), so a
//! viewer finds the car without knowing its address (`ur-pitwall discover`, `--connect auto`).
//! Read-only and fire-and-forget: nothing is received, and a failing send is ignored.

use serde_json::json;
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub const PORT: u16 = 7690;

/// Broadcast addresses of the IPv4 interfaces that are up (loopback and docker bridges left out).
pub fn broadcast_addrs() -> Vec<(String, Ipv4Addr)> {
    let mut out = Vec::new();
    // SAFETY: getifaddrs/freeifaddrs pair; the list is only read between them.
    unsafe {
        let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut ifap) != 0 {
            return out;
        }
        let mut p = ifap;
        while !p.is_null() {
            let ifa = &*p;
            p = ifa.ifa_next;
            if ifa.ifa_addr.is_null() || (*ifa.ifa_addr).sa_family as i32 != libc::AF_INET {
                continue;
            }
            let flags = ifa.ifa_flags as i32;
            if flags & libc::IFF_UP == 0 || flags & libc::IFF_BROADCAST == 0 || flags & libc::IFF_LOOPBACK != 0 {
                continue;
            }
            let name = std::ffi::CStr::from_ptr(ifa.ifa_name).to_string_lossy().to_string();
            if name.starts_with("docker") || name.starts_with("br-") || name.starts_with("veth") {
                continue;
            }
            // The broadcast address: `ifa_ifu` on Linux, `ifa_dstaddr` on macOS and the BSDs.
            #[cfg(any(target_os = "linux", target_os = "android"))]
            let b = ifa.ifa_ifu;
            #[cfg(not(any(target_os = "linux", target_os = "android")))]
            let b = ifa.ifa_dstaddr;
            if b.is_null() {
                continue;
            }
            let sin = &*(b as *const libc::sockaddr_in);
            out.push((name, Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr))));
        }
        libc::freeifaddrs(ifap);
    }
    out
}

/// Sends the beacon until `stop`. `info` is the static part (car name, ports, mode).
pub fn run(info: serde_json::Value, port: u16, stop: Arc<AtomicBool>) {
    let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else { return };
    if sock.set_broadcast(true).is_err() {
        return;
    }
    let mut seq = 0u64;
    while !stop.load(Ordering::Relaxed) {
        let mut msg = info.clone();
        msg["seq"] = json!(seq);
        let bytes = msg.to_string();
        for (_, b) in broadcast_addrs() {
            let _ = sock.send_to(bytes.as_bytes(), SocketAddrV4::new(b, port));
        }
        seq += 1;
        std::thread::sleep(Duration::from_secs(2));
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn finds_some_interface_or_none_without_crashing() {
        let v = super::broadcast_addrs();
        assert!(v.iter().all(|(n, _)| !n.is_empty()));
    }
}
