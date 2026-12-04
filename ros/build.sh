#!/usr/bin/env bash
# Builds the standard ROS 2 nodes (ur_pit_bridge, ur_pit_board) inside a ROS 2 Jazzy + Rust image.
#   ros/build.sh                 → ros/target/release/{ur_pit_bridge,ur_pit_board}
#   UR_PIT_ROS_IMAGE=my-image ros/build.sh
#   UR_PIT_SOURCE=/stack/msgs/install/setup.bash UR_PIT_EXTRA_MSGS="ur_msgs;vesc_msgs" UR_PIT_MOUNT=/abs/stack ros/build.sh
#       also build the bindings of a stack's own message packages, so ur_pit_board can measure
#       those topics too (without them they show as "unmeasured", which does not block modules).
#       UR_PIT_MOUNT is a docker volume spec (HOST:CONTAINER[:ro]) for the stack the source file is in.
# The image needs ROS 2 Jazzy, Rust and the standard message packages (ros/Dockerfile builds one).
set -euo pipefail
cd "$(dirname "$0")/.."
IMG=${UR_PIT_ROS_IMAGE:-ur-pit-ros:jazzy}
docker image inspect "$IMG" >/dev/null 2>&1 || docker build -t "$IMG" ros/
EXTRA_MOUNT=(); [ -n "${UR_PIT_MOUNT:-}" ] && EXTRA_MOUNT=(-v "$UR_PIT_MOUNT")
# A different message set needs a separate target folder (r2r bindings are generated at build time).
TGT=target; [ -n "${UR_PIT_EXTRA_MSGS:-}" ] && TGT="target-$(echo "$UR_PIT_EXTRA_MSGS" | tr ';' '-')"
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME=/urpit/ros/.cargo-home -e CARGO_TARGET_DIR="/urpit/ros/$TGT" \
  -e UR_PIT_SOURCE="${UR_PIT_SOURCE:-}" -e UR_PIT_EXTRA_MSGS="${UR_PIT_EXTRA_MSGS:-}" "${EXTRA_MOUNT[@]}" \
  -e CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-8}" -v "$PWD:/urpit" -w /urpit/ros "$IMG" bash -c '
  source /opt/ros/jazzy/setup.bash
  [ -n "$UR_PIT_SOURCE" ] && source "$UR_PIT_SOURCE"
  # Bindings for the standard message packages (the nodes and the inspector: diagnostics, trajectories, ...).
  export IDL_PACKAGE_FILTER="std_msgs;builtin_interfaces;sensor_msgs;nav_msgs;geometry_msgs;ackermann_msgs;visualization_msgs;tf2_msgs;rcl_interfaces;std_srvs;unique_identifier_msgs;action_msgs;diagnostic_msgs;trajectory_msgs;shape_msgs;stereo_msgs;statistics_msgs;lifecycle_msgs;rosgraph_msgs;actionlib_msgs;composition_interfaces;rosbag2_interfaces;service_msgs;type_description_interfaces${UR_PIT_EXTRA_MSGS:+;$UR_PIT_EXTRA_MSGS}"
  cargo build --release --bins'
ls -la "ros/$TGT/release/ur_pit_bridge" "ros/$TGT/release/ur_pit_board"
