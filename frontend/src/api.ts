export type Kind =
  | "assignment" | "quiz" | "exam" | "discussion" | "announcement" | "release"
  | "lecture" | "section" | "office_hours" | "event" | "other";
export type Status = "pending" | "submitted" | "graded" | "missing" | "excused";

export interface Course {
  id: string;
  code: string;
  name: string | null;
  color: string | null;
  links: Record<string, string>;
}

export interface Item {
  id: number;
  source: string;
  source_id: string;
  course: Course | null;
  kind: Kind;
  title: string;
  url: string | null;
  at: string | null;
  due_at: string | null;
  starts_at: string | null;
  ends_at: string | null;
  all_day: boolean;
  location: string | null;
  status: Status | null;
  points: number | null; // points possible
  score: number | null; // points earned, once graded
  category: string | null;
  sources: { source: string; url: string | null }[]; // every source that has this item
  // Your own state. `done` is what you marked; `status` is what the sources say.
  done: boolean;
  hidden: boolean;
  pinned: boolean;
  note: string | null;
  separate: boolean;
}

export interface OverlayPatch {
  done?: boolean;
  hidden?: boolean;
  pinned?: boolean;
  note?: string; // "" clears it
  separate?: boolean;
}

export interface GradedItem {
  id: number;
  title: string;
  url: string | null;
  score: number;
  points: number | null;
  percent: number | null;
  dropped: boolean;
}

export interface CategoryGrade {
  name: string;
  weight: number;
  percent: number | null;
  earned: number;
  possible: number;
  items: GradedItem[];
}

export interface CourseGrades {
  course: Course;
  weighted: boolean;
  estimate: number | null;
  counted_weight: number;
  categories: CategoryGrade[];
  uncategorized: GradedItem[];
  earned: number;
  possible: number;
}

/** A saved board, as the server stores it. The board module gives `widgets` its real type. */
export interface SavedBoard {
  widgets: { id: string; type: string; title?: string; options?: Record<string, unknown> }[];
  layouts: Record<string, { i: string; x: number; y: number; w: number; h: number }[]>;
  offered?: string[]; // widget types already added to this board once (see boardState.ts)
}

export interface SyncRun {
  started_at: string;
  finished_at: string;
  ok: boolean;
  error: string | null;
  items_seen: number;
  needs_login: boolean; // the login was turned away: a fresh cookie fixes it
}

/** A source that logs in with your browser session's cookie. The cookie itself never comes back. */
export interface CookieStatus {
  origin: "pasted" | "config" | null; // pasted into the dashboard, or from .env; null when there's none
  site: string | null; // where to copy one from: "canvas.uw.edu"
  saved_at: string | null; // when it was pasted
  checked_at: string | null; // the login's last try: when it was pasted, or a sync
  check_ok: boolean | null;
}

export interface SourceStatus {
  name: string;
  type: string;
  interval_minutes: number | null;
  running: boolean;
  next_run_at: string | null;
  last_run: SyncRun | null;
  last_success_at: string | null;
  config_error: string | null;
  cookie: CookieStatus | null; // for sources that log in with a cookie
}

export interface Meta {
  quarter: string | null; // the current quarter, "26au"
  timezone: string;
  now: string;
  demo: boolean; // made-up courses, until there's a config
  setup: SetupInfo;
}

/** For the Setup sheet: where things go, so its steps say exactly what to do. */
export interface SetupInfo {
  docker: boolean; // the Docker image (docker compose up), not a dashboard you run yourself
  config_path: string; // "config/config.yaml" in Docker
  returning: boolean; // a demo beside your own data: your config.yaml hasn't moved into config/ yet
}

export interface QuarterInfo {
  code: string; // "26au"
  name: string; // "Autumn 2026"
  courses: string[]; // course ids
}

export interface Quarters {
  current: string;
  quarters: QuarterInfo[]; // newest first
}

/** The filter every widget speaks. Widgets differ in how they draw items, not how they ask. */
export interface ItemQuery {
  start?: Date;
  end?: Date;
  kinds?: Kind[];
  courses?: string[];
  sources?: string[];
  status?: (Status | "none")[];
  pinned?: boolean;
  includeHidden?: boolean;
  quarter?: string; // that quarter's courses (useItems fills in the selected one)
}

export function itemParams(q: ItemQuery): URLSearchParams {
  const p = new URLSearchParams();
  if (q.start) p.set("start", q.start.toISOString());
  if (q.end) p.set("end", q.end.toISOString());
  q.kinds?.forEach((v) => p.append("kind", v));
  q.courses?.forEach((v) => p.append("course", v));
  q.sources?.forEach((v) => p.append("source", v));
  q.status?.forEach((v) => p.append("status", v));
  if (q.pinned !== undefined) p.set("pinned", String(q.pinned));
  if (q.includeHidden) p.set("include_hidden", "true");
  if (q.quarter) p.set("quarter", q.quarter);
  return p;
}

