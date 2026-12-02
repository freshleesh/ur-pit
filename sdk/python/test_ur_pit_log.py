import json
import math
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from ur_pit_log import PitLogger


class TestPitLogger(unittest.TestCase):
    def setUp(self) -> None:
        self.sent: list[tuple[str, dict]] = []
        self.logger = PitLogger(
            car="ego",
            publish_fn=lambda topic, raw: self.sent.append((topic, json.loads(raw))),
        )

    def test_single_metric_and_dict(self) -> None:
        self.logger.log("pid_err", 0.125)
        self.logger.log({"mu_est": 0.94, "slip": 0.03})
        self.logger.metrics(solve_ms=3.2)

        self.assertEqual(len(self.sent), 3)
        self.assertEqual(self.sent[0], ("/ur_pit/metrics", {"car": "ego", "values": {"pid_err": 0.125}}))
        self.assertEqual(
            self.sent[1],
            ("/ur_pit/metrics", {"car": "ego", "values": {"mu_est": 0.94, "slip": 0.03}}),
        )
        self.assertEqual(self.sent[2], ("/ur_pit/metrics", {"car": "ego", "values": {"solve_ms": 3.2}}))

    def test_filters_non_finite_and_invalid(self) -> None:
        res = self.logger.log({"bad_nan": math.nan, "bad_inf": math.inf})
        self.assertIsNone(res)
        self.assertEqual(len(self.sent), 0)

        self.logger.log({"good": 1, "bad_nan": math.nan, "": 5.0})
        self.assertEqual(self.sent[0][1], {"car": "ego", "values": {"good": 1.0}})

        with self.assertRaises(ValueError):
            self.logger.log("missing_value")

    def test_event_with_and_without_value(self) -> None:
        self.logger.event("lap", "Lap 1", 18.42)
        self.logger.event("info", "Controller ready")

        self.assertEqual(
            self.sent[0],
            ("/ur_pit/events", {"car": "ego", "kind": "lap", "text": "Lap 1", "value": 18.42}),
        )
        self.assertEqual(
            self.sent[1],
            ("/ur_pit/events", {"car": "ego", "kind": "info", "text": "Controller ready"}),
        )


if __name__ == "__main__":
    unittest.main()
