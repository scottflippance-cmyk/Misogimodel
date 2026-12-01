/* misogimodel prices.
   Edit the numbers here. The studio, the cart page and the server that charges the card all read
   this one file, so what a customer is shown and what they pay can never disagree. Amounts are in
   pence: 4900 is £49.00.

   THESE ARE PLACEHOLDERS. Put your real prices in, then set `placeholder` to false. While it is
   true, the cart carries a small "example prices" note. */
export const PRICING = {
  placeholder: true,
  currency: "gbp",
  sizes: {
    100: { name: "The Side Quest", dims: "10 cm × 10 cm", tiles: "One tile", price: 3500 },
    150: { name: "The Adventure",  dims: "15 cm × 15 cm", tiles: "One tile", price: 4900 },
    250: { name: "The Expedition", dims: "25 cm × 25 cm", tiles: "One tile", price: 8900 },
    500: { name: "The Misogi",     dims: "50 cm × 50 cm", tiles: "Four interlocking tiles", price: 19900 },   // printed as four tiles that join
  },
  extras: {
    route: { label: "Custom 3D route", short: "route", price: 200 },
    frame: { label: "Custom frame with engraved text", short: "frame", price: 800 },
    icon:  { label: "Custom icon", short: "icon", price: 100 },  // charged per icon
  },
  /* Print colours, by how many filaments the scheme uses: one colour is included, more cost more. */
  colours: {
    1: { label: "One colour", short: "", price: 0 },
    2: { label: "Two-colour print", short: "two colours", price: 500 },
    3: { label: "Three-colour print", short: "three colours", price: 750 },
    4: { label: "Four-colour print", short: "four colours", price: 1000 },
  },
  schemeColours: { solid: 1, water: 2, green: 2, natural: 4, bold: 4 },  // the studio's schemes, by colours used
  shipping: [
    { id: "uk-standard", label: "UK standard", note: "3–5 working days", price: 395, days: [3, 5] },
    { id: "uk-express",  label: "UK express",  note: "1–2 working days", price: 795, days: [1, 2] },
  ],
  freeDelivery: null,                                   // { threshold, shippingId } once switched on (admin page)
  countries: ["GB"],                                    // where Stripe will accept a delivery address
  maxItems: 20,                                         // models in one order
  maxIcons: 3,                                          // icons on one model
};

/* The staples that come with a frame, to join framed models side by side: every frame on the three
   smaller sizes has two staple holes in each wall and comes with one staple for each wall (two frames
   side by side share a wall's two). None on the Misogi, which is too big to join, or without a frame.
   They're part of the frame: nothing extra to pay. The studio's print file counts them the same way. */
export const STAPLE_SIZES = [100, 150, 250];
export function staplesFor(frame) {
  const f = frame || {}, mm = Math.round(+f.modelMM || 0);
  if (f.show !== true || !STAPLE_SIZES.includes(mm)) return 0;
  return f.outline === "hex" ? 6 : 4;
}

/* What one model is, read from a design as the studio saves it (its collectState()). */
export function itemFromDesign(design) {
  const frame = (design && design.frame) || {};
  return {
    sizeMM: Math.round(+frame.modelMM || 0),
    route: !!(design && design.route),
    frame: !!frame.show,
    icons: Math.max(0, Math.min(50, ((design && design.icons) || []).length)),
    scheme: (design && design.print && design.print.on && design.print.scheme) || "solid",
    staples: staplesFor(frame),
  };
}

