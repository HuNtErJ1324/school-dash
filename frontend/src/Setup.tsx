import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { api, type AgentStatus, type SetupInfo, type SourceStatus } from "./api";
import { useAgent } from "./agent/hooks";
import { useNow, useSources } from "./hooks";
import { CookieLine, needsCookie, sourceLabel } from "./Logins";
import { sameClock } from "./time";
import { CloseIcon } from "./ui/icons";

/**
 * The server's meta (useMeta's query), asked again every little while during the demo: once your
 * config/config.yaml is in, the demo makes way for your own dashboard (app.serve).
 */
function useDemo() {
  return useQuery({
    queryKey: ["meta"],
    queryFn: api.meta,
    staleTime: Infinity,
    refetchInterval: (q) => (q.state.data?.demo ? 15_000 : false),
  }).data;
}

/**
 * Says so on every page while it's the demo, with the way to your own courses. When the demo makes way for your
 * dashboard, everything shown is fetched again, from it.
 */
export function DemoNotice() {
  const client = useQueryClient();
  const meta = useDemo();
  const [open, setOpen] = useState(false);
  const demo = meta?.demo ?? false;
  const was = useRef(demo);
  useEffect(() => {
    if (was.current && !demo) void client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "meta" });
    was.current = demo;
  }, [client, demo]);
  if (!meta?.demo) return null;
  return (
    <p className="demo-notice" role="status">
      <span>
        {meta.setup.returning ? (
          <>
            <b>This is the demo</b>, though <code>data/</code> has your own dashboard: its config.yaml now goes in{" "}
            <code>config/</code>. Move it there (<code>mv config.yaml config/</code>) and your courses are back in a
            few seconds.
          </>
        ) : (
          <>
            <b>This is the demo</b>: made-up courses, deadlines and grades to look around in. Your own take one file
            and a link from Canvas.
          </>
        )}
      </span>
      <button type="button" className="text-button" onClick={() => setOpen(true)}>
        Set up your own
      </button>
      {open && <SetupDialog onClose={() => setOpen(false)} />}
    </p>
  );
}

/** The header's way to the Setup sheet: a button during the demo, a line under the sources otherwise. */
export function SetupButton({ inline = false }: { inline?: boolean }) {
  const meta = useDemo();
  const [open, setOpen] = useState(false);
  if (!meta || meta.demo === inline) return null;
  return (
    <>
      <button
        type="button"
        className={inline ? "text-button" : "outline-button setup-toggle"}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {inline ? "Setup: what's connected" : "Setup"}
      </button>
      {open && <SetupDialog onClose={() => setOpen(false)} />}
    </>
  );
}

type State = "done" | "todo" | "optional" | "problem";
const STATE_LABEL: Record<State, string> = {
  done: "Connected", todo: "Not yet", optional: "Optional", problem: "Needs a fix",
};

/**
 * What's connected, and the next step for each part that isn't: courses, the time zone, the planner and tutor,
 * logins, phone.
 */
export function SetupDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const meta = useDemo();
  const sources = useSources();
  const agent = useAgent({ poll: true });
  const now = useNow(60_000);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const setup: SetupInfo = meta?.setup ?? { docker: true, config_path: "config/config.yaml", returning: false };
  const list = (sources.data ?? []).filter((s) => s.type !== "demo");
  // Where sources go: the demo's own config is a made-up one, so it's the one you'd make (config/config.yaml).
  const config = setup.docker || meta?.demo ? "config/config.yaml" : setup.config_path;
  return (
    <dialog ref={ref} className="sheet setup" aria-labelledby={headingId} onClose={onClose}>
      <header className="sheet-head">
        <h2 id={headingId} className="sheet-title">
          Setup
        </h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={() => ref.current?.close()}>
          <CloseIcon />
        </button>
      </header>
      <div className="sheet-body">
        <ol className="setup-list">
          <Courses demo={meta?.demo ?? false} setup={setup} config={config} sources={list} />
          {meta && <TimeZone zone={meta.timezone} demo={meta.demo} docker={setup.docker} config={config} />}
          <Agent status={agent.data} failed={agent.isError} docker={setup.docker} />
          <Logins sources={list} now={now} config={config} />
          <Phone docker={setup.docker} />
        </ol>
        <p className="quiet setup-foot">
          {setup.docker && "Everything the dashboard keeps is in data/, next to docker-compose.yml. "}
          More in docs/ (
          <a href="https://github.com/HuNtErJ1324/school-dash/blob/main/docs/setup.md" target="_blank" rel="noreferrer">
            setup.md
          </a>
          ,{" "}
          <a href="https://github.com/HuNtErJ1324/school-dash/blob/main/docs/sources.md" target="_blank" rel="noreferrer">
            sources.md
          </a>
          ,{" "}
          <a href="https://github.com/HuNtErJ1324/school-dash/blob/main/docs/agent.md" target="_blank" rel="noreferrer">
            agent.md
          </a>
          ,{" "}
          <a href="https://github.com/HuNtErJ1324/school-dash/blob/main/docs/deploy.md" target="_blank" rel="noreferrer">
            deploy.md
          </a>
          ).
        </p>
      </div>
    </dialog>
  );
}

