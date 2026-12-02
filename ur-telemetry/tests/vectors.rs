//! Golden vectors of the wire format (DESIGN_V2 §5): one `<name>.bin` (postcard bytes, exactly
//! one WebSocket binary message / the payload of one TCP frame) and one `<name>.json` (the same
//! value as serde JSON) per message variant, plus a 3-frame `.urtel` file. Other implementations
//! (the web viewer's TypeScript codec) decode the .bin and compare with the .json.
//!
//! `cargo test -p ur-telemetry --test vectors` checks that the files still match the code, so a
//! wire change cannot slip in. To regenerate after an intended change:
//! `UR_WRITE_VECTORS=1 cargo test -p ur-telemetry --test vectors`.

use std::path::PathBuf;
use ur_telemetry::*;

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/vectors")
}

fn msgs() -> Vec<(&'static str, Msg)> {
    vec![
        ("msg_00_hello", Msg::Hello(ServerHello { version: 1, accepted: true, reason: String::new(), car: "unicorn3".into(), commands: vec!["initial_pose".into(), "channels".into()], authenticated: true, server_t: 1000.5 })),
        ("msg_01_meta", Msg::Meta(Meta { source: "ros".into(), label: "live · ego · f".into(), info: "{\"map\":\"f\"}".into() })),
        ("msg_02_track", Msg::Track(Track { name: "f".into(), raceline: vec![[0.0, 0.0, 3.5, 0.0], [1.0, 0.5, 4.0, 1.1]], ..Default::default() })),
        ("msg_03_map", Msg::Map(MapImage::encode(0.05, [-1.0, -2.0, 0.0], 4, 2, &[0, 0, 100, 100, 255, 255, 0, 100]))),
        ("msg_04_car", Msg::Car(CarState { t: 12.5, car: "ego".into(), x: 1.0, y: -2.0, yaw: 0.5, vx: 3.25, vy: -0.125, r: 0.75, ax: 0.5, ay: -1.5, steer: 0.1, cmd_steer: 0.12, cmd_speed: 3.5, target_speed: f32::NAN, s: 42.0, d: -0.25 })),
        ("msg_05_stack", Msg::Stack(StackState { t: 12.5, car: "ego".into(), state: "GB_TRACK".into(), local: vec![[1.0, 2.0, 3.0]], ..Default::default() })),
        ("msg_06_obstacles", Msg::Obstacles(Obstacles { t: 12.5, car: "ego".into(), ..Default::default() })),
        ("msg_07_scan", Msg::Scan(Scan { t: 12.5, car: "ego".into(), angle_min: -3.14, angle_inc: 0.0175, ranges_mm: vec![0, 1500, 65534] })),
        ("msg_08_event", Msg::Event(Event { t: 30.0, car: "ego".into(), kind: "lap".into(), text: "lap 1".into(), value: Some(18.587) })),
        ("msg_09_ack", Msg::Ack(CommandAck { t: 31.0, id: 7, ok: false, message: "not authenticated".into() })),
        ("msg_10_pong", Msg::Pong(Pong { client_t: 100.25, server_t: 100.5 })),
        ("msg_11_stats", Msg::Stats(LinkStats { t: 32.0, ..Default::default() })),
        ("msg_12_metrics", Msg::Metrics(Metrics { t: 33.0, car: "ego".into(), values: vec![("pid_err".into(), 0.125), ("mu".into(), 0.9)] })),
        ("msg_13_overlay", Msg::Overlay(OverlayFrame {
            t: 34.0,
            car: "ego".into(),
            items: vec![
                OverlayItem { layer: "local_path".into(), frame: "map".into(), color: [110, 139, 255, 255], width: 2.0, kind: OverlayKind::Polyline(vec![[0.0, 0.0], [1.5, 0.25]]) },
                OverlayItem { layer: "obstacles".into(), frame: "map".into(), color: [255, 92, 108, 200], width: 1.0, kind: OverlayKind::Circles(vec![[3.0, 1.0, 0.25]]) },
                OverlayItem { layer: "pts".into(), frame: "base_link".into(), color: [0, 0, 0, 255], width: 1.0, kind: OverlayKind::Points(vec![[1.0, 2.0, 0.5]]) },
                OverlayItem { layer: "labels".into(), frame: "map".into(), color: [255, 255, 255, 255], width: 1.0, kind: OverlayKind::Text { x: 1.0, y: 2.0, text: "OT".into() } },
            ],
        })),
        ("msg_14_pointcloud3d", Msg::PointCloud3D(Cloud3D { t: 35.0, car: "ego".into(), frame: "livox_frame".into(), scale_mm: 1, x_mm: vec![1000, -32768, 32767], y_mm: vec![0, 5, -5], z_mm: vec![-120, 0, 300], intensity: vec![0, 128, 255] })),
        ("msg_15_tfhealth", Msg::TfHealth(TfHealth { t: 36.0, links: vec![TfLink { parent: "base_link".into(), child: "laser".into(), tx: [0.27, 0.0, 0.11], rpy: [0.0, 0.0, 0.0], age_ms: 12.5, stamp_skew_ms: -28.18 }] })),
    ]
}

