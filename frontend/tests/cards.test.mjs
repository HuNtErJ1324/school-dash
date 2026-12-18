import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runnerImport } from "vite";

// Question cards worked on a session's canvas: the drafts and answers behind it (agent/Cards.tsx), the chat's cards
// with a canvas link and without, the card pinned over the canvas (canvas/CardPin.tsx), and the link's part.
globalThis.HTMLElement = class {};
const stored = new Map();
globalThis.localStorage = {
  get length() { return stored.size; },
  key: (i) => [...stored.keys()][i] ?? null,
  getItem: (k) => stored.get(k) ?? null,
  setItem: (k, v) => stored.set(k, String(v)),
  removeItem: (k) => stored.delete(k),
};
const { module: ui } = await runnerImport("./tests/cards-ui.ts", {
  configFile: false,
  plugins: [{
    name: "skip-styles",
    enforce: "pre",
    resolveId(id) { if (id.endsWith(".css")) return "\0skip-styles"; },
    load(id) { if (id === "\0skip-styles") return "export default {}"; },
  }],
});

const astra = { id: "openai-codex/gpt-6.3-astra", label: "GPT-6.3 Astra", text_only: false, available: true };
const textOnly = { id: "ampersand/ampersand-tutor-v0.2", label: "&Tutor v0.2", text_only: true, available: true };
const agent = { enabled: true, ready: true, tutor_model: astra.id, agent_model: astra.id, models: [astra, textOnly] };
const when = "2026-12-01T10:00:00Z";
const base = { photos: [], canvas: null, answers: null, error: null, model: null, cost: null, created_at: when, text: "" };
const check = (o) => "```check\n" + JSON.stringify(o) + "\n```";
const larger = check({ question: "Which is larger?", choices: ["2^10", "10^3"] });
const twoCards = `Two questions.\n\n${larger}\n\n${check({ question: "Show the sum formula." })}`;
const reply = (id, text = twoCards, more = {}) => ({ ...base, id, role: "assistant", status: "ready", text, ...more });
const mine = (id, more = {}) => ({ ...base, id, role: "user", status: "ready", ...more });
const card = (question, choices = []) => ({ question, choices, label: null, ideas: [], placeholder: null });
const parts = [
  { kind: "md", text: "Two questions." },
  { kind: "check", card: card("Which is larger?", ["2^10", "10^3"]), index: 0 },
  { kind: "check", card: card("Show the sum formula."), index: 1 },
];
const blank = { choice: null, answer: "", thinking: "", confidence: null, canvas: false };
// Drafts are kept in memory as well as in storage (drafts.ts): drop them both.
const forget = () => ["reply:2", "reply:4", "reply:6", "reply:9"].forEach((key) => ui.writeDraft(key, undefined));
const noPlan = { accepted: null, note: "" };

function render(element, { link = null, model = astra.id, ready = true } = {}) {
  const client = new QueryClient();
  client.setQueryData(["agent"], { ...agent, ready, problem: ready ? null : "Set up a planner" });
  client.setQueryData(["quarters"], { current: "26au", quarters: [] });
  client.setQueryData(["conversation", 5], { id: 5, title: "Sums", model, canvas_id: 3, messages: [] });
  const inner = link ? h(ui.CanvasLinkContext.Provider, { value: link }, element) : element;
  const html = renderToStaticMarkup(h(QueryClientProvider, { client }, h(ui.QuarterProvider, null, inner)));
  client.clear();
  return html;
}
const chat = (messages, options) => render(h(ui.MessageList, { messages, ask: { ask: async () => true, busy: false } }), options);

test("a card whose question has a code block is still a card, and so is one whose fence comes right after it", () => {
  const code = "What does this print?\n```c\nprintf(\"%d\", 1 << 3);\n```";
  const [md, c, rest] = ui.splitReply(`Look.\n\n${check({ question: code })}\n\nAfter.`);
  assert.deepEqual([md.text, c.kind, c.card.question, rest.text], ["Look.", "check", code, "After."]);
  const tight = ui.splitReply('```check\n{"question": "Why?", "again": true}```');
  assert.deepEqual([tight.length, tight[0].card.question, tight[0].card.again], [1, "Why?", true]);
});

test("an answer worked on the canvas is sent as on_canvas, with its confidence; without a snapshot it can't be", () => {
  const draft = { cards: { 1: { ...blank, confidence: 70, canvas: true } }, plan: noPlan, reading: "" };
  const answers = ui.buildAnswers(2, parts, draft);
  assert.deepEqual(answers.cards, [
    { index: 0, question: "Which is larger?", choice: null, answer: "", thinking: "", confidence: null },
    { index: 1, question: "Show the sum formula.", choice: null, answer: "", thinking: "", confidence: 70, on_canvas: true },
  ]);
  assert.equal(answers.message_id, 2);
  const typed = ui.buildAnswers(2, parts, draft, { canvas: false });
  assert.equal(typed.cards[1].on_canvas, undefined);
  assert.equal(typed.cards[1].confidence, null, "nothing typed: it reads as skipped");
  // A draft kept before cards could go on the canvas has no `canvas` at all.
  const old = { cards: { 0: { choice: 1, answer: "", thinking: "", confidence: 40 } }, plan: noPlan, reading: "" };
  assert.deepEqual(ui.buildAnswers(2, parts, old).cards[0], {
    index: 0, question: "Which is larger?", choice: 1, answer: "10^3", thinking: "", confidence: 40,
  });
});