export type JobStatus = "running" | "ready" | "error";

/** A model the agent can use (backend/app/agent/choices.py), as "provider/model". */
export interface ModelChoice {
  id: string;
  label: string; // "Claude Opus 5.5"
  text_only: boolean; // chats only: no library, photos or plans (Ampersand's tutor)
  available: boolean; // it has its key or login
  problem: string | null; // what to set up when it isn't available
  fallback: string | null;
}

export interface AgentStatus {
  enabled: boolean; // there's an agent container
  ready: boolean; // it answers with the plans model: prime-agent, and that model's key or login
  problem: string | null; // what to fix when it isn't ready
  model: string;
  models: ModelChoice[];
  agent_model: string; // plans and briefs, and pictures a chat's model can't see
  tutor_model: string; // what new tutoring chats start on
  ampersand_credit: number | null; // dollars left on the Ampersand account
  busy: boolean;
  next_plan_at: string | null;
  spent_this_month: number;
}

/** A library document (doc_id, with pages) or a web page (url). */
export interface Resource {
  title: string;
  doc_id: number | null;
  pages: string | null;
  url: string | null;
}

export interface PlanTask {
  title: string;
  minutes: number | null;
  course: string | null; // course code
  item_id: number | null; // the item it moves forward
  when: string | null;
  why: string | null;
  steps: string[];
  resources: Resource[];
  done: boolean;
}

export interface Plan {
  id: number;
  date: string;
  status: JobStatus;
  note: string | null;
  summary: string | null;
  tasks: PlanTask[];
  heads_up: string[];
  answer: string | null;
  error: string | null;
  model: string | null;
  cost: number | null;
  seconds: number | null;
  created_at: string;
  finished_at: string | null;
}

export interface TodayPlan {
  plan: Plan | null; // the newest finished plan for today
  pending: Plan | null; // a newer attempt, still running or failed
}

export interface Brief {
  id: number;
  item_id: number;
  title: string;
  status: JobStatus;
  markdown: string | null;
  minutes: number | null;
  resources: Resource[];
  answer: string | null;
  error: string | null;
  cost: number | null;
  created_at: string;
  finished_at: string | null;
}

export interface ItemBrief {
  brief: Brief | null;
  pending: Brief | null;
}

export interface Message {
  id: number;
  role: "user" | "assistant";
  status: JobStatus;
  text: string;
  photos: string[]; // ids of attached photos: photoUrl(id)
  canvas: CanvasMessage | null; // sent from a session's canvas
  answers: Answers | null; // a reply to the question cards in a tutor's message
  error: string | null;
  model: string | null; // an answer's: the "provider/model" that wrote it
  cost: number | null;
  created_at: string;
}

export interface CanvasMessage {
  kind: CanvasAskKind;
  where?: "canvas" | "chat"; // sent with the canvas open beside the chat, or from the chat with it closed
  snapshot?: string; // the upload id of the canvas picture sent with it
  size?: [number, number]; // the picture's width and height
  note?: [number, number]; // how much of the picture a tutor's note takes
}

export type CanvasAskKind = "help" | "chat";

export interface Photo {
  id: string;
  width: number;
  height: number;
  size: number;
}

export const photoUrl = (id: string) => `/api/uploads/${id}`;

/** The student's answer to one question card (a ```check block; agent/cards.tsx). */
export interface CardAnswer {
  index: number; // which of the message's cards, in order
  question: string;
  choice: number | null; // the picked choice, for multiple choice
  answer: string; // the picked choice's text, or what they wrote; "" skipped it
  thinking: string;
  confidence: number | null; // 0-100: their chance of being right, as they judge it
  on_canvas?: boolean; // worked on the session's canvas: the message carries its snapshot
}

/** A reply to the cards (and roadmap) in one of the tutor's messages (backend/app/agent/schemas.py Answers). */
export interface Answers {
  message_id: number;
  cards: CardAnswer[];
  roadmap: { accepted: boolean; note: string } | null;
  reading: string; // what they thought while reading the reply
}

/** How a tutoring session runs (backend/app/agent/prompts.py MODES). "quiz" is a short check from memory. */
export type TutorMode = "ask" | "explain" | "practice" | "review" | "quiz";

export type ConceptStatus = "taught" | "shown" | "shaky";

