import assert from "node:assert/strict";
import test from "node:test";
import { focusManager, QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runnerImport } from "vite";

// The query policy for sessions and the concept map (src/agent/hooks.ts), against a fake API.
const { module: hooks } = await runnerImport("./src/agent/hooks.ts", { configFile: false });

const served = new Map(); // path -> body
const asked = [];
globalThis.fetch = async (path) => {
  asked.push(String(path));
  const body = served.get(String(path));
  return body === undefined
    ? new Response(JSON.stringify({ detail: "not here" }), { status: 404 })
    : new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
};

const EARLIER = "2026-12-13T10:00:00Z";
const LATER = "2026-12-13T10:00:00.250000Z"; // as Pydantic writes it: later, though it sorts first as a string

function session(id, status, updated_at = EARLIER) {
  return {
    id, title: `Session ${id}`, item_id: null, course_id: null, mode: "practice", model: null, canvas_id: null,
    concept_ids: [], created_at: EARLIER, updated_at,
    messages: [
      { id: 1, role: "user", status: "ready", text: "Quiz me", photos: [] },
      { id: 2, role: "assistant", status, text: status === "running" ? "" : "What does the TLB cache?", photos: [] },
    ],
  };
}

const listed = (c) => ({ ...c, messages: [] }); // the list's entries have no messages

