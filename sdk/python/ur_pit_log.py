"""Lightweight standard-ROS-2 logger for UR-Pit metrics and events (zero ur_msgs dependency)."""

from __future__ import annotations

import json
import math
from typing import Any, Callable, Mapping


def _best_effort_qos() -> Any:
    from rclpy.qos import HistoryPolicy, QoSProfile, ReliabilityPolicy

    return QoSProfile(
        reliability=ReliabilityPolicy.BEST_EFFORT,
        history=HistoryPolicy.KEEP_LAST,
        depth=1,
    )


class PitLogger:
    """Publishes scalar telemetry metrics and discrete events over std_msgs/String JSON."""

    def __init__(
        self,
        node: Any = None,
        car: str = "ego",
        metrics_topic: str = "/ur_pit/metrics",
        events_topic: str = "/ur_pit/events",
        publish_fn: Callable[[str, str], None] | None = None,
    ) -> None:
        self.car = str(car or "ego")
        self.metrics_topic = metrics_topic
        self.events_topic = events_topic
        self._publish_fn = publish_fn
        self._metrics_pub = None
        self._events_pub = None
        self._string_cls = None

        if self._publish_fn is None and node is not None:
            from std_msgs.msg import String

            qos = _best_effort_qos()
            self._string_cls = String
            self._metrics_pub = node.create_publisher(String, metrics_topic, qos)
            self._events_pub = node.create_publisher(String, events_topic, qos)

    def _emit(self, topic: str, pub: Any, payload: Mapping[str, Any]) -> str:
        encoded = json.dumps(payload, separators=(",", ":"))
        if self._publish_fn is not None:
            self._publish_fn(topic, encoded)
        elif pub is not None and self._string_cls is not None:
            msg = self._string_cls()
            msg.data = encoded
            pub.publish(msg)
        return encoded

    def log(self, name_or_dict: str | Mapping[str, float | int], value: float | int | None = None) -> str | None:
        """Emit one or more finite scalar metrics to `/ur_pit/metrics`."""
        raw: Mapping[str, float | int]
        if isinstance(name_or_dict, str):
            if value is None:
                raise ValueError("value is required when first argument is a metric name")
            raw = {name_or_dict: value}
        else:
            raw = name_or_dict

        clean: dict[str, float] = {}
        for k, v in raw.items():
            if not isinstance(k, str) or not k:
                continue
            try:
                f = float(v)
            except (TypeError, ValueError):
                continue
            if math.isfinite(f):
                clean[k] = f

        if not clean:
            return None
        return self._emit(self.metrics_topic, self._metrics_pub, {"car": self.car, "values": clean})

    def metrics(self, **kwargs: float | int) -> str | None:
        """Convenience keyword wrapper around `log({...})`."""
        return self.log(kwargs)

    def event(self, kind: str, text: str, value: float | int | None = None) -> str:
        """Emit a discrete event (`lap`, `filter`, `command`, `info`, etc.) to `/ur_pit/events`."""
        payload: dict[str, Any] = {
            "car": self.car,
            "kind": str(kind),
            "text": str(text),
        }
        if value is not None:
            f = float(value)
            if math.isfinite(f):
                payload["value"] = f
        return self._emit(self.events_topic, self._events_pub, payload)
