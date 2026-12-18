"""What the Docker image runs: the dashboard on your config/config.yaml, or the demo while there's none.

    python -m app.serve

The demo keeps its made-up courses in data/demo, apart from your own data, and shares the agent's folders, so the
planner and tutor work on it once ANTHROPIC_API_KEY is in .env. It tells the agent to keep nothing from it in its
memory or notes (prompts.DEMO), and your dashboard deletes any notes on the demo's courses it kept anyway when it
starts (demo.forget). Once config/config.yaml is there, the demo makes way for your own dashboard within a few
seconds, without a restart; after later edits to it, restart the app (docker compose restart app). Settings come
from the environment (config.Settings): CONFIG_PATH, DATA_DIR, STATIC_DIR, AGENT_URL, HOST and PORT, and
PUBLIC_URL for the address to print.
"""

from __future__ import annotations

import logging
import os
import sys
import threading
from pathlib import Path

import uvicorn

from . import demo
from .config import Settings
from .main import create_app

CHECK_SECONDS = 2.0  # how often the demo looks for your config
HEALTHCHECK = "/api/meta?healthcheck"  # what the image's HEALTHCHECK asks for (Dockerfile)


class QuietHealthchecks(logging.Filter):
    """Keeps Docker's health checks, every 30 seconds, out of the access log."""

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        return not (isinstance(args, tuple) and len(args) > 2 and args[2] == HEALTHCHECK)


def main() -> None:
    logging.getLogger("uvicorn.access").addFilter(QuietHealthchecks())
    settings = Settings.from_env()
    host, port = os.environ.get("HOST") or "0.0.0.0", int(os.environ.get("PORT") or 8000)
    url = os.environ.get("PUBLIC_URL") or f"http://localhost:{port}"
    data = settings.data_dir
    data.mkdir(parents=True, exist_ok=True)
    if not os.access(data, os.W_OK):
        uid = os.getuid() if hasattr(os, "getuid") else "?"
        sys.exit(f"{data} isn't writable by this container's user (uid {uid}). Set PUID and PGID in .env to the "
                 "owner of the data folder (id -u, id -g), then run docker compose up -d.")  # fmt: skip
    if not settings.config_path.is_file():
        config = "config/config.yaml" if settings.docker else settings.config_path
        print(f"School dashboard demo, on made-up courses until there's a {config}: {url}", flush=True)
        if (data / "dashboard.db").is_file():
            print(f"{data} has your own dashboard's data, but there's no config. config.yaml now goes in config/: "
                  "mv config.yaml config/", file=sys.stderr, flush=True)  # fmt: skip
        app = demo.app(data / "demo", settings.static_dir, settings.agent_url, shared_dir=data)
        if not serve_until(app, host, port, settings.config_path):
            return  # stopped
        print(f"Found {config}: on to your own courses.", flush=True)
    if gone := demo.forget(data):
        print(f"Deleted the agent's notes on the demo's courses, so it won't take them for yours: {', '.join(gone)}",
              flush=True)  # fmt: skip
    print(f"School dashboard on {settings.config_path}: {url}", flush=True)
    uvicorn.run(create_app(settings), host=host, port=port, proxy_headers=True)


def serve_until(app, host: str, port: int, path: Path) -> bool:
    """Serves `app` until there's a file at `path` (True), or until it's stopped (False: Ctrl+C, docker stop)."""
    server = uvicorn.Server(uvicorn.Config(app, host=host, port=port, proxy_headers=True))
    found = threading.Event()
    done = threading.Event()

    def watch() -> None:
        while not done.wait(CHECK_SECONDS):
            if path.is_file():
                found.set()
                server.should_exit = True  # the same graceful stop as for a signal
                return

    threading.Thread(target=watch, name="config-watch", daemon=True).start()
    try:
        server.run()
    finally:
        done.set()
    return found.is_set()


if __name__ == "__main__":
    main()
