"""The models you can pick in the dashboard, and which ones you picked.

A model is "provider/model". Claude (your API key) and ChatGPT (your subscription, through prime-agent's login) run in
prime-agent, with the workspace's tools: the library, Python, the web, photos, saving plans and briefs. Ampersand's
tutor (Humans&) is a chat model behind its own API: text in, text out, so it only answers tutoring chats, and a
message with photos or a canvas goes to the plans model instead.

The menu is config.yaml's agent section: `model` (Claude), `backup`, `tutor`, `extra` and `ampersand`.

Two picks, kept in data/models.json: one for plans and briefs, one that new tutoring chats start on. A conversation
keeps the model it started on until you switch it.
"""

from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..config import AgentConfig

log = logging.getLogger(__name__)

AMPERSAND = "ampersand"
TUTOR_VERSIONS = ("ampersand-tutor-v0.2", "ampersand-tutor-v0.1")
PROVIDERS = {"anthropic": "Claude", "openai-codex": "ChatGPT", AMPERSAND: "Ampersand"}
NAMES = {
    "claude-opus-5-5": "Claude Opus 5.5",
    "claude-sonnet-5-5": "Claude Sonnet 5.5",
    "claude-haiku-5-5": "Claude Haiku 5.5",
    "gpt-6.3-astra": "GPT-6.3 Astra",
    "gpt-6.2-astra": "GPT-6.2 Astra",
    "gpt-6.2-sol": "GPT-6.2 Sol",
    "ampersand-tutor-v0.2": "&Tutor v0.2",
    "ampersand-tutor-v0.1": "&Tutor v0.1",
    "ampersand-v0.1": "Ampersand",
}


@dataclass(frozen=True)
class Choice:
    id: str  # "anthropic/claude-opus-5-5"
    label: str
    text_only: bool  # Ampersand: no tools, no images

    @property
    def provider(self) -> str:
        return self.id.split("/", 1)[0]

    @property
    def name(self) -> str:
        return self.id.split("/", 1)[1]


def label(model: str | None) -> str:
    """"anthropic/claude-opus-5-5" -> "Claude Opus 5.5", "openai-codex/gpt-6.2-sol" -> "GPT-6.2 Sol", and a model
    without a name here by its provider: "openai-codex/gpt-6.1-sol" -> "ChatGPT gpt-6.1-sol"."""
    if not model:
        return "the agent"
    provider, _, name = model.rpartition("/")
    if name in NAMES:
        return NAMES[name]
    return f"{PROVIDERS[provider]} {name}" if provider in PROVIDERS else name


def engine(model: str | None) -> str:
    """Which conversation history a model shares: prime-agent's sessions (Claude and ChatGPT carry each other's
    turns), or Ampersand's. Messages from before the menu existed (no model) were prime-agent's."""
    # An Ampersand session is bound to the model it was created with.
    return model if model and model.startswith(AMPERSAND + "/") else "prime"


def choices(config: AgentConfig) -> list[Choice]:
    models = [f"anthropic/{config.model}", config.backup, config.tutor, *config.extra]
    if config.ampersand:
        # Keep old chats selectable, including on installs that still name v0.1 in config.yaml.
        versions = TUTOR_VERSIONS if config.ampersand in TUTOR_VERSIONS else (config.ampersand,)
        models.extend(f"{AMPERSAND}/{name}" for name in versions)
    return [Choice(model, label(model), engine(model) != "prime") for model in dict.fromkeys(models) if model]


def find(config: AgentConfig, model: str | None) -> Choice | None:
    return next((c for c in choices(config) if c.id == model), None)


def problem(health: dict[str, Any], backup: str = "", model: str | None = None) -> str | None:
    """Check the selected provider. Text-only chats work even without prime-agent or a plans key."""
    if not health.get("ok"):
        return health.get("error") or "The agent container isn't answering."
    provider = (model or "anthropic/").split("/")[0]
    if provider == AMPERSAND:
        return None if health.get("ampersand_key") else "Add AMPERSAND_API_KEY to .env, then run docker compose up -d."
    if not health.get("prime_agent"):
        return "prime-agent isn't in the agent container. Rebuild it: docker compose up -d --build."
    logins = health.get("logins") or []
    if provider != "anthropic":
        if provider not in logins:
            return f"Sign prime-agent in to {provider} (see docs/agent.md)."
    elif health.get("key_rejected"):
        # Claude turned the key down lately (runner.key_rejected): no use sending more until it's fixed.
        return "Claude rejected the API key. Fix ANTHROPIC_API_KEY in .env, then run docker compose up -d."
    elif not health.get("api_key") and not (backup and backup.split("/")[0] in logins):
        return "Add ANTHROPIC_API_KEY to .env, then run docker compose up -d."
    return None


class Picks:
    """The models you picked: `agent` (plans, briefs, and messages with photos or a canvas) and `tutor` (what new
    tutoring chats start on). Saved in data/models.json. Removed picks revert to the configured defaults."""

    def __init__(self, path: Path, config: AgentConfig):
        self.path = path
        self.config = config
        self._saved = self._load()

    @property
    def agent(self) -> str:
        pick = find(self.config, self._saved.get("agent"))
        return pick.id if pick and not pick.text_only else choices(self.config)[0].id

    @property
    def tutor(self) -> str:
        pick = find(self.config, self._saved.get("tutor"))
        return pick.id if pick else self.config.tutor or self.agent

    def set(self, agent: str | None = None, tutor: str | None = None) -> None:
        if agent is not None:
            pick = find(self.config, agent)
            if pick is None:
                raise ValueError(f"{agent!r} isn't one of the models in config.yaml")
            if pick.text_only:
                raise ValueError(f"{pick.label} only chats: it can't read the library or save plans and briefs")
        if tutor is not None and find(self.config, tutor) is None:
            raise ValueError(f"{tutor!r} isn't one of the models in config.yaml")
        self._saved = {**self._saved, **({"agent": agent} if agent else {}), **({"tutor": tutor} if tutor else {})}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._saved, indent=2), encoding="utf-8")
        os.replace(tmp, self.path)

    def _load(self) -> dict[str, str]:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as e:
            log.warning("ignoring %s: %s", self.path, e)
            return {}
        return {k: v for k, v in data.items() if k in ("agent", "tutor") and isinstance(v, str)}