/** One test of an idea on the map: how it went, and how sure the student was. */
export interface Evidence {
  kind: "probe" | "teach" | "practice" | "review";
  correct: boolean | null;
  independent: boolean | null;
  confidence: number | null;
  note: string | null;
  at: string | null;
  session: number | null; // the conversation
}

/** An idea on a course's concept map, as the tutor saved it (backend/app/models.py Concept). */
export interface Concept {
  id: number;
  course_id: string | null;
  key: string;
  title: string; // a short claim
  detail: string | null;
  requires: string[]; // keys of the ideas it builds on
  status: ConceptStatus;
  covered: string | null; // markdown: where the course covers it
  evidence: Evidence[]; // oldest first
  review: { due_on: string; reason: "confident_miss" | "retry" | "assisted" | "first_check" | "recall" };
  conversation_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface Conversation {
  id: number;
  title: string;
  item_id: number | null; // the item it's about
  course_id: string | null;
  mode: TutorMode;
  model: string | null; // "provider/model" it answers with
  canvas_id: number | null; // the canvas a Tutor session opened beside its chat
  concept_ids: number[]; // the map's ideas a Practice session started on
  created_at: string;
  updated_at: string;
  messages: Message[];
}

export interface ConversationStart {
  documentId?: number;
  itemId?: number | null;
  courseId?: string | null;
  mode?: TutorMode;
  model?: string | null; // the tutor pick if not given
  conceptIds?: number[]; // ideas from the map, for Practice
}

export interface LibraryDoc {
  id: number;
  source: "site" | "canvas" | "upload";
  course_id: string | null;
  title: string;
  kind: string;
  url: string | null;
  item_source_id: string | null;
  has_file: boolean;
  has_text: boolean;
  pages: number | null;
  size: number | null;
  note: string | null;
  updated_at: string;
}

export interface LibraryRun {
  name: string; // "site:cse410", "canvas"
  started_at: string;
  finished_at: string | null;
  error: string | null;
  saved: number;
  unchanged: number;
  removed: number;
  skipped: string[];
  needs_login: boolean;
}

export interface Library {
  documents: LibraryDoc[];
  fetchers: string[];
  runs: LibraryRun[];
  running: boolean;
  next_run_at: string | null;
}

export type UploadKind = "textbook" | "notes" | "assignment" | "slides" | "reading" | "other";

/** A Tutor session's whiteboard (backend/app/api_canvas.py). */
export interface CanvasData {
  id: number;
  title: string;
  course_id: string | null;
  conversation_id: number | null;
  created_at: string;
  updated_at: string;
  revision: number; // one up with every save: a save goes only over the revision it was based on (saveCanvasScene)
  // The last revision saved by a page from before revisions, over whatever was there (api_canvas.save_scene): what
  // it lacks may be strokes it never saw, not ones erased.
  blind_at: number | null;
  scene: { elements?: unknown[]; appState?: Record<string, unknown> };
  state: Record<string, unknown>; // the page's own bookkeeping (canvas/CanvasBoard.tsx)
  files: { id: string; mime_type: string }[]; // canvasFileUrl(canvas id, file id)
}

export interface CanvasSnapshot {
  id: string; // an upload
  width: number;
  height: number;
  note: [number, number]; // how much of the picture a tutor's note takes, in its pixels
}

export const canvasFileUrl = (canvasId: number, fileId: string) => `/api/canvases/${canvasId}/files/${fileId}`;

/** Where a citation opens: the PDF at that page, the web page it came from, or its text. */
export function docHref(docId: number, pages?: string | null): string {
  const page = pages?.match(/\d+/)?.[0];
  return `/api/library/${docId}/open${page ? `?page=${page}` : ""}`;
}

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A save of the drawing that found it saved elsewhere since its base: nothing was written. */
export class SaveConflict extends HttpError {
  constructor(
    message: string,
    readonly revision: number, // the revision the drawing is at now
  ) {
    super(message, 409);
  }
}

// The most a request kept alive past the page's end may carry (keepalive's limit, for all of them together).
const KEEPALIVE_BYTES = 64 * 1024;

async function request<T>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  { params, body }: { params?: URLSearchParams; body?: unknown } = {},
): Promise<T> {
  const raw = body instanceof FormData || body instanceof Blob; // sent as is, with its own type
  const url = params?.size ? `${path}?${params}` : path;
  const init = {
    method,
    headers: body === undefined || raw ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  };
  const asked = method === "GET" ? early(url) : undefined;
  const res = await (asked ? asked.catch(() => fetch(url, init)) : fetch(url, init));
  if (!res.ok) throw new HttpError(await problem(res, `${method} ${path} failed with HTTP ${res.status}`), res.status);
  return (res.status === 204 ? undefined : res.json()) as Promise<T>;
}

