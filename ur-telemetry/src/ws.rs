//! The minimal RFC 6455 WebSocket server side the telemetry port needs (DESIGN_V2 §5.1):
//! handshake, binary messages in both directions, close. One binary message carries exactly one
//! postcard `Msg` (server → browser) or `ClientMsg` (browser → server), without the 4-byte length
//! prefix of the raw TCP framing. Text frames close the connection; pings are answered by
//! dropping them (browsers do not send pings; the credit flow keeps the link alive).
//! SHA-1 and base64 are implemented here for the handshake only, to keep the crate dependency-free.

use std::io::{self, Read, Write};

const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/// Reads the HTTP upgrade request (the stream must be positioned at `GET `) and answers 101.
/// Returns the request path.
pub fn handshake<S: Read + Write>(s: &mut S) -> io::Result<String> {
    let mut req = Vec::with_capacity(1024);
    let mut b = [0u8; 1];
    while !req.ends_with(b"\r\n\r\n") {
        if req.len() > 16 * 1024 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "HTTP request too long"));
        }
        if s.read(&mut b)? == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        req.push(b[0]);
    }
    let text = String::from_utf8_lossy(&req);
    let mut lines = text.split("\r\n");
    let path = lines.next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/").to_string();
    let mut key = None;
    let mut upgrade = false;
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            let (k, v) = (k.trim().to_ascii_lowercase(), v.trim());
            if k == "sec-websocket-key" {
                key = Some(v.to_string());
            } else if k == "upgrade" && v.eq_ignore_ascii_case("websocket") {
                upgrade = true;
            }
        }
    }
    let Some(key) = key.filter(|_| upgrade) else {
        let _ = s.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not a WebSocket upgrade"));
    };
    let accept = base64(&sha1(format!("{key}{GUID}").as_bytes()));
    s.write_all(
        format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        )
        .as_bytes(),
    )?;
    Ok(path)
}

/// `Sec-WebSocket-Accept` for a client's `Sec-WebSocket-Key` (RFC 6455), for servers that parse the request
/// themselves (the control board's terminal).
pub fn accept_key(key: &str) -> String {
    base64(&sha1(format!("{}{GUID}", key.trim()).as_bytes()))
}

/// Header of an unmasked server → client binary message carrying `len` bytes.
pub fn binary_header(len: usize, out: &mut Vec<u8>) {
    out.push(0x82); // FIN + binary
    if len < 126 {
        out.push(len as u8);
    } else if len <= 0xFFFF {
        out.push(126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
}

/// Appends `payload` as one binary message.
pub fn push_binary(payload: &[u8], out: &mut Vec<u8>) {
    binary_header(payload.len(), out);
    out.extend_from_slice(payload);
}

/// Reads the next complete binary message (reassembling fragments). `Ok(None)` on close.
pub fn read_message<R: Read>(r: &mut R, max: usize) -> io::Result<Option<Vec<u8>>> {
    let mut msg: Vec<u8> = Vec::new();
    let mut started = false;
    loop {
        let mut h = [0u8; 2];
        match r.read_exact(&mut h) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
            Err(e) => return Err(e),
        }
        let fin = h[0] & 0x80 != 0;
        let op = h[0] & 0x0F;
        let masked = h[1] & 0x80 != 0;
        let mut len = (h[1] & 0x7F) as u64;
        if len == 126 {
            let mut b = [0u8; 2];
            r.read_exact(&mut b)?;
            len = u16::from_be_bytes(b) as u64;
        } else if len == 127 {
            let mut b = [0u8; 8];
            r.read_exact(&mut b)?;
            len = u64::from_be_bytes(b);
        }
        if len as usize > max || msg.len() + len as usize > max {
            return Err(io::Error::new(io::ErrorKind::InvalidData, format!("WebSocket message of {len} bytes")));
        }
        let mut mask = [0u8; 4];
        if masked {
            r.read_exact(&mut mask)?;
        } else {
            // RFC 6455 §5.1: a client must mask every frame.
            return Err(io::Error::new(io::ErrorKind::InvalidData, "unmasked client frame"));
        }
        let mut data = vec![0u8; len as usize];
        r.read_exact(&mut data)?;
        for (i, b) in data.iter_mut().enumerate() {
            *b ^= mask[i % 4];
        }
        match op {
            0x8 => return Ok(None),          // close
            0x9 | 0xA => continue,           // ping / pong: ignored
            0x1 => return Err(io::Error::new(io::ErrorKind::InvalidData, "text frame on the telemetry socket")),
            0x2 if !started => {
                started = true;
                msg = data;
            }
            0x0 if started => msg.extend_from_slice(&data),
            _ => return Err(io::Error::new(io::ErrorKind::InvalidData, format!("unexpected WebSocket opcode {op}"))),
        }
        if fin {
            return Ok(Some(msg));
        }
    }
}

/// Close frame (status 1000), unmasked.
pub fn close_frame() -> [u8; 4] {
    [0x88, 0x02, 0x03, 0xE8]
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let mut m = data.to_vec();
    let bits = (data.len() as u64).wrapping_mul(8);
    m.push(0x80);
    while m.len() % 64 != 56 {
        m.push(0);
    }
    m.extend_from_slice(&bits.to_be_bytes());
    for chunk in m.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[4 * i], chunk[4 * i + 1], chunk[4 * i + 2], chunk[4 * i + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = t;
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e]) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::new();
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            s.push(if i <= c.len() { T[(n >> (18 - 6 * i)) as usize & 63] as char } else { '=' });
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc6455_accept_key() {
        // RFC 6455 §1.3 example.
        assert_eq!(base64(&sha1(format!("dGhlIHNhbXBsZSBub25jZQ=={GUID}").as_bytes())), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
    }

    #[test]
    fn masked_fragmented_message_round_trip() {
        let payload: Vec<u8> = (0..300u32).map(|i| i as u8).collect();
        let mask = [1u8, 2, 3, 4];
        let mut wire = Vec::new();
        for (i, part) in payload.chunks(200).enumerate() {
            let last = i == 1;
            wire.push(if i == 0 { 0x02 } else { 0x00 } | if last { 0x80 } else { 0 });
            if part.len() < 126 {
                wire.push(0x80 | part.len() as u8);
            } else {
                wire.push(0x80 | 126);
                wire.extend_from_slice(&(part.len() as u16).to_be_bytes());
            }
            wire.extend_from_slice(&mask);
            wire.extend(part.iter().enumerate().map(|(j, b)| b ^ mask[j % 4]));
        }
        let got = read_message(&mut wire.as_slice(), 1 << 20).unwrap().unwrap();
        assert_eq!(got, payload);
    }
}