/* One model's bill: the size, then each extra. Throws on anything not on the list. */
export function priceItem(item, pricing = PRICING) {
  if (item.icons > pricing.maxIcons) throw new Error("A model can carry up to " + pricing.maxIcons + " icons.");
  const size = pricing.sizes[item.sizeMM];
  if (!size) throw new Error("That printed size isn't on the price list.");
  const lines = [{ key: "size", label: size.name + " (" + size.dims + ")", unit: size.price, qty: 1, amount: size.price }];
  const add = (key, on, qty = 1) => {
    if (!on || qty < 1) return;
    const x = pricing.extras[key];
    lines.push({ key, label: x.label, unit: x.price, qty, amount: x.price * qty });
  };
  add("route", item.route);
  add("frame", item.frame);
  add("icon", item.icons > 0, item.icons);
  // the colours: priced by the scheme's own count from this list, never by what the browser says
  const nCol = pricing.schemeColours[item.scheme || "solid"];
  if (nCol == null) throw new Error("That colour scheme isn't on the price list.");
  const col = pricing.colours[nCol];
  if (col && col.price > 0) lines.push({ key: "colours", label: col.label, unit: col.price, qty: 1, amount: col.price });
  const extras = [item.route && "route", item.frame && "frame",
                  item.icons > 0 && (item.icons + (item.icons === 1 ? " icon" : " icons")),
                  col && col.short].filter(Boolean);
  return { size, lines, extras, subtotal: lines.reduce((t, l) => t + l.amount, 0) };
}

/* What a colour scheme adds to a model (0 for one colour). */
export const schemePrice = (scheme, pricing = PRICING) => {
  const n = pricing.schemeColours[scheme]; return n == null ? null : (pricing.colours[n] || { price: 0 }).price;
};

/* (1 Dec) How a delivery option is named in a sentence or a bill's line: "UK standard" reads "UK standard
   delivery", but a name that already says what it is ("Royal Mail Tracked 48", "Next-day courier",
   "Collection") is left as it is. */
export function deliveryName(label) {
  const t = String(label || "").trim();
  return /deliver|post|courier|collect|royal mail|parcel|dpd|dhl|ups|fedex|evri|hermes|tracked|shipping/i.test(t) ? t : t + " delivery";
}

/* A whole cart: every model, one delivery, the total. */
export function priceCart(items, shipping, pricing = PRICING) {
  if (!items.length) throw new Error("The basket is empty.");
  if (items.length > pricing.maxItems) throw new Error("That's more models than one order can hold.");
  const ship = pricing.shipping.find((s) => s.id === shipping);
  if (!ship) throw new Error("That delivery option isn't on the price list.");
  const priced = items.map((it) => priceItem(it, pricing));
  const subtotal = priced.reduce((t, p) => t + p.subtotal, 0);
  const free = freeDeliveryFor(subtotal, pricing);
  const sh = free.applies && free.shippingId === ship.id ? { ...ship, price: 0, free: true } : ship;
  return { currency: pricing.currency, items: priced, shipping: sh, subtotal, total: subtotal + sh.price, freeDelivery: free };
}

/* Free delivery over a set spend (set on the admin page): whether the models alone reach it, and if
   not, how much more would. Off unless the price list carries a freeDelivery rule. */
export function freeDeliveryFor(subtotal, pricing = PRICING) {
  const f = pricing.freeDelivery;
  if (!f || !(f.threshold >= 0)) return { on: false, applies: false, remaining: null, shippingId: null, threshold: null };
  const applies = subtotal >= f.threshold;
  return { on: true, applies, remaining: applies ? 0 : f.threshold - subtotal, shippingId: f.shippingId, threshold: f.threshold };
}

export const money = (pence, currency = "gbp") =>
  new Intl.NumberFormat("en-GB", { style: "currency", currency: currency.toUpperCase() }).format(pence / 100);

/* The cart itself lives in the browser (localStorage), so it survives going back to the homepage,
   closing the tab, and coming back later. Each entry is a model already saved on the server. */
export const CART_KEY = "misogimodel.cart.v1";
export function readCart() {
  try { const c = JSON.parse(localStorage.getItem(CART_KEY) || "null"); if (c && Array.isArray(c.items)) return c; }
  catch (e) { /* storage off or spoilt: start empty */ }
  return { items: [], shipping: null };
}
export function writeCart(cart) {
  try { localStorage.setItem(CART_KEY, JSON.stringify(cart)); } catch (e) { return false; }
  try { window.dispatchEvent(new Event("misogimodel:cart")); } catch (e) { /* not in a page */ }
  return true;
}
