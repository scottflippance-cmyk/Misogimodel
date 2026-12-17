/* (17 Dec, ID117) The print file, made away from the page, so the studio never freezes while it's built.

   The studio sends its own script (the big one in studio/index.html) once. This worker keeps every
   function and every constant from it, and none of the page wiring (no listeners, no map, no 3D view),
   so the print file is made by exactly the same code as on the page. For each build the studio sends a
   snapshot of the design: the value of every top-level variable that can be copied (its drawings as
   pictures), the settings of its form controls, the 3D model's measurements and trees, and the map
   tiles already fetched. What the page has and a worker hasn't is stood in for here: canvases are
   OffscreenCanvases, the fonts are loaded from the same Google Fonts stylesheet, and the page's
   controls are read from the snapshot.

   If anything here can't be done (an older browser, a font that won't load), the worker says so and
   the studio makes the file on the page as before. studio/print-worker.js; tested by
   test-harness/print_worker_test.py, which builds each test design both ways and compares the files. */
"use strict";
let ready = null;          // set up once: the studio's code, the fonts, Manifold
const g = self;

// ---- the page, as far as the print code needs one ----
const noop = () => {};
const classList = { add: noop, remove: noop, toggle: noop, contains: () => false };
let controls = {};         // id -> { checked, value, hidden, textContent, disabled } from the page
function stubEl(id) {
  const c = controls[id] || {};
  return { id, checked: !!c.checked, value: c.value == null ? "" : c.value, hidden: !!c.hidden, disabled: !!c.disabled,
    textContent: c.textContent || "", dataset: c.dataset || {}, style: {}, classList, setAttribute: noop, removeAttribute: noop,
    getAttribute: () => null, addEventListener: noop, removeEventListener: noop, append: noop, appendChild: noop, querySelector: () => null,
    querySelectorAll: () => [], getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }), focus: noop };
}
function canvasEl() {
  const c = new OffscreenCanvas(300, 150);
  c.style = {}; c.classList = classList; c.setAttribute = noop;
  return c;
}
g.window = g;
g.document = {
  createElement: (tag) => (String(tag).toLowerCase() === "canvas" ? canvasEl() : stubEl("")),
  getElementById: (id) => stubEl(id),
  querySelector: () => null, querySelectorAll: () => [],
  body: stubEl("body"), documentElement: stubEl("html"),
  addEventListener: noop, removeEventListener: noop,
  get fonts() { return g.fonts; },
  baseURI: "", hidden: true, visibilityState: "hidden",
};
g.requestAnimationFrame = (f) => setTimeout(() => f(performance.now()), 16);
g.cancelAnimationFrame = (id) => clearTimeout(id);
g.localStorage = { getItem: () => null, setItem: noop, removeItem: noop };
g.Image = class { constructor() { this.complete = false; } };

// the functions in the worker's own copy of a value, put back into the copy sent from the page
function keepFns(v, old, seen) {
  if (!v || typeof v !== "object" || !old || typeof old !== "object" || seen.has(v)) return v;
  seen.add(v);
  if (Array.isArray(v)) { if (Array.isArray(old)) for (let i = 0; i < v.length; i++) v[i] = keepFns(v[i], old[i], seen); return v; }
  if (v instanceof Map) { if (old instanceof Map) for (const [k, x] of v) v.set(k, keepFns(x, old.get(k), seen)); return v; }
  if (Object.getPrototypeOf(v) !== Object.prototype) return v;
  for (const k of Object.keys(old)) {
    if (typeof old[k] === "function") { if (!(k in v)) v[k] = old[k]; }
    else if (k in v) v[k] = keepFns(v[k], old[k], seen);
  }
  return v;
}
// a drawing sent from the page as a picture becomes a canvas again
function revive(v, seen = new Map()) {
  if (v === null || typeof v !== "object") return v;
  if (seen.has(v)) return seen.get(v);
  if (v.__canvas) {
    const c = canvasEl(); c.width = v.w; c.height = v.h;
    if (v.__canvas instanceof ImageData) c.getContext("2d").putImageData(v.__canvas, 0, 0);
    else if (v.__canvas instanceof ImageBitmap) c.getContext("2d").drawImage(v.__canvas, 0, 0);
    seen.set(v, c); return c;
  }
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer || v instanceof ImageBitmap || v instanceof Date || v instanceof RegExp || v instanceof Blob) return v;
  if (v instanceof Map) { seen.set(v, v); for (const [k, x] of v) v.set(k, revive(x, seen)); return v; }
  if (v instanceof Set) { seen.set(v, v); const xs = [...v]; v.clear(); for (const x of xs) v.add(revive(x, seen)); return v; }
  if (v.__area) {                                   // an area, with its toUV and fromUV made again
    const a = g.makeArea(...v.__area); seen.set(v, a);
    for (const k of Object.keys(v)) if (k !== "__area" && !(k in a)) a[k] = revive(v[k], seen);
    return a;
  }
  seen.set(v, v);
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = revive(v[i], seen); return v; }
  for (const k of Object.keys(v)) v[k] = revive(v[k], seen);
  return v;
}

