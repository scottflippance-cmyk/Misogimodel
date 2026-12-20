/* (20 Dec) A policy page (/privacy, /delivery-returns, /terms, /cookies): its wording as the admin page
   last saved it, or the built-in wording in policies.js until it has been. The page's <main> names which
   one (data-policy). Everything goes in as plain text, never as HTML.

   How the wording is written: a line starting with # is a heading, lines starting with - are a list, a
   blank line starts a paragraph, {delivery options} on its own line is the delivery options switched on in
   Shop, and web and email addresses become links. */
import { POLICIES, POLICY_TEXT, POLICY_DATE } from "/policies.js";

const main = document.querySelector("main[data-policy]");
const key = main && main.dataset.policy;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const longDate = (iso) => { const [y, m, d] = String(iso).split("-").map(Number); return d && m && y ? d + " " + MONTHS[m - 1] + " " + y : ""; };
const money = (p) => "£" + (p / 100).toFixed(2);

// a line of text, with any web or email addresses made into links
function linked(text) {
  const out = document.createDocumentFragment(), re = /(https?:\/\/[^\s]+[^\s.,;:!?)]|[\w.+-]+@[\w-]+\.[\w.-]+\w)/g;
  let at = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > at) out.append(text.slice(at, m.index));
    const a = document.createElement("a"); a.textContent = m[0].replace(/^https:\/\/misogimodel\.com(?=\/)/, "misogimodel.com");
    a.href = m[0].includes("@") && !m[0].startsWith("http") ? "mailto:" + m[0] : m[0].replace(/^https:\/\/misogimodel\.com(?=\/)/, "");
    out.append(a); at = m.index + m[0].length;
  }
  if (at < text.length) out.append(text.slice(at));
  return out;
}
function deliveryTable(shipping) {
  const list = (shipping || []).filter((x) => x && x.label);
  if (!list.length) return null;
  const t = document.createElement("table"); t.className = "ship";
  const hd = t.createTHead().insertRow();
  for (const h of ["Delivery", "Takes", "Price"]) { const th = document.createElement("th"); th.textContent = h; hd.append(th); }
  const tb = t.createTBody();
  for (const s of list) { const r = tb.insertRow(); r.insertCell().textContent = s.label; r.insertCell().textContent = s.note || ""; r.insertCell().textContent = money(s.price); }
  return t;
}
export function render(text, shipping) {
  const box = document.createDocumentFragment();
  let para = null, list = null;
  const end = () => { para = null; list = null; };
  for (const raw of String(text || "").replace(/\r/g, "").split("\n")) {
    const line = raw.trim();
    if (!line) { end(); continue; }
    if (line.startsWith("#")) { end(); const h = document.createElement("h2"); h.textContent = line.replace(/^#+\s*/, ""); box.append(h); continue; }
    if (line === "{delivery options}") { end(); const t = deliveryTable(shipping); if (t) box.append(t); continue; }
    if (/^[-*]\s+/.test(line)) {
      para = null;
      if (!list) { list = document.createElement("ul"); box.append(list); }
      const li = document.createElement("li"); li.append(linked(line.replace(/^[-*]\s+/, ""))); list.append(li); continue;
    }
    list = null;
    if (!para) { para = document.createElement("p"); box.append(para); para.append(linked(line)); }
    else { para.append(" "); para.append(linked(line)); }
  }
  return box;
}
function show(view, shipping) {
  const [, name] = POLICIES.find((p) => p[0] === key) || [];
  const body = main.querySelector(".policy-body"), when = main.querySelector(".updated");
  body.replaceChildren(render(view.text, shipping));
  when.textContent = "Last updated " + longDate(view.updated);
  main.dataset.shown = view.source;
  if (name) main.querySelector("h1").textContent = name + ".";
}
if (key && POLICY_TEXT[key]) {
  // the built-in wording at once, so the page is never empty; then what the admin page saved, if anything
  const builtIn = { text: POLICY_TEXT[key], updated: POLICY_DATE, source: "built-in" };
  const fallbackShipping = import("/order-pricing.js").then(({ PRICING }) => (PRICING.shipping || []).map((s) => ({ label: s.label, note: s.note, price: s.price }))).catch(() => []);
  fallbackShipping.then((sh) => { if (main.dataset.shown !== "settings") show(builtIn, sh); });
  const got = window.MISOGI_SETTINGS ? Promise.resolve(window.MISOGI_SETTINGS)
    : location.protocol === "file:" ? Promise.resolve(null)
    : fetch("/api/settings", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  got.then((v) => {
    const p = v && v.policies && v.policies[key];
    if (p && p.text) show({ text: p.text, updated: p.updated, source: "settings" }, (v.prices && v.prices.shipping) || []);
  });
}
