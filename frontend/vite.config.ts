import { cpSync, createReadStream, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin, type Rolldown } from "vite";

const lib = (names: string[]) => new RegExp(`[\\\\/]node_modules[\\\\/](?:${names.join("|")})[\\\\/]`);

// Everything react-markdown, remark-gfm and remark-math bring along.
const MARKDOWN = [
  "react-markdown", "remark-[\\w-]+", "rehype-[\\w-]+", "unified", "bail", "trough", "vfile[\\w-]*", "unist-[\\w-]+",
  "micromark[\\w-]*", "mdast-[\\w-]+", "hast-[\\w-]+", "hastscript", "property-information", "space-separated-tokens",
  "comma-separated-tokens", "decode-named-character-reference", "character-entities[\\w-]*", "ccount", "devlop",
  "zwitch", "longest-streak", "markdown-table", "html-url-attributes", "style-to-js", "style-to-object",
  "inline-style-parser", "estree-util-is-identifier-name", "trim-lines", "web-namespaces", "is-plain-obj", "extend",
  "escape-string-regexp", "@ungap[\\\\/]structured-clone",
];

/**
 * The libraries, each in a chunk of its own: they change far less often than the app, and the assets are named by
 * their content, so a deploy that changes only the app leaves them in the browser's cache (main.py has them kept for
 * a year) instead of sending about 2 MB again. Each is loaded only by the page that needs it (pages.ts): React and
 * the query cache with the app, the grid with the board, markdown and KaTeX with the tutor, Excalidraw with the canvas.
 */
const REACT = lib(["react", "react-dom", "scheduler"]);
const LIBRARIES = [
  // With React goes Vite's helper for import(), which every page uses. Left to itself it would go with Excalidraw's
  // dependencies, and the app would fetch all 1.1 MB of Excalidraw up front.
  { name: "react", test: (id: string) => REACT.test(id) || id.includes("preload-helper"), priority: 3 },
  { name: "query", test: lib(["@tanstack[\\\\/][\\w-]+"]), priority: 3 },
  { name: "katex", test: lib(["katex"]), priority: 2 },
  { name: "markdown", test: lib(MARKDOWN), priority: 2 },
  { name: "grid", test: lib(["react-grid-layout", "react-draggable", "react-resizable", "fast-equals"]), priority: 2 },
  // Excalidraw's own modules, but not the 1.8 MB one for fonts in exported SVGs (the canvas exports PNGs), nor
  // its locales, nor mermaid's, all of which it loads only when it needs them.
  {
    name: "excalidraw",
    test: /[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/]prod[\\/](?:index|chunk-\w+)\.js$/,
    maxModuleSize: 1_000_000,
    priority: 2,
  },
];

export default defineConfig(({ mode }) => ({
  plugins: [react(), excalidrawFonts(), vizLibraries(), pageChunks(), precompress()],
  // In dev, the API runs separately (backend/dev.py, on DEV_PORT). In production FastAPI serves dist/.
  server: { proxy: { "/api": `http://127.0.0.1:${devPort(mode)}` } },
  build: { rolldownOptions: { output: { codeSplitting: { groups: LIBRARIES } } } },
}));

/** The port backend/dev.py listens on: DEV_PORT, from the environment or the repository's .env, as dev.py has it. */
function devPort(mode: string): string {
  return loadEnv(mode, fileURLToPath(new URL("..", import.meta.url)), "DEV_").DEV_PORT || "8765";
}

/**
 * index.html has the browser fetch the entry's chunks at once, but the page's own (pages.ts) only once the entry has
 * arrived and run and asks for them: a round trip and more later. This adds a few lines at the top of the page that
 * ask for the page's chunks right away, alongside the entry's: the Tutor page's (and on /tutor/<id>/canvas the
 * canvas's) or the board's. Preloads only, so the stylesheets still go in where and when Vite puts them.
 */
