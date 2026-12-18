import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runnerImport } from "vite";

// The demo and the way out of it: the notice on every page, and the Setup sheet's parts, each with what's connected
// and the exact next step, from the server's meta, agent status and sources.
globalThis.HTMLElement = class {};
globalThis.window = Object.assign(new EventTarget(), { location: { pathname: "/", hostname: "localhost" } });
const { module: ui } = await runnerImport("./tests/setup-ui.ts", {
  configFile: false,
  plugins: [{
    name: "skip-styles",
    enforce: "pre",
    resolveId(id) { if (id.endsWith(".css")) return "\0skip-styles"; },
    load(id) { if (id === "\0skip-styles") return "export default {}"; },
  }],
});

const docker = { docker: true, config_path: "config/config.yaml", returning: false };
const meta = (more = {}) => ({ quarter: "26au", timezone: "America/Los_Angeles", now: "2026-12-01T10:00:00Z", demo: true, setup: docker, ...more });
const claude = { id: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", text_only: false, available: true, problem: null };
const agent = (more = {}) => ({
  enabled: true, ready: true, problem: null, model: claude.id, models: [claude], agent_model: claude.id,
  tutor_model: claude.id, ampersand_credit: null, busy: false, next_plan_at: null, spent_this_month: 0, ...more,
});
const keyless = agent({ ready: false, problem: "Add ANTHROPIC_API_KEY to .env, then run docker compose up -d." });
const source = (name, type, more = {}) => ({
  name, type, interval_minutes: 30, running: false, next_run_at: null, last_success_at: null, config_error: null,
  cookie: null, last_run: { ok: true, finished_at: "2026-12-01T09:58:00Z", items_seen: 12, error: null }, ...more,
});

function render(element, { m = meta(), a = keyless, sources = [source("demo", "demo")] } = {}) {
  const client = new QueryClient();
  client.setQueryData(["meta"], m);
  client.setQueryData(["agent"], a);
  client.setQueryData(["sources"], sources);
  client.setQueryData(["quarters"], { current: "26au", quarters: [] });
  return renderToStaticMarkup(h(QueryClientProvider, { client }, h(ui.QuarterProvider, null, element)));
}
const text = (html) => html.replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'").replaceAll("&quot;", '"');

test("the demo says so on every page, and links to Setup", () => {
  const html = render(h(ui.DemoNotice));
  assert.match(text(html), /This is the demo: made-up courses/);
  assert.match(html, /Set up your own/);
  assert.equal(render(h(ui.DemoNotice), { m: meta({ demo: false }) }), "", "your own dashboard has no notice");
});

test("a demo beside your own data says where config.yaml goes now", () => {
  const html = text(render(h(ui.DemoNotice), { m: meta({ setup: { ...docker, returning: true } }) }));
  assert.match(html, /mv config\.yaml config\//);
});

test("the header's Setup button is there during the demo, and in the source list after", () => {
  const header = (m) => render(h(ui.Header, { page: "board", tutorPath: "/tutor", editing: false, onToggleEditing() {} }), { m });
  assert.match(header(meta()), /class="outline-button setup-toggle"[^>]*>Setup</);
  assert.doesNotMatch(header(meta({ demo: false })), /setup-toggle/);
  assert.match(render(h(ui.SetupButton, { inline: true }), { m: meta({ demo: false }) }), /Setup: what&#x27;s connected/);
  assert.equal(render(h(ui.SetupButton, { inline: true })), "");
});

test("in the demo, Setup gives each step to your own courses and the planner", () => {
  const html = text(render(h(ui.SetupDialog, { onClose() {} })));
  assert.match(html, /Your coursesNot yet/);
  assert.match(html, /cp config\/config\.example\.yaml config\/config\.yaml/);
  assert.match(html, /CANVAS_FEED_URL=/);
  assert.match(html, /Planner and tutorNot yetWaiting for a Claude API key/);
  assert.match(html, /ANTHROPIC_API_KEY=sk-ant-/);
  assert.match(html, /docker compose up -d/);
  assert.match(html, /Logins \(Gradescope, Canvas API\)Optional/);
  assert.match(html, /COMPOSE_PROFILES=tailscale/);
});

test("on your own dashboard, Setup says what's connected", () => {
  const cookie = { origin: "pasted", saved_at: "2026-12-01T08:00:00Z", checked_at: "2026-12-01T09:58:00Z", check_ok: true };
  const sources = [source("canvas-feed", "canvas_feed"), source("gradescope", "gradescope", { cookie })];
  const html = text(render(h(ui.SetupDialog, { onClose() {} }), { m: meta({ demo: false }), a: agent(), sources }));
  assert.match(html, /Your coursesConnectedSyncing from canvas-feed, Gradescope/);
  assert.match(html, /Planner and tutorConnectedReady, on Claude Opus 5\.5/);
  assert.match(html, /Logins \(Gradescope, Canvas API\)ConnectedLogged in/);
  assert.match(html, /Paste a new cookie/);
});

test("Setup says where to set your time zone when it isn't this computer's", (t) => {
  const tz = process.env.TZ;
  t.after(() => (tz === undefined ? delete process.env.TZ : (process.env.TZ = tz)));
  process.env.TZ = "America/Los_Angeles";
  assert.match(text(render(h(ui.SetupDialog, { onClose() {} }))), /Time zoneSetAmerica\/Los_Angeles, as on this computer/);
  process.env.TZ = "Asia/Calcutta"; // the same clock as Asia/Kolkata, by another name
  const kolkata = text(render(h(ui.SetupDialog, { onClose() {} }), { m: meta({ timezone: "Asia/Kolkata" }) }));
  assert.match(kolkata, /Time zoneSetAsia\/Kolkata/);
  process.env.TZ = "Europe/Berlin";
  const demo = text(render(h(ui.SetupDialog, { onClose() {} })));
  assert.match(demo, /Time zoneNot yetTimes are in America\/Los_Angeles, but this computer is on Europe\/Berlin/);
  assert.match(demo, /TZ=Europe\/Berlin/);
  const own = text(render(h(ui.SetupDialog, { onClose() {} }), { m: meta({ demo: false }), a: agent() }));
  assert.match(own, /timezone: Europe\/Berlin/);
  assert.match(own, /docker compose up -d --force-recreate/);
});

test("a source that isn't syncing, and an agent that isn't answering, need a fix", () => {
  const broken = source("canvas-feed", "canvas_feed", { last_run: { ok: false, finished_at: "2026-12-01T09:58:00Z", items_seen: 0, error: "404" } });
  const away = agent({ ready: false, problem: "The agent container isn't answering (ConnectError)." });
  const html = text(render(h(ui.SetupDialog, { onClose() {} }), { m: meta({ demo: false }), a: away, sources: [broken] }));
  assert.match(html, /Your coursesNeeds a fixcanvas-feed isn't syncing/);
  assert.match(html, /Planner and tutorNeeds a fixThe agent container isn't answering/);
  assert.match(html, /docker compose logs agent/);
});

test("a key Claude rejected needs a fix, with the steps to a working one", () => {
  const rejected = agent({ ready: false, problem: "Claude rejected the API key. Fix ANTHROPIC_API_KEY in .env, then run docker compose up -d." });
  const html = text(render(h(ui.SetupDialog, { onClose() {} }), { m: meta({ demo: false }), a: rejected }));
  assert.match(html, /Planner and tutorNeeds a fixClaude rejected the API key in \.env\./);
  assert.match(html, /Check the key is still listed at platform\.claude\.com/);
  assert.match(html, /ANTHROPIC_API_KEY=sk-ant-/);
  assert.doesNotMatch(html, /Waiting for a Claude API key/);
});
