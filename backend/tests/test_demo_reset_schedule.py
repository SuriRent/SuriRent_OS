import ast
import asyncio
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch
import unittest


class DemoResetScheduleTests(unittest.TestCase):
    def setUp(self):
        source = Path(__file__).resolve().parents[1] / "server.py"
        names = {"_demo_next_reset_ts", "demo_reset_info"}
        nodes = []
        for node in ast.parse(source.read_text(encoding="utf-8")).body:
            if isinstance(node, ast.Assign) and any(
                isinstance(target, ast.Name) and target.id == "DEMO_RESET_INTERVAL_SECONDS"
                for target in node.targets
            ):
                nodes.append(node)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names:
                node.decorator_list = []
                nodes.append(node)
        self.namespace = {}
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), self.namespace)

    def test_schedule_targets_next_utc_midnight(self):
        for hour, minute, second in [(0, 0, 0), (12, 30, 0), (23, 59, 59)]:
            with self.subTest(hour=hour, minute=minute, second=second):
                now = datetime(2026, 12, 4, hour, minute, second, tzinfo=timezone.utc)
                expected = datetime(2026, 12, 5, tzinfo=timezone.utc).timestamp()
                with patch("time.time", return_value=now.timestamp()):
                    self.assertEqual(self.namespace["_demo_next_reset_ts"](), expected)

    def test_timer_reports_daily_interval_and_remaining_seconds(self):
        now = datetime(2026, 12, 4, 12, 30, tzinfo=timezone.utc)
        with patch("time.time", return_value=now.timestamp()):
            result = asyncio.run(self.namespace["demo_reset_info"]())
        self.assertEqual(result, {"seconds_left": 41400, "interval_minutes": 1440})
