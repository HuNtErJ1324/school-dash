"""The dashboard's side of the agent: asks the runner in the agent container (see runner.py)."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import httpx

from ..config import AgentConfig
from .choices import AMPERSAND


class AgentError(Exception):
    """A failure whose message is safe and useful to show in the dashboard as-is."""


@dataclass
class AgentReply:
    text: str
    ops: list[dict[str, Any]] = field(default_factory=list)  # what the agent saved: plans, briefs
    model: str | None = None  # "provider/model": the one that answered
    cost: float | None = None
    seconds: float | None = None
    tool_calls: int = 0


class AgentClient:
    def __init__(self, url: str | None, config: AgentConfig, http: httpx.AsyncClient, namespace: str = ""):
        self.url = url.rstrip("/") if url else None
        self.config = config
        self.http = http
        # Put before every thread name. The demo's are "demo:chat:3", so your own chat 3 never resumes its session.
        self.namespace = namespace

    @property
    def enabled(self) -> bool:
        return self.url is not None

    async def health(self) -> dict[str, Any]:
        """{"ok", "prime_agent", "api_key", "key_rejected", "ampersand_key", "logins", "busy"} from the runner, or
        {"ok": False, "error"}."""
        if not self.url:
            return {"ok": False, "error": "No agent container: AGENT_URL isn't set."}
        try:
            resp = await self.http.get(f"{self.url}/health", timeout=5)
            resp.raise_for_status()
            return resp.json()
        except (httpx.HTTPError, ValueError) as e:
            return {"ok": False, "error": f"The agent container isn't answering ({type(e).__name__})."}

    async def ampersand_credit(self) -> float | None:
        """Dollars left on the Ampersand account, when there's a key and Ampersand says."""
        if not self.url:
            return None
        try:
            resp = await self.http.get(f"{self.url}/ampersand/balance", timeout=10)
            return resp.json().get("available") if resp.is_success else None
        except (httpx.HTTPError, ValueError):
            return None

    async def ask(
        self, thread: str, prompt: str, system: str, model: str | None = None, history: str = "", catch_up: str = ""
    ) -> AgentReply:
        """Ask `model` ("provider/model"; config.yaml's Claude model if None). For Ampersand, `system` is its
        instructions, and `history` and `catch_up` carry what other models said (runner.ask_ampersand)."""
        if not self.url:
            raise AgentError("No agent container: AGENT_URL isn't set.")
        provider, _, name = (model or f"anthropic/{self.config.model}").partition("/")
        body: dict[str, Any] = {"thread": self.namespace + thread, "prompt": prompt, "system": system,
                                "provider": provider, "model": name}  # fmt: skip
        if provider == AMPERSAND:
            body |= {"effort": self.config.ampersand_effort, "history": history, "catch_up": catch_up}
        else:
            body |= {"thinking": self.config.thinking, "backup": self.config.backup if provider == "anthropic" else ""}
        try:
            # A request queues behind any other the runner is working on, so allow for two.
            resp = await self.http.post(f"{self.url}/ask", json=body, timeout=httpx.Timeout(5, read=1900))
        except httpx.HTTPError as e:
            raise AgentError(f"The agent container isn't answering ({type(e).__name__}).") from e
        try:
            data = resp.json()
        except ValueError as e:
            raise AgentError(f"The agent container returned HTTP {resp.status_code}.") from e
        if not resp.is_success:
            raise AgentError(data.get("error") or f"The agent container returned HTTP {resp.status_code}.")
        answered = data.get("model")
        if answered and "/" not in answered:
            answered = f"{data.get('provider') or provider}/{answered}"
        return AgentReply(
            text=data.get("text") or "", ops=data.get("ops") or [], model=answered, cost=data.get("cost"),
            seconds=data.get("seconds"), tool_calls=data.get("tool_calls") or 0,
        )  # fmt: skip

    async def reset(self, thread: str) -> None:
        if self.url:
            try:
                await self.http.post(f"{self.url}/reset", json={"thread": self.namespace + thread}, timeout=10)
            except httpx.HTTPError:
                pass