fn client_msgs() -> Vec<(&'static str, ClientMsg)> {
    vec![
        ("client_00_hello", ClientMsg::Hello(ClientHello { version: 1, client: "ur-pit-web".into(), token: "t0k".into() })),
        ("client_01_ping", ClientMsg::Ping(Ping { client_t: 100.25 })),
        ("client_02_command", ClientMsg::Command(CommandReq { id: 3, cmd: Command::SetInitialPose { x: 1.0, y: 2.0, yaw: 0.5, cov: [0.25, 0.25, 0.07] } })),
        ("client_03_credit", ClientMsg::Credit(16_384 + 300)),
        ("client_04_setchannels", ClientMsg::SetChannels(ChannelConfig::default())),
        ("client_05_recordcontrol", ClientMsg::RecordControl { action: "bookmark".into(), label: "wall hit T3".into() }),
    ]
}

fn check(name: &str, bytes: &[u8], json: &str) {
    let (b, j) = (dir().join(format!("{name}.bin")), dir().join(format!("{name}.json")));
    if std::env::var("UR_WRITE_VECTORS").is_ok() {
        std::fs::create_dir_all(dir()).unwrap();
        std::fs::write(&b, bytes).unwrap();
        std::fs::write(&j, format!("{json}\n")).unwrap();
        return;
    }
    let old = std::fs::read(&b).unwrap_or_else(|_| panic!("{} missing: run with UR_WRITE_VECTORS=1", b.display()));
    assert_eq!(old, bytes, "{name}: wire bytes changed (intended? regenerate with UR_WRITE_VECTORS=1 and tell the web side)");
}

#[test]
fn vectors_match_the_code() {
    for (i, (name, m)) in msgs().into_iter().enumerate() {
        let bytes = postcard::to_stdvec(&m).unwrap();
        // The enum discriminant is the first byte (varint < 128): appended variants keep v1 indices.
        assert_eq!(bytes[0] as usize, i, "{name}: variant index moved");
        let back: Msg = postcard::from_bytes(&bytes).unwrap();
        if !matches!(m, Msg::Car(_)) {
            assert_eq!(back, m, "{name}: round trip");
        }
        check(name, &bytes, &serde_json::to_string(&m).unwrap());
    }
    for (i, (name, m)) in client_msgs().into_iter().enumerate() {
        let bytes = postcard::to_stdvec(&m).unwrap();
        assert_eq!(bytes[0] as usize, i, "{name}: variant index moved");
        assert_eq!(postcard::from_bytes::<ClientMsg>(&bytes).unwrap(), m, "{name}: round trip");
        check(name, &bytes, &serde_json::to_string(&m).unwrap());
    }
}

#[test]
fn urtel_file_vector() {
    let p = std::env::temp_dir().join(format!("ur-vec-{}.urtel", std::process::id()));
    {
        let mut w = file::Writer::create(&p).unwrap();
        for (_, m) in msgs().into_iter().filter(|(n, _)| ["msg_01_meta", "msg_04_car", "msg_13_overlay"].contains(n)) {
            w.write(&m).unwrap();
        }
        w.flush().unwrap();
    }
    let bytes = std::fs::read(&p).unwrap();
    let _ = std::fs::remove_file(&p);
    assert_eq!(&bytes[..6], b"URTEL\0");
    check("file_3frames", &bytes, "\"URTEL\\u0000 + u16 LE version + (u32 LE length + postcard Msg) x 3: meta, car, overlay\"");
}
