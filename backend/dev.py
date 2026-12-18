"""Local API server with reload.

Uses your config/config.yaml if you've made one (with secrets from .env), otherwise config/config.dev.yaml
(made-up demo items, no secrets needed). Data goes to data/dev.

    python dev.py          # then, in frontend/: npm run dev

It listens on DEV_PORT (8765 unless the environment or .env sets it), where npm run dev sends /api. Not PORT: in
.env, that's the port docker compose publishes the dashboard on.
"""

import os
from pathlib import Path

import uvicorn

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent


def load_dotenv(path: Path) -> None:
    """KEY=VALUE lines from .env into the environment, without overriding anything already set."""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip("'\""))


load_dotenv(ROOT / ".env")
# config.yaml at the top is where it went before config/.
config = next((p for p in (ROOT / "config" / "config.yaml", ROOT / "config.yaml") if p.is_file()), None)
os.environ.setdefault("CONFIG_PATH", str(config or ROOT / "config" / "config.dev.yaml"))
os.environ.setdefault("DATA_DIR", str(ROOT / "data" / "dev"))

if __name__ == "__main__":
    uvicorn.run(
        "app.main:create_app",
        factory=True,
        host="127.0.0.1",
        port=int(os.environ.get("DEV_PORT") or 8765),
        reload=True,
        reload_dirs=[str(HERE / "app")],
        app_dir=str(HERE),
    )
