<!-- ur-header:start -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unicorn-racing/.github/main/profile/assets/logo-dark.png">
    <img src="https://raw.githubusercontent.com/unicorn-racing/.github/main/profile/assets/logo-light.png" alt="UNICORN Racing" width="150">
  </picture>
</p>

<h1 align="center">ur-pit</h1>

<p align="center"><b>The pit for a ROS 2 racing car in the browser: instead of RViz and rqt, over WiFi, with a password</b></p>

<p align="center">
  <img alt="license: MIT" src="https://img.shields.io/badge/license-MIT-2ED47A?style=flat-square">
  <img alt="Rust: stable" src="https://img.shields.io/badge/Rust-stable-B7410E?style=flat-square&logo=rust&logoColor=white">
  <img alt="ROS 2: Jazzy" src="https://img.shields.io/badge/ROS%202-Jazzy-22314E?style=flat-square&logo=ros&logoColor=white">
  <img alt="web: React" src="https://img.shields.io/badge/web-React-6E8BFF?style=flat-square">
  <img alt="standard messages only" src="https://img.shields.io/badge/messages-standard%20ROS%202-2ED47A?style=flat-square">
</p>

<p align="center"><b>English</b> · <a href="README.ko.md">한국어</a></p>

<p align="center"><sub><a href="https://github.com/unicorn-racing/ur-racestack">ur-racestack</a> · <b>ur-pit</b> · <a href="https://github.com/unicorn-racing/lidar2d-slam">lidar2d-slam</a> · <a href="https://github.com/unicorn-racing/sim-isaac">sim-isaac</a> · <a href="https://github.com/unicorn-racing/sim-assets">sim-assets</a> · <a href="https://github.com/unicorn-racing/sim2real">sim2real</a> · <a href="https://github.com/unicorn-racing/docs">docs</a></sub></p>

<p align="center">
  <img src="docs/img/v2-race.png" alt="ur-pit RACE tab: the SLAM map and the raceline coloured by speed" width="100%">
</p>

<p align="center"><sub>RACE tab on the car (unicorn3): the SLAM map and the raceline, coloured by target speed</sub></p>

<table>
<tr>
<td width="33%" valign="top">

**🧰 RViz and rqt, in a browser**<br>
Map, scans, any Path/Marker/Pose topic, TF tree, topics, plots, logs, diagnostics, parameters with presets, services, camera, bags, a terminal.

</td>
<td width="33%" valign="top">

**🎛️ Control board**<br>
Start and stop the stack's modules, see what depends on what, pick a sensor variant, map tools, E-STOP, race lock.

</td>
<td width="33%" valign="top">

**🔒 Safe to leave on**<br>
Password login, HTTPS, a few kB/s; reading never touches the car, changes need a login and the car stopped.

</td>
</tr>
</table>

<!-- ur-header:end -->

ur-pit runs next to a ROS 2 stack on the car and serves the pit to laptops. It reads **standard ROS 2 messages**, so
any stack can use it with one config file (`ur-pit.yaml`); nothing in the stack changes.

| Part | What |
|---|---|
| `ros/` | The two ROS 2 nodes: `ur_pit_board` (modules, the ROS window, web server) and `ur_pit_bridge` (telemetry, recorder) |
| `web/` | The browser viewer (React) |
| `ur-control-board/` | The board's logic without ROS: manifest, supervisor, login, API |
| `ur-telemetry/` | Telemetry messages, framing, `.urtel` recordings, server and client |
| `ur-pit-cli/` | `ur-pit login`, `ur-pit init` (config draft from a running graph), `password set` |
| `ur-pitwall/` | The earlier native viewer (egui), for `.urtel` replays |

![ROS tab: a plot of an IMU field](docs/img/v2-ros-plot.png)

## Install and run

### With an agent

```text
Clone https://github.com/unicorn-racing/ur-pit, read README.md and docs/CONNECT.md, build the ROS 2 nodes and the
web viewer (ros/build.sh, web: npm ci && npm run build), pack them with ros/package.sh and tell me how to install
the package on my car. Ask before installing anything on the car.
```

### By hand

```bash
ros/build.sh                                  # ROS 2 nodes in Docker -> ros/target/release
(cd web && npm ci && npm run build)           # web viewer -> web/dist
ros/package.sh                                # dist/ur-pit-<version>.tar.gz
# on the car:
tar xzf ur-pit-<version>.tar.gz && ./ur-pit-<version>/install.sh
```

Then write `ur-pit.yaml` for your stack and start the board: [docs/CONNECT.md](docs/CONNECT.md). Password, HTTPS and the
certificate on each laptop: [docs/ACCESS.md](docs/ACCESS.md). Design: [docs/DESIGN_V2.md](docs/DESIGN_V2.md). On
UNICORN Racing's car it is started by `ur up` (ur-racestack `cars/unicorn3/`).

## License

The code is MIT (`LICENSE`), Copyright (c) 2026 UNICORN Racing (HMCLab, UNIST).
The fonts in `assets/fonts/` are under the SIL Open Font License (the `OFL-*.txt` files next to them).
