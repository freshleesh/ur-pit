<!-- ur-header:start -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unicorn-racing/.github/main/profile/assets/logo-dark.png">
    <img src="https://raw.githubusercontent.com/unicorn-racing/.github/main/profile/assets/logo-light.png" alt="UNICORN Racing" width="150">
  </picture>
</p>

<h1 align="center">ur-pit</h1>

<p align="center"><b>UR Pitwall (formerly pitwall) — the race-engineering viewer, control board, and telemetry protocol of UNICORN Racing</b></p>

<p align="center">
  <img alt="license: MIT" src="https://img.shields.io/badge/license-MIT-2ED47A?style=flat-square">
  <img alt="Rust: stable" src="https://img.shields.io/badge/Rust-stable-B7410E?style=flat-square&logo=rust&logoColor=white">
  <img alt="UI: egui · wgpu" src="https://img.shields.io/badge/UI-egui%20·%20wgpu-6E8BFF?style=flat-square">
  <img alt="replay: .urtel" src="https://img.shields.io/badge/replay-.urtel-9FB0D6?style=flat-square">
  <img alt="ROS: not needed" src="https://img.shields.io/badge/ROS-not%20needed-2ED47A?style=flat-square">
</p>

<p align="center"><sub><a href="https://github.com/unicorn-racing/racestack">racestack</a> · <b>ur-pit</b> · <a href="https://github.com/unicorn-racing/lidar2d-slam">lidar2d-slam</a> · <a href="https://github.com/unicorn-racing/sim">sim</a> · <a href="https://github.com/unicorn-racing/sim-assets">sim-assets</a> · <a href="https://github.com/unicorn-racing/sim2real">sim2real</a> · <a href="https://github.com/unicorn-racing/docs">docs</a></sub></p>

<p align="center">
  <img src="docs/img/pitwall.gif" alt="UR Pitwall replaying a race" width="100%">
</p>

<p align="center"><sub>a race on the built-in simulator, replayed: map with trails and planner paths, timing, g-g, speed and steering traces, state machine</sub></p>

<table>
<tr>
<td width="33%" valign="top">

**📡 Live, small, read-only**<br>
A few kB/s over WiFi from the car's bridge; latest-wins per viewer, so a slow laptop never slows the car.

</td>
<td width="33%" valign="top">

**⏪ Replay**<br>
Every session can be recorded to <code>.urtel</code> and scrubbed: laps, g-g, speed vs distance, state machine, events.

</td>
<td width="33%" valign="top">

**🧭 Initial pose**<br>
Set the car's start pose on the map from the laptop (token, refused while the car moves): RViz's 2D Pose Estimate, without ROS.

</td>
</tr>
</table>

<!-- ur-header:end -->

UR-Pit (UR Pitwall, formerly `unicorn-racing/pitwall`): the UNICORN Racing race-engineering viewer, and the telemetry protocol it speaks.

| Crate | What |
|---|---|
| `ur-pitwall` | Native viewer (egui/wgpu). Connects to the live car over TCP, replays `.urtel` recordings. |
| `ur-telemetry` | Message types, binary framing, recording files, the car-side server and the viewer client. |

## Install and run

### With an agent

```text
Clone https://github.com/unicorn-racing/ur-pit, read README.md and docs/PITWALL.md, build the viewer on this
machine following "Install and run -> By hand", and check that it opens a recording or connects to <car-ip>:7400.
```

The agent installs Rust if needed, builds `ur-pitwall` and runs it; you only give it the car's address and token.

### By hand

```bash
cargo build --release -p ur-pitwall
./target/release/ur-pitwall --connect <car-ip>:7400 --token <token>
```

Design, protocol and usage: [`docs/PITWALL.md`](docs/PITWALL.md). Fonts and brand images are in `assets/`.

Used by `unicorn-racing/racestack` as a git submodule at `pitwall/` (`unicorn-racing/ur-pit`): the car-side bridge and the
bench tools depend on `ur-telemetry` by path.

## License

The code is MIT (`LICENSE`), Copyright (c) 2026 UNICORN Racing (HMCLab, UNIST).
The fonts in `assets/fonts/` are under the SIL Open Font License (the `OFL-*.txt` files next to them).