test("a card marked as on the canvas, and nothing else, is a draft kept; unmarked again, it's gone", () => {
  ui.setOnCanvas({ messageId: 9, index: 1 }, true);
  assert.equal(ui.readDraft("reply:9").cards[1].canvas, true);
  assert.match(stored.get("draft:reply:9"), /"canvas":true/);
  ui.setOnCanvas({ messageId: 9, index: 1 }, false);
  assert.equal(ui.readDraft("reply:9"), undefined);
  assert.equal(stored.has("draft:reply:9"), false);
});

test("the cards waiting on you are the newest reply's, until you reply", () => {
  assert.equal(ui.openCards([mine(1), reply(2)])?.message.id, 2);
  assert.equal(ui.openCards([reply(2), mine(3)]), null);
  assert.equal(ui.openCards([reply(2), mine(3), reply(4, "No cards here.")]), null);
  assert.equal(ui.openCards([reply(2), { ...reply(3), status: "error" }])?.message.id, 2);
});

test("what's pinned over the canvas follows the chat: open cards, else a newer problem, else nothing", () => {
  const problem = (text) => "```canvas\n" + JSON.stringify([{ problem: text }]) + "\n```";
  const pin = (messages) => {
    const p = ui.whatToPin(messages);
    return p?.kind === "cards" ? `cards ${p.message.id}` : p?.kind === "problem" ? `problem ${p.markdown}` : null;
  };
  assert.equal(pin([mine(1), reply(2)]), "cards 2");
  assert.equal(pin([reply(2), mine(3)]), null);
  assert.equal(pin([reply(1, `Try this.\n\n${problem("Old")}`), mine(2), reply(3), mine(4)]), null, "cards came after it");
  assert.equal(pin([reply(1), mine(2), reply(3, `Next.\n\n${problem("Sum $k$")}`)]), "problem Sum $k$");
  assert.equal(pin([reply(1, `${twoCards}\n\n${problem("Same")}`), mine(2)]), "problem Same", "the cards' own problem stays");
  assert.equal(pin([reply(1), mine(2), { ...reply(3), status: "running", text: "" }]), null);
});

test("in a session each open card can go to the canvas; on the board it can't", () => {
  const link = new ui.CanvasLink(5, () => {});
  const html = chat([mine(1), reply(2)], { link });
  assert.equal(html.match(/class="text-button check-to-canvas"/g)?.length, 2);
  assert.match(html, /Work it on the canvas/);
  assert.doesNotMatch(chat([mine(1), reply(2)]), /check-to-canvas/, "the board's Ask widget has no canvas");
  assert.doesNotMatch(chat([reply(2), mine(3)], { link }), /check-to-canvas/, "answered cards are closed");
  // A text-only tutor with nothing set up to see pictures can't take the canvas.
  assert.doesNotMatch(chat([reply(2)], { link, model: textOnly.id, ready: false }), /check-to-canvas/);
});

