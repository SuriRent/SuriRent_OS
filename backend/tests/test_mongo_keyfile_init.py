import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest


@pytest.fixture(scope="module")
def initializer():
    docker = shutil.which("docker")
    if not docker:
        pytest.skip("Docker is not installed")
    for args in (["info"], ["image", "inspect", "mongo:7.0"]):
        result = subprocess.run(
            [docker, *args], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if result.returncode:
            pytest.skip("Docker daemon or mongo:7.0 image is unavailable")

    root = Path(__file__).resolve().parents[2]
    config = subprocess.run(
        [docker, "compose", "config", "--no-interpolate", "--format", "json"],
        cwd=root, check=True, capture_output=True, text=True,
    )
    command = json.loads(config.stdout)["services"]["mongo-keyfile-init"]["command"][0]
    return docker, command.replace("$$", "$")


@pytest.mark.parametrize("scenario", [
    """
    sh -ec "$TEST_INIT"
    before=$(sha256sum /keyfile/mongo_internal_key | cut -d' ' -f1)
    sh -ec "$TEST_INIT"
    after=$(sha256sum /keyfile/mongo_internal_key | cut -d' ' -f1)
    test "$before" = "$after"
    test "$(stat -c %a:%u:%g /keyfile/mongo_internal_key)" = 400:999:999
    test -f /keyfile/initialized
    """,
    """
    touch /data/db/existing
    if sh -ec "$TEST_INIT"; then exit 1; fi
    test ! -e /keyfile/initialized
    test ! -e /keyfile/mongo_internal_key
    """,
    """
    touch /keyfile/initialized
    if sh -ec "$TEST_INIT"; then exit 1; fi
    test ! -e /keyfile/mongo_internal_key
    """,
])
def test_keyfile_initialization(initializer, scenario):
    docker, command = initializer
    env = {**os.environ, "TEST_INIT": command}
    subprocess.run(
        [
            docker, "run", "--rm", "--network", "none", "-e", "TEST_INIT",
            "--entrypoint", "sh", "mongo:7.0", "-ec",
            "mkdir -p /keyfile /data/db\n" + scenario,
        ],
        env=env, check=True, capture_output=True, text=True,
    )
