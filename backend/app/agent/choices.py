"""The models you can pick in the dashboard, and which ones you picked.

A model is "provider/model". Claude (your API key) and ChatGPT (your subscription, through prime-agent's login) run in
prime-agent, with the workspace's tools: the library, Python, the web, photos, saving plans and briefs. Ampersand's
tutor (Humans&) is a chat model behind its own API: text in, text out, so it only answers tutoring chats, and a
message with photos or a canvas goes to the plans model instead.

The menu is config.yaml's agent section: `model` (Claude), `backup` and `extra` (ChatGPT: GPT-6.2 Sol and GPT-6.2
Astra unless you list others), and `ampersand`.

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
PROVIDERS = {"anthropic": "Claude", "openai-codex": "ChatGPT", AMPERSAND: "Ampersand"}
NAMES = {
    "claude-opus-5-5": "Claude Opus 5.5",
    "claude-sonnet-5-5": "Claude Sonnet 5.5",
    "claude-haiku-5-5": "Claude Haiku 5.5",
    "gpt-6.2-astra": "GPT-6.2 Astra",
    "gpt-6.2-sol": "GPT-6.2 Sol",
    "ampersand-tutor-v0.1": "Ampersand Tutor",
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
    return AMPERSAND if (model or "").startswith(AMPERSAND + "/") else "prime"


def choices(config: AgentConfig) -> list[Choice]:
    out = [Choice(f"anthropic/{config.model}", label(f"anthropic/{config.model}"), False)]
    for model in dict.fromkeys([config.backup, *config.extra]):  # in order, each once
        if model and model != out[0].id:
            out.append(Choice(model, label(model), False))
    if config.ampersand:
        out.append(Choice(f"{AMPERSAND}/{config.ampersand}", label(f"{AMPERSAND}/{config.ampersand}"), True))
    return out


def find(config: AgentConfig, model: str | None) -> Choice | None:
    return next((c for c in choices(config) if c.id == model), None)


def available(choice: Choice, health: dict[str, Any]) -> bool:
    """Whether the agent container can run it now: a key for Claude and Ampersand, a login for the rest."""
    if not health.get("ok"):
        return False
    if choice.provider == "anthropic":
        return bool(health.get("api_key"))
    if choice.provider == AMPERSAND:
        return bool(health.get("ampersand_key"))
    return choice.provider in (health.get("logins") or [])


def why_not(choice: Choice) -> str:
    if choice.provider == "anthropic":
        return "Add ANTHROPIC_API_KEY to .env and restart the stack."
    if choice.provider == AMPERSAND:
        return "Add AMPERSAND_API_KEY to .env and restart the stack."
    return f"Sign prime-agent in to {choice.provider} (see the README)."


class Picks:
    """The models you picked: `agent` (plans, briefs, and messages with photos or a canvas) and `tutor` (what new
    tutoring chats start on). Saved in data/models.json; a pick config.yaml no longer offers falls back to Claude."""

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
        return pick.id if pick else self.agent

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
