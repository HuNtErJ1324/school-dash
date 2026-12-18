"""Settings from the environment, plus config.yaml (courses and sources)."""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Annotated, Any, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field

_ENV_REF = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")


class MissingEnvError(ValueError):
    def __init__(self, var: str, empty: bool = False):
        super().__init__(f"environment variable {var} is {'empty' if empty else 'not set'} (referenced as ${{{var}}})")
        self.var = var


def expand_env(value: Any, allow_empty: bool = True) -> Any:
    """Replace ${VAR} references in strings, recursively, so secrets can live in .env. `allow_empty=False` takes
    an empty variable for a missing one: a source's `NAME=` line in .env that hasn't been filled in yet."""
    if isinstance(value, str):
        def sub(m: re.Match[str]) -> str:
            var = m.group(1)
            if var not in os.environ:
                raise MissingEnvError(var)
            if not allow_empty and not os.environ[var].strip():
                raise MissingEnvError(var, empty=True)
            return os.environ[var]

        return _ENV_REF.sub(sub, value)
    if isinstance(value, dict):
        return {k: expand_env(v, allow_empty) for k, v in value.items()}
    if isinstance(value, list):
        return [expand_env(v, allow_empty) for v in value]
    return value


class GradeCategory(BaseModel):
    name: str  # "Labs"; also matched against a source's own grouping (a Canvas assignment group)
    weight: float  # share of the course grade, in any units (percent is easiest)
    match: str | None = None  # regex tried on item titles; defaults to the name ("Labs" -> lab, labs)
    drop_lowest: int = 0


class Grading(BaseModel):
    categories: list[GradeCategory]


class CourseConfig(BaseModel):
    code: str  # "CSE 410"
    name: str | None = None
    color: str | None = None
    canvas_id: int | None = None
    quarter: str | None = Field(None, pattern=r"^\d{2}(wi|sp|su|au)$")  # "26au"; sources usually know it
    links: dict[str, str] = Field(default_factory=dict)
    grading: Grading | None = None  # the syllabus's weights, for grade estimates


class SourceConfig(BaseModel):
    """Fields every source shares. The rest is validated by that source type's own Config model."""

    model_config = ConfigDict(extra="allow")

    type: str
    name: str | None = None
    enabled: bool = True
    interval_minutes: float | None = None

    @property
    def options(self) -> dict[str, Any]:
        return dict(self.model_extra or {})


class SiteConfig(BaseModel):
    """A course website to read documents from: its pages, the PDFs they link, shared Google slides."""

    course: str  # "CSE 410"
    url: str  # only pages under this address are read
    max_pages: int = 200
    skip: list[str] = Field(default_factory=list)  # regexes on URLs to leave out


class LibraryConfig(BaseModel):
    sites: list[SiteConfig] = Field(default_factory=list)
    canvas: bool = True  # read syllabi, assignment descriptions, pages and files with the canvas source's login
    interval_hours: float = 12
    max_file_mb: float = 60


class AgentConfig(BaseModel):
    model: str = "claude-opus-5-5"
    # "provider/model" new tutoring chats start on, also offered in the menu ("openai-codex/gpt-6.3-astra" for
    # ChatGPT). An empty value follows the plans pick. A saved tutor choice takes precedence.
    tutor: str = Field("", pattern=r"^$|^[\w.-]+/[\w./-]+$")
    thinking: str = "medium"  # prime-agent's --thinking level
    # "provider/model" that answers when the Claude API is out of credit (or has no key): openai-codex/... is
    # a ChatGPT Plus/Pro subscription, used once prime-agent is signed in to it (docs/agent.md). "" for none. Once it's
    # signed in, it's also in the dashboard's model menu, to use on purpose.
    backup: str = Field("openai-codex/gpt-6.2-sol", pattern=r"^$|^[\w.-]+/[\w./-]+$")
    # More "provider/model"s for the model menu, to pick on purpose (they never stand in for Claude).
    extra: list[Annotated[str, Field(pattern=r"^[\w.-]+/[\w./-]+$")]] = Field(default_factory=list)
    # Humans& Ampersand's tutor model (ampersand.humansand.ai/docs), for tutoring chats: it reads and writes text
    # only, so it can't open the library, see photos or save plans. Needs AMPERSAND_API_KEY in .env. Off ("") unless
    # you set it, e.g. to "ampersand-tutor-v0.2".
    ampersand: str = Field("", pattern=r"^$|^[\w.-]+$")
    ampersand_effort: Literal["low", "high", "max"] = "high"  # its reasoning budget: 8k, 16k, 32k tokens a reply


class PlannerConfig(BaseModel):
    time: str = Field("06:30", pattern=r"^\d{1,2}:\d{2}$")  # when the day's plan is made, local time
    # Hours of focused work you usually have, by weekday (mon..sun); `default` for the rest.
    hours: dict[str, float] = Field(default_factory=lambda: {"default": 4})
    notes: str = ""  # anything the planner should always know ("I work Tue/Thu 5-9pm")
    brief_days: float = 10  # write briefs for assignments due within this many days
    max_briefs: int = 4  # per morning, so a new quarter doesn't spend a lot at once
    auto: bool = True  # make the plan and briefs each morning; false: only when you press Plan again (the demo)


class AppConfig(BaseModel):
    quarter: str | None = None  # unused: the dashboard works out the quarter (quarters.py)
    timezone: str = "America/Los_Angeles"
    courses: list[CourseConfig] = Field(default_factory=list)
    sources: list[SourceConfig] = Field(default_factory=list)
    library: LibraryConfig = Field(default_factory=LibraryConfig)
    agent: AgentConfig = Field(default_factory=AgentConfig)
    planner: PlannerConfig = Field(default_factory=PlannerConfig)


def load_config(path: Path) -> AppConfig:
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    # Sources expand ${VAR} lazily (see sources.build_sources) so one missing secret
    # breaks only that source instead of the whole dashboard.
    sources = data.pop("sources", None) or []
    config = AppConfig.model_validate(expand_env(data))
    config.sources = [SourceConfig.model_validate(s) for s in sources]
    return config


class Settings(BaseModel):
    config_path: Path = Path("config.yaml")
    data_dir: Path = Path("data")
    # The folders the agent container also sees (its home and workspace, the database snapshot, the library and
    # photos): data_dir's, except in the Docker demo, which keeps its database in data/demo and shares these.
    shared_dir: Path | None = None
    static_dir: Path | None = None
    sync_on_start: bool = True
    agent_url: str | None = None  # the agent container's runner (docker compose sets http://agent:8790)
    demo: bool = False  # made-up data (app.demo): the page says so, and how to start on your own
    docker: bool = False  # in the Docker image, so setup steps are docker compose ones

    @property
    def shared(self) -> Path:
        return self.shared_dir or self.data_dir

    @classmethod
    def from_env(cls) -> Settings:
        static = os.environ.get("STATIC_DIR")
        return cls(
            config_path=Path(os.environ.get("CONFIG_PATH", "config.yaml")),
            data_dir=Path(os.environ.get("DATA_DIR", "data")),
            static_dir=Path(static) if static else None,
            sync_on_start=os.environ.get("SYNC_ON_START", "1").lower() not in ("0", "false", "no"),
            agent_url=os.environ.get("AGENT_URL") or None,
            docker=bool(os.environ.get("SCHOOL_DOCKER")),
        )
