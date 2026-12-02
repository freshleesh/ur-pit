#!/usr/bin/env bash
# Builds the standard ROS 2 nodes (ur_pit_bridge, ur_pit_board) inside a ROS 2 Jazzy + Rust image.
#   ros/build.sh                 → ros/target/release/{ur_pit_bridge,ur_pit_board}
#   UR_PIT_ROS_IMAGE=my-image ros/build.sh
# The image needs ROS 2 Jazzy, Rust and the standard message packages (ros/Dockerfile builds one).
set -euo pipefail
cd "$(dirname "$0")/.."
IMG=${UR_PIT_ROS_IMAGE:-ur-pit-ros:jazzy}
docker image inspect "$IMG" >/dev/null 2>&1 || docker build -t "$IMG" ros/
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME=/work/ros/.cargo-home \
  -e CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-8}" -v "$PWD:/work" -w /work/ros "$IMG" bash -c '
  source /opt/ros/jazzy/setup.bash
  # Generate bindings only for the standard packages the nodes use (much faster than all).
  export IDL_PACKAGE_FILTER="std_msgs;builtin_interfaces;sensor_msgs;nav_msgs;geometry_msgs;ackermann_msgs;visualization_msgs;tf2_msgs;rcl_interfaces;std_srvs;unique_identifier_msgs;action_msgs"
  cargo build --release --bins'
ls -la ros/target/release/ur_pit_bridge ros/target/release/ur_pit_board
