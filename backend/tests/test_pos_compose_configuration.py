import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[2]
FLAGS = (
    "ENABLE_POS_LIVE_KIOSK_RESERVATION",
    "ENABLE_POS_LIVE_KIOSK_AUTHORIZATION",
    "ENABLE_POS_LIVE_OPERATION_DISPATCH",
    "ENABLE_POS_LIVE_OPERATION_QUEUE",
    "ENABLE_POS_LIVE_OPERATION_INSPECTION",
    "ENABLE_POS_LIVE_RECOVERY_CANDIDATES",
    "ENABLE_POS_LIVE_PREPARED_INVOICES",
    "ENABLE_POS_LIVE_UNVERIFIED_REPORT",
)
TRIAL_ROUTE_FLAGS = (
    "ENABLE_POS_LIVE_KIOSK_AUTHORIZATION",
    "ENABLE_POS_LIVE_OPERATION_DISPATCH",
    "ENABLE_POS_LIVE_OPERATION_QUEUE",
    "ENABLE_POS_LIVE_OPERATION_INSPECTION",
    "ENABLE_POS_LIVE_UNVERIFIED_REPORT",
)
TRIAL_IDS = (
    "POS_LIVE_SINGLE_TRIAL_COMPANY_ID",
    "POS_LIVE_SINGLE_TRIAL_CONNECTOR_ID",
    "POS_LIVE_SINGLE_TRIAL_INVOICE_ID",
)


def test_experimental_pos_compose_is_opt_in_and_defaults_off(tmp_path):
    docker = shutil.which("docker")
    if not docker:
        pytest.skip("Docker Compose CLI is unavailable")
    env_file = tmp_path / "empty.env"
    env_file.write_text("", encoding="utf-8")
    env = {key: os.environ[key] for key in ("PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE")
           if key in os.environ}
    env.update({
        "MONGO_ROOT_USERNAME": "test", "MONGO_ROOT_PASSWORD": "test",
        "JWT_SECRET": "test", "PDF_AES_PASSWORD": "test", "ADMIN_EMAIL": "test@example.com",
        "ADMIN_PASSWORD": "test", "SUPERADMIN_EMAIL": "test@example.com", "SUPERADMIN_PASSWORD": "test",
        "APP_PUBLIC_URL": "https://test.example", "CORS_ORIGINS": "https://test.example",
    })

    def config(overlay):
        command = [docker, "compose", "--project-directory", str(ROOT), "--env-file", str(env_file),
                   "-f", str(ROOT / "docker-compose.yml")]
        if overlay:
            command.extend(["-f", str(ROOT / "docker-compose.pos-experimental.yml")])
        command.extend(["config", "--format", "json"])
        result = subprocess.run(command, env=env, capture_output=True, text=True, check=True)
        return json.loads(result.stdout)["services"]["app"]["environment"]

    base = config(False)
    assert base["ENABLE_POS_LIVE_SINGLE_TRIAL"] == "0"
    assert base["ENABLE_POS_LIVE_TRIAL_ONLINE_REVIEW"] == "0"
    assert all(base[flag] == "0" for flag in TRIAL_ROUTE_FLAGS)
    assert all(base[name] == "" for name in TRIAL_IDS)
    assert all(flag not in base for flag in FLAGS if flag not in TRIAL_ROUTE_FLAGS)
    assert base["ENABLE_KIOSK_ONLINE_DEPOSIT"] == "0"
    env["ENABLE_KIOSK_ONLINE_DEPOSIT"] = "1"
    assert config(False)["ENABLE_KIOSK_ONLINE_DEPOSIT"] == "1"
    configured = config(True)
    assert all(configured[flag] == "0" for flag in FLAGS)
    env.update({flag: "1" for flag in FLAGS})
    configured = config(True)
    assert all(configured[flag] == "1" for flag in FLAGS)
    base = config(False)
    assert all(base[flag] == "0" for flag in TRIAL_ROUTE_FLAGS)
    assert all(flag not in base for flag in FLAGS if flag not in TRIAL_ROUTE_FLAGS)
    env.update({"ENABLE_POS_LIVE_SINGLE_TRIAL": "1", **{name: f"test-{index}" for index, name in enumerate(TRIAL_IDS)}})
    base = config(False)
    assert all(base[flag] == "1" for flag in TRIAL_ROUTE_FLAGS)
    assert all(base[name] == env[name] for name in TRIAL_IDS)
    assert base["ENABLE_POS_LIVE_TRIAL_ONLINE_REVIEW"] == "0"
    env["ENABLE_POS_LIVE_TRIAL_ONLINE_REVIEW"] = "1"
    assert config(False)["ENABLE_POS_LIVE_TRIAL_ONLINE_REVIEW"] == "1"
