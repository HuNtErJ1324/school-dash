import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runnerImport } from "vite";

// Render the real components in Node. Diagrams probe popover support at module load.
globalThis.HTMLElement = class {};
// Drafts live in localStorage (drafts.ts), which Node doesn't have.
const stored = new Map();
globalThis.localStorage = {
  get length() { return stored.size; },
  key: (i) => [...stored.keys()][i] ?? null,
  getItem: (k) => stored.get(k) ?? null,
  setItem: (k, v) => stored.set(k, String(v)),
  removeItem: (k) => stored.delete(k),
};
const { module: ui } = await runnerImport("./tests/tutor-ui.ts", {
  configFile: false,
  plugins: [{
    name: "skip-styles",
    enforce: "pre",
    resolveId(id) { if (id.endsWith(".css")) return "\0skip-styles"; },
    load(id) { if (id === "\0skip-styles") return "export default {}"; },
  }],
});

const astra = { id: "openai-codex/gpt-6.3-astra", label: "GPT-6.3 Astra", text_only: false, available: true };
const tutor = { id: "ampersand/ampersand-tutor-v0.2", label: "&Tutor v0.2", text_only: true, available: true };
const agent = { enabled: true, ready: true, tutor_model: astra.id, agent_model: astra.id, models: [astra, tutor] };

function render(element, concepts = []) {
  const client = new QueryClient();
  client.setQueryData(["agent"], agent);
  client.setQueryData(["quarters"], { current: "26au", quarters: [] });
  client.setQueryData(["courses", true, "26au"], [{ id: "cse410", code: "CSE 410" }]);
  client.setQueryData(["concepts"], concepts);
  return renderToStaticMarkup(h(QueryClientProvider, { client }, h(ui.QuarterProvider, null, element)));
}

test("the planner picker excludes text-only models, which still work for text without a planner", () => {
  const select = (seeing) => render(h(ui.ModelSelect, { seeing, models: agent.models, value: astra.id, label: "Pick" }));
  assert.match(select(false), /&amp;Tutor v0.2/);
  assert.doesNotMatch(select(true), /Tutor/);
  assert.match(select(true), /GPT-6.3 Astra/);
  const limited = { ...agent, ready: false, problem: "Set up planner" };
  assert.equal(ui.tutorProblem(limited, tutor.id), null);
  assert.equal(ui.tutorProblem(limited, tutor.id, true), "Set up planner");
});

test("a handoff on the first response identifies the model that handled the picture", () => {
  const messages = [{ id: 1, role: "assistant", model: astra.id, status: "ready", text: "Check the sign." }];
  assert.match(render(h(ui.MessageList, { messages, model: tutor.id })), /GPT-6.3 Astra/);
  assert.doesNotMatch(render(h(ui.MessageList, { messages, model: astra.id })), /msg-model/);
});

test("the question card does not reveal the target before an attempt", () => {
  const question = "What does the TLB cache?";
  const text = "```check\n" + JSON.stringify({ question, ideas: ["page-translations"] }) + "\n```";
  const messages = [{ id: 1, role: "assistant", status: "ready", text }];
  const card = () => render(h(ui.MessageList, { messages, ask: { busy: false } }));
  assert.match(card(), /Send answer/);
  assert.doesNotMatch(card(), /page.translations/);
  const cards = [{ index: 0, question, choice: null, answer: "", thinking: "It avoids a walk.", confidence: 60 }];
  messages.push({ id: 2, role: "user", answers: { message_id: 1, cards } });
  assert.match(card(), /page translations/);
  assert.match(card(), /It avoids a walk/);
  assert.doesNotMatch(card(), /Send answer/);
});

test("review shows up to three due ideas per course, prioritizes confident misses and hides answers", () => {
  const idea = (id, reason = "recall", course_id = "cse410", due_on = "2020-01-01") =>
    ({ id, course_id, title: "Hidden claim", review: { reason, due_on } });
  const ideas = [idea(1), idea(2), idea(3), idea(4, "confident_miss"), idea(5, "retry", "old"),
    idea(6, "recall", "cse410", "2099-01-01"), idea(7, "assisted", null)];
  const html = render(h(ui.ReviewQueue), ideas);
  assert.match(html, /CSE 410/);
  assert.match(html, /4 ideas/);
  assert.match(html, /Review 3/);
  assert.match(html, /Recheck a confident miss/);
  assert.match(html, /General/);
  assert.doesNotMatch(html, /map\/old|Hidden claim/);
  assert.doesNotMatch(render(h(ui.ReviewQueue, { course: "cse410" }), ideas), /Review 1/);
});

test("a session recap counts each idea once and separates assisted answers from independent work", () => {
  const conversation = { id: 3, course_id: "cse410", created_at: "2026-11-01T10:00:00Z" };
  const attempt = { correct: true, independent: true, session: 3, at: "2026-11-01T11:00:00Z" };
  const idea = (...evidence) => ({ course_id: conversation.course_id, evidence });
  const recap = h(ui.SessionRecap, { conversation });
  assert.equal(render(recap, [idea({ ...attempt, session: 2 }), idea({ ...attempt, at: "2020-01-01" })]), "");
  const html = render(recap, [
    idea(attempt, { ...attempt, correct: null }),
    idea({ ...attempt, correct: false }, { ...attempt, independent: false }),
    idea({ ...attempt, correct: false }),
    idea({ ...attempt, independent: null }),
  ]);
  assert.match(html, /1 right on your own · 1 right with help · 1 to revisit/);
  assert.match(html, /href="\/tutor\/map\/cse410"/);
});