function pageChunks(): Plugin {
  let base = "/";
  return {
    name: "page-chunks",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: "post",
      handler(html, { bundle }) {
        if (!bundle) return;
        const chunks = Object.values(bundle).filter((c): c is Rolldown.OutputChunk => c.type === "chunk");
        const named = new Map(chunks.map((c) => [c.fileName, c]));
        const closure = (from: Rolldown.OutputChunk[]) => {
          const seen = new Set<Rolldown.OutputChunk>();
          const visit = (c: Rolldown.OutputChunk) => {
            if (seen.has(c)) return;
            seen.add(c);
            for (const name of c.imports) visit(named.get(name)!);
          };
          from.forEach(visit);
          return seen;
        };
        const loaded = closure(chunks.filter((c) => c.isEntry));
        const files = (...sources: string[]) => {
          const pages = sources.map((src) => chunks.find((c) => c.facadeModuleId?.endsWith(src)));
          if (pages.some((c) => !c)) throw new Error(`page-chunks: no chunk for one of ${sources.join(", ")}`);
          const need = [...closure(pages as Rolldown.OutputChunk[])].filter((c) => !loaded.has(c));
          return [...need.map((c) => c.fileName), ...need.flatMap((c) => [...(c.viteMetadata?.importedCss ?? [])])]
            .map((name) => base + name);
        };
        const board = files("/src/board/Board.tsx");
        const tutor = files("/src/tutor/TutorPage.tsx");
        const canvas = files("/src/tutor/TutorPage.tsx", "/src/canvas/SessionCanvas.tsx");
        // As Vite's own preloads do (crossorigin, and the same address), so its import() finds these and uses them.
        const script = `<script>{const p=location.pathname,t=/^\\/tutor(\\/|$)/.test(p)?/\\/canvas\\/?$/.test(p)?${
          JSON.stringify(canvas)}:${JSON.stringify(tutor)}:${JSON.stringify(board)};for(const f of t){const l=document.\
createElement("link");if(f.endsWith(".css")){l.rel="preload";l.as="style"}else l.rel="modulepreload";l.crossOrigin=""\
;l.href=f;document.head.append(l)}}</script>\n    `;
        // Before the entry and its stylesheet: a script after a stylesheet would wait for it to load.
        const at = html.indexOf("<script type=\"module\"");
        if (at < 0) throw new Error("page-chunks: no entry script in index.html");
        return html.slice(0, at) + script + earlyFetch() + html.slice(at);
      },
    },
  };
}

/**
 * A few lines at the top of the page that start what the app's first render needs while its code is still coming,
 * a round trip or more before the app could: reading the query cache the last visit saved (src/persist.ts), left
 * in window.__saved, and asking for the API answers it will want (the header's, and the board's or a session's),
 * each left in window.__early for the app's first request for the same address (src/api.ts). The quarter's
 * courses (and on the board its grades) follow as soon as the quarters are in. The database and the addresses
 * are as persist.ts and api.ts have them, which tests/persist.test.mjs checks. Never a canvas's drawing: asked for
 * this early on a reload, it can come back before the last page's leaving save is in, older than what was drawn.
 */
export function earlyFetch(): string {
  return `<script>{try{window.__saved=new Promise((ok,no)=>{const o=indexedDB.open("school-cache",1);o.onupgradeneeded=\
()=>o.result.createObjectStore("queries");o.onerror=()=>no(o.error);o.onsuccess=()=>{const db=o.result,s=db.transaction\
("queries").objectStore("queries"),k=s.getAllKeys(),v=s.getAll();v.onsuccess=()=>ok({db,keys:k.result,values:v.result})\
;v.onerror=()=>no(v.error)}});window.__saved.catch(()=>{})}catch{}\
try{const asked=window.__early=new Map(),get=(u)=>{const r=fetch(u);r.catch(()=>{});asked.set(u,r);\
return r},p=location.pathname,tutor=/^\\/tutor(\\/|$)/.test(p),session=/^\\/tutor\\/(\\d+)(?:\\/canvas)?\\/?$/.exec(p);\
get("/api/quarters").then((r)=>r.ok?r.clone().json():null).then((q)=>{if(!q)return;let c=null;try{c=sessionStorage\
.getItem("quarter")}catch{}if(!q.quarters.some((x)=>x.code===c))c=q.current;if(!c)return;get("/api/courses?"+new \
URLSearchParams({active:String(c===q.current),quarter:c}));if(!tutor)get("/api/grades?"+new URLSearchParams({quarter:\
c}))}).catch(()=>{});if(session)get("/api/conversations/"+session[1]);for(const u of["/api/sources","/api/meta",\
"/api/agent","/api/conversations","/api/concepts"])get(u);for(const u of tutor?["/api/courses?active=false"]:\
["/api/boards/default","/api/plans/today","/api/library"])get(u)}catch{}}</script>\n    `;
}

const FONTS = fileURLToPath(new URL("node_modules/@excalidraw/excalidraw/dist/prod/fonts", import.meta.url));

/**
 * The canvas's fonts (Excalidraw's), served from /excalidraw/fonts (src/canvas/assets.ts points Excalidraw there)
 * instead of its CDN. All but Xiaolai: that's 13 MB of Chinese, Japanese and Korean glyphs, which
 * Excalidraw still fetches from its CDN if such text is ever drawn.
 */
