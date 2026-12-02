# ur-pit ROS 2 nodes: ROS 2 Jazzy (ros-base) + Rust + the standard message packages only.
FROM ros:jazzy-ros-base
RUN apt-get update && apt-get install -y --no-install-recommends \
      curl ca-certificates build-essential clang libclang-dev pkg-config \
      ros-jazzy-ackermann-msgs ros-jazzy-visualization-msgs ros-jazzy-tf2-msgs \
      ros-jazzy-rmw-cyclonedds-cpp \
    && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/opt/rust CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable \
    && chmod -R a+rwX /opt/rust /opt/cargo