// ---- the fonts: the same stylesheet the studio uses, its faces added here ----
async function loadFonts(cssUrl) {
  if (!g.fonts || typeof FontFace !== "function" || typeof OffscreenCanvas !== "function") throw new Error("no fonts or canvases in a worker here");
  const css = await (await fetch(cssUrl)).text();
  const faces = [];
  for (const block of css.match(/@font-face\s*{[^}]*}/g) || []) {
    const fam = (block.match(/font-family:\s*'?"?([^;'"]+)/) || [])[1], wt = (block.match(/font-weight:\s*([^;]+)/) || [])[1],
          st = (block.match(/font-style:\s*([^;]+)/) || [])[1], src = (block.match(/src:\s*([^;]+)/) || [])[1],
          ur = (block.match(/unicode-range:\s*([^;]+)/) || [])[1];
    if (!fam || !src) continue;
    const f = new FontFace(fam.trim(), src.trim(), { weight: (wt || "400").trim(), style: (st || "normal").trim(), ...(ur ? { unicodeRange: ur.trim() } : {}) });
    g.fonts.add(f); faces.push(f);
  }
  if (!faces.length) throw new Error("the font stylesheet had no fonts");
}

// ---- the studio's code: every declaration, none of the wiring ----
async function loadStudio(script, base) {
  const acorn = await import(new URL("vendor/acorn.mjs", base).href);
  const ast = acorn.parse(script, { ecmaVersion: "latest", sourceType: "script", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
  const out = [], values = [];
  const src = (n) => script.slice(n.start, n.end);
  for (const st of ast.body) {
    if (st.type === "FunctionDeclaration") out.push(src(st));
    else if (st.type === "ClassDeclaration") out.push("var " + st.id.name + " = " + src(st) + ";");
    else if (st.type === "VariableDeclaration") {
      for (const d of st.declarations) {
        if (d.id.type !== "Identifier") continue;
        const name = d.id.name, init = d.init;
        out.push("var " + name + ";");
        if (!init) { values.push(name); continue; }
        const fnLike = /^(ArrowFunctionExpression|FunctionExpression|ClassExpression)$/.test(init.type);
        out.push(fnLike ? name + " = " + src(init) + ";" : "try { " + name + " = " + src(init) + "; } catch (__e) {}");
        if (!fnLike) values.push(name);
      }
    }
  }
  (0, eval)(out.join("\n"));                         // at the worker's top level, as the page's script is at the page's
  return values;                                    // what the studio should send the current value of
}

async function setUp(msg) {
  const base = msg.base;
  g.MANIFOLD_FROM = new URL("vendor/", base).href;
  g.document.baseURI = base;
  await loadFonts(msg.fontsCss);
  if (msg.threeUrl) importScripts(msg.threeUrl);   // the same Three.js as the page: its shape helpers (triangulating an outline) are used
  const values = await loadStudio(msg.script, base);
  await g.manifoldReady();
  return values;
}

// ---- one build ----
async function build(msg) {
  controls = msg.controls || {};
  const snap = revive(msg.snap);
  // a copy carries no functions: any the worker's own value has (a style's width rule, say) are kept
  for (const [k, v] of Object.entries(snap)) { try { g[k] = keepFns(v, g[k], new Set()); } catch (e) { /* read-only */ } }
  // the 3D model's measurements: its two little functions, made again from its numbers
  if (msg.three) {
    const geom = snap.__geom;
    geom.data = g.current;                           // the same object, as on the page
    geom.yOf = (v) => (v - geom.data.min) * geom.hScale + geom.lift;
    geom.groundY = (x, z) => geom.yOf(g.gridAt(geom.data.grid, geom.n, (x + g.WORLD / 2) / g.WORLD, (z + g.WORLD / 2) / g.WORLD));
    g.three = { geom, treeList: snap.__trees || [] };
  }
  // the map tiles the page has already fetched
  g.vtCache = new Map(Object.entries(msg.tiles || {}).map(([k, v]) => [k, Promise.resolve(v)]));
  // fonts the drawings need, loaded before anything is drawn
  await Promise.all((msg.fontsNeeded || []).map((css) => g.fonts.load(css).catch(() => null)));
  for (const css of msg.fontsNeeded || []) if (!g.fonts.check(css)) throw new Error("a font wouldn't load here: " + css);
  g.progress = (on, text) => { if (text) postMessage({ id: msg.id, progress: text }); };
  g.toast = noop; g.syncScrollRail = noop; g.queueFrame = noop;
  if (msg.debugCode) (0, eval)(msg.debugCode);       // the tests only: look inside a build
  const file = await g.buildPrintFile(msg.opts || { format: "3mf" });
  if (!file) throw new Error("there was no model to print");
  return { name: file.name, blob: file.blob, notes: file.notes || null, debug: g.__dbg || null };
}

// one build at a time: a build sets the studio's values here for itself, so two at once would mix
let queue = Promise.resolve();
onmessage = (e) => {
  const msg = e.data;
  const reply = async () => {
    try {
      if (msg.type === "setup") { ready = ready || setUp(msg); postMessage({ id: msg.id, values: await ready }); }
      else if (msg.type === "build") { await ready; postMessage({ id: msg.id, file: await build(msg) }); }
    } catch (err) { postMessage({ id: msg.id, error: String((err && err.stack) || err) }); }
  };
  queue = queue.then(reply, reply);
};