function excalidrawFonts(): Plugin {
  return {
    name: "excalidraw-fonts",
    configureServer(server) {
      server.middlewares.use("/excalidraw/fonts", (req, res, next) => {
        const path = normalize(join(FONTS, decodeURIComponent((req.url ?? "").split("?")[0])));
        if (!path.startsWith(FONTS + sep) || !existsSync(path) || !statSync(path).isFile()) return next();
        res.setHeader("Content-Type", "font/woff2");
        createReadStream(path).pipe(res);
      });
    },
    writeBundle(options) {
      const into = join(options.dir ?? "dist", "excalidraw", "fonts");
      cpSync(FONTS, into, { recursive: true, filter: (src) => !src.includes("Xiaolai") });
    },
  };
}

const modules = (path: string) => fileURLToPath(new URL(`node_modules/${path}`, import.meta.url));
const KATEX_FONTS = modules("katex/dist/fonts");

/**
 * What the agent's diagrams can load (src/agent/Viz.tsx; the agent's AGENTS.md lists them), by their address
 * under /viz/. Diagrams run in a frame with no network, so these are the only libraries they get. Adding one is
 * a line here and a line in AGENTS.md.
 */
const VIZ: Record<string, string> = {
  "d3.js": modules("d3/dist/d3.min.js"),
  "p5.js": modules("p5/lib/p5.min.js"),
  "three/three.module.js": modules("three/build/three.module.js"),
  "three/three.core.js": modules("three/build/three.core.js"),
  "three/addons/controls/OrbitControls.js": modules("three/examples/jsm/controls/OrbitControls.js"),
  "three/addons/renderers/CSS2DRenderer.js": modules("three/examples/jsm/renderers/CSS2DRenderer.js"),
  "katex/katex.js": modules("katex/dist/katex.min.js"),
  "katex/katex.css": modules("katex/dist/katex.min.css"),
  ...Object.fromEntries(
    readdirSync(KATEX_FONTS)
      .filter((name) => name.endsWith(".woff2")) // katex.css lists woff2 first, and every browser takes it
      .map((name) => [`katex/fonts/${name}`, join(KATEX_FONTS, name)]),
  ),
  "fonts/CommitMonoNF-Regular.woff2": fileURLToPath(new URL("src/fonts/CommitMonoNF-Regular.woff2", import.meta.url)),
  "fonts/CommitMonoNF-Bold.woff2": fileURLToPath(new URL("src/fonts/CommitMonoNF-Bold.woff2", import.meta.url)),
};

const TYPES: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };

/**
 * VIZ, served from /viz/ in dev and copied into dist/viz/ by the build. A diagram's frame has no origin of its
 * own, so its module scripts and fonts are cross-origin requests that need the CORS header (main.py sends it in
 * production).
 */
function vizLibraries(): Plugin {
  return {
    name: "viz-libraries",
    configureServer(server) {
      server.middlewares.use("/viz", (req, res, next) => {
        const path = VIZ[decodeURIComponent((req.url ?? "").split("?")[0]).replace(/^\//, "")];
        if (!path) return next();
        res.setHeader("Content-Type", TYPES[extname(path)] ?? "application/octet-stream");
        res.setHeader("Access-Control-Allow-Origin", "*");
        createReadStream(path).pipe(res);
      });
    },
    writeBundle(options) {
      for (const [name, path] of Object.entries(VIZ)) {
        const into = join(options.dir ?? "dist", "viz", name);
        mkdirSync(dirname(into), { recursive: true });
        cpSync(path, into);
      }
    },
  };
}

const COMPRESSIBLE = /\.(js|mjs|css|html|svg|json|webmanifest|txt)$/;
const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

/**
 * A brotli (.br) and a gzip (.gz) copy beside every text file of 1 KB or more in dist, the canvas's and the diagrams'
 * files included, which main.py's WebApp sends in its place. JS and CSS shrink to about a quarter, most of a phone's
 * cold load and of the canvas's first open. Compressing once here, at the slowest levels, leaves the server no work.
 */
function precompress(): Plugin {
  let outDir = "dist";
  return {
    name: "precompress",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    async closeBundle(error) {
      if (error) return;
      const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && COMPRESSIBLE.test(entry.name))
        .map((entry) => join(entry.parentPath, entry.name));
      await Promise.all(
        files.map(async (path) => {
          const raw = await readFile(path);
          if (raw.length < 1024) return;
          const [br, gz] = await Promise.all([
            brotli(raw, {
              params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length },
            }),
            gzipped(raw, { level: 9 }),
          ]);
          // Only where it saves something; with no copy, WebApp sends the file itself.
          if (br.length < raw.length * 0.9) await writeFile(`${path}.br`, br);
          if (gz.length < raw.length * 0.9) await writeFile(`${path}.gz`, gz);
        }),
      );
    },
  };
}
