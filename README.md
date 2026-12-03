# pitwall

UR Pitwall: the UNICORN Racing race-engineering viewer, and the telemetry protocol it speaks.

| Crate | What |
|---|---|
| `ur-pitwall` | Native viewer (egui/wgpu). Connects to the live car over TCP, replays `.urtel` recordings. |
| `ur-telemetry` | Message types, binary framing, recording files, the car-side server and the viewer client. |

```bash
cargo build --release -p ur-pitwall
./target/release/ur-pitwall --connect <car-ip>:7400 --token <token>
```

Design, protocol and usage: [`docs/PITWALL.md`](docs/PITWALL.md). Car password and logins: [`docs/ACCESS.md`](docs/ACCESS.md)
([한국어](docs/ACCESS.ko.md)). Fonts and brand images are in `assets/`.

Used by `unicorn-racing/racestack` as a git submodule at `pitwall/`: the car-side bridge and the
bench tools depend on `ur-telemetry` by path.

## License

The code is MIT (`LICENSE`), Copyright (c) 2026 UNICORN Racing (HMCLab, UNIST).
The fonts in `assets/fonts/` are under the SIL Open Font License (the `OFL-*.txt` files next to them).
