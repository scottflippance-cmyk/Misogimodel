/* (20 Dec) The cookie notice: a small note at the foot of the page, shown only when it's switched on in the
   admin page (Policies, Cookies). The site only uses what it needs to work, so it's off unless that changes.
   Once someone presses OK it stays away on that browser. */
(() => {
  const SEEN = "misogimodel.cookies.ok";
  try { if (localStorage.getItem(SEEN)) return; } catch (e) { /* no storage: ask each time */ }
  if (location.protocol === "file:") return;
  const got = window.MISOGI_SITE || fetch("/api/settings", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  got.then((v) => {
    const c = v && v.policies && v.policies.cookies;
    if (!c || !c.notice) return;
    const box = document.createElement("div");
    box.id = "cookie-notice"; box.setAttribute("role", "region"); box.setAttribute("aria-label", "Cookies");
    box.style.cssText = "position:fixed;left:16px;right:16px;bottom:16px;z-index:9999;max-width:560px;margin:0 auto;display:flex;gap:14px;align-items:center;" +
      "padding:14px 16px;border-radius:14px;background:#0B0E12;color:#FFFFFF;font:14px/1.45 Archivo,system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.25)";
    const p = document.createElement("p"); p.style.cssText = "margin:0;flex:1";
    p.append("We only use what this site needs to work. ");
    const a = document.createElement("a"); a.href = "/cookies"; a.textContent = "About cookies"; a.style.cssText = "color:#FFFFFF;text-decoration:underline";
    p.append(a);
    const ok = document.createElement("button"); ok.type = "button"; ok.textContent = "OK";
    ok.style.cssText = "flex:none;border:0;border-radius:999px;padding:9px 20px;background:#E4572E;color:#FFFFFF;font:600 14px Archivo,system-ui,sans-serif;cursor:pointer";
    ok.onclick = () => { try { localStorage.setItem(SEEN, "1"); } catch (e) {} box.remove(); };
    box.append(p, ok);
    const put = () => document.body.append(box);
    if (document.body) put(); else document.addEventListener("DOMContentLoaded", put);
  });
})();
