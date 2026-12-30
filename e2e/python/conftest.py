"""Boots a gateway and its daemon the way production does — `node dist/main.js`
plus environment variables, each — and hands tests a connection config. The
Python twin of ../src/setup/daemon.ts: nothing here imports server internals;
the suite talks to the daemon only over the wire.
"""

import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from pathlib import Path

import httpx
import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
MAIN = REPO_ROOT / "packages" / "server" / "dist" / "main.js"
GATEWAY_MAIN = REPO_ROOT / "packages" / "gateway" / "dist" / "main.js"

# A wildcard sandbox domain so get_host() and the port proxy are exercised —
# no DNS needed, tests spoof the Host header locally.
SANDBOX_DOMAIN = "sbx.dormice.test"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Daemon:
    def __init__(self, endpoint: str, token: str):
        self.endpoint = endpoint
        self.token = token

    @property
    def conn(self) -> dict:
        """The two-URL hookup: kwargs accepted by every SDK entry point.

        The token is hex on purpose — the SDK validates the API key against
        e2b_[0-9a-f]+ client-side before any request leaves the machine.
        """
        return {
            "api_key": f"e2b_{self.token}",
            "api_url": f"{self.endpoint}/e2b/api",
            "sandbox_url": f"{self.endpoint}/e2b/envd",
        }


def boot(main: Path, env: dict, endpoint: str, log_path: Path, what: str) -> subprocess.Popen:
    """Starts one built entry and waits for its /healthz."""
    with open(log_path, "wb") as log:
        proc = subprocess.Popen(
            ["node", str(main)], env=env, stdout=log, stderr=subprocess.STDOUT
        )
    deadline = time.monotonic() + 10
    while True:
        if proc.poll() is not None:
            raise RuntimeError(
                f"{what} exited during startup:\n{log_path.read_text()}"
            )
        try:
            if httpx.get(f"{endpoint}/healthz", timeout=1, trust_env=False).status_code == 200:
                return proc
        except httpx.HTTPError:
            pass
        if time.monotonic() > deadline:
            proc.kill()
            raise RuntimeError(
                f"{what} did not come up within 10s:\n{log_path.read_text()}"
            )
        time.sleep(0.1)


@pytest.fixture(scope="session")
def daemon():
    for main in (MAIN, GATEWAY_MAIN):
        if not main.exists():
            raise RuntimeError(f"build not found at {main} — run `pnpm build` first")

    token = secrets.token_hex(32)
    data_dir = Path(tempfile.mkdtemp(prefix="dormice-pye2e-"))
    endpoint = f"http://127.0.0.1:{free_port()}"
    gateway = f"http://127.0.0.1:{free_port()}"

    # The daemon's gateway comes up first: a node holds no configuration of
    # its own and does not listen until its gateway has given it one, so a
    # daemon booted alone waits forever. The fleet's settings are the
    # gateway's first-boot seeds — the sandbox domain and the base image
    # among them. A laptop is not the machine under judgment: the gateway's
    # CPU gate is opened wide and its disk floor is off.
    gateway_env = {
        "PATH": os.environ.get("PATH", ""),
        "DORMICE_GATEWAY_PORT": gateway.rsplit(":", 1)[1],
        "DORMICE_GATEWAY_DB_PATH": str(data_dir / "gateway.db"),
        "DORMICE_API_TOKEN": token,
        "DORMICE_GATEWAY_NODE_CPU_LIMIT_PCT": "100",
        "DORMICE_GATEWAY_NODE_MIN_DISK_GB": "0",
        "DORMICE_SANDBOX_DOMAIN": SANDBOX_DOMAIN,
        # In docker mode the exported real image; in fake mode any name.
        "DORMICE_BASE_IMAGE": os.environ.get("DORMICE_BASE_IMAGE", "fake-base"),
    }
    gateway_proc = boot(
        GATEWAY_MAIN, gateway_env, gateway, data_dir / "gateway.log", "gateway"
    )

    # An explicit allowlist instead of inheriting the whole environment:
    # stray DORMICE_* exports in the developer's shell must not silently
    # reconfigure the daemon under test. DORMICE_DATA_DIR defaults into the
    # throwaway directory so a docker run never drops exam disks into the
    # resident daemon's /var/lib/dormice; an exported value still wins.
    env = {"DORMICE_DATA_DIR": str(data_dir)}
    for name in ("PATH", "DORMICE_EXECUTOR", "DORMICE_BASE_IMAGE", "DORMICE_DATA_DIR"):
        if name in os.environ:
            env[name] = os.environ[name]
    env.update(
        DORMICE_PORT=endpoint.rsplit(":", 1)[1],
        DORMICE_DB_PATH=str(data_dir / "dormice.db"),
        DORMICE_API_TOKEN=token,
        # Sweep every second so lifecycle tests run on second-scale deadlines.
        DORMICE_SCAN_INTERVAL_SECONDS="1",
        DORMICE_GATEWAY_ENDPOINT=gateway,
        DORMICE_CHECK_IN_INTERVAL_SECONDS="1",
    )
    try:
        proc = boot(MAIN, env, endpoint, data_dir / "daemon.log", "daemon")
    except BaseException:
        gateway_proc.kill()
        raise

    yield Daemon(endpoint, token)

    # The daemon first: its shutdown is bounded at ten seconds of grace.
    for p in (proc, gateway_proc):
        p.terminate()
        try:
            p.wait(timeout=15)
        except subprocess.TimeoutExpired:
            p.kill()
    # Best effort: in docker mode a leaked loop mount can pin a subtree; the
    # real-machine cleanup checklist owns that case.
    shutil.rmtree(data_dir, ignore_errors=True)


@pytest.fixture(scope="session")
def conn(daemon):
    return daemon.conn


@pytest.fixture
def make_sandbox(conn):
    """Sandboxes that are always killed at test end, pass or fail."""
    from e2b import Sandbox

    created = []

    def _make(**kwargs):
        sbx = Sandbox.create(**{**conn, **kwargs})
        created.append(sbx)
        return sbx

    yield _make
    for sbx in created:
        try:
            sbx.kill()
        except Exception:
            pass  # already dead — deadline tests kill their own