// How long after the page started an early answer may stand in for a request: later, it's older than what one
// made now should get.
const EARLY_MS = 10_000;

/**
 * The answer to a GET the page asked for before the app's code had come (index.html, from vite.config.ts's
 * earlyFetch): taken by the first request for the same address, so the app doesn't ask again. Asked the same way
 * (a plain fetch, which revalidates with the server's ETag), so it's the answer this request would get.
 */
function early(url: string): Promise<Response> | undefined {
  const asked = (globalThis as { __early?: Map<string, Promise<Response>> }).__early;
  if (!asked?.size) return undefined;
  if (performance.now() > EARLY_MS) return void asked.clear();
  const res = asked.get(url);
  asked.delete(url);
  return res;
}

/** The server's own explanation, when it gave one ({"detail": "..."}). */
async function problem(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.json();
    if (typeof body?.detail === "string") return body.detail;
  } catch {
    // not JSON
  }
  return fallback;
}

export const api = {
  meta: () => request<Meta>("GET", "/api/meta"),
  quarters: () => request<Quarters>("GET", "/api/quarters"),
  courses: (active = true, quarter?: string | null) =>
    request<Course[]>("GET", "/api/courses", {
      params: new URLSearchParams({ active: String(active), ...(quarter && { quarter }) }),
    }),
  items: (q: ItemQuery) => request<Item[]>("GET", "/api/items", { params: itemParams(q) }),
  patchOverlay: (id: number, patch: OverlayPatch) => request<Item>("PATCH", `/api/items/${id}/overlay`, { body: patch }),
  grades: (quarter?: string | null) =>
    request<CourseGrades[]>("GET", "/api/grades", { params: new URLSearchParams(quarter ? { quarter } : {}) }),
  sources: () => request<SourceStatus[]>("GET", "/api/sources"),
  syncAll: () => request<SourceStatus[]>("POST", "/api/sync"),
  /** Checks a pasted cookie with one read-only request, keeps it, and syncs that source with it. */
  saveCookie: (name: string, cookie: string) =>
    request<SourceStatus>("PUT", `/api/sources/${name}/cookie`, { body: { cookie } }),
  /** null when nothing has been saved yet. */
  board: async (name: string): Promise<SavedBoard | null> => {
    try {
      return await request<SavedBoard>("GET", `/api/boards/${name}`);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return null;
      throw e;
    }
  },
  saveBoard: (name: string, board: SavedBoard) => request<SavedBoard>("PUT", `/api/boards/${name}`, { body: board }),

  agent: () => request<AgentStatus>("GET", "/api/agent"),
  setModels: (picks: { tutor?: string; agent?: string }) =>
    request<AgentStatus>("PUT", "/api/agent/models", { body: picks }),
  todayPlan: () => request<TodayPlan>("GET", "/api/plans/today"),
  makePlan: (note: string) => request<Plan>("POST", "/api/plans", { body: { note } }),
  setTaskDone: (planId: number, index: number, done: boolean) =>
    request<Plan>("PATCH", `/api/plans/${planId}/tasks/${index}`, { body: { done } }),
  briefs: () => request<Brief[]>("GET", "/api/briefs"),
  itemBrief: (itemId: number) => request<ItemBrief>("GET", `/api/items/${itemId}/brief`),
  writeBrief: (itemId: number) => request<Brief>("POST", `/api/items/${itemId}/brief`),
  conversations: () => request<Conversation[]>("GET", "/api/conversations"),
  conversation: (id: number) => request<Conversation>("GET", `/api/conversations/${id}`),
  startConversation: (
    text: string,
    { itemId, documentId, courseId, mode = "ask", model, conceptIds = [] }: ConversationStart = {},
    photos: string[] = [],
  ) =>
    request<Conversation>("POST", "/api/conversations", {
      body: {
        text,
        item_id: itemId ?? null,
        document_id: documentId ?? null,
        course_id: courseId ?? null,
        mode,
        photos,
        model: model ?? null,
        concept_ids: conceptIds,
      },
    }),
  /** Switch a conversation to another model from its next message on. */
  setConversationModel: (id: number, model: string) =>
    request<Conversation>("PATCH", `/api/conversations/${id}`, { body: { model } }),
  sendMessage: (id: number, text: string, photos: string[] = [], answers: Answers | null = null) =>
    request<Conversation>("POST", `/api/conversations/${id}/messages`, { body: { text, photos, answers } }),
  uploadPhoto: (file: File) => {
    const form = new FormData();
    form.set("file", file);
    return request<Photo>("POST", "/api/uploads", { body: form });
  },
  deleteConversation: (id: number) => request<void>("DELETE", `/api/conversations/${id}`),

  /** A Tutor session's canvas, made the first time. */
  sessionCanvas: (conversationId: number) => request<CanvasData>("POST", `/api/conversations/${conversationId}/canvas`),
  /** A Tutor session's canvas as saved, without making one (404 when it has none). */
  canvas: (conversationId: number) => request<CanvasData>("GET", `/api/conversations/${conversationId}/canvas`),
  /** A canvas as saved, by its own id: what a save that found it saved elsewhere brings in to merge. */
  canvasById: (id: number) => request<CanvasData>("GET", `/api/canvases/${id}`),
  /** Only the drawing's revision: whether a canvas kept mounted is still current, in a few bytes. */
  canvasRevision: async (id: number): Promise<number> =>
    (await request<{ revision: number }>("GET", `/api/canvases/${id}/revision`)).revision,
  /**
   * Save the drawing over revision `base`, the one the page loaded or last saved. Resolves to the new revision (none
   * without a base), or rejects with SaveConflict when it was saved elsewhere since. Gzipped where the browser can:
   * a scene is mostly numbers and goes up at about a third of the size. Not as the page goes away (`zip` false),
   * when there's no time to wait for the compression: then it goes as a string, since a Blob body is mostly cut off
   * as the page unloads, and kept alive past the page's end when it's small enough to be.
   */
  saveCanvasScene: async (
    id: number,
    body: { elements: unknown[]; appState: Record<string, unknown>; state: Record<string, unknown> },
    { zip = true, base }: { zip?: boolean; base?: number } = {},
  ): Promise<number | undefined> => {
    const path = `/api/canvases/${id}/scene${base === undefined ? "" : `?base=${base}`}`;
    const json = JSON.stringify(body);
    let res: Response;
    if (!zip || typeof CompressionStream !== "function") {
      // Its size in bytes only when it could fit: a whole scene is far over, and encoding it would take a while.
      const keepalive = json.length <= KEEPALIVE_BYTES && new TextEncoder().encode(json).length <= KEEPALIVE_BYTES;
      const headers = { "Content-Type": "application/json" };
      res = await fetch(path, { method: "PUT", headers, body: json, keepalive });
    } else {
      const zipped = await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
      res = await fetch(path, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
        body: zipped,
      });
    }
    if (res.status === 409) {
      const answer = (await res.json().catch(() => ({}))) as { detail?: unknown; revision?: unknown };
      const message = typeof answer.detail === "string" ? answer.detail : "The canvas was saved elsewhere since.";
      throw new SaveConflict(message, Number(answer.revision));
    }
    if (!res.ok) throw new HttpError(await problem(res, `PUT ${path} failed with HTTP ${res.status}`), res.status);
    return res.status === 204 ? undefined : ((await res.json()) as { revision: number }).revision;
  },
  saveCanvasFile: (id: number, fileId: string, blob: Blob) => request<unknown>("PUT", canvasFileUrl(id, fileId), { body: blob }),
  /** Ask the tutor with the canvas's snapshot, sent from the canvas or (with it closed) from the chat. */
  askCanvas: (
    id: number,
    body: { kind: CanvasAskKind; text?: string; snapshot?: CanvasSnapshot; answers?: Answers; where?: "canvas" | "chat" },
  ) => request<Conversation>("POST", `/api/canvases/${id}/ask`, { body }),

  /** The concept map: every course's ideas, or one course's ("general": those outside any course). */
  concepts: (courseId?: string) =>
    request<Concept[]>("GET", "/api/concepts", { params: new URLSearchParams(courseId ? { course_id: courseId } : {}) }),
  setConceptStatus: (id: number, status: ConceptStatus) =>
    request<Concept>("PATCH", `/api/concepts/${id}`, { body: { status } }),
  deleteConcept: (id: number) => request<void>("DELETE", `/api/concepts/${id}`),

  library: () => request<Library>("GET", "/api/library"),
  syncLibrary: () => request<{ running: boolean }>("POST", "/api/library/sync"),
  upload: (file: File, fields: { course_id: string; kind: UploadKind; title: string }) => {
    const form = new FormData();
    form.set("file", file);
    for (const [k, v] of Object.entries(fields)) if (v) form.set(k, v);
    return request<LibraryDoc>("POST", "/api/library/upload", { body: form });
  },
  addText: (body: { title: string; text: string; course_id: string | null; kind: UploadKind }) =>
    request<LibraryDoc>("POST", "/api/library/text", { body }),
  deleteDoc: (id: number) => request<void>("DELETE", `/api/library/${id}`),
};