test("math in your own words is $…$, \\(…\\), $$…$$ or \\[…\\], and prices stay prices", () => {
  const math = (text) => ui.splitMath(text).flatMap((p) => (p.kind === "math" ? [`${p.display ? "D" : "I"}:${p.tex}`] : []));
  assert.deepEqual(math("so $x^2 + 1$ and \\(y\\)."), ["I:x^2 + 1", "I:y"]);
  assert.deepEqual(math("$$\\int_0^1 f$$ then \\[ a = b \\]"), ["D:\\int_0^1 f", "D:a = b"]);
  assert.deepEqual(math("It costs $5 and $10, or \\$3."), []);
  assert.deepEqual(math("$ x $ and $x\ny$ and $x$5"), []);
  assert.deepEqual(math("$\\$5$"), ["I:\\$5"]);
  assert.equal(ui.splitMath("a \\$ sign")[0].text, "a $ sign");
  // The line breaks typed around a displayed equation don't add blank lines.
  assert.deepEqual(ui.splitMath("Here:\n$$x$$\nso").map((p) => p.text ?? p.tex), ["Here:", "x", "so"]);
});

test("a reply box previews its math as you type, and only when there is math", () => {
  assert.match(render(h(ui.MathPreview, { text: "so $\\frac{a}{b}$" })), /class="math-preview".*class="katex"/);
  assert.equal(render(h(ui.MathPreview, { text: "It costs $5 and $10" })), "");
});

test("your messages and sent answers show their math drawn", () => {
  const question = "Integrate.";
  const text = "```check\n" + JSON.stringify({ question }) + "\n```";
  const cards = [{ index: 0, question, choice: null, answer: "$x^2/2$", thinking: "Power rule: $\\int x\\,dx$", confidence: 80 }];
  const messages = [
    { id: 1, role: "user", photos: [], text: "What is $\\int x\\,dx$?" },
    { id: 2, role: "assistant", status: "ready", text },
    { id: 3, role: "user", answers: { message_id: 2, cards, roadmap: null, reading: "Why $+C$?" } },
  ];
  const html = render(h(ui.MessageList, { messages, ask: { busy: false } }));
  assert.equal(html.match(/class="katex"/g)?.length, 4);
  assert.doesNotMatch(html, /\$x\^2\/2\$|\$\+C\$/);
});

test("a draft is kept in localStorage until sent, and comes back when its box does", () => {
  ui.writeDraft("conversation:7", { text: "Is it $e^{x}$?", photos: ["p1"] });
  assert.deepEqual(JSON.parse(localStorage.getItem("draft:conversation:7")).v, { text: "Is it $e^{x}$?", photos: ["p1"] });
  const box = render(h(ui.Composer, { draftKey: "conversation:7", placeholder: "Reply", busy: false, onSend() {}, photos: true }));
  assert.match(box, /<textarea[^>]*>Is it \$e\^\{x\}\$\?<\/textarea>/);
  assert.match(box, /src="\/api\/uploads\/p1"/);
  assert.match(box, /class="katex"/);

  // Your answers to a reply's question cards, kept under the reply.
  const text = "```check\n" + JSON.stringify({ question: "Why?" }) + "\n```";
  const thinking = { choice: null, answer: "Because", thinking: "half done", confidence: 40 };
  localStorage.setItem("draft:reply:9", JSON.stringify({ v: { cards: { 0: thinking }, plan: { accepted: null, note: "" }, reading: "" }, t: Date.now() }));
  const card = render(h(ui.MessageList, { messages: [{ id: 9, role: "assistant", status: "ready", text }], ask: { busy: false } }));
  assert.match(card, />Because<\/textarea>/);
  assert.match(card, />half done<\/textarea>/);
  assert.match(card, /40% · unsure/);

  ui.clearDraft("conversation:7");
  assert.equal(localStorage.getItem("draft:conversation:7"), null);
  assert.equal(ui.readDraft("conversation:7"), undefined);
});

test("drafts nobody has touched in a month are forgotten", () => {
  const day = 24 * 60 * 60 * 1000;
  localStorage.setItem("draft:old", JSON.stringify({ v: { text: "x" }, t: Date.now() - 31 * day }));
  localStorage.setItem("draft:new", JSON.stringify({ v: { text: "y" }, t: Date.now() - day }));
  localStorage.setItem("draft:broken", "{");
  localStorage.setItem("other", "kept");
  ui.pruneDrafts();
  assert.equal(localStorage.getItem("draft:old"), null);
  assert.equal(localStorage.getItem("draft:broken"), null);
  assert.notEqual(localStorage.getItem("draft:new"), null);
  assert.equal(localStorage.getItem("other"), "kept");
});
