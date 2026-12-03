# ur-pit ROS 2 nodes

Two nodes that use **standard ROS 2 messages only** (std, sensor, nav, geometry, ackermann, visualization, tf2,
rcl_interfaces): any F1TENTH / RoboRacer stack can use them by writing one `ur-pit.yaml` (`../docs/DESIGN_V2.md` §4).

| Node | Port | Does |
|---|---|---|
| `ur_pit_board` | HTTP 7600 (+ UDP 7690 beacon) | starts / stops the stack's modules, watches their topics, slots, vars, parameters, actions, e-stop; serves the web viewer |
| `ur_pit_bridge` | TCP + WebSocket 7400 | standard topics → telemetry for the web viewer (channels on demand), `.urtel` recorder |

## Build

```bash
ros/build.sh                                   # → ros/target/release/{ur_pit_board,ur_pit_bridge}
# with a stack's own message packages, so the board measures those topics too:
UR_PIT_MOUNT=/path/to/ws:/ws:ro UR_PIT_SOURCE=/ws/install/setup.bash UR_PIT_EXTRA_MSGS="my_msgs" ros/build.sh
```

`ros/build.sh` builds in Docker (`ros/Dockerfile`: ROS 2 Jazzy + Rust; `UR_PIT_ROS_IMAGE` to use another image).
The web viewer: `cd web && npm ci && npm run build` → `web/dist` (precompressed).

## Run

```bash
ur-pit password set                                   # once per car (racestack: ur password-reset); kept in ~/.config/ur-pit/password (0600)
export UR_PIT_WEB_DIR=$PWD/web/dist UR_PIT_PASSWORD_FILE=~/.config/ur-pit/password
ros/target/release/ur_pit_board --ros-args -p config:=ur-pit.yaml -p autostart:=true -p vars:=config=$PWD/ur-pit.yaml
```

Open `http://<car>.local:7600/` and log in with the car's password (the browser answers a one-time challenge, so the
password itself never crosses the WiFi). Setting, changing and resetting the password, logging in and out:
[`docs/ACCESS.md`](../docs/ACCESS.md) ([한국어](../docs/ACCESS.ko.md)). Scripts: `ur-pit login --board <car>` prints a session.
Declare `ur_pit_bridge` as a module of the manifest (`launch: [.../ur_pit_bridge, --ros-args, -p,
"config:=${config}", -p, "state_dir:=..."]`, the same `state_dir` as the board, `autostart: true`) so the board runs
it; it inherits `UR_PIT_PASSWORD_FILE` and accepts the board's sessions. Without a password, `-p token:=SECRET` (and
`?token=SECRET` in the address) works as before. Use loopback-only DDS on the car (`test/cyclonedds-local.xml`).

Agents and scripts: `GET /api/snapshot` (one JSON with what is wrong and why), and `ur-pit` (the CLI:
`watch`, `record`, `rec start|stop|bookmark`, `info`, `analyze --json`).

## Try it without a car

```bash
docker run --rm -it --network host -v $PWD:/w -w /w ros:jazzy-ros-base bash   # or any ROS 2 Jazzy shell
python3 ros/test/fake_car.py &                                                 # odometry, scan, point cloud, map, paths, markers
UR_PIT_WEB_DIR=/w/web/dist ros/target/release/ur_pit_board --ros-args -p config:=/w/ros/test/fake_car.yaml \
    -p token:=T -p autostart:=true -p vars:=token=T          # then http://localhost:7600/?token=T
```

Examples: `test/fake_car.yaml` (fake car), racestack `ros/config/ur_pit/racestack_sim.yaml` (its simulator, with
`ur_pit_adapter`), racestack `cars/unicorn3/ur-pit.yaml` (a real car).