test("new work on the canvas goes along as a snapshot you can take off; an answer on it can't go without one", () => {
  const link = new ui.CanvasLink(5, () => {});
  assert.doesNotMatch(chat([reply(2)], { link }), /card-shot/, "nothing new on the canvas");
  link.setChanged(true);
  const changed = chat([reply(2)], { link });
  assert.match(changed, /class="card-chip card-shot"[^>]*>.*Canvas snapshot<button[^>]*aria-label="Don&#x27;t send the canvas"/);

  forget();
  ui.writeDraft("reply:2", { cards: { 1: { ...blank, canvas: true } }, plan: noPlan, reading: "" });
  const drawn = chat([reply(2)], { link });
  assert.match(drawn, /class="card-chip card-on-canvas".*Answer: on the canvas<button[^>]*aria-label="Not on the canvas"/);
  assert.match(drawn, /Your answer \(optional\)/);
  assert.match(drawn, /class="card-chip card-shot"/);
  assert.doesNotMatch(drawn, /Don&#x27;t send the canvas/, "an answer is on it");
  assert.match(drawn, />Send 1 of 2 answers</);

  // One card, answered only on the canvas: an answer, not "my thinking".
  const one = reply(4, check({ question: "Show the sum formula." }));
  ui.writeDraft("reply:4", { cards: { 0: { ...blank, canvas: true } }, plan: noPlan, reading: "" });
  assert.match(chat([one], { link }), />Send answer</);
  assert.doesNotMatch(chat([one], { link }), /Send my thinking/);
  // On the board, the same draft isn't an answer on the canvas: nothing there could send it.
  assert.doesNotMatch(chat([one]), /card-on-canvas|card-shot/);

  // A send from the canvas is going: nothing more from here until it's done.
  link.setBusy(true);
  assert.match(chat([one], { link }), /<button type="button" class="pill-button" disabled="">Send answer<\/button>/);
  link.setBusy(false);
  forget();
});

test("your sent answers say which went on the canvas and show the snapshot that went with them", () => {
  const answers = {
    message_id: 2,
    cards: [
      { index: 0, question: "Which is larger?", choice: null, answer: "", thinking: "", confidence: null },
      { index: 1, question: "Show the sum formula.", choice: null, answer: "", thinking: "", confidence: 80, on_canvas: true },
    ],
    roadmap: null,
    reading: "",
  };
  const sent = render(h(ui.SentAnswers, { answers, photos: ["shot1"] }));
  assert.match(sent, /<img src="\/api\/uploads\/shot1"/);
  assert.match(sent, /Answered 1, skipped 1/);
  assert.match(sent, /On the canvas: Q2/);
  const html = chat([reply(2), mine(3, { answers, photos: ["shot1"], canvas: { kind: "chat", where: "canvas", snapshot: "shot1" } })]);
  assert.match(html, /class="check-on-canvas">On the canvas</);
  assert.match(html, /<img src="\/api\/uploads\/shot1"/);
  assert.match(html, /80% sure/);
  const only = { answers: { ...answers, cards: [answers.cards[1]] }, text: "", photos: ["shot1"], canvas: { kind: "chat" } };
  assert.equal(ui.turnLabel(only), "Answered: on the canvas");
});

test("the pinned card shows the card the canvas was opened on, else the first not started, each tab with its state", () => {
  forget();
  const link = new ui.CanvasLink(5, () => {});
  const pin = (messages = [mine(1), reply(2)]) =>
    render(h(ui.CardPin, { messages, link, busy: false, problem: null, onClose() {} }), { link });
  const selected = (html) => /<button[^>]*role="tab" aria-selected="true"[^>]*>(Q\d)<\/button>/.exec(html)?.[1];
  assert.equal(selected(pin()), "Q1");
  assert.match(pin(), /Which is larger\?/);
  assert.doesNotMatch(pin(), /Skips/, "nothing answered: nothing would go, so nothing is skipped");
  ui.writeDraft("reply:2", { cards: { 0: { ...blank, choice: 0 } }, plan: noPlan, reading: "" });
  assert.equal(selected(pin()), "Q2", "Q1 is answered: the first not started");
  assert.match(pin(), /Skips Q2/);
  assert.match(pin(), /class="card-pin-tab card-pin-drafted"[^>]*>Q1</);
  link.pin({ messageId: 2, index: 0 });
  assert.equal(selected(pin()), "Q1", "the card it was opened on");
  ui.setOnCanvas({ messageId: 2, index: 1 }, true);
  assert.match(pin(), /aria-label="Q2, on the canvas"[^>]*class="card-pin-tab card-pin-canvas"/);
  assert.match(pin(), />Send my work</);
  // A newer reply with cards takes over, whatever was pinned.
  assert.equal(selected(pin([mine(1), reply(2), mine(3), reply(4)])), "Q1");
  assert.match(pin([mine(1), reply(2), mine(3), reply(4)]), /class="card-pin-tab card-pin-untouched"/);
  assert.equal(pin([reply(2), mine(3)]), "", "nothing waiting, no problem: nothing pinned");
  forget();
});

test("a card opened on the canvas before it's there is brought into view as it comes", () => {
  const opened = [];
  const link = new ui.CanvasLink(5, () => opened.push(true));
  link.openCanvas({ messageId: 2, index: 1 });
  assert.deepEqual(link.getState().pinned, { messageId: 2, index: 1 });
  assert.equal(opened.length, 1);
  const focused = [];
  const detach = link.attach({ send: async () => ({}), focusCard: (card) => focused.push(card.index) });
  assert.deepEqual(focused, [1]);
  link.focusCard({ messageId: 2, index: 0 });
  assert.deepEqual(focused, [1, 0], "once it's there, at once");
  detach();
  assert.deepEqual(focused.length, 2, "and only once");
});

test("making room for a card on the canvas isn't work of yours", () => {
  const stroke = { id: "a", version: 2, isDeleted: false };
  const frame = { id: "f", version: 3, isDeleted: false, customData: { area: "2:1" } };
  assert.equal(ui.studentHash([stroke, frame]), ui.studentHash([stroke]));
  assert.equal(ui.studentHash([frame]), ui.NOTHING_SENT);
});

test("a send while another is going is refused before anything goes up: a closed card forgets it", async () => {
  const link = new ui.CanvasLink(5, () => {});
  link.setBusy(true);
  const send = link.send({ kind: "chat", text: "", where: "chat", requireSnapshot: false });
  await assert.rejects(send, (e) => e instanceof ui.Refusal && e.message === "Already sending.");
});

test("your work's fingerprint, and of part of it, are taken in one pass: a tap left out is as if never drawn", () => {
  const stroke = { id: "a", version: 2, isDeleted: false };
  const tap = { id: "t", version: 1, isDeleted: false, tap: true };
  const note = { id: "n", version: 1, isDeleted: false, customData: { tutor: 4 } };
  const [all, work] = ui.studentHashes([stroke, tap, note], (e) => !e.tap);
  assert.equal(all, ui.studentHash([stroke, tap]));
  assert.equal(work, ui.studentHash([stroke]));
  assert.deepEqual(ui.studentHashes([stroke, tap]), [all, ui.NOTHING_SENT], "nothing kept unless asked");
});

test("a card has two boxes: the answer on top, thinking or questions below; the reply has no third", () => {
  forget();
  const html = chat([reply(2)]);
  // The multiple-choice card answers with its choices, the open one with a box; each has one box below.
  assert.equal(html.match(/<textarea/g)?.length, 3);
  assert.equal(html.match(/Your thinking or questions/g)?.length, 2);
  assert.match(html, /placeholder="How you got there, or anything to ask\."/);
  assert.doesNotMatch(html, /Question or reflection|Add a question or reflection|card-reading/);

  // Only the box below filled in, on a one-card reply: "Send", not "Send answer".
  const one = reply(4, check({ question: "Show the sum formula." }));
  ui.writeDraft("reply:4", { cards: { 0: { ...blank, thinking: "Why does it start at 1?" } }, plan: noPlan, reading: "" });
  assert.match(chat([one]), />Send<\/button>/);
  forget();
});

test("a note kept from the old reply-wide box moves into the first card's box, after what's there", () => {
  const kept = { cards: { 0: { ...blank, thinking: "Count the digits." } }, plan: noPlan, reading: " Is 2^10 exact? " };
  const folded = ui.foldReading(kept, 0);
  assert.equal(folded.reading, "");
  assert.equal(folded.cards[0].thinking, "Count the digits.\n\nIs 2^10 exact?");
  // Into an untouched card, and from a draft kept before cards had every field.
  assert.deepEqual(ui.foldReading({ reading: "Why?" }, 1).cards, { 1: { ...blank, thinking: "Why?" } });
  // Nothing to move: the draft as it was.
  assert.deepEqual(ui.foldReading({ ...kept, reading: "  " }, 0).cards, kept.cards);
});

test("the canvas says whether a card has work in its space; with no canvas there, none", () => {
  const link = new ui.CanvasLink(5, () => {});
  assert.equal(link.workIn({ messageId: 2, index: 0 }), "none");
  const asked = [];
  const detach = link.attach({
    send: async () => ({}),
    focusCard() {},
    workIn: (card) => (asked.push(card?.index), card?.index === 1 ? "drawn" : "empty"),
  });
  assert.equal(link.workIn({ messageId: 2, index: 1 }), "drawn");
  assert.equal(link.workIn({ messageId: 2, index: 0 }), "empty");
  link.workIn();
  assert.deepEqual(asked, [1, 0, undefined], "and without a card, it just catches up");
  detach();
  assert.equal(link.workIn({ messageId: 2, index: 1 }), "none");
});

// Help (or anything but the answers) closes a reply's cards; the tutor then asks the same cards again.
const help = mine(3, { text: "Help" });
// The tutor marks them `again` (a card all words, like the second, can't be told from another problem's without it).
const reworded = (more = "") =>
  reply(4, `Again.\n\n${check({ question: "Show the sum formula.", again: true })}\n\n` +
    check({ question: "Which one is larger?", choices: ["10^3", "2^10"], again: true }) + more);

test("the same cards asked again are found: the same questions, near enough, and choices, in any order", () => {
  const again = ui.askedAgain([mine(1), reply(2), help, reworded()], 4);
  assert.equal(again.from, 2);
  assert.deepEqual(Object.entries(again.cards).map(([i, c]) => [Number(i), c.index]), [[0, 1], [1, 0]]);
  // Answered, the cards are done with: what comes after is new.
  const answers = { message_id: 2, cards: [], roadmap: null, reading: "" };
  assert.equal(ui.askedAgain([reply(2), mine(3, { answers }), reworded()], 4), null);
  // Other choices, or another question, aren't the same card.
  const other = reply(4, `${check({ question: "Which is larger?", choices: ["2^10", "1000"] })}\n\n` +
    check({ question: "Prove that the series converges." }));
  assert.equal(ui.askedAgain([reply(2), help, other], 4), null);
  assert.equal(ui.askedAgain([reply(4)], 4), null, "nothing before it");
  // Unmarked, a card all words is another problem's for all it can tell; one with math or numbers is still known.
  const unmarked = reply(4, `${check({ question: "Show the sum formula." })}\n\n${larger}`);
  assert.deepEqual(Object.entries(ui.askedAgain([reply(2), help, unmarked], 4).cards).map(([i, c]) => [+i, c.index]),
    [[1, 0]]);
  // Marked but reworded, a lone card is the one left; with all asked again, the one in its place.
  const lone = reply(4, check({ question: "Now prove the formula for the sum.", again: true }));
  const one = reply(2, check({ question: "Show the sum formula." }));
  assert.equal(ui.askedAgain([one, help, lone], 4).cards[0].index, 0);
  assert.equal(ui.askedAgain([reply(2), help, lone], 4), null, "which of two, it can't tell");
});

test("cards asked again take over what you'd done for them, once: your pick by its text, your note, the canvas", () => {
  forget();
  ui.writeDraft("reply:2", {
    cards: { 0: { ...blank, choice: 0, thinking: "1024 > 1000" }, 1: { ...blank, canvas: true, confidence: 60 } },
    plan: noPlan,
    reading: "",
  });
  const messages = [mine(1), reply(2), help, reworded()];
  ui.carryDraft(messages, 4);
  assert.deepEqual(ui.readDraft("reply:4").cards, {
    0: { ...blank, canvas: true, confidence: 60 },
    1: { ...blank, choice: 1, thinking: "1024 > 1000" }, // "2^10" is B now
  });
  assert.equal(ui.readDraft("reply:2"), undefined, "moved, not copied");
  // Cleared there, it isn't taken again.
  ui.writeDraft("reply:4", undefined);
  ui.carryDraft(messages, 4);
  assert.equal(ui.readDraft("reply:4"), undefined);
  // A reply with a draft of its own keeps it.
  ui.writeDraft("reply:2", { cards: { 0: { ...blank, choice: 0 } }, plan: noPlan, reading: "" });
  ui.writeDraft("reply:4", { cards: { 0: { ...blank, answer: "mine" } }, plan: noPlan, reading: "" });
  ui.carryDraft(messages, 4);
  assert.equal(ui.readDraft("reply:4").cards[0].answer, "mine");
  assert.equal(ui.readDraft("reply:2").cards[0].choice, 0);
  // And on again, a third time: Help, then the same cards once more.
  ui.writeDraft("reply:4", undefined);
  ui.carryDraft(messages, 4);
  ui.carryDraft([...messages, mine(5, { text: "Help" }), reply(6, twoCards)], 6);
  assert.deepEqual(ui.readDraft("reply:6").cards, { 0: { ...blank, choice: 0 } });
  forget();
});

test("a closed card shows what was sent, not a draft kept for it being asked again", () => {
  forget();
  ui.writeDraft("reply:2", { cards: { 0: { ...blank, choice: 0 } }, plan: noPlan, reading: "" });
  assert.match(chat([reply(2)]), /aria-checked="true"/);
  assert.doesNotMatch(chat([reply(2), help]), /aria-checked="true"/);
  assert.ok(ui.readDraft("reply:2"), "kept for the cards asked again");
  forget();
});

test("the card shown over the canvas: the one picked there, else the first not started, else the first", () => {
  const cards = parts.filter((p) => p.kind === "check");
  const draft = (d) => ({ cards: d, plan: noPlan, reading: "" });
  assert.equal(ui.shownCard(cards, 2, { messageId: 2, index: 1 }, draft({})).index, 1);
  assert.equal(ui.shownCard(cards, 2, { messageId: 9, index: 1 }, draft({})).index, 0, "another reply's");
  assert.equal(ui.shownCard(cards, 2, null, draft({ 0: { ...blank, answer: "x" } })).index, 1);
  const both = draft({ 0: { ...blank, answer: "x" }, 1: { ...blank, canvas: true } });
  assert.equal(ui.shownCard(cards, 2, null, both).index, 0);
  // Every card touched in the chat, but Q2 only has thinking: it's the one still to answer, so the canvas shows it.
  const thought = draft({ 0: { ...blank, choice: 0 }, 1: { ...blank, thinking: "stuck on the inductive step" } });
  assert.equal(ui.shownCard(cards, 2, null, thought).index, 1);
  const sure = draft({ 0: { ...blank, answer: "x" }, 1: { ...blank, confidence: 60 } });
  assert.equal(ui.shownCard(cards, 2, null, sure).index, 1, "how sure, with no answer");
  assert.equal(ui.shownCard(cards, 2, { messageId: 2, index: 0 }, thought).index, 0, "the one picked there still");
});

// Asked again or asked anew (round 2's review): a follow-up that only reads like the last question must start empty.
const askedThen = (a, b, between = "Can you give me a hint?") =>
  [reply(2, `Try this.\n\n${check(a)}`), mine(3, { text: between }), reply(4, `Next.\n\n${check(b)}`)];
const tf = ["True", "False"];
const powers = ["$2^{10}$", "$10^3$"];
const sumK = "$\\sum_{k=1}^n k = n(n+1)/2$";
const derivative = (f, x) => ({ question: `Compute the derivative of $f(x) = ${f}$ at $x = ${x}$.` });
const limit = "$f(x)$ as $x \\to 0$";
const started = {
  cards: { 0: { ...blank, choice: 0, answer: "for the first one", confidence: 80, canvas: true } },
  plan: noPlan,
  reading: "",
};

test("a different question is never taken for the one asked again, however like it it reads", () => {
  const different = [
    [
      { question: "Is $f(x) = |x|$ continuous at $x = 0$?", choices: tf },
      { question: "Is $f(x) = |x|$ differentiable at $x = 0$?", choices: tf },
    ],
    [derivative("x^2 \\sin(x)", 1), derivative("x^2 \\sin(x)", 2)],
    [derivative("x^2 \\sin(x)", 1), derivative("x^2", 1)],
    [
      { question: "Which is larger, $2^{10}$ or $10^3$?", choices: powers },
      { question: "Which is smaller, $2^{10}$ or $10^3$?", choices: powers },
    ],
    [{ question: `Show that ${sumK}.` }, { question: "Show that $\\sum_{k=1}^n k^3 = \\left(n(n+1)/2\\right)^2$." }],
    [{ question: "What is $7 \\times 8$?" }, { question: "What is $17 \\times 18$?" }],
    [
      { question: "$f$ is continuous at $0$.", choices: tf },
      { question: "$f$ is not continuous at $0$.", choices: tf },
    ],
    [
      { question: "Which is larger, 2 to the 10 or 10 cubed?", choices: tf },
      { question: "Which is larger, 2 to the 11 or 10 cubed?", choices: tf },
    ],
    // What comes before a colon is the question's own words, unless it's only a lead-in.
    [
      { question: "Which is larger: $2^{10}$ or $10^3$?", choices: powers },
      { question: "Which is smaller: $2^{10}$ or $10^3$?", choices: powers },
    ],
    // A word put in, in the middle or at the start, or after the question with no full stop between.
    [
      { question: "What is the derivative of $x^3$ at $x = 2$?" },
      { question: "What is the second derivative of $x^3$ at $x = 2$?" },
    ],
    [{ question: "Derivative of $x^3$ at $x = 2$?" }, { question: "Second derivative of $x^3$ at $x = 2$?" }],
    [{ question: `Find the limit of ${limit}.` }, { question: `Find the left limit of ${limit}.` }],
    [{ question: `Find the limit of ${limit}.` }, { question: `Find the limit of ${limit} from the left.` }],
    [
      { question: "How many times does the loop in `count()` run?" },
      { question: "How many times does the inner loop in `count()` run?" },
    ],
    [
      { question: "Is $f(x) = |x|$ continuous at $x = 0$?", choices: tf },
      { question: "Is $f(x) = |x|$ continuous and differentiable at $x = 0$?", choices: tf },
    ],
    // Another label is another part of the problem; another round isn't.
    [{ question: "Step 1: compute $\\int_0^1 x^2\\,dx$." }, { question: "Step 2: compute $\\int_0^1 x^2\\,dx$." }],
  ];
  for (const [a, b] of different) {
    forget();
    const messages = askedThen(a, b);
    assert.equal(ui.askedAgain(messages, 4), null, b.question);
    ui.writeDraft("reply:2", started);
    ui.carryDraft(messages, 4);
    assert.equal(ui.readDraft("reply:4"), undefined, b.question);
    assert.ok(ui.readDraft("reply:2"), "what you'd done stays where it was");
  }
  forget();
});

test("the same question asked again carries what you'd done: after a lead-in, with a hint, 'prove' for 'show'", () => {
  const same = [
    [{ question: `Show that ${sumK}.` }, { question: `Let's try again: prove that ${sumK} by induction.` }],
    [
      { question: "Round 1, Q1: which is larger, $2^{10}$ or $10^3$?", choices: powers },
      { question: "Round 2, Q1: which is larger, $2^{10}$ or $10^3$?", choices: [...powers].reverse() },
    ],
    [
      { question: "Which is larger, $2^{10}$ or $10^3$?", choices: powers },
      { question: "Which is larger, $2^{10}$ or $10^3$? Hint: count the digits.", choices: powers },
    ],
    [{ question: `Try again: show that ${sumK}.` }, { question: `Once more: show that ${sumK}.` }],
    // A hint after the question, with math or numbers of its own, or a lead-in of the tutor's own words.
    [{ question: `Show that ${sumK}.` }, { question: `Show that ${sumK}. Hint: start from $n = 1$.` }],
    [
      { question: "Which is larger, $2^{10}$ or $10^3$?", choices: powers },
      { question: "Which is larger, $2^{10}$ or $10^3$? Hint: one of them is 1024.", choices: powers },
    ],
    [{ question: `Show that ${sumK}.` }, { question: `With that hint, try again: show that ${sumK}.` }],
    [{ question: `Part (b): show that ${sumK}.` }, { question: `Show that ${sumK}.` }],
  ];
  for (const [a, b] of same) {
    forget();
    const messages = askedThen(a, b);
    assert.equal(ui.askedAgain(messages, 4)?.cards[0]?.index, 0, b.question);
    ui.writeDraft("reply:2", started);
    ui.carryDraft(messages, 4);
    assert.equal(ui.readDraft("reply:4")?.cards[0].canvas, true, b.question);
    assert.equal(ui.readDraft("reply:2"), undefined);
  }
  forget();
});

test("after a quick reply for another problem even the same-looking card is new; after one for a hint it isn't", () => {
  // The Tutor page's own quick replies, as they are there.
  const page = readFileSync(new URL("../src/tutor/TutorPage.tsx", import.meta.url), "utf8");
  const quick = Object.fromEntries([...page.matchAll(/label: "([^"]+)", text: "([^"]+)"/g)].map((m) => [m[1], m[2]]));
  const card = { question: "Your answer?" }; // the problem in the text around it: the card alone can't tell
  const full = { question: "Solve the problem above, and say which rule you used." };
  for (const label of ["Harder one", "Another idea", "Let me try alone"]) {
    assert.ok(quick[label], label);
    assert.equal(ui.askedAgain(askedThen(card, card, quick[label]), 4), null, label);
    assert.equal(ui.askedAgain(askedThen(full, full, quick[label]), 4), null, `${label}, a card with more to it`);
  }
  const marked = { ...card, again: true };
  for (const label of ["Hint", "I'm stuck", "Similar example", "Where's this covered?"]) {
    assert.ok(quick[label], label);
    assert.ok(ui.askedAgain(askedThen(card, marked, quick[label]), 4), label);
    assert.equal(ui.askedAgain(askedThen(card, card, quick[label]), 4), null, `${label}, unmarked`);
  }
  assert.equal(ui.askedAgain(askedThen(card, card, "can I get an easier one?"), 4), null);
  assert.ok(ui.askedAgain(askedThen(card, marked, "Is there an easier way to see it?"), 4));
});

test("a question of your own that mentions another one doesn't keep the same card asked again from its draft", () => {
  const same = { question: `Show that ${sumK}.` };
  const asides = [
    "Another question: why do we need a base case at all?",
    "Quick different question, is induction the only way?",
    "Will the next problem use the same trick?",
    "I have a new question about this: what's log base 2 of 1000?",
  ];
  for (const aside of asides) {
    forget();
    const messages = askedThen(same, same, aside);
    ui.writeDraft("reply:2", started);
    ui.carryDraft(messages, 4);
    assert.equal(ui.readDraft("reply:4")?.cards[0].canvas, true, aside);
  }
  forget();
});

test("the verifiers' cases: what's asked again carries, and what only looks like it doesn't", () => {
  const S = `Show that ${sumK}.`;
  const pow = { question: "Which is larger, $2^{10}$ or $10^3$?", choices: powers };
  const PA = "Prove that $3 \\mid n^3 - n$ for every $n \\ge 1$.";
  const PB = "Prove that $6 \\mid n^3 - n$ for every $n \\ge 1$.";
  const gen = { question: "Work it out and give your final answer." };
  const yes = [
    ["a hint with math after it", { question: S }, { question: `${S} Hint: start from $n = 1$.` }],
    ["a hint with math, multiple choice", pow, { ...pow, question: `${pow.question} Hint: $2^{10} = 1024$.` }],
    ["a hint with a number", pow, { ...pow, question: `${pow.question} Hint: one of them is 1024.` }],
    ["'Back to it:'", { question: S }, { question: `Back to it: ${S}` }],
    ["'With that hint, try again:'", { question: S }, { question: `With that hint, try again: ${S}` }],
    ["'Now show that'", { question: S }, { question: `Now show that ${sumK}.` }],
    ["'OK, try to show that'", { question: S }, { question: `OK, try to show that ${sumK}.` }],
    ["'Using that, show that'", { question: S }, { question: `Using that, show that ${sumK}.` }],
    ["a generic card the tutor marks", gen, { ...gen, again: true }],
  ];
  for (const [name, a, b] of yes) assert.ok(ui.askedAgain(askedThen(a, b, "Hint"), 4), name);
  const no = [
    ["derivative, then second derivative", derivative("x^3", 2),
      { question: "Compute the second derivative of $f(x) = x^3$ at $x = 2$." }],
    ["limit, then left limit", { question: `Find the limit of ${limit}.` },
      { question: `Find the left limit of ${limit}.` }],
    ["loop, then inner loop", { question: "How many times does the loop in `count()` run?" },
      { question: "How many times does the inner loop in `count()` run?" }],
    ["continuous, then continuous and differentiable",
      { question: "Is $f(x) = |x|$ continuous at $x = 0$?", choices: tf },
      { question: "Is $f(x) = |x|$ continuous and differentiable at $x = 0$?", choices: tf }],
    ["'Step 1:', then 'Step 2:'", { question: "Step 1: compute $\\int_0^1 x^2\\,dx$." },
      { question: "Step 2: compute $\\int_0^1 x^2\\,dx$." }],
    ["`x < y`, then `x > y`", { question: "What does `x < y` return when both are 3?" },
      { question: "What does `x > y` return when both are 3?" }],
    ["`i++`, then `++i`", { question: "What is printed by `printf(\"%d\", i++)` if i is 4?" },
      { question: "What is printed by `printf(\"%d\", ++i)` if i is 4?" }],
    ["3 + 4, then 3 - 4", { question: "Is 3 + 4 greater than 5?", choices: ["Yes", "No"] },
      { question: "Is 3 - 4 greater than 5?", choices: ["Yes", "No"] }],
  ];
  for (const [name, a, b] of no) assert.equal(ui.askedAgain(askedThen(a, b, "Hint"), 4), null, name);
  // A generic card on a new problem, whatever was asked in between, unless the tutor marks it as the same.
  const anew = (between) =>
    [reply(2, `${PA}\n\n${check(gen)}`), mine(3, { text: between }), reply(4, `${PB}\n\n${check(gen)}`)];
  for (const between of ["Can you give me another problem?", "Could I try a harder one?", "Can I get a new question?",
    "Let's move on.", "Give me something harder", "Why do we need a base case?"]) {
    assert.equal(ui.askedAgain(anew(between), 4), null, between);
  }
});

test("a card asked again takes its own draft; the rest of the earlier reply's stays where it was", () => {
  forget();
  const q1 = { question: "Which is larger, $2^{10}$ or $10^3$?", choices: powers };
  const messages = [
    reply(2, `${check(q1)}\n\n${check({ question: `Show that ${sumK}.` })}`),
    mine(3, { text: "Give me the smallest nudge that points the right way, not the answer." }),
    reply(4, `${check(q1)}\n\n${check({ question: "Show that $\\sum_{k=1}^n k^3 = (n(n+1)/2)^2$." })}`), // another
  ];
  const attempt = { ...blank, thinking: "my long induction attempt", canvas: true };
  ui.writeDraft("reply:2", { cards: { 0: { ...blank, choice: 1 }, 1: attempt }, plan: noPlan, reading: "" });
  ui.carryDraft(messages, 4);
  assert.deepEqual(ui.readDraft("reply:4").cards, { 0: { ...blank, choice: 1 } });
  assert.deepEqual(ui.readDraft("reply:2").cards, { 1: attempt }, "not lost: no card here asks it again");
  forget();
});

test("an answer marked as on the canvas with nothing drawn for it goes as picked or typed; else it stops", () => {
  const a = (index, more) => {
    const none = { choice: null, answer: "", thinking: "", confidence: null };
    return { index, question: `Q${index + 1}`, ...none, on_canvas: true, ...more };
  };
  const cards = [a(0, { choice: 1, answer: "10^3", confidence: 60 }), a(1), a(2, { answer: "56" })];
  const answers = { message_id: 2, cards, roadmap: null, reading: "" };
  const ref = (index, messageId = 2) => ({ messageId, index });
  const both = ui.typedInstead(answers, [ref(0), ref(2)]);
  assert.deepEqual(both.typed, [ref(0), ref(2)]);
  assert.deepEqual(both.stuck, []);
  const picked = { index: 0, question: "Q1", choice: 1, answer: "10^3", thinking: "", confidence: 60 };
  assert.deepEqual(both.answers.cards[0], picked);
  assert.equal(both.answers.cards[1].on_canvas, true, "drawn for: as it was");
  assert.equal(both.answers.cards[2].on_canvas, undefined);
  assert.equal(answers.cards[0].on_canvas, true, "the answers given aren't changed");
  const none = ui.typedInstead(answers, [ref(1)]);
  assert.deepEqual([none.typed, none.stuck], [[], [ref(1)]]);
  assert.equal(none.answers, answers);
  assert.deepEqual(ui.typedInstead(answers, [ref(0, 9)]).stuck, [ref(0, 9)], "another reply's card");
});