function Part({ name, state, label, status, children }: {
  name: string;
  state: State;
  label?: string; // in place of the state's own ("Connected")
  status: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className={`setup-part ${state}`}>
      <div className="setup-part-head">
        <h3 className="setup-name">{name}</h3>
        <span className="setup-state">{label ?? STATE_LABEL[state]}</span>
      </div>
      <p className="setup-status">{status}</p>
      {children && <div className="setup-step md">{children}</div>}
    </li>
  );
}

function Courses({ demo, setup, config, sources }: {
  demo: boolean;
  setup: SetupInfo;
  config: string;
  sources: SourceStatus[];
}) {
  const broken = sources.filter((s) => s.config_error || s.last_run?.ok === false);
  if (demo) {
    return (
      <Part name="Your courses" state="todo" status="Made-up courses for now: nothing here is yours.">
        {setup.returning ? (
          <p>
            Your own dashboard's data is in <code>data/</code>. Move your config.yaml into <code>config/</code> (
            <code>mv config.yaml config/</code>) and it's back in a few seconds.
          </p>
        ) : setup.docker ? (
          <ol>
            <li>
              In the repository's folder, copy the example config:
              <pre>
                <code>cp config/config.example.yaml config/config.yaml</code>
              </pre>
            </li>
            <li>
              Find your Canvas calendar feed: Canvas, Calendar, then <b>Calendar Feed</b> (bottom right). Put its
              address in <code>.env</code> (<code>cp .env.example .env</code> first if there's none):
              <pre>
                <code>CANVAS_FEED_URL=https://canvas.example.edu/feeds/calendars/user_….ics</code>
              </pre>
            </li>
            <li>
              Run <code>docker compose up -d</code>. The demo makes way for your courses within a few seconds; it
              stays in <code>data/demo</code>.
            </li>
          </ol>
        ) : (
          <p>
            This demo runs on its own (<code>python -m app.demo</code>). For your own courses, start the dashboard with{" "}
            <code>docker compose up</code> in the repository, or run it yourself with a config.yaml (
            <a
              href="https://github.com/HuNtErJ1324/school-dash/blob/main/docs/development.md#run-from-source"
              target="_blank"
              rel="noreferrer"
            >
              docs/development.md
            </a>
            ).
          </p>
        )}
      </Part>
    );
  }
  const names = (list: SourceStatus[]) => list.map(sourceLabel).join(", ");
  const restart = setup.docker ? <code>docker compose restart app</code> : "restart the dashboard";
  if (!sources.length) {
    return (
      <Part name="Your courses" state="todo" status={`${config} has no sources yet.`}>
        <p>
          Add your Canvas calendar feed to its <code>sources</code> (the example config shows how), then {restart}.
        </p>
      </Part>
    );
  }
  return (
    <Part
      name="Your courses"
      state={broken.length ? "problem" : "done"}
      status={
        broken.length
          ? `${names(broken)} ${broken.length === 1 ? "isn't" : "aren't"} syncing: the list under the sync status at the top says why.`
          : `Syncing from ${names(sources)}.`
      }
    >
      <p>
        More sources (Gradescope, the Canvas API, course calendars) go in <code>{config}</code>; then {restart}.
      </p>
    </Part>
  );
}

/** This computer's time zone, as the browser has it ("Europe/Berlin"); "" if it doesn't say. */
function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
}

/**
 * The time zone due dates and the day's plan go by: config.yaml's `timezone`, or the demo's TZ (both
 * America/Los_Angeles unless set). Checked against this computer's, so someone elsewhere learns where to set theirs.
 */
