# Connect a ROS 2 stack to ur-pit

[한국어](CONNECT.ko.md)

ur-pit runs next to your stack on the car and replaces RViz and rqt from a laptop browser. It reads **standard ROS 2
topics**; nothing in your stack changes.

## 1. Install on the car

```bash
tar xzf ur-pit-<version>.tar.gz && ./ur-pit-<version>/install.sh      # -> ~/ur-pit/bin, ~/ur-pit/web
```

Build the package yourself with `ros/build.sh` then `ros/package.sh` (add `UR_PIT_EXTRA_MSGS="your_msgs"` so the
inspector can also read your own message types).

## 2. Write the config (ur-pit.yaml)

Start your stack, start a board with any config, and let it draft one from the running graph:

```bash
ur-pit init --board <car> > ur-pit.yaml      # one module per node, its topics, guessed bridge topics
```

Fill in each `launch:` (the command that starts it) and `requires:` (topics it needs). The smallest config:

```yaml
board: mycar
mode: real
motion_topic: /drive                     # the command that moves the car (E-STOP sends zeros here)
layers: [{id: low_level, name: Low-level}, {id: control, name: Control}]
modules:
  - id: lidar
    layer: low_level
    launch: [ros2, launch, my_bringup, lidar.launch.py]
    provides: [{topic: /scan, type: sensor_msgs/msg/LaserScan, hz: 40}]
  - id: controller
    layer: control
    launch: [ros2, run, my_control, controller]
    requires: [/scan]
    provides: [{topic: /drive, type: ackermann_msgs/msg/AckermannDriveStamped, hz: 50}]
bridge:
  topics: {ego_odom: /odom, scan: /scan, map: /map}
```

Change the file and press reload (`POST /api/reload`): running modules keep running.

## 3. What the stack should publish (all optional)

| Show | Publish |
|---|---|
| the car | `nav_msgs/Odometry` (`bridge.topics.ego_odom`) |
| raceline | `nav_msgs/Path` latched; `position.z` = target speed |
| state text | `std_msgs/String` (`state_text`) |
| graphs | `std_msgs/String` JSON `{"car": "ego", "values": {"name": number}}` (`metrics_json`) |
| events | `std_msgs/String`, plain or JSON `{"kind", "text", "value"}` (`events_text`) |
| paths, obstacles | any `nav_msgs/Path` / `visualization_msgs/MarkerArray` (`overlay_paths`, `overlay_markers`) |

Own message types: republish them as standard ones with a small adapter (racestack: `ur_pit_adapter`), or build the
board with them (`UR_PIT_EXTRA_MSGS`).

## 4. In the browser

`https://<car>/` (once per laptop: [ACCESS.md](ACCESS.md)).

| Tab | Instead of |
|---|---|
| RACE: map, scan, cloud, **+ Display** (any Path / Pose / Odometry / LaserScan / Marker topic), TF, Goal, Waypoints, Measure, Initial Pose | RViz |
| ROS: Topics (list, live message, rate, bandwidth, age), Plot, Logs (`/rosout`), Diagnostics, Params (+ presets), Nodes & services, TF tree, Camera, Bags | rqt, rqt_tf_tree, `ros2 topic/param/service/bag` |
| CONTROL BOARD: start/stop modules, dependencies, slots (e.g. which lidar), E-STOP | launch files by hand |
| TERMINAL | ssh |

Everything subscribes on the car only while it is open, and changes need a login (parameters: the car stopped,
except those the config marks `allow_while_moving`).