function fresh() {
  served.clear();
  asked.length = 0;
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

test("a session is fetched again while its answer runs, and not for minutes after it's in", async () => {
  const client = fresh();
  served.set("/api/conversations/1", session(1, "running"));
  const query = hooks.conversationQuery(1);
  assert.equal(query.refetchInterval({ state: { data: session(1, "running") } }), 2_500);
  assert.equal(query.refetchInterval({ state: { data: session(1, "ready") } }), false);

  await client.prefetchQuery(query);
  await client.prefetchQuery(query); // still running: stale at once
  assert.equal(asked.length, 2);
  served.set("/api/conversations/1", session(1, "ready"));
  await client.prefetchQuery(query);
  await client.prefetchQuery(query); // the answer is in: fresh
  await client.prefetchQuery(hooks.conversationQuery(1));
  assert.equal(asked.length, 3);
});

test("the concept map is refetched once when an answer lands, not on every look at a finished session", async () => {
  const client = fresh();
  client.setQueryData(["concepts"], []);
  const invalidated = () => client.getQueryState(["concepts"]).isInvalidated;

  served.set("/api/conversations/1", session(1, "ready"));
  await client.fetchQuery(hooks.conversationQuery(1)); // a first look: nothing landed while we watched
  assert.equal(invalidated(), false);

  client.setQueryData(["conversation", 1], session(1, "running")); // as a send leaves it
  await client.fetchQuery(hooks.conversationQuery(1));
  assert.equal(invalidated(), true);

  client.setQueryData(["concepts"], []);
  await client.fetchQuery({ ...hooks.conversationQuery(1), staleTime: 0 }); // finished before and after
  assert.equal(invalidated(), false);
});

test("the sessions list marks a copy of a session that changed since as stale, and leaves the rest", async () => {
  const client = fresh();
  client.setQueryData(["conversation", 1], session(1, "ready"));
  client.setQueryData(["conversation", 2], session(2, "ready"));
  served.set("/api/conversations", [listed(session(1, "ready", LATER)), listed(session(2, "ready"))]);
  await client.fetchQuery(hooks.conversationsQuery);
  assert.equal(client.getQueryState(["conversation", 1]).isInvalidated, true);
  assert.equal(client.getQueryState(["conversation", 2]).isInvalidated, false);
  assert.deepEqual(asked, ["/api/conversations"]); // nothing shows them, so they wait for their next look
});

test("a session's list entry stands in for it until it's fetched", () => {
  function Probe({ id }) {
    const conv = hooks.useConversation(id);
    return h("p", null, `${conv.isPlaceholderData} ${conv.data?.title} ${conv.data?.messages.length}`);
  }
  const client = fresh();
  client.setQueryData(["conversations"], [listed(session(7, "ready"))]);
  const show = (id) => renderToStaticMarkup(h(QueryClientProvider, { client }, h(Probe, { id })));
  assert.equal(show(7), "<p>true Session 7 0</p>");
  assert.equal(show(8), "<p>false undefined undefined</p>"); // not in the list: Loading…
  assert.equal(show(null), "<p>false undefined undefined</p>");
  client.setQueryData(["conversation", 7], session(7, "ready"));
  assert.equal(show(7), "<p>false Session 7 2</p>");
});

const settled = (client) => new Promise((resolve) => {
  const check = () => (client.isFetching() ? setTimeout(check, 5) : resolve());
  setTimeout(check, 5);
});

test("coming back to the tab asks for the sessions list again, however fresh it is", async () => {
  const client = fresh();
  client.mount(); // listens for the tab coming back, as the app's does
  served.set("/api/conversations", [listed(session(1, "ready"))]);
  const stop = new QueryObserver(client, hooks.conversationsQuery).subscribe(() => {});
  await settled(client);
  assert.equal(asked.length, 1);
  focusManager.setFocused(false);
  focusManager.setFocused(true); // seconds later: well within the list's minute
  await settled(client);
  assert.deepEqual(asked, ["/api/conversations", "/api/conversations"]);
  stop();
  focusManager.setFocused(undefined);
  client.unmount();
});

test("the session on screen is asked again each time it's shown, showing its copy meanwhile; others wait", async () => {
  const client = fresh();
  const copy = session(1, "ready");
  client.setQueryData(["conversation", 1], copy); // fetched a moment ago: fresh for minutes
  served.set("/api/conversations/1", session(1, "ready", LATER)); // sent to since, from another device
  // Its canvas, its roadmap in the sidebar and the board's Ask don't ask again for a fresh copy.
  const shown = new QueryObserver(client, hooks.conversationQuery(1));
  let stop = shown.subscribe(() => {});
  await settled(client);
  assert.deepEqual(asked, []);
  assert.equal(shown.getCurrentResult().data, copy);

  hooks.recheckConversation(client, 1); // the session's own view, once its copy is on screen
  assert.equal(shown.getCurrentResult().data, copy, "the copy here shows while it's asked");
  hooks.recheckConversation(client, 1); // already being asked
  await settled(client);
  assert.deepEqual(asked, ["/api/conversations/1"]);
  assert.equal(client.getQueryData(["conversation", 1]).updated_at, LATER);

  hooks.recheckConversation(client, 2); // never fetched: its first fetch is on its way
  await settled(client);
  assert.equal(asked.length, 1);

  stop();
  hooks.recheckConversation(client, 1); // gone from the screen before its turn came
  await settled(client);
  assert.equal(asked.length, 1);
  stop = shown.subscribe(() => {}); // a kept session shown again
  hooks.recheckConversation(client, 1);
  await settled(client);
  assert.equal(asked.length, 2);
  stop();
});

test("a session fetched as it shows, or a moment before, isn't asked for again", async () => {
  const client = fresh();
  const key = ["conversation", 1];
  // A copy from a minute ago with its answer running, as a kept session shown again has: stale, so it's fetched
  // again as it shows. Asking again after that would be the same request twice.
  client.setQueryData(key, session(1, "running"), { updatedAt: Date.now() - 60_000 });
  served.set("/api/conversations/1", session(1, "ready", LATER));
  const shownAt = Date.now() - 2_500; // as useConversation passes it: since a poll's time before it showed
  const shown = new QueryObserver(client, hooks.conversationQuery(1));
  const stop = shown.subscribe(() => {});
  hooks.recheckConversation(client, 1, shownAt); // while that fetch is going
  await settled(client);
  hooks.recheckConversation(client, 1, shownAt); // after it's in
  await settled(client);
  assert.deepEqual(asked, ["/api/conversations/1"]);
  assert.equal(client.getQueryData(key).updated_at, LATER);

  // Fetched ahead from the list a moment before it showed: as good as asking now.
  client.setQueryData(key, session(1, "ready"), { updatedAt: Date.now() - 1_000 });
  hooks.recheckConversation(client, 1, shownAt);
  await settled(client);
  assert.equal(asked.length, 1);

  // Fetched before that: asked again, for a send from another device meanwhile.
  client.setQueryData(key, session(1, "ready"), { updatedAt: Date.now() - 10_000 });
  hooks.recheckConversation(client, 1, shownAt);
  await settled(client);
  assert.equal(asked.length, 2);
  stop();
});

test("a deleted session's copy goes, and only its", () => {
  const client = fresh();
  client.setQueryData(["conversation", 1], session(1, "ready"));
  client.setQueryData(["conversation", 2], session(2, "ready"));
  client.setQueryData(["conversations"], [listed(session(1, "ready")), listed(session(2, "ready"))]);
  hooks.forgetConversation(client, 1);
  assert.equal(client.getQueryData(["conversation", 1]), undefined);
  assert.notEqual(client.getQueryData(["conversation", 2]), undefined);
  assert.notEqual(client.getQueryData(["conversations"]), undefined);
});