function TimeZone({ zone, demo, docker, config }: { zone: string; demo: boolean; docker: boolean; config: string }) {
  const name = "Time zone";
  const here = localZone();
  if (!here || sameClock(here, zone, Date.now())) {
    return <Part name={name} state="done" label="Set" status={here ? `${zone}, as on this computer.` : zone} />;
  }
  const status = `Times are in ${zone}, but this computer is on ${here}.`;
  if (!docker) {
    return (
      <Part name={name} state="todo" status={status}>
        <p>
          {demo ? (
            <>
              Start the demo with <code>TZ={here}</code> in its environment.
            </>
          ) : (
            <>
              Set <code>timezone: {here}</code> in <code>{config}</code>, then restart the dashboard.
            </>
          )}
        </p>
      </Part>
    );
  }
  return (
    <Part name={name} state="todo" status={status}>
      {demo ? (
        <ol>
          <li>
            Put yours in <code>.env</code> (<code>cp .env.example .env</code> first if there's none):
            <pre>
              <code>TZ={here}</code>
            </pre>
          </li>
          <li>
            Run <code>docker compose up -d</code>: the demo, and the containers' clocks, go by it.
          </li>
          <li>
            Once you've made <code>config/config.yaml</code>, set its <code>timezone: {here}</code> too.
          </li>
        </ol>
      ) : (
        <ol>
          <li>
            In <code>config/config.yaml</code>, set <code>timezone: {here}</code>; and in <code>.env</code>, for the
            containers' clocks, <code>TZ={here}</code>.
          </li>
          <li>
            Run <code>docker compose up -d --force-recreate</code>.
          </li>
        </ol>
      )}
    </Part>
  );
}

function Agent({ status, failed, docker }: { status?: AgentStatus; failed: boolean; docker: boolean }) {
  const name = "Planner and tutor";
  if (failed) return <Part name={name} state="problem" status="Can't reach the dashboard server." />;
  if (!status) return <Part name={name} state="todo" status="Checking…" />;
  if (!status.enabled) {
    return (
      <Part name={name} state="todo" status="There's no agent runner for this dashboard.">
        <p>
          {docker ? (
            <>
              Start it with the rest: <code>docker compose up -d</code>.
            </>
          ) : (
            <>
              Set <code>AGENT_URL</code> to a running agent runner (docs/development.md), or start the dashboard
              with <code>docker compose up</code>, which has one built in.
            </>
          )}
        </p>
      </Part>
    );
  }
  const label = status.models.find((m) => m.id === status.agent_model)?.label ?? status.agent_model;
  if (status.ready) return <Part name={name} state="done" status={`Ready, on ${label}. Pick models in Models.`} />;
  const keyless = status.problem?.includes("ANTHROPIC_API_KEY");
  // Claude turned down the key in .env lately: the same steps fix it, with a key that works.
  const rejected = keyless && status.problem?.includes("rejected");
  const away = status.problem?.includes("isn't answering");
  const keys = (
    <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noreferrer">
      platform.claude.com
    </a>
  );
  return (
    <Part
      name={name}
      state={keyless && !rejected ? "todo" : "problem"}
      status={rejected ? "Claude rejected the API key in .env." : keyless ? "Waiting for a Claude API key." : status.problem}
    >
      {keyless ? (
        <ol>
          <li>
            {rejected ? (
              <>Check the key is still listed at {keys} (API keys) and copied whole, or make a new one.</>
            ) : (
              <>Make a key at {keys} (API keys).</>
            )}
          </li>
          <li>
            Put it in <code>.env</code> (<code>cp .env.example .env</code> first if there's none):
            <pre>
              <code>ANTHROPIC_API_KEY=sk-ant-…</code>
            </pre>
          </li>
          <li>
            {docker ? (
              <>
                Run <code>docker compose up -d</code>. The day's plan, briefs and the tutor work from then on, on the
                demo's courses too.
              </>
            ) : (
              "Restart the agent runner with it in its environment."
            )}
          </li>
        </ol>
      ) : away && docker ? (
        <p>
          It starts a few seconds after the dashboard. If this stays, <code>docker compose ps</code> and{" "}
          <code>docker compose logs agent</code> say why.
        </p>
      ) : null}
    </Part>
  );
}

function Logins({ sources, now, config }: { sources: SourceStatus[]; now: number; config: string }) {
  const name = "Logins (Gradescope, Canvas API)";
  const withCookie = sources.filter((s) => s.cookie);
  if (!withCookie.length) {
    return (
      <Part name={name} state="optional" status="None set up.">
        <p>
          Scores, submissions and missing work come from sources that read your browser's login: add a{" "}
          <code>gradescope</code> or <code>canvas</code> source to <code>{config}</code> (the example config has
          both), and the dashboard asks for the cookie to paste.
        </p>
      </Part>
    );
  }
  const stale = withCookie.filter(needsCookie);
  return (
    <Part
      name={name}
      state={stale.length ? "problem" : "done"}
      status={stale.length ? `${stale.map(sourceLabel).join(", ")} needs a fresh cookie.` : "Logged in."}
    >
      <ul className="setup-logins">
        {withCookie.map((s) => (
          <li key={s.name}>
            <b>{sourceLabel(s)}</b> <CookieLine source={s} now={now} />
          </li>
        ))}
      </ul>
    </Part>
  );
}

function Phone({ docker }: { docker: boolean }) {
  const name = "On your phone";
  const host = typeof window === "undefined" ? "" : window.location.hostname;
  if (host.endsWith(".ts.net")) return <Part name={name} state="done" status="You're on it: over Tailscale." />;
  return (
    <Part name={name} state="optional" status="On this computer only, for now.">
      {docker ? (
        <ol>
          <li>
            Make an auth key in Tailscale's admin console (Settings, Keys), and add to <code>.env</code>:
            <pre>
              <code>{"COMPOSE_PROFILES=tailscale\nTS_AUTHKEY=tskey-auth-…"}</code>
            </pre>
          </li>
          <li>
            Run <code>docker compose up -d</code>. It's then at <code>https://school.&lt;your-tailnet&gt;.ts.net</code>{" "}
            on your own devices, and nowhere else (docs/deploy.md).
          </li>
        </ol>
      ) : (
        <p>Put Tailscale in front of it: docs/deploy.md.</p>
      )}
    </Part>
  );
}
