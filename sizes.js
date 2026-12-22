/* (22 Dec) The homepage's sizes: one large picture, the four sizes beside it.
   Pointing at a size, tapping it, or moving to it with the arrow keys shows it in the picture and points
   the button at the studio with that size. The prices are the admin page's (Prices, Sizes), shown as
   "From £X" once the settings arrive; until then, and if they can't be fetched, no price is shown. */
(() => {
  const box = document.querySelector("#sizes .sz");
  if (!box) return;
  const opts = [...box.querySelectorAll(".sz__opt")], imgs = [...box.querySelectorAll(".sz__img")];
  const tag = box.querySelector(".sz__tag"), go = box.querySelector(".sz__go");
  const pick = (o, focus) => {
    for (const x of opts) {
      const on = x === o;
      x.classList.toggle("on", on); x.setAttribute("aria-checked", on ? "true" : "false"); x.tabIndex = on ? 0 : -1;
    }
    for (const i of imgs) i.classList.toggle("on", i.dataset.size === o.dataset.size);
    tag.textContent = o.dataset.name + ", " + (+o.dataset.size / 10) + " cm, shown to scale";
    go.textContent = "Design " + o.dataset.name;
    go.href = "/studio/?size=" + o.dataset.size;
    if (focus) o.focus();
  };
  const shown = () => opts.filter((o) => !o.hidden);
  const fine = matchMedia("(hover: hover) and (pointer: fine)");
  for (const o of opts) {
    o.addEventListener("mouseenter", () => { if (fine.matches) pick(o); });
    o.addEventListener("click", () => pick(o));
    o.addEventListener("keydown", (e) => {
      const k = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
      if (!k) return;
      e.preventDefault();
      const list = shown();
      pick(list[(list.indexOf(o) + k + list.length) % list.length], true);
    });
  }
  // the prices, from the admin page
  const money = (p) => "£" + (p % 100 ? (p / 100).toFixed(2) : String(p / 100));
  (window.MISOGI_SITE || Promise.resolve(null)).then((v) => {
    const sizes = v && v.prices && v.prices.sizes;
    if (!sizes) return;
    // a size switched off on the admin page (Prices, Offered) isn't offered here either
    for (const o of opts) o.hidden = !(o.dataset.size in sizes);
    const cur = opts.find((o) => o.classList.contains("on"));
    if (cur && cur.hidden) { const first = opts.find((o) => !o.hidden); if (first) pick(first); }
    for (const el of box.querySelectorAll(".sz__pr")) {
      const p = sizes[el.dataset.size];
      if (!(Number.isFinite(p) && p > 0)) continue;
      const small = document.createElement("small"); small.textContent = "From ";
      el.replaceChildren(small, money(p)); el.hidden = false;
    }
  });
})();
