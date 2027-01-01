/* misogimodel orders, run by Cloudflare Pages Functions under /api/.

   The flow:
     Add to cart (studio), once per model:
       POST /api/items                     the design. Priced here, from order-pricing.js, never taken
                                           from the browser. Returns an item id and an upload token.
       PUT  /api/items/:id/model?token=    the print file (a zip holding the 3MF, each colour its own part), streamed into storage.
       PUT  /api/items/:id/preview?token=  a picture of the model.
     Checkout (cart page), once for the whole cart:
       POST /api/checkout                  { items: [{ id, token }], shipping, updates }. Gives the order its number
                                           (MM- and five characters, at random). Every item is checked and
                                           priced again; a Stripe Checkout page (address, payment) is
                                           opened for the lot and its address handed back.
     Newsletter:
       GET  /api/newsletter                { turnstile: site key or null }: whether the sign-up box shows the bot check.
       POST /api/newsletter                { email, firstName?, turnstile? }. Adds the address to Resend's contacts; the first
                                           time, emails them a welcome and you a note.
     Unsubscribing:
       GET  /api/unsubscribe?email=&token= a page asking them to confirm; POST (its button, or a mail
                                           app's one-tap unsubscribe) takes the address off the list.
     Contact page:
       POST /api/contact                   { name, email, topic, order?, message }. Emails it to you, with
                                           Reply going straight back to the sender, and sends the sender a
                                           short "we've got your message" note. Nothing is stored.
     Paid:
       POST /api/stripe-webhook            Stripe saying the payment went through. One email goes to
                                           you listing every model, each with its print file attached.

   Files are only ever streamed, never read here: the free plan allows about 10 ms of work per
   request, which a model of tens of megabytes would blow through. That is also why the email asks
   Resend to fetch each attachment from a private signed link rather than being handed it. On Preview, which sits
   behind Cloudflare Access, /api/items needs a Bypass in Access for that to work (see the README).

   Settings (Cloudflare Pages → Settings → Variables and Secrets, and Bindings):
     ORDERS                 R2 bucket binding where items and orders are kept
     STRIPE_SECRET_KEY      sk_test_… while testing, sk_live_… when taking real money
     STRIPE_WEBHOOK_SECRET  whsec_… from the webhook endpoint you add in Stripe
     RESEND_API_KEY         re_… from Resend
     ORDER_SECRET           any long random string; signs the upload and download links
     ORDER_EMAIL_TO         where orders are sent (you)
     ORDER_EMAIL_FROM       optional; defaults to misogimodel orders <orders@send.misogimodel.com>
     CONTACT_EMAIL_FROM     optional; defaults to misogimodel contact <contact@send.misogimodel.com>
                            (the contact page uses RESEND_API_KEY and ORDER_EMAIL_TO too)
     RESEND_CONTACTS_KEY    a full-access Resend key, used only to add newsletter sign-ups
     NEWSLETTER_SEGMENT_ID  optional; a Resend segment to put sign-ups in (they are kept as contacts either way)
     NEWS_EMAIL_FROM        optional; defaults to misogimodel <hello@send.misogimodel.com>. A first-time
                            sign-up gets a welcome from it, and you a note (with RESEND_API_KEY and
                            ORDER_EMAIL_TO), each from a Resend template you can edit there
     NEWS_WELCOME_TEMPLATE  optional; the welcome's template, default welcome-card
     NEWS_NOTE_TEMPLATE     optional; the note's template, default signup-note-card
     TURNSTILE_SITE_KEY     optional, with TURNSTILE_SECRET: Cloudflare Turnstile on the newsletter box, an
     TURNSTILE_SECRET       invisible check that a person, not a bot, is signing up. The site key isn't secret
                            (the page is given it); the secret key is. Without both, sign-ups work as before.
     ACCESS_TEAM_DOMAIN     the admin page's lock: your Cloudflare Zero Trust team domain, e.g. you.cloudflareaccess.com
     ACCESS_AUD             and the Access application's Audience (AUD) tag. Without both, every admin
                            request is refused. Neither is secret.
     ADMIN_EMAIL            optional; more addresses that may use the admin page, separated by commas
                            (ORDER_EMAIL_TO always can). Each must also be allowed in the Access policy.

   Settings (the admin page, /admin):
       GET  /api/settings                  what's on offer, for the studio and basket: only colours and options
                                           switched on, and the prices. Anyone can read it.
       GET  /api/admin/settings            everything, this site's and the other's, and which sections match.
       PUT  /api/admin/settings            { settings } saves this site's.
       POST /api/admin/copy                { section } (or "all"): Live only, copies that section from Preview.
       POST /api/admin/test-email          { email }: a test of one email, to you alone.
       POST /api/admin/parts-file          (1 Jan) { pins, staples }: a print file of that many, emailed to you.
       GET  /api/admin/history             the history of saves and copies, newest first (?before=<key> for more).
       GET  /api/admin/orders/<id>/files   an order's print-file links, for /admin/combine/ to join in the browser.
       GET  /api/admin/orders              (4 Dec) paid orders, newest first, for the Orders tab.
       POST /api/admin/orders/<id>/step    { step }: To print, Printing, Printed, Packed or Cancelled (the sheet follows).
       POST /api/admin/orders/<id>/posted  { carrier, tracking, link, other, email }: marks it posted, once, and
                                           (unless email is false) sends the customer the "on its way" email.
       POST /api/basket-check              { items: [{ id, token }] } -> which models hold something switched off
                                           since they went in the basket (and so can't be checked out).
     The admin ones need Cloudflare Access's signed pass for ADMIN_EMAIL, checked here as well as at the door. */
import { PRICING, itemFromDesign, priceItem, priceCart, money, staplesFor, deliveryName } from "../../order-pricing.js";
import { partsFile3MF, PARTS_MAX } from "../../parts-file.js";
import { DEFAULT_SETTINGS, SECTIONS, sanitise, publicView, applyToPricing, sameSections, copySections, unavailableIn, checkSettings, emailSetting, emailWords, EMAILS, describeChanges } from "../../site-settings.js";

const MAX_MODEL = 80 * 1024 * 1024, MAX_PREVIEW = 3 * 1024 * 1024;
/* How much print file goes into one email as attachments. An attachment travels base64-encoded, a
   third bigger, and Gmail turns away any email over 25 MB (Outlook.com 20 MB) as a whole: the 28 MB
   once allowed here, fine for Resend, made a 20 MB file bounce. 14 MB of files is under 19 MB as sent,
   with room for the rest of the email. A model that doesn't fit is still in the email, as a download link. */
export const EMAIL_ATTACH_BUDGET = 14 * 1024 * 1024;
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const fail = (status, message) => json({ error: message }, status);
const ID = /^[0-9a-f-]{36}$/;

/* Newsletter sign-up. Needs only RESEND_CONTACTS_KEY, so it works before ordering is switched on.
   It is a key of its own: adding contacts needs a full-access Resend key, and the order emails
   keep their sending-only one.
   A hidden "website" box catches bots: a person never sees it, a bot fills every box it finds.
   (29 Nov) Also turned away: addresses at the domains kept for examples and testing, which can never
   receive mail (a scanner signed up victim-…@example.com; its welcome email would only bounce, and
   bounces count against the sending address), and, once TURNSTILE_SECRET is set, any sign-up
   without a good Turnstile token from the page. */
const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[a-z]{2,24}$/i;
const NO_MAIL = /@(?:[^@]+\.)?(?:example\.(?:com|net|org)|[^@.]+\.(?:test|invalid|example|localhost))$|@(?:[^@]+\.)?(?:test|invalid|example|localhost)$/i;
const looksReal = (email) => !NO_MAIL.test(email);
async function turnstileOk(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return true;                     // not set up: sign-ups work as before
  if (!token || typeof token !== "string" || token.length > 2048) return false;
  try {
    const form = new FormData(); form.append("secret", env.TURNSTILE_SECRET); form.append("response", token);
    if (ip) form.append("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const v = await r.json().catch(() => ({}));
    return !!(r.ok && v && v.success === true);
  } catch (e) { return false; }
}
async function newsletter(request, env) {
  if (!env.RESEND_CONTACTS_KEY) return fail(503, "Newsletter sign-up isn't switched on just yet");
  let body;
  try { body = await request.json(); } catch (e) { return fail(400, "That didn't come through properly."); }
  if (body && body.website) return json({ ok: true });  // a bot: thank it, keep nothing
  const email = String((body && body.email) || "").trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email) || !looksReal(email)) return fail(400, "That email address doesn't look quite right.");
  if (!(await turnstileOk(env, body && body.turnstile, request.headers.get("CF-Connecting-IP"))))
    return fail(403, "We couldn't check you're not a robot. Please reload the page and try again.");
  const added = await addContact(env, email, body && body.firstName, "newsletter");
  if (!added) return fail(502, "We couldn't sign you up just now. Please try again in a little while.");
  if (added === "new") await signupEmails(env, email, body && body.firstName, new URL(request.url).origin, "website");
  return json({ ok: true });
}
/* A first-time sign-up gets a short welcome, and you get a one-line note saying who joined. Both go
   with the sending key (RESEND_API_KEY), and either is simply skipped if it isn't set or Resend says
   no: the person is on the list either way, so they are still told it worked. Someone already on the
   list gets neither, so the box can't be used to send the welcome to the same inbox again and again.

   Their look and wording live in Resend, as two templates you can edit there (Templates →
   "Welcome (card)" and "New sign-up note (card)", aliases welcome-card and signup-note-card; 2 Dec:
   the card layout, which replaced newsletter-welcome and newsletter-signup-note). Both also get DATE.
   The site fills in GREETING ("Hi Sam," or "Hi,"), UNSUBSCRIBE_URL (their own unsubscribe link, for
   the welcome's button), SIGNUP_EMAIL, SIGNUP_NAME (" (Sam)" or nothing), SIGNUP_SOURCE ("the
   website", or "checkout, with an order" for a buyer who left the box ticked) and SUBSCRIBER_COUNT
   (how many are on the list and still subscribed, the new one included);
   the subject comes from the template. If a template is missing or unpublished, the plain built-in
   version below goes instead, so a sign-up is never left without its emails. */
/* ---- (2 Dec) Every email in one layout, a receipt card: the logo, then a white card whose coloured band
   says who it's for. Orange: to a customer. Navy (the site's blue): to you. Everything passed in is
   HTML already: escape what came from anyone else before it gets here. ---- */
const MAIL_FONT = "Archivo,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif", MAIL_INK = "#14181D", MAIL_MUTED = "#5B6470", MAIL_LINE = "#E6E2DA", MAIL_STONE = "#F4F1EA";
export const MAIL_TONES = { customer: { band: "#E4572E", kick: "#FFE6DC", bg: "topo.jpg" }, you: { band: "#0E1828", kick: "#9FB3CC", bg: "topo-blue.jpg" } };
// the live site's, so they show from Preview too. (2 Dec) The logo is see-through, 30% bigger (195 px), its
// mountain standing on the card's band; behind the card, the footer's contour lines in orange (repeats down;
// an app that won't show background pictures, like desktop Outlook, keeps the plain cream)
// (2 Dec, later) the lines in the band's colour (orange to customers, blue to you), drawn at 1.5x so they're sharp,
// 15% fainter; shown 1600 px wide (an app that can't size backgrounds shows them a little larger, still sharp)
const EMAIL_LOGO = "https://misogimodel.com/images/email/logo-clear.png", EMAIL_IMG = "https://misogimodel.com/images/email/", LOGO_W = 195;
export const mailDate = (when) => new Date(when || Date.now()).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
export function cardEmail({ tone, kicker, date, title, body, footer, preheader = "" }) {
  const F = MAIL_FONT, t = MAIL_TONES[tone] || MAIL_TONES.customer, bg = EMAIL_IMG + t.bg, bgCss = `${MAIL_STONE};background-image:url(${bg});background-position:center top;background-size:1600px auto;background-repeat:repeat-y`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="format-detection" content="telephone=no,address=no,email=no,date=no"><title>${title}</title><link href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,100..900&display=swap" rel="stylesheet">
<style>a[x-apple-data-detectors]{color:inherit!important;text-decoration:none!important}@media (max-width:620px){.wrap{width:100%!important}.pad{padding-left:20px!important;padding-right:20px!important}.pic{width:96px!important}.half{display:block!important;width:100%!important;padding-bottom:14px!important}}</style></head>
<body style="margin:0;padding:0;background-color:${bgCss}">${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${preheader}</div>` : ""}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" background="${bg}" style="background-color:${bgCss}" bgcolor="${MAIL_STONE}"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px">
<tr><td align="center" style="padding:0;line-height:0;font-size:0"><a href="https://misogimodel.com"><img src="${EMAIL_LOGO}" width="${LOGO_W}" alt="Misogi Model" style="width:${LOGO_W}px;height:auto;display:block;border:0"></a></td></tr>
<tr><td bgcolor="#ffffff" style="background:#ffffff;border-radius:16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td class="pad" bgcolor="${t.band}" style="background:${t.band};padding:22px 32px;border-radius:16px 16px 0 0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 4px"><tr><td style="font:600 13px/18px ${F};color:${t.kick}">${kicker}</td><td style="text-align:right;font:600 13px/18px ${F};color:${t.kick};white-space:nowrap">${date || ""}</td></tr></table>
<h1 style="margin:0;font:800 28px/32px ${F};font-stretch:75%;color:#ffffff">${title}</h1></td></tr>
<tr><td class="pad" style="padding:22px 32px 26px;font:400 15px/24px ${F};color:${MAIL_INK}">${body}</td></tr>
<tr><td class="pad" style="padding:22px 32px 28px;border-top:1px solid ${MAIL_LINE};font:400 13px/20px ${F};color:${MAIL_MUTED}">${footer}</td></tr>
</table></td></tr></table></td></tr></table></body></html>`;
}
// (4 Dec) Gmail links anything that looks like an address to Google Maps: an invisible break before each
// space stops it seeing one, and the line looks and reads the same
export const plainAddr = (line) => esc(line).replace(/ /g, "&#8204; ");
const mailP = (html, last) => `<p style="margin:0 0 ${last ? 0 : 14}px;font:400 15px/24px ${MAIL_FONT};color:${MAIL_INK}">${html}</p>`;
const mailLabel = (s) => `<b style="display:block;font:700 14px/21px ${MAIL_FONT};color:${MAIL_INK}">${s}</b>`;
const mailMuted = (s) => `<span style="color:${MAIL_MUTED}">${s}</span>`;
const mailTwo = (a, b) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 6px"><tr>
<td class="half" width="50%" style="vertical-align:top;font:400 14px/21px ${MAIL_FONT};color:${MAIL_INK};padding-right:12px">${a}</td>
<td class="half" width="50%" style="vertical-align:top;font:400 14px/21px ${MAIL_FONT};color:${MAIL_INK}">${b}</td></tr></table>`;
const YOU_FOOT = "Sent to you by misogimodel.com. Switch it off, or add copies, on the admin page under Emails.";
const custFoot = (before = "", after = "") => `${before}Misogi Model&nbsp;&nbsp; <a href="https://misogimodel.com" style="color:${MAIL_INK}">misogimodel.com</a>${after}`;
/* (16 Dec) The wording from the admin page's Emails tab, with its {fill-ins} put in. A fill-in with
   nothing to put (no first name, say) takes its comma and space with it; a sentence whose fill-in is
   empty is left out. fillText is for subjects and plain text; fillHtml escapes the words first, keeps
   line breaks, and makes {contact page} the contact page's link. */
const CONTACT_URL = "https://misogimodel.com/contact/";
export function fillText(t, vals) {
  let out = String(t || "");
  const empty = Object.keys(vals).filter((k) => !String(vals[k] == null ? "" : vals[k]).trim());
  if (empty.length) {   // a sentence built round an empty fill-in goes; a name just drops out with its comma
    const named = new RegExp(",?[ \\t]*\\{(" + empty.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")\\}", "gi");
    out = out.split(/(?<=[.!?])\s+/).filter((sen) => { const m = sen.match(/\{[^}]+\}/g) || [];
      const left = m.filter((x) => empty.includes(x.slice(1, -1).toLowerCase()));
      return !left.length || /,\s*\{/.test(sen) || left.some((x) => /first name|name/.test(x)); }).join(" ").replace(named, "");
  }
  return out.replace(/\{([^}]+)\}/g, (m, k) => { const key = k.toLowerCase(); return key in vals ? String(vals[key] == null ? "" : vals[key]) : key === "contact page" ? "contact page (" + CONTACT_URL + ")" : m; })
    .replace(/[ \t]+([,.!?])/g, "$1").replace(/[ \t]{2,}/g, " ").trim();
}
export function fillHtml(t, vals) {
  const mark = "\u0000CP\u0000";
  return esc(fillText(String(t || "").replace(/\{contact page\}/gi, mark), { ...vals })).replace(/&#39;/g, "'").replace(/\n/g, "<br>")   // an apostrophe is safe in text
    .split(esc(mark)).join(`<a href="${CONTACT_URL}" style="color:${MAIL_INK}">contact page</a>`);
}

/* The plain built-in welcome and sign-up note, used when the Resend template isn't there (and for tests).
   (2 Dec) In the card layout; the Resend templates welcome-card and signup-note-card are the same design. */
function welcomePlain(first, unsub, date = mailDate()) {
  const hi = first ? "Hi " + esc(first) + "," : "Hi,";
  return { subject: "You're on the list",
    html: cardEmail({ tone: "customer", kicker: "Mailing list", date: esc(date), title: hi + " you're on the list.",
      body: mailP("Thanks for joining the Misogi Model list. You'll be the first to hear about new products, deals and updates.") + mailP("If you didn't sign up, or change your mind, you can unsubscribe at any time.", true),
      footer: custFoot("", `<br><br><a href="${esc(unsub)}" style="color:${MAIL_MUTED}">Unsubscribe</a>`) }),
    text: "Hi" + (first ? " " + first : "") + ", you're on the list.\n\nThanks for joining the Misogi Model list. You'll be the first to hear about new products, deals and updates.\n\nIf you didn't sign up, or change your mind, you can unsubscribe at any time:\n" + unsub + "\n\nMisogi Model  misogimodel.com" };
}
function signupNotePlain(email, first, source, count, date = mailDate()) {
  const where = source === "checkout" ? "checkout, with an order" : "the website";
  return { subject: "New sign-up: " + email + (source === "checkout" ? " (at checkout)" : ""),
    html: cardEmail({ tone: "you", kicker: "Mailing list", date: esc(date), title: "New sign-up: " + esc(email),
      body: mailTwo(mailLabel("Who") + esc(email) + (first ? " (" + esc(first) + ")" : ""), mailLabel("Where") + "From " + where)
        + (count ? mailP("Active subscribers now: <b style=\"font-size:20px\">" + esc(count) + "</b>", true) : ""),
      footer: "Everyone on the list is under Audience → Contacts in Resend.<br><br>" + YOU_FOOT }),
    text: email + (first ? " (" + first + ")" : "") + " has joined the mailing list from " + where + ".\n\n" + (count ? "Active subscribers now: " + count + "\n\n" : "") + "Everyone on the list is under Audience → Contacts in Resend." };
}
/* Copies, as the admin page's Emails section sets them: cc on an email to you, bcc on one to a customer. */
const copies = (e, toYou) => (e && e.copy && e.copy.length ? (toYou ? { cc: e.copy } : { bcc: e.copy }) : {});
/* (16 Dec) Where a reply goes: every email is sent from a send.misogimodel.com address, which can't receive,
   so a reply goes to the shop's own inbox (REPLY_TO_EMAIL in Cloudflare, else scott@misogimodel.com).
   The two emails to you about someone else (a new order, a contact message) reply to that person instead. */
export const replyTo = (env) => { const a = String((env && env.REPLY_TO_EMAIL) || "").trim(); return EMAIL.test(a) ? a : "scott@misogimodel.com"; };
const resendPost = (env, msg) => fetch("https://api.resend.com/emails", {
  method: "POST", headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ ...msg, reply_to: msg.reply_to || replyTo(env) }) });
// a template first; if Resend turns it down, the built-in version
async function sendTemplated(env, head, template, plain, what) {
  try {
    const t = await resendPost(env, { ...head, template });
    if (t.ok) return true;
    console.log("email: the " + what + " template wasn't used, Resend said " + t.status + "; sending the plain one");
    const r = await resendPost(env, { ...head, ...plain });
    if (!r.ok) console.log("email: the " + what + " wasn't sent, Resend said " + r.status);
    return r.ok;
  } catch (e) { console.log("email: the " + what + " wasn't sent"); return false; }
}
async function signupEmails(env, email, firstName, origin, source) {
  if (!env.RESEND_API_KEY) return;
  const settings = await loadSettings(env, siteOf(origin)), welcome = emailSetting(settings, "welcome"), note = emailSetting(settings, "signupNote");
  if (!welcome.on && !(note.on && env.ORDER_EMAIL_TO)) return;     // both switched off on the admin page
  const unsub = await unsubscribeLink(env, origin, email);
  // the first name as typed, cut down to plain text: no markup, and & written as "and" (the templates print it as is)
  const first = String(firstName || "").replace(/[<>"\u0000-\u001f]/g, "").replace(/&/g, " and ").replace(/\s+/g, " ").trim().slice(0, 60);
  const from = env.NEWS_EMAIL_FROM || "misogimodel <hello@send.misogimodel.com>";
  const where = source === "checkout" ? "checkout, with an order" : "the website";
  const jobs = [];
  // the unsubscribe link also goes in the headers, so mail apps can show their own one-tap button
  if (welcome.on) jobs.push(sendTemplated(env, { from, to: [email], ...copies(welcome, false), reply_to: replyTo(env),
      headers: { "List-Unsubscribe": "<" + unsub + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } },
    { id: env.NEWS_WELCOME_TEMPLATE || "welcome-card", variables: { GREETING: first ? "Hi " + first + "," : "Hi,", UNSUBSCRIBE_URL: unsub, DATE: mailDate() } },
    welcomePlain(first, unsub), "welcome"));
  if (note.on && env.ORDER_EMAIL_TO) {
    const count = await countSubscribers(env);
    jobs.push(sendTemplated(env, { from, to: [env.ORDER_EMAIL_TO], ...copies(note, true) },
      { id: env.NEWS_NOTE_TEMPLATE || "signup-note-card",
        variables: { SIGNUP_EMAIL: email, SIGNUP_NAME: first ? " (" + first + ")" : "", SIGNUP_SOURCE: where, DATE: mailDate(), ...(count ? { SUBSCRIBER_COUNT: count } : {}) } },
      signupNotePlain(email, first, source, count), "note to you"));
  }
  await Promise.all(jobs);
}
/* One address onto the mailing list in Resend (the newsletter box, and buyers who left the box at
   checkout ticked). Returns "new" if it has just joined (or rejoined after unsubscribing), "existing"
   if it was on the list already, and false if Resend said no.
   Resend quietly accepts an address it already has as if it were new, so it is looked up first:
   that is what keeps a second sign-up from getting a second welcome. If the look-up itself fails,
   the address is still added but counted as "existing", so no email goes out on a guess. */
async function addContact(env, email, firstName, why) {
  const auth = { authorization: "Bearer " + env.RESEND_CONTACTS_KEY, "content-type": "application/json" };
  const at = "https://api.resend.com/contacts/" + encodeURIComponent(email);
  // a first name, if there is one: plain text, kept short, nothing that could pass for markup
  const first = String(firstName || "").replace(/[<>"\u0000-\u001f]/g, "").trim().slice(0, 60);
  let was = null, known = false;
  try {
    const g = await fetch(at, { method: "GET", headers: auth });
    if (g.ok) { was = await g.json().catch(() => ({})); known = true; }
    else if (g.status === 404) known = true;
  } catch (e) { /* couldn't look: carry on and add it, but send nothing */ }
  if (was && !was.unsubscribed) return "existing";               // already on the list: nothing to do
  if (was) {                                                      // unsubscribed before, signing up again
    const u = await fetch(at, { method: "PATCH", headers: auth, body: JSON.stringify({ unsubscribed: false, ...(first ? { first_name: first } : {}) }) });
    if (u.ok) return "new";
    console.log(why + ": Resend said " + u.status + " to signing up again");
    return false;
  }
  const contact = { email, unsubscribed: false };
  if (first) contact.first_name = first;
  if (env.NEWSLETTER_SEGMENT_ID) contact.segments = [{ id: env.NEWSLETTER_SEGMENT_ID }];
  const r = await fetch("https://api.resend.com/contacts", { method: "POST", headers: auth, body: JSON.stringify(contact) });
  if (r.ok) return known ? "new" : "existing";
  const said = await r.text().catch(() => "");
  if (r.status === 409 || /already exists/i.test(said)) return "existing";   // on the list before: still fine
  console.log(why + ": Resend said " + r.status + " " + said.slice(0, 200));
  return false;
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function sameText(a, b) {                              // compares without stopping at the first difference
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const uploadToken = (env, id) => hmac(env.ORDER_SECRET, id + ":upload");
const modelKey = (env, id) => hmac(env.ORDER_SECRET, id + ":model");
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function readJSON(env, key) {
  const obj = await env.ORDERS.get(key);
  return obj ? JSON.parse(await obj.text()) : null;
}
const writeJSON = (env, key, data) =>
  env.ORDERS.put(key, JSON.stringify(data), { httpMetadata: { contentType: "application/json" } });
const itemKey = (id) => "items/" + id + "/item.json";
const orderKey = (id) => "orders/" + id + ".json";
/* The order number customers see: MM- and five letters and digits, picked at random so it says
   nothing about how many orders there have been. Letters and digits that are easily mixed up
   (0 and O, 1, I and L) are left out, so it can be read out or typed in without mistakes. Each one
   is noted in storage against its order, so an order can be found from the number someone quotes,
   and no number is ever given out twice. */
const ORDER_CHARS = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const numberKey = (no) => "order-numbers/" + no + ".json";
export function randomOrderNumber() {
  let out = "";
  while (out.length < 5) {
    for (const b of crypto.getRandomValues(new Uint8Array(8)))   // only values that share out evenly, so every character is as likely
      if (b < 248 && out.length < 5) out += ORDER_CHARS[b % 31];
  }
  return "MM-" + out;
}
export async function newOrderNumber(env, orderId) {
  for (let i = 0; i < 6; i++) {
    const no = randomOrderNumber();
    if (await env.ORDERS.head(numberKey(no))) continue;          // already given out: pick another
    await writeJSON(env, numberKey(no), { order: orderId, created: new Date().toISOString() });
    return no;
  }
  throw new Error("couldn't pick a free order number");
}

/* Stripe's API takes form fields, nested with brackets: shipping_options[0][shipping_rate_data][type]. */
function formBody(obj, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? prefix + "[" + k + "]" : k;
    if (typeof v === "object") formBody(v, key, out); else out.append(key, String(v));
  }
  return out;
}
async function stripe(env, path, body) {
  const r = await fetch("https://api.stripe.com/v1/" + path, {
    method: "POST",
    headers: { authorization: "Bearer " + env.STRIPE_SECRET_KEY, "content-type": "application/x-www-form-urlencoded" },
    body: formBody(body).toString(),
  });
  const data = await r.json();
  if (!r.ok) throw new Error((data.error && data.error.message) || "Stripe refused the request");
  return data;
}

/* Stripe signs each webhook: "t=<time>,v1=<HMAC of `${t}.${body}`>". Anything unsigned, signed with
   another secret, or more than five minutes old is turned away. */
export async function verifyStripe(secret, header, raw, now = Date.now()) {
  if (!secret || !header) return false;
  let t = null; const v1 = [];
  for (const p of header.split(",")) { const [k, v] = p.split("="); if (k === "t") t = v; if (k === "v1") v1.push(v); }
  if (!t || !v1.length || Math.abs(now / 1000 - +t) > 300) return false;
  const want = await hmac(secret, t + "." + raw);
  return v1.some((s) => sameText(s, want));
}

/* ---- a model put in a cart ---- */
async function createItem(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return fail(400, "The model didn't come through properly."); }
  const design = body && body.design;
  if (!design || typeof design !== "object") return fail(400, "There was no design.");
  const item = itemFromDesign(design);
  const view = await viewFor(env, request), P = await pricingFor(env, request, view);
  let price;
  try { price = priceItem(item, P); } catch (e) { return fail(400, e.message); }
  // anything else switched off on the admin page since the studio was opened can't be ordered either
  const gone = unavailableIn(design, view);
  if (gone.length) return json({ error: gone.join(" "), unavailable: gone }, 409);
  const id = crypto.randomUUID();
  const link = typeof body.link === "string" && body.link.length < 20000 ? body.link : "";
  await writeJSON(env, itemKey(id), { id, created: new Date().toISOString(), status: "open", item, price, design, link,
                                      name: String((design.sel && design.sel.name) || "").slice(0, 120) });
  return json({ id, token: await uploadToken(env, id), price });
}
async function upload(request, env, id, what) {
  const max = what === "model" ? MAX_MODEL : MAX_PREVIEW;
  const size = +(request.headers.get("content-length") || 0);
  if (!size) return fail(411, "The upload had no size.");
  if (size > max) return fail(413, "That file is too large.");
  const item = await readJSON(env, itemKey(id));
  if (!item || item.status !== "open") return fail(404, "No open model with that number.");
  const key = what === "model" ? "model.zip" : "preview.jpg";
  await env.ORDERS.put("items/" + id + "/" + key, request.body,
                       { httpMetadata: { contentType: what === "model" ? "application/zip" : "image/jpeg" } });
  return json({ ok: true });
}

/* ---- checkout: the whole cart, one Stripe page ---- */
/* The basket page asks, when it opens, whether anything in it has been switched off since it went in. */
async function basketCheck(request, env) {
  let body; try { body = await request.json(); } catch (e) { return fail(400, "The basket didn't come through properly."); }
  const list = (Array.isArray(body && body.items) ? body.items : []).slice(0, 50), view = await viewFor(env, request), out = [];
  for (const it of list) {
    const id = String((it && it.id) || "");
    if (!ID.test(id) || !sameText(String(it.token || ""), await uploadToken(env, id))) continue;
    const rec = await readJSON(env, itemKey(id));
    if (rec) out.push({ id, problems: unavailableIn(rec.design, view) });
  }
  return json({ items: out });
}

async function checkout(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return fail(400, "The basket didn't come through properly."); }
  const list = Array.isArray(body && body.items) ? body.items : [];
  if (!list.length) return fail(400, "The basket is empty.");
  const view = await viewFor(env, request), P = await pricingFor(env, request, view);
  if (list.length > P.maxItems) return fail(400, "That's more models than one order can hold.");
  const items = [];
  for (const it of list) {
    const id = String((it && it.id) || "");
    if (!ID.test(id) || !sameText(String(it.token || ""), await uploadToken(env, id))) return fail(403, "One of the models in the basket isn't valid.");
    const rec = await readJSON(env, itemKey(id));
    if (!rec || rec.status !== "open") return fail(409, "One of the models in the basket has already been ordered or has expired. Please remove it and add it again.");
    if (!(await env.ORDERS.head("items/" + id + "/model.zip"))) return fail(409, "One of the models in the basket is missing its print file. Please remove it and add it again.");
    items.push(rec);
  }
  // anything switched off since it went in the basket: named model by model, so the basket can show which
  const flagged = items.map((rec) => ({ id: rec.id, problems: unavailableIn(rec.design, view) })).filter((x) => x.problems.length);
  if (flagged.length) return json({ error: "Something in your basket isn't available at the moment. Please change it in the studio, or remove it.", unavailable: flagged }, 409);
  let price;
  try { price = priceCart(items.map((r) => r.item), body.shipping, P); } catch (e) { return fail(400, e.message); }
  const origin = new URL(request.url).origin, ship = price.shipping, orderId = crypto.randomUUID();
  const updates = body.updates === true;       // the "send me updates" box on the basket page (ticked unless they untick it)
  // (2 Dec) what the basket calls each model ("Matterhorn", "Custom Model 2"), for the customer's confirmation:
  // plain words only, short; anything else falls back to the place's name
  const names = list.map((it, i) => cleanName(it && it.name) || items[i].name || "Model " + (i + 1));
  let number;
  try { number = await newOrderNumber(env, orderId); } catch (e) { return fail(503, "Checkout isn't available just this moment. Please try again."); }
  const line_items = [];
  for (let i = 0; i < items.length; i++) {
    const rec = items[i], p = price.items[i];
    const pic = await env.ORDERS.head("items/" + rec.id + "/preview.jpg");
    line_items.push({ quantity: 1, price_data: { currency: price.currency, unit_amount: p.subtotal, product_data: Object.assign(
      { name: p.size.name + (rec.name ? " — " + rec.name : "") },
      { description: p.size.dims + (p.extras.length ? ", with " + p.extras.join(", ") : "") },
      pic ? { images: [origin + "/api/items/" + rec.id + "/preview.jpg"] } : {}) } });
  }
  const session = await stripe(env, "checkout/sessions", {
    mode: "payment",
    client_reference_id: orderId,
    metadata: { order_id: orderId, order_number: number, updates: updates ? "yes" : "no" },
    // the description is what Stripe shows for the payment, and on the customer's receipt
    payment_intent_data: { description: "misogimodel order " + number, metadata: { order_id: orderId, order_number: number } },
    line_items,
    shipping_address_collection: { allowed_countries: PRICING.countries },
    shipping_options: [{ shipping_rate_data: {
      type: "fixed_amount", display_name: ship.label + " (" + ship.note + ")",
      fixed_amount: { amount: ship.price, currency: price.currency },
      delivery_estimate: { minimum: { unit: "business_day", value: ship.days[0] }, maximum: { unit: "business_day", value: ship.days[1] } },
    } }],
    phone_number_collection: { enabled: true },
    success_url: origin + "/thanks/?order=" + orderId + "&no=" + number,
    cancel_url: origin + "/cart/?checkout=cancelled",
  });
  await writeJSON(env, orderKey(orderId), { id: orderId, number, created: new Date().toISOString(), status: "awaiting payment",
                                            items: items.map((r) => r.id), names, price, updates, stripeSession: session.id });
  return json({ url: session.url, order: orderId, number });
}

/* What goes in the box besides the printed pieces, as the print file makes them: a pin for every
   side of a frame (one per join on the Misogi; on the Expedition two per side holding the model and
   one at each join of its frame's pieces, 4 square or 3 hexagon, from 31 Dec), a staple for every wall of a frame on the
   smaller sizes, and eight dowels for the Misogi's four tiles. */
export function looseParts(f) {
  const mm = +(f && f.modelMM), misogi = mm >= 500, expedition = mm >= 250 && !misogi, sides = f && f.outline === "hex" ? 6 : 4;
  const pins = f && f.show ? (expedition ? sides * 2 + (sides === 6 ? 3 : 4) : sides) : 0, staples = staplesFor(f), dowels = misogi ? 8 : 0;
  const out = [];
  if (pins) out.push(pins + " pins");
  if (staples) out.push(staples + " staples");
  if (dowels) out.push(dowels + " dowels");
  return out.length ? out.join(", ") : "None";
}

/* ---- the order sheet: a Google Sheet, through a small script on it (order-sheet.gs). One row a model,
   so each has its own status as it is printed. Every add-on is a column of its own. ---- */
export const SHEET_COLUMNS = ["Order", "Model", "Date", "Site", "Payment", "Customer", "Email", "Phone",
  "Model name", "Size", "Shape", "Frame", "Frame text", "Route", "Icons", "Colours",
  "Model price", "Delivery", "Order total", "Address", "Updates", "Print file", "Studio link", "Status", "Posted", "Carrier", "Tracking no.", "Feedback", "OK to share", "Notes"];
// the preview branch (preview.misogimodel.pages.dev) and Cloudflare's per-upload addresses are a
// label in front of the site's own pages.dev name; misogimodel.com and misogimodel.pages.dev are live
export const siteOf = (origin) => { let h = ""; try { h = new URL(origin).hostname; } catch (e) {}
  return /^[^.]+\.[^.]+\.pages\.dev$/.test(h) || /^(localhost|127\.)/.test(h) ? "Preview" : "Live"; };
/* What to load in the printer, in words: the colour way and its filaments, the route's colour and the
   icons', each with its finish (matte or standard) when the design says. */
const finishWord = (f) => f === "matte" ? "matte" : f === "standard" ? "standard" : "";
const colourWords = (name, hex, finish) => { const bits = [name, finishWord(finish)].filter(Boolean).join(", ");
  return hex ? (bits ? bits + " " : "") + "(" + String(hex).toUpperCase() + ")" : bits; };   // (2 Dec) no "()" when there's no colour
export function coloursLine(d) {
  const pr = d.print || {};
  if (!pr.on || !pr.scheme) return "plain";
  const name = pr.label || pr.scheme, cols = Array.isArray(pr.colours) ? pr.colours.slice(0, pr.count || pr.colours.length) : [];
  return cols.length ? name + ": " + cols.map((c) => String(c).toUpperCase()).join(", ") : name;
}
export function routeLine(d, named) {
  if (!d.route) return "No";
  const rs = d.routeStyle || {};
  return ((named && d.route.name) || "Yes") + (rs.colour ? "\u00a0\u00a0 " + colourWords(rs.colourName, rs.colour, rs.finish) : "");
}
export function iconsLine(d) {
  const list = d.icons || []; if (!list.length) return "0";
  const counts = new Map();
  for (const ic of list) { const k = colourWords(ic.colourName, ic.colour, ic.finish); counts.set(k, (counts.get(k) || 0) + 1); }
  return list.length + ": " + [...counts].map(([k, n]) => (n > 1 ? n + " × " : "") + k).join("; ");
}
export function sheetRow(rec, p, { short, i, n, modelUrl }) {
  const d = rec.design || {}, f = d.frame || {};
  const texts = (f.texts || []).filter((t) => t && t.text).map((t) => t.text);
  return {
    "Order": short, "Model": (i + 1) + " of " + n, "Model name": rec.name || "",
    "Size": p.size.name + " (" + p.size.dims + ")", "Shape": f.outline === "hex" ? "Hexagon" : "Square",
    "Frame": f.show ? "Yes" : "No", "Frame text": f.show ? texts.join("\u00a0\u00a0 ") : "",
    "Route": routeLine(d),
    "Icons": iconsLine(d), "Colours": coloursLine(d),
    "Model price": money(p.subtotal, PRICING.currency), "Print file": modelUrl, "Studio link": rec.link || "", "Status": "To print",
  };
}
/* Sends the rows to the sheet's script: its web address and shared password are Cloudflare secrets
   (ORDER_SHEET_URL, ORDER_SHEET_SECRET). Answers what happened, for the order's record. */
export async function addToOrderSheet(env, rows) {
  if (!rows.length) return "nothing to add";
  if (!env.ORDER_SHEET_URL || !env.ORDER_SHEET_SECRET)
    return "not set up on this deployment: " + [!env.ORDER_SHEET_URL && "ORDER_SHEET_URL", !env.ORDER_SHEET_SECRET && "ORDER_SHEET_SECRET"].filter(Boolean).join(" and ")
         + " missing (add it in Cloudflare, then redeploy)";
  try {
    const r = await fetch(env.ORDER_SHEET_URL, { method: "POST", redirect: "follow", headers: { "content-type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ secret: env.ORDER_SHEET_SECRET, columns: SHEET_COLUMNS, rows }) });
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
    if (r.ok && j && j.ok) return "added " + j.added + (j.added === 1 ? " row" : " rows");
    const why = j && j.error ? "the sheet said: " + j.error
      : /accounts\.google\.com|ServiceLogin|sign in/i.test(t) || r.status === 401 || r.status === 403
        ? "Google asked for a sign-in (deploy the web app with Execute as: Me and Who has access: Anyone)"
        : "HTTP " + r.status + (r.status === 404 ? " (is ORDER_SHEET_URL the web app's /exec address?)" : "");
    console.log("order sheet: " + why); return "failed: " + why;
  } catch (e) { console.log("order sheet: " + e.message); return "failed: " + e.message; }
}

/* (4 Dec) The admin page is the master: when an order's step changes, or it's posted, every row of it on
   the sheet is brought up to date (Status, Posted, Carrier, Tracking no., Feedback). The sheet's script
   needs the "update" part (order-sheet.gs, 4 Dec); an older script just adds nothing. Never holds anything up. */
export async function updateOrderSheet(env, number, fields) {
  if (!env.ORDER_SHEET_URL || !env.ORDER_SHEET_SECRET) return "not set up";
  try {
    const r = await fetch(env.ORDER_SHEET_URL, { method: "POST", redirect: "follow", headers: { "content-type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ secret: env.ORDER_SHEET_SECRET, action: "update", columns: SHEET_COLUMNS, order: number, fields }) });
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
    if (r.ok && j && j.ok && j.updated != null) return "updated " + j.updated + (j.updated === 1 ? " row" : " rows");
    if (r.ok && j && j.ok) return "the sheet's script needs updating (it doesn't know how to update rows yet)";
    return "failed: " + (j && j.error ? j.error : "HTTP " + r.status);
  } catch (e) { return "failed: " + e.message; }
}
/* (15 Dec) The sheet is brought up to date after the admin page has its answer, so a step change or
   Mark as posted doesn't wait the several seconds Google takes. It sends the order as it stands when it
   runs (so a quick second change can't be overtaken by an older one), tries once more if Google doesn't
   answer, and notes how it went on the order's record. */
export async function syncSheet(env, id, pause = 3000) {
  const read = async () => { const o = await readJSON(env, orderKey(id)); return o ? { o, number: o.number || id.slice(0, 8) } : null; };
  let now = await read(); if (!now) return "no such order";
  let res = await updateOrderSheet(env, now.number, sheetFields(now.o));
  if (/^failed/.test(res)) {
    await new Promise((r) => setTimeout(r, pause));
    now = await read(); if (!now) return res;
    res = await updateOrderSheet(env, now.number, sheetFields(now.o));
    if (!/^failed/.test(res)) res += " (on the second try)";
  }
  const o = await readJSON(env, orderKey(id));
  if (o) { o.sheetUpdate = res; o.sheetUpdateAt = new Date().toISOString(); await writeJSON(env, orderKey(id), o); }
  return res;
}
const later = (wait, job) => { if (wait) { wait(job.catch(() => {})); return null; } return job; };   // no waitUntil (a test): just run it
export const STEPS = [["toprint", "To print"], ["printing", "Printing"], ["printed", "Printed"], ["packed", "Packed"], ["posted", "Posted"], ["cancelled", "Cancelled"]];
const stepName = (k) => (STEPS.find((x) => x[0] === k) || STEPS[0])[1];
export const stepOf = (o) => o.posted ? "posted" : STEPS.some((x) => x[0] === o.step && x[0] !== "posted") ? o.step : "toprint";
function sheetFields(o) {
  const ps = o.posted || {};
  return { "Status": stepName(stepOf(o)), "Posted": ps.at ? ps.at.slice(0, 10) : "", "Carrier": ps.name || "", "Tracking no.": ps.number || "",
           ...feedbackCells(o.feedback) };
}
/* (17 Dec) The sheet's Feedback column: the stars and how many photos, then the comment in quotes
   (cut at 300 characters); "Asked 21 Dec, no reply yet" before a reply. "OK to share" is a column of
   its own (Yes or No), so the sheet can be filtered on it. No middle dots: three spaces between parts. */
export function feedbackCells(fb) {
  fb = fb || {};
  if (fb.rating) {
    const r = Math.max(1, Math.min(5, fb.rating | 0)), n = (fb.photos || []).length, c = String(fb.comment || "").replace(/\s+/g, " ").trim();
    return { "Feedback": "★".repeat(r) + "☆".repeat(5 - r) + " " + r + "/5" + (n ? "   " + n + (n === 1 ? " photo" : " photos") : "")
                         + (c ? "\n\u201c" + (c.length > 300 ? c.slice(0, 299).trimEnd() + "…" : c) + "\u201d" : ""),
             "OK to share": fb.share ? "Yes" : "No" };
  }
  if (fb.asked) return { "Feedback": "Asked " + new Date(fb.asked).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" }) + ", no reply yet", "OK to share": "" };
  return { "Feedback": "", "OK to share": "" };
}

/* ---- paid: one email, every model, each with its print file ---- */
/* (2 Dec) One model in your new order email: its picture, name and size, then what to print it with, a
   bold label and the detail beside it, each colour as the admin page has its filament (name, matte or
   standard, colour), then the buttons. The frame's words aren't listed: they're in the print file. */
const capital = (w) => String(w || "").charAt(0).toUpperCase() + String(w || "").slice(1);
export function colourDetail(d, settings) {
  const pr = d.print || {};
  if (!pr.on || !pr.scheme) return ["Plain"];
  const cols = Array.isArray(pr.colours) ? pr.colours.slice(0, pr.count || pr.colours.length) : [];
  const fil = (settings && settings.filaments) || [], way = ((settings && settings.colourWays) || []).find((c) => c.key === pr.scheme);
  const up = (h) => String(h || "").toUpperCase();
  return [pr.label || pr.scheme, ...cols.map((hex, i) => {
    let f = way && fil.find((x) => x.id === way.slots[i]);
    if (!f || up(f.hex) !== up(hex)) f = fil.find((x) => up(x.hex) === up(hex));   // the colour way changed since: go by the colour itself
    return f ? colourWords(f.name, f.hex, f.finish) : up(hex);
  })];
}
export function itemDetail(rec, settings) {
  const d = rec.design || {}, f = d.frame || {};
  const icons = d.icons || [], counts = new Map();
  for (const ic of icons) { const k = colourWords(ic.colourName, ic.colour, ic.finish); counts.set(k, (counts.get(k) || 0) + 1); }
  return [
    ["Area", d.sel ? [d.sel.lat + ", " + d.sel.lng, (d.sel.size / 1000).toFixed(2) + " km square" + (d.sel.rot ? ", turned " + d.sel.rot + "°" : "")] : ["—"]],
    ["Shape", [f.outline === "hex" ? "Hexagon" : "Square"]],
    ["Colours", colourDetail(d, settings)],
    ["Route", d.route ? [d.route.name || "Yes", ...(d.routeStyle && d.routeStyle.colour ? [colourWords(d.routeStyle.colourName, d.routeStyle.colour, d.routeStyle.finish)] : [])] : ["None"]],
    ["Icons", icons.length ? [...counts].map(([k, n]) => k ? n + " × " + k : String(n)) : ["None"]],
    ["Frame", [f.show ? capital(f.colour || "black") : "None"]],
    ["Loose parts", [looseParts(f)]],
  ];
}
function itemBlock(rec, p, origin, modelUrl, settings, last) {
  const F = MAIL_FONT;
  const facts = itemDetail(rec, settings).map(([k, v]) => `<tr><td style="vertical-align:top;padding:3px 12px 3px 0;font:700 13px/19px ${F};color:${MAIL_INK};white-space:nowrap">${esc(k)}</td><td style="vertical-align:top;padding:3px 0;font:400 13px/19px ${F};color:${MAIL_MUTED}">${v.map(esc).join("<br>")}</td></tr>`).join("");
  const button = (href, words, solid) => `<a href="${esc(href)}" style="display:inline-block;margin-left:8px;padding:8px 14px;border-radius:8px;${solid ? "background:" + MAIL_TONES.you.band + ";color:#ffffff" : "border:1px solid " + MAIL_LINE + ";color:" + MAIL_INK};font:600 13px/18px ${F};text-decoration:none">${words}</a>`;
  return `<tr><td style="padding:14px 0;${last ? "border-bottom:1px solid " + MAIL_LINE : ""}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td class="pic" width="140" style="width:140px;vertical-align:top;padding-right:16px"><img src="${esc(origin)}/api/items/${esc(rec.id)}/preview.jpg" width="140" alt="" style="width:100%;max-width:140px;height:auto;border-radius:10px;display:block;border:0"></td>
<td style="vertical-align:top;font:400 14px/21px ${F};color:${MAIL_MUTED}"><b style="display:block;font:700 16px/22px ${F};color:${MAIL_INK}">${esc(rec.name || "A model")}</b>${esc(p.size.name + " (" + p.size.dims + ")")}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:6px">${facts}</table></td>
<td style="vertical-align:top;text-align:right;font:600 15px/22px ${F};color:${MAIL_INK};white-space:nowrap;padding-left:10px">${money(p.subtotal, PRICING.currency)}</td></tr>
<tr><td colspan="3" style="text-align:right;padding-top:10px">${rec.link ? button(rec.link, "Open in the studio", false) : ""}${button(modelUrl, "Download print file", true)}</td></tr></table></td></tr>`;
}
async function webhook(request, env) {
  const raw = await request.text();
  if (!(await verifyStripe(env.STRIPE_WEBHOOK_SECRET, request.headers.get("stripe-signature"), raw))) return fail(400, "Bad signature.");
  const event = JSON.parse(raw);
  if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.async_payment_succeeded") return json({ ignored: event.type });
  const session = event.data.object;
  if (session.payment_status !== "paid") return json({ waiting: session.payment_status });
  const id = (session.metadata && session.metadata.order_id) || session.client_reference_id;
  const order = id && await readJSON(env, orderKey(id));
  if (!order) return fail(404, "No such order.");
  const origin = new URL(request.url).origin;
  if (order.status === "emailed") {                                // Stripe can send the same event twice
    // (2 Dec) the order email went but the customer's confirmation didn't: this time, only that
    if (order.confirmation !== "pending") return json({ already: true });
    return await confirmCustomer(env, origin, order, session) ? json({ already: true, confirmed: true }) : fail(502, "The customer's confirmation couldn't be sent.");
  }
  const p = order.price;
  const short = order.number || id.slice(0, 8);                    // older orders, from before numbers, keep their first 8 characters
  const cd = session.customer_details || {};
  const sd = (session.collected_information && session.collected_information.shipping_details) || session.shipping_details || {};
  const a = sd.address || cd.address || {};
  const addr = [sd.name || cd.name, a.line1, a.line2, a.city, a.state, a.postal_code, a.country && countryName(a.country)].filter(Boolean).map((x) => plainAddr(String(x).slice(0, 120))).join("<br>");
  const settings = await loadSettings(env, siteOf(origin));
  let budget = EMAIL_ATTACH_BUDGET; const attachments = [], blocks = [], sheetRows = [];
  for (let i = 0; i < order.items.length; i++) {
    const itemId = order.items[i], rec = await readJSON(env, itemKey(itemId)) || { id: itemId };
    const modelUrl = origin + "/api/items/" + itemId + "/model?key=" + await modelKey(env, itemId);
    const head = await env.ORDERS.head("items/" + itemId + "/model.zip");
    // the print file goes by the order number: MM-AB12C-1.zip, holding MM-AB12C-1.3mf (see serve)
    const fileName = short + "-" + (i + 1), filename = fileName + ".zip";
    if (rec.fileName !== fileName && rec.id) { rec.fileName = fileName; await writeJSON(env, itemKey(itemId), rec); }
    if (head && head.size <= budget) { attachments.push({ filename, path: modelUrl }); budget -= head.size; }
    blocks.push(itemBlock(rec, p.items[i], origin, modelUrl, settings, i === order.items.length - 1));
    sheetRows.push(sheetRow(rec, p.items[i], { short, i, n: order.items.length, modelUrl }));
  }
  // a row for each model on the order sheet, first, so the email can say how that went; it never holds up the order
  // (if the email then fails, Stripe tries again, and the sheet's script skips rows it already has)
  const total = money(session.amount_total != null ? session.amount_total : p.total, p.currency);
  for (const r of sheetRows) Object.assign(r, {
    "Date": new Date().toISOString().replace("T", " ").slice(0, 16), "Site": siteOf(origin), "Payment": event.livemode ? "Live" : "Test",
    "Customer": sd.name || cd.name || "", "Email": cd.email || "", "Phone": cd.phone || "",
    "Delivery": p.shipping.label + " " + money(p.shipping.price, p.currency), "Order total": total,
    "Address": [a.line1, a.line2, a.city, a.state, a.postal_code, a.country].filter(Boolean).join(", "), "Updates": order.updates ? "Yes" : "No" });
  const sheetNote = await addToOrderSheet(env, sheetRows);
  const n = order.items.length, F = MAIL_FONT, paid = money(session.amount_total != null ? session.amount_total : p.total, p.currency);
  const NW = emailWords(settings, "newOrder"), NV = { "order number": short, "models count": n + " " + (n === 1 ? "model" : "models"), total: paid };
  const html = cardEmail({ tone: "you", kicker: "Order " + esc(short), date: esc(mailDate()), title: fillHtml(NW.heading, NV),
    body: mailTwo(mailLabel("Send to") + (addr || "—") + (cd.email || cd.phone ? "<br>" + mailMuted([cd.email, cd.phone].filter(Boolean).map(esc).join("<br>")) : ""),
                  mailLabel("Delivery") + esc(deliveryName(p.shipping.label)) + (p.shipping.note ? "<br>" + mailMuted(esc(p.shipping.note)) : "") + "<br><br>" + mailLabel("Updates by email") + (order.updates ? "Yes" : "No"))
      + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:8px">${blocks.join("\n")}
<tr><td style="padding:12px 0;border-bottom:1px solid ${MAIL_LINE}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font:400 15px/22px ${F};color:${MAIL_INK}">${esc(deliveryName(p.shipping.label))}</td><td style="text-align:right;font:600 15px/22px ${F};color:${MAIL_INK}">${money(p.shipping.price, p.currency)}</td></tr></table></td></tr>
<tr><td style="padding:14px 0 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font:700 17px/24px ${F};color:${MAIL_INK}">Paid</td><td style="text-align:right;font:800 20px/24px ${F};color:${MAIL_INK}">${paid}</td></tr></table></td></tr></table>`
      + `<p style="margin:18px 0 0;text-align:right"><a href="${esc(origin)}/admin/?order=${esc(id)}#orders" style="display:inline-block;padding:9px 14px;border-radius:8px;background:${MAIL_TONES.you.band};color:#ffffff;font:600 13px/18px ${F};text-decoration:none">Mark as posted when it ships</a></p>`
      + (n > 1 ? `<p style="margin:18px 0 0;padding:12px 14px;border-radius:10px;background:#EAF0F7;font:400 14px/21px ${F};color:${MAIL_INK}"><b>All ${n} models in one print file:</b> <a href="${esc(origin)}/admin/combine/?order=${esc(id)}" style="color:${MAIL_TONES.you.band};font-weight:700">join them into one 3MF</a></p>` : ""),
    footer: "Order sheet: " + esc(sheetNote) + "&nbsp;&nbsp; Reference " + esc(id) });   // (2 Dec) no reply or switch-off lines here
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.ORDER_EMAIL_FROM || "misogimodel orders <orders@send.misogimodel.com>",
      to: [env.ORDER_EMAIL_TO], ...copies(emailSetting(settings, "newOrder"), true),
      reply_to: cd.email || replyTo(env),
      subject: fillText(NW.subject, NV).replace(/\s+/g, " "),
      html, attachments,
    }),
  });
  if (!r.ok) return fail(502, "The order email couldn't be sent: " + (await r.text()).slice(0, 200));   // Stripe will try again
  for (const itemId of order.items) {
    const rec = await readJSON(env, itemKey(itemId));
    if (rec) { rec.status = "paid"; rec.order = id; await writeJSON(env, itemKey(itemId), rec); }
  }
  const confirmOn = emailSetting(settings, "orderConfirmation").on && EMAIL.test(String(cd.email || "").toLowerCase());
  Object.assign(order, { status: "emailed", paid: new Date().toISOString(), stripeSession: session.id, live: !!event.livemode,
                         customer: cd, amountPaid: session.amount_total, sheet: sheetNote, confirmation: confirmOn ? "pending" : "off",
                         shipTo: { name: sd.name || cd.name || "", address: a } });   // (4 Dec) where it's going, for the Orders tab and the "on its way" email
  await writeJSON(env, orderKey(id), order);
  // They left "send me updates" ticked: put their address on the mailing list and, if they're new to
  // it, send the same welcome (with its Unsubscribe button) and note to you as the footer's box does.
  // Never holds up the order.
  if (order.updates && env.RESEND_CONTACTS_KEY && EMAIL.test(String(cd.email || "").toLowerCase())) {
    try {
      const email = String(cd.email).toLowerCase(), first = String(cd.name || "").split(" ")[0];
      if (await addContact(env, email, first, "checkout updates") === "new")
        await signupEmails(env, email, first, new URL(request.url).origin, "checkout");
    } catch (e) { console.log("checkout updates: couldn't add the address"); }
  }
  // (2 Dec) the customer's order confirmation, last: if it fails, Stripe sends the event again and only it is retried
  if (order.confirmation === "pending" && !(await confirmCustomer(env, origin, order, session)))
    return fail(502, "The order email went, but the customer's confirmation couldn't be sent: Stripe will try again.");
  return json({ emailed: true, ...(order.confirmation === "sent" ? { confirmed: true } : {}) });
}

/* ---- (2 Dec) The customer's order confirmation (design B, a receipt card): their models with their
   pictures, names and cost lines as the basket showed them, delivery and its time, the total paid, and
   where it's going. From the orders address; replies come to you. Its own on/off and copies (bcc) on
   the admin page's Emails section. ---- */
export function cleanName(v) {
  return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f<>"]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60).trim() : "";
}
const costLine = (l) => l.key === "icon" ? (l.qty > 1 ? l.label + "s \u00d7" + l.qty : l.label) : l.qty > 1 ? l.qty + " \u00d7 " + l.label : l.label;
function countryName(code) {
  try { return new Intl.DisplayNames(["en-GB"], { type: "region" }).of(String(code).toUpperCase()) || code; } catch (e) { return code; }
}
export function confirmationEmail(o, words) {
  // o: { number, date, first, items: [{ name, picture, lines: [..], price }], delivery: { name, time, price }, total, address: [..] }
  // words: the wording from the admin page's Emails tab (emailWords), else as built
  const F = MAIL_FONT, INK = MAIL_INK, MUTED = MAIL_MUTED, LINE = MAIL_LINE;
  const W = words || emailWords({}, "orderConfirmation"), V = { "first name": o.first || "", "order number": o.number };
  const hello = fillText(W.heading, V), lead = W.body; // (16 Dec) one main paragraph for every order
  // (2 Dec) no line between models: only under the last, above the delivery
  const rows = o.items.map((it, i) => `<tr><td style="padding:14px 0;${i === o.items.length - 1 ? "border-bottom:1px solid " + LINE : ""}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td class="pic" width="140" style="width:140px;vertical-align:top;padding-right:16px">${it.picture ? `<img src="${esc(it.picture)}" width="140" alt="${esc(it.name)}" style="width:100%;max-width:140px;height:auto;border-radius:10px;display:block;border:0">` : ""}</td>
<td style="vertical-align:top;font:400 14px/21px ${F};color:${MUTED}"><b style="display:block;font:700 16px/22px ${F};color:${INK};margin-bottom:2px">${esc(it.name)}</b>${it.lines.map(esc).join("<br>")}</td>
<td style="vertical-align:top;text-align:right;font:600 15px/22px ${F};color:${INK};white-space:nowrap;padding-left:10px">${esc(it.price)}</td></tr></table></td></tr>`).join("");
  const d = o.delivery;
  const body = mailP(fillHtml(lead, V), true)
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 22px">${rows}
<tr><td style="padding:12px 0;border-bottom:1px solid ${LINE}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font:400 15px/22px ${F};color:${INK}">${esc(d.name)}<br><span style="font-size:13px;color:${MUTED}">${esc(d.time)}</span></td><td style="text-align:right;vertical-align:top;font:600 15px/22px ${F};color:${INK}">${esc(d.price)}</td></tr></table></td></tr>
<tr><td style="padding:14px 0 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="font:700 17px/24px ${F};color:${INK}">Total paid</td><td style="text-align:right;font:800 20px/24px ${F};color:${INK}">${esc(o.total)}</td></tr></table></td></tr></table>`
    + mailTwo(mailLabel("Posting to") + (o.address.length ? o.address.map(plainAddr).join("<br>") : "The address you gave at checkout"), mailLabel("Delivery") + esc(d.name) + "<br>" + mailMuted(esc(d.time)));
  const html = cardEmail({ tone: "customer", kicker: "Order " + esc(o.number), date: esc(o.date), title: esc(hello), body, preheader: esc(hello) + " Order " + esc(o.number) + ": we print every model to order.",
    footer: custFoot(fillHtml(W.footer, V) + `<br><br>`) });
  const text = [hello, "Order " + o.number + ", " + o.date, "", fillText(lead, V), "",
    ...o.items.flatMap((it) => [it.name + "  " + it.price, ...it.lines.map((l) => "  " + l), ""]),
    d.name + " (" + d.time + ")  " + d.price, "Total paid  " + o.total, "", "Posting to:", ...(o.address.length ? o.address : ["The address you gave at checkout"]), "",
    fillText(W.footer, V), "", "Misogi Model  misogimodel.com"].join("\n");
  return { subject: fillText(W.subject, V).replace(/\s+/g, " "), html, text };
}
async function confirmCustomer(env, origin, order, session) {
  try {
    const cd = session.customer_details || {}, email = String(cd.email || "").trim();
    const settings = await loadSettings(env, siteOf(origin)), set = emailSetting(settings, "orderConfirmation");
    if (!set.on || !EMAIL.test(email.toLowerCase()) || !env.RESEND_API_KEY) { order.confirmation = "off"; await writeJSON(env, orderKey(order.id), order); return true; }
    const p = order.price, cur = p.currency;
    const sd = (session.collected_information && session.collected_information.shipping_details) || session.shipping_details || {}, a = sd.address || cd.address || {};
    const items = order.items.map((itemId, i) => ({ name: (order.names && order.names[i]) || "Model " + (i + 1), picture: origin + "/api/items/" + itemId + "/preview.jpg",
      lines: p.items[i].lines.map(costLine), price: money(p.items[i].subtotal, cur) }));
    const o = { number: order.number || order.id.slice(0, 8), first: cleanName(String(sd.name || cd.name || "").split(" ")[0]).slice(0, 30),
      date: new Date(order.paid || Date.now()).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }),
      items, delivery: { name: deliveryName(p.shipping.label), time: (p.shipping.note || "") + " once it's posted", price: p.shipping.price ? money(p.shipping.price, cur) : "Free" },
      total: money(session.amount_total != null ? session.amount_total : p.total, cur),
      address: [sd.name || cd.name, a.line1, a.line2, a.city, a.state, a.postal_code, a.country && countryName(a.country)].filter(Boolean).map((x) => String(x).slice(0, 120)) };
    const m = confirmationEmail(o, emailWords(settings, "orderConfirmation"));
    const r = await resendPost(env, { from: env.ORDER_EMAIL_FROM || "misogimodel orders <orders@send.misogimodel.com>", to: [email], ...copies(set, false),
      reply_to: replyTo(env), subject: m.subject, html: m.html, text: m.text });
    if (!r.ok) { console.log("confirmation: Resend said " + r.status); return false; }
    order.confirmation = "sent"; order.confirmedAt = new Date().toISOString(); await writeJSON(env, orderKey(order.id), order);
    return true;
  } catch (e) { console.log("confirmation: couldn't send"); return false; }
}

/* ---- files back out: the picture (public, by its unguessable number) and the print file (only
   with the signed key from the email) ---- */
async function serve(env, id, file, request) {
  if (file === "model") {
    const key = new URL(request.url).searchParams.get("key") || "";
    if (!sameText(key, await modelKey(env, id))) return fail(403, "That link isn't valid.");
  }
  const obj = await env.ORDERS.get("items/" + id + "/" + (file === "model" ? "model.zip" : "preview.jpg"));
  if (!obj) return fail(404, "Not found.");
  const headers = { "content-type": file === "model" ? "application/zip" : "image/jpeg", "cache-control": "private, max-age=3600" };
  if (file !== "model") return new Response(obj.body, { headers });
  // once ordered, the file and the print file in it carry the order number, MM-AB12C-1; before that, the model's own number
  const rec = await readJSON(env, itemKey(id)), name = rec && /^[A-Za-z0-9-]{1,40}$/.test(rec.fileName || "") ? rec.fileName : null;
  headers["content-disposition"] = 'attachment; filename="' + (name || "misogimodel-" + id.slice(0, 8)) + '.zip"';
  if (!name) return new Response(obj.body, { headers });
  return new Response(renameInZip(new Uint8Array(await obj.arrayBuffer()), name), { headers });
}

/* The zip with each file in it renamed to `base` (keeping its extension; a second file gets -2 and so on).
   The studio's zips are plain: no comments, extras or trailing descriptors. Anything else, or anything
   that doesn't add up, comes back untouched, so a download never breaks over a name. */
export function renameInZip(bytes, base) {
  try {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), n = bytes.length, enc = new TextEncoder(), dec = new TextDecoder();
    if (n < 22 || v.getUint32(n - 22, true) !== 0x06054b50) return bytes;
    const count = v.getUint16(n - 12, true), cenOff = v.getUint32(n - 6, true);
    const parts = [], central = []; let p = cenOff, offset = 0;
    for (let k = 0; k < count; k++) {
      if (v.getUint32(p, true) !== 0x02014b50) return bytes;
      const nameLen = v.getUint16(p + 28, true), extra = v.getUint16(p + 30, true), comment = v.getUint16(p + 32, true);
      const flags = v.getUint16(p + 8, true), size = v.getUint32(p + 20, true), local = v.getUint32(p + 42, true);
      if (extra || comment || (flags & 8) || v.getUint32(local, true) !== 0x04034b50) return bytes;
      const oldName = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen)), ext = (oldName.match(/\.[A-Za-z0-9]{1,5}$/) || [""])[0];
      const name = enc.encode(base + (k ? "-" + (k + 1) : "") + ext);
      const lName = v.getUint16(local + 26, true), lExtra = v.getUint16(local + 28, true);
      const head = bytes.slice(local, local + 30), hv = new DataView(head.buffer); hv.setUint16(26, name.length, true); hv.setUint16(28, 0, true);
      const data = bytes.subarray(local + 30 + lName + lExtra, local + 30 + lName + lExtra + size);
      if (data.length !== size) return bytes;
      parts.push(head, name, data);
      const cen = bytes.slice(p, p + 46), cv = new DataView(cen.buffer); cv.setUint16(28, name.length, true); cv.setUint32(42, offset, true);
      central.push(cen, name);
      offset += 30 + name.length + size; p += 46 + nameLen + extra + comment;
    }
    const cenSize = central.reduce((t, c) => t + c.length, 0), end = bytes.slice(n - 22), ev = new DataView(end.buffer);
    ev.setUint32(12, cenSize, true); ev.setUint32(16, offset, true);
    const out = new Uint8Array(offset + cenSize + 22); let at = 0;
    for (const c of [...parts, ...central, end]) { out.set(c, at); at += c.length; }
    return out;
  } catch (e) { return bytes; }
}

/* How many people are on the list and still subscribed, for the note to you: "12", or "1,000+" past
   the first thousand (Resend hands the list over 100 at a time, and a request can only make so many
   calls). Null if it can't be counted, and the note then goes without it. */
async function countSubscribers(env) {
  try {
    let n = 0, after = "", more = true, pages = 0;
    while (more && pages < 10) {
      const r = await fetch("https://api.resend.com/contacts?limit=100" + (after ? "&after=" + encodeURIComponent(after) : ""),
        { method: "GET", headers: { authorization: "Bearer " + env.RESEND_CONTACTS_KEY } });
      if (!r.ok) return null;
      const page = await r.json(), list = Array.isArray(page && page.data) ? page.data : null;
      if (!list) return null;
      n += list.filter((c) => c && !c.unsubscribed).length;
      more = !!page.has_more && list.length > 0; after = list.length ? list[list.length - 1].id : ""; pages++;
    }
    return n.toLocaleString("en-GB") + (more ? "+" : "");
  } catch (e) { return null; }
}

/* ---- unsubscribing: the link in the welcome email (and in its headers, for mail apps' own button) ----
   The link carries the address and a signature made with a secret only the site knows, so nobody can
   take someone else off the list by guessing. Opening it shows a page with an Unsubscribe button,
   rather than acting at once, because some email security systems open every link in an email to
   check it. Pressing the button (or a mail app's one-tap unsubscribe, which posts straight to it)
   marks the address unsubscribed in Resend, so it gets no more newsletters. */
const unsubscribeToken = (env, email) => hmac(env.ORDER_SECRET || env.RESEND_CONTACTS_KEY, email + ":unsubscribe");
async function unsubscribeLink(env, origin, email) {
  return origin + "/api/unsubscribe?email=" + encodeURIComponent(email) + "&token=" + (await unsubscribeToken(env, email));
}
function page(status, title, body) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}: misogimodel</title>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,100..900&display=swap" rel="stylesheet">
<style>body{margin:0;background:#F4F4F5;color:#0B0E12;font:16px/1.55 Archivo,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}
main{max-width:520px;margin:12vh auto 0;padding:40px 32px;background:#FFFFFF;border-radius:20px;box-sizing:border-box}
h1{margin:0 0 12px;font-size:30px;font-stretch:75%;letter-spacing:-.01em;line-height:1.1}p{margin:0 0 20px;color:#5B6470}
button,.home{display:inline-block;padding:12px 22px;border:0;border-radius:8px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
button{background:#E4572E;color:#FFFFFF}.home{color:#E4572E;padding-left:0}
@media (max-width:560px){main{margin:16px;padding:28px 22px}}</style></head>
<body><main>${body}</main></body></html>`, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } });
}
async function unsubscribe(request, env, url) {
  const home = `<a class="home" href="/">Back to misogimodel</a>`;
  if (!env.RESEND_CONTACTS_KEY) return page(503, "Not available", `<h1>Not available just now</h1><p>Please try again later, or reply to any of our emails and we'll take you off the list.</p>${home}`);
  const email = String(url.searchParams.get("email") || "").trim().toLowerCase(), token = String(url.searchParams.get("token") || "");
  if (!EMAIL.test(email) || !sameText(token, await unsubscribeToken(env, email)))
    return page(400, "Link not valid", `<h1>That link isn't valid</h1><p>Please use the Unsubscribe button in one of our emails, or reply to it and we'll take you off the list.</p>${home}`);
  if (request.method === "GET")
    return page(200, "Unsubscribe", `<h1>Unsubscribe?</h1><p>${esc(email)} will get no more emails about new products, deals and updates.</p>
<form method="post"><button type="submit">Unsubscribe</button></form>`);
  const r = await fetch("https://api.resend.com/contacts/" + encodeURIComponent(email), {
    method: "PATCH", headers: { authorization: "Bearer " + env.RESEND_CONTACTS_KEY, "content-type": "application/json" },
    body: JSON.stringify({ unsubscribed: true }) });
  if (r.ok || r.status === 404)                                   // gone from the list already: just as good
    return page(200, "Unsubscribed", `<h1>You're unsubscribed</h1><p>${esc(email)} won't get any more of our updates. If you change your mind, you can sign up again at the foot of our homepage.</p>${home}`);
  console.log("unsubscribe: Resend said " + r.status);
  return page(502, "Please try again", `<h1>That didn't work just now</h1><p>Please try again in a little while, or reply to any of our emails and we'll take you off the list.</p>${home}`);
}

/* ---- the contact page: one message, emailed to you, Reply goes back to the sender ----
   Needs only RESEND_API_KEY and ORDER_EMAIL_TO. Every field is checked and kept short, and goes into
   the email escaped, so nothing typed can become markup. The hidden "website" box catches bots. */
const TOPICS = { order: "An order I've placed", design: "Help with a design", custom: "A custom or bulk request", other: "Something else" };
const clean = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, n);
/* The contact form's two emails: the message to you, and the short reply to the person who wrote.
   (16 Dec) Both show the message itself in a plain grey box: no coloured line down its side. */
/* (16 Dec) What the reply repeats of their message: no links of any kind (web addresses with or without
   http or www, bare domains such as example.co.uk, email addresses), then the first 500 characters,
   cut at a space. */
const LINK_RX = [/\b(?:[a-z][a-z0-9+.-]{1,20}):\/\/\S*/giu, /\b(?:mailto|tel|sms|data|javascript|file):\S*/giu, /\S+@\S+/gu,
  /(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})?[.\u3002\uff0e\uff61])+(?:xn--[a-z0-9-]+|[\p{L}]{2,24})\b(?:[\/:?#]\S*)?/giu];
export function echoOf(message) {
  let t = String(message || "");
  // punctuation round a link stays (the comma after it, the bracket before it): only the link goes
  for (const rx of LINK_RX) t = t.replace(rx, (m) => { const lead = m.match(/^[(\[{'"\u00ab\u201c\u2018<]+/), tail = m.match(/[.,!?;:)\]}'"\u00bb\u201d\u2019>]+$/);
    return (lead ? lead[0] : "") + "[link removed]" + (tail && tail[0].length < m.length ? tail[0] : ""); });
  if (t.length > 500) { const cut = t.slice(0, 500), sp = cut.search(/\s\S*$/); t = (sp > 300 ? cut.slice(0, sp) : cut).trimEnd() + "…"; }
  return t;
}
const msgBox = (message) => `<div style="margin-top:10px;padding:14px 16px;border-radius:10px;background:#F6F4EF;font:400 15px/24px ${MAIL_FONT};color:${MAIL_INK};white-space:pre-wrap">${esc(message)}</div>`;
function contactMessageEmail({ name, email, topic, order, message }, words) {
  const first = name.split(" ")[0], W = words || emailWords({}, "contactMessage"), V = { name, "first name": first, topic: TOPICS[topic] };
  return { subject: fillText(W.subject, V).replace(/\s+/g, " ") + (order ? " (order " + order + ")" : ""),
    html: cardEmail({ tone: "you", kicker: "Contact page", date: esc(mailDate()), title: fillHtml(W.heading, V),
      body: mailTwo(mailLabel("From") + esc(name) + "<br>" + mailMuted(esc(email)), mailLabel("About") + esc(TOPICS[topic]) + (order ? "<br>" + mailMuted("Order " + esc(order)) : ""))
        + msgBox(message),
      footer: fillHtml(W.footer, V) + "<br><br>" + YOU_FOOT }),
    text: TOPICS[topic] + "\nFrom: " + name + " <" + email + ">\n" + (order ? "Order: " + order + "\n" : "") + "\n" + message };
}
function contactReplyEmail({ name, topic, order, message }, words) {
  const first = name.split(" ")[0], about = TOPICS[topic].charAt(0).toLowerCase() + TOPICS[topic].slice(1);
  const W = words || emailWords({}, "contactReply"), V = { "first name": first, topic: about + (order ? " (order " + order + ")" : "") };
  return { subject: fillText(W.subject, V).replace(/\s+/g, " "),
    html: cardEmail({ tone: "customer", kicker: "Contact", date: esc(mailDate()), title: fillHtml(W.heading, V),
      body: mailP(fillHtml(W.body, V)) + (message ? mailLabel("Your message") + msgBox(message) + `<div style="height:18px;line-height:18px;font-size:1px">&nbsp;</div>` : "") + mailP(fillHtml(W.body2, V), true),
      footer: custFoot() }),
    text: fillText(W.heading, V) + "\n\n" + fillText(W.body, V) + "\n\n" + (message ? "Your message:\n" + message + "\n\n" : "") + fillText(W.body2, V) + "\n\nMisogi Model  misogimodel.com" };
}
async function contact(request, env) {
  if (!env.RESEND_API_KEY || !env.ORDER_EMAIL_TO) return fail(503, "The contact form isn't switched on just yet");
  let body;
  try { body = await request.json(); } catch (e) { return fail(400, "That didn't come through properly."); }
  if (!body || typeof body !== "object") return fail(400, "That didn't come through properly.");
  if (body.website) return json({ ok: true });                    // a bot: thank it, send nothing
  const name = clean(body.name, 80).replace(/[\r\n]+/g, " ");
  const email = clean(body.email, 254).toLowerCase();
  const topic = TOPICS[body.topic] ? body.topic : "other";
  const order = clean(body.order, 40).replace(/[\r\n]+/g, " ");
  const message = clean(body.message, 4000);
  if (!name) return fail(400, "Please add your name.");
  if (!EMAIL.test(email)) return fail(400, "That email address doesn't look quite right.");
  if (message.length < 10) return fail(400, "Please write a little more in your message.");
  // (16 Dec) with Turnstile set up, only a message that passed the bot check is sent on
  if (!(await turnstileOk(env, body.turnstile, request.headers.get("CF-Connecting-IP"))))
    return fail(403, "We couldn't check you're not a robot. Please reload the page and try again.");
  const settings = await loadSettings(env, siteOf(new URL(request.url).origin));
  const from = env.CONTACT_EMAIL_FROM || "misogimodel contact <contact@send.misogimodel.com>";
  const r = await resendPost(env, { from, to: [env.ORDER_EMAIL_TO], ...copies(emailSetting(settings, "contactMessage"), true), reply_to: email,
    ...contactMessageEmail({ name, email, topic, order, message }, emailWords(settings, "contactMessage")) });
  if (r.ok) {
    // A short confirmation to the sender, unless it's switched off on the admin page. If it fails, the
    // message to you has still gone, so the person is still told it worked.
    // (16 Dec) It repeats what they wrote only when the bot check is set up, and then only the first
    // 500 characters with every web link, web address and email address taken out, so the form
    // can't be used to send a stranger a link from our address.
    const reply = emailSetting(settings, "contactReply");
    if (reply.on) try {
      const c = await resendPost(env, { from, to: [email], ...copies(reply, false), reply_to: replyTo(env), ...contactReplyEmail({ name, topic, order, message: env.TURNSTILE_SECRET ? echoOf(message) : "" }, emailWords(settings, "contactReply")) });
      if (!c.ok) console.log("contact: the confirmation wasn't sent, Resend said " + c.status);
    } catch (e) { console.log("contact: the confirmation wasn't sent"); }
    return json({ ok: true });
  }
  console.log("contact: Resend said " + r.status + " " + (await r.text().catch(() => "")).slice(0, 200));
  return fail(502, "Your message couldn't be sent just now. Please try again in a little while.");
}

/* ---- settings (the admin page) ---- */
const settingsKey = (site) => "settings/" + (site === "Live" ? "live" : "preview") + ".json";
export async function loadSettings(env, site) {
  try { const s = env.ORDERS ? await readJSON(env, settingsKey(site)) : null; return sanitise(s || DEFAULT_SETTINGS); }
  catch (e) { return sanitise(DEFAULT_SETTINGS); }       // a spoilt file never breaks the shop
}
/* The price list for this site: the built-in one with the admin page's prices folded in. */
export async function viewFor(env, request) { return publicView(await loadSettings(env, siteOf(new URL(request.url).origin))); }
export async function pricingFor(env, request, view) {
  const P = JSON.parse(JSON.stringify(PRICING));
  return applyToPricing(P, view || await viewFor(env, request));
}

/* Cloudflare Access's pass: a token it signs and adds to every request it lets through. Checked here
   too, so a mistyped rule at the door, or a request sent straight here, still can't change anything. */
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
let certCache = { team: null, at: 0, keys: [] };
export function adminEmails(env) {
  return [...new Set([env.ORDER_EMAIL_TO, ...String(env.ADMIN_EMAIL || "").split(/[,;\s]+/)]
    .map((e) => String(e || "").trim().toLowerCase()).filter((e) => EMAIL.test(e)))];
}
export async function verifyAccess(request, env, now = Date.now()) {
  const team = String(env.ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/+$/, ""), aud = String(env.ACCESS_AUD || "");
  // (2 Dec) who may sign in: ORDER_EMAIL_TO, plus any addresses in ADMIN_EMAIL (comma-separated)
  const owners = adminEmails(env), owner = owners.length > 0;
  let tok = request.headers.get("cf-access-jwt-assertion") || "";
  if (!tok) { const m = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(request.headers.get("cookie") || ""); if (m) tok = m[1]; }
  if (!team || !aud || !owner) {
    // Setting up: if Cloudflare has already let you in, say which values its pass carries, so they can be
    // copied into ACCESS_AUD and ACCESS_TEAM_DOMAIN (neither is secret). Nothing is let through.
    let hint = "";
    try { const c = JSON.parse(new TextDecoder().decode(b64u(tok.split(".")[1] || "")));
      const a = (Array.isArray(c.aud) ? c.aud : [c.aud]).filter(Boolean), t = String(c.iss || "").replace(/^https:\/\//, "");
      if (a.length && t) hint = " Your Cloudflare sign-in says: ACCESS_AUD = " + a.join(" or ") + ", ACCESS_TEAM_DOMAIN = " + t + "."; } catch (e) {}
    const missing = [!aud && "ACCESS_AUD", !team && "ACCESS_TEAM_DOMAIN", !owner && "ORDER_EMAIL_TO"].filter(Boolean).join(", ");
    return { ok: false, why: "The admin lock isn't set up on this site yet (missing: " + missing + ")." + hint };
  }
  const bits = tok.split(".");
  if (bits.length !== 3) return { ok: false, why: "Please sign in." };
  let head, body;
  try { head = JSON.parse(new TextDecoder().decode(b64u(bits[0]))); body = JSON.parse(new TextDecoder().decode(b64u(bits[1]))); }
  catch (e) { return { ok: false, why: "Please sign in." }; }
  if (head.alg !== "RS256") return { ok: false, why: "Please sign in." };
  if (certCache.team !== team || now - certCache.at > 3600e3 || !certCache.keys.some((k) => k.kid === head.kid)) {
    const r = await fetch("https://" + team + "/cdn-cgi/access/certs");
    if (!r.ok) return { ok: false, why: "Couldn't check your sign-in just now." };
    certCache = { team, at: now, keys: ((await r.json()).keys) || [] };
  }
  const jwk = certCache.keys.find((k) => k.kid === head.kid);
  if (!jwk) return { ok: false, why: "Please sign in." };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const good = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(bits[2]), new TextEncoder().encode(bits[0] + "." + bits[1]));
  if (!good) return { ok: false, why: "Please sign in." };
  const auds = Array.isArray(body.aud) ? body.aud : [body.aud];
  if (!auds.includes(aud) || body.iss !== "https://" + team) return { ok: false, why: "Please sign in." };
  if (!(body.exp * 1000 > now) || (body.nbf && body.nbf * 1000 > now + 60e3)) return { ok: false, why: "Your sign-in has run out. Please sign in again." };
  if (!owners.includes(String(body.email || "").trim().toLowerCase())) return { ok: false, why: "That account can't change these settings." };
  return { ok: true, email: body.email };
}

/* "Send me a test" on the admin page: one email, filled in with made-up details, to you alone (never
   to its copies or to anyone else), with "[Test]" in front of its subject. It goes whether the email is
   switched on or not, so you can look before you switch it on. The new order email can't be faked this
   way: a test order on Preview sends the real thing. */
export const TESTABLE = ["orderConfirmation", "orderPosted", "feedbackRequest", "feedbackNote", "contactMessage", "contactReply", "welcome", "signupNote"];
async function testEmail(env, origin, key) {
  if (!TESTABLE.includes(key)) return fail(400, key === "newOrder" ? "Place a test order on the Preview site to see this one." : "There's no email called that.");
  if (!env.RESEND_API_KEY || !env.ORDER_EMAIL_TO) return fail(503, "Emails aren't set up on this site (RESEND_API_KEY and ORDER_EMAIL_TO).");
  const sample = { name: "Sam Walker", email: "sam@example.com", topic: "design", order: "MM-AB12C",
                   message: "Hello! This is a test message from the admin page, so you can see how the email looks." };
  const unsub = origin + "/api/unsubscribe?test=1", settings = await loadSettings(env, siteOf(origin)), words = (k) => emailWords(settings, k);
  const to = { to: [env.ORDER_EMAIL_TO] }, tag = (m) => ({ ...m, subject: "[Test] " + m.subject });
  const contactFrom = env.CONTACT_EMAIL_FROM || "misogimodel contact <contact@send.misogimodel.com>", newsFrom = env.NEWS_EMAIL_FROM || "misogimodel <hello@send.misogimodel.com>";
  let ok;
  if (key === "orderConfirmation") { const m = confirmationEmail({ number: "MM-AB12C", date: new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }), first: "Sam",
      items: [{ name: "Matterhorn", picture: "https://misogimodel.com/images/email/hero-hornli.jpg", lines: ["The Expedition (25 cm \u00d7 25 cm)", "Custom 3D route", "Custom frame with engraved text"], price: "£124.00" },
              { name: "Custom Model 2", picture: "https://misogimodel.com/images/email/hero-hornli.jpg", lines: ["The Adventure (15 cm \u00d7 15 cm)"], price: "£49.00" }],
      delivery: { name: "UK standard delivery", time: "3–5 working days once it's posted", price: "£3.95" }, total: "£176.95", address: ["Sam Walker", "12 Fell Road", "Keswick", "CA12 5AB", "United Kingdom"] }, words("orderConfirmation"));
    ok = (await resendPost(env, { from: env.ORDER_EMAIL_FROM || "misogimodel orders <orders@send.misogimodel.com>", ...to, ...tag(m) })).ok; }
  else if (key === "orderPosted") { const m = postedEmail({ number: "MM-AB12C", date: mailDate(), first: "Sam", track: tracking({ carrier: "royalmail", tracking: "AB123456789GB" }),
      items: [{ name: "Matterhorn", picture: "https://misogimodel.com/images/email/hero-hornli.jpg", size: "The Expedition (25 cm \u00d7 25 cm)" },
              { name: "Custom Model 2", picture: "https://misogimodel.com/images/email/hero-hornli.jpg", size: "The Adventure (15 cm \u00d7 15 cm)" }],
      delivery: { name: "UK standard delivery", time: "3–5 working days" }, address: ["Sam Walker", "12 Fell Road", "Keswick", "CA12 5AB", "United Kingdom"] }, words("orderPosted"));
    ok = (await resendPost(env, { from: env.ORDER_EMAIL_FROM || "misogimodel orders <orders@send.misogimodel.com>", ...to, ...tag(m) })).ok; }
  else if (key === "feedbackRequest") { const m = feedbackEmail({ number: "MM-AB12C", date: mailDate(), first: "Sam", link: origin + "/feedback/?test=1",
      items: [{ name: "Matterhorn", picture: "https://misogimodel.com/images/email/hero-hornli.jpg", size: "The Expedition (25 cm \u00d7 25 cm)" },
              { name: "Custom Model 2", picture: "https://misogimodel.com/images/email/hero-hornli.jpg", size: "The Adventure (15 cm \u00d7 15 cm)" }] },
      words("feedbackRequest"));
    ok = (await resendPost(env, { from: env.ORDER_EMAIL_FROM || "misogimodel orders <orders@send.misogimodel.com>", ...to, ...tag(m) })).ok; }
  else if (key === "feedbackNote") { const m = feedbackNoteEmail({ name: "Sam Walker", email: "sam@example.com", number: "MM-AB12C", models: ["Matterhorn"], rating: 5,
      comment: "It looks amazing on the shelf, the route really stands out. The frame text is spot on.", share: true, photos: 0, attached: 0, changed: false, link: origin + "/admin/#feedback" }, words("feedbackNote"));
    ok = (await resendPost(env, { from: env.ORDER_EMAIL_FROM || "misogimodel orders <orders@send.misogimodel.com>", ...to, ...tag(m) })).ok; }
  else if (key === "contactMessage") ok = (await resendPost(env, { from: contactFrom, ...to, ...tag(contactMessageEmail(sample, words("contactMessage"))) })).ok;
  else if (key === "contactReply") ok = (await resendPost(env, { from: contactFrom, ...to, ...tag(contactReplyEmail(sample, words("contactReply"))) })).ok;
  else if (key === "welcome") ok = await sendTemplated(env, { from: newsFrom, ...to, subject: "[Test] You're on the list" },
    { id: env.NEWS_WELCOME_TEMPLATE || "welcome-card", variables: { GREETING: "Hi Sam,", UNSUBSCRIBE_URL: unsub, DATE: mailDate() } }, tag(welcomePlain("Sam", unsub)), "test welcome");
  else ok = await sendTemplated(env, { from: newsFrom, ...to, subject: "[Test] New sign-up: sam@example.com" },
    { id: env.NEWS_NOTE_TEMPLATE || "signup-note-card", variables: { SIGNUP_EMAIL: "sam@example.com", SIGNUP_NAME: " (Sam)", SIGNUP_SOURCE: "the website", SUBSCRIBER_COUNT: "42", DATE: mailDate() } },
    tag(signupNotePlain("sam@example.com", "Sam", "website", "42")), "test sign-up note");
  return ok ? json({ ok: true, sentTo: "your inbox" }) : fail(502, "Resend didn't send it. Please try again in a minute.");
}
/* (1 Jan) Pins and staples aren't in each model's print file any more: they're the same for every model,
   so Scott prints them in batches. The admin page asks for so many of each and the file is emailed to
   him (ORDER_EMAIL_TO), made here from the shapes in parts-file.js. */
export async function sendPartsFile(env, body) {
  const want = (k) => { const n = Number(body[k]); return Number.isInteger(n) && n >= 0 && n <= PARTS_MAX ? n : null; };
  const pins = want("pins"), staples = want("staples");
  if (pins === null || staples === null) return fail(400, "Ask for between 0 and " + PARTS_MAX + " of each.");
  if (!pins && !staples) return fail(400, "Ask for at least one pin or staple.");
  if (!env.RESEND_API_KEY || !env.ORDER_EMAIL_TO) return fail(503, "Emails aren't set up on this site (RESEND_API_KEY and ORDER_EMAIL_TO).");
  const f = partsFile3MF({ pins, staples });
  let bin = ""; for (let i = 0; i < f.bytes.length; i += 0x8000) bin += String.fromCharCode(...f.bytes.subarray(i, i + 0x8000));
  const what = [pins ? pins + (pins === 1 ? " pin" : " pins") : "", staples ? staples + (staples === 1 ? " staple" : " staples") : ""].filter(Boolean).join(" and ");
  const html = `<div style="font:400 15px/23px Archivo,Helvetica,Arial,sans-serif;color:#0F1C24"><p style="margin:0 0 12px">Here's your print file: <b>${esc(what)}</b>, laid out on a 256 mm bed.</p>`
    + `<p style="margin:0;color:#5B6673">Pins print best in the frame's colour. Open the file in Bambu Studio and it's ready to slice.</p></div>`;
  const r = await resendPost(env, { from: env.ORDER_EMAIL_FROM || "misogimodel orders <orders@send.misogimodel.com>", to: [env.ORDER_EMAIL_TO],
    subject: "Print file: " + what, html, text: "Here's your print file: " + what + ", laid out on a 256 mm bed.",
    attachments: [{ filename: f.name, content: btoa(bin) }] });
  if (!r.ok) { let why = ""; try { why = (await r.json()).message || ""; } catch (e) { /* no detail */ } return fail(502, "The email didn't send" + (why ? ": " + why : ".")); }
  return json({ sent: true, pins, staples, file: f.name, bytes: f.bytes.length, to: env.ORDER_EMAIL_TO });
}
/* ---- the history: every save and copy on either site's admin page, kept in the ORDERS bucket under
   audit/, one small file each. The file names count down with time, so listing them gives the newest
   first. Each holds when, which site, who (the Cloudflare Access sign-in), what was done, the changes
   in plain words, and the settings as they were left, so any earlier version could be brought back. ---- */
const auditKey = () => "audit/" + String(9999999999999 - Date.now()).padStart(13, "0") + "-" + crypto.randomUUID().slice(0, 8) + ".json";
export async function recordChange(env, { site, who, action, section, before, after }) {
  const changes = describeChanges(before, after);
  if (!changes.length) return null;                     // saved with nothing changed: nothing to record
  const entry = { at: new Date().toISOString(), site, who: who || "", action, ...(section ? { section } : {}),
                  changes: changes.slice(0, 300), more: Math.max(0, changes.length - 300), settings: sanitise(after) };
  try { await writeJSON(env, auditKey(), entry); } catch (e) { console.log("history: couldn't record the change"); }
  return entry;
}
async function history(env, url) {
  const before = String(url.searchParams.get("before") || ""), limit = Math.min(50, Math.max(1, +url.searchParams.get("limit") || 30));
  const list = await env.ORDERS.list({ prefix: "audit/", limit: limit + 1, ...(before.startsWith("audit/") ? { startAfter: before } : {}) });
  const keys = list.objects.map((o) => o.key), page = keys.slice(0, limit);
  const entries = (await Promise.all(page.map(async (key) => { const e = await readJSON(env, key).catch(() => null);
    if (!e) return null; const { settings, ...rest } = e; return { key, ...rest }; }))).filter(Boolean);
  return json({ entries, next: keys.length > limit ? page[page.length - 1] : null });
}
/* ---- (4 Dec) Orders: the paid ones, for the admin page's Orders tab, and marking one posted, which
   sends the customer the "on its way" email (orange, like the confirmation) with the carrier and any
   tracking number. An order is marked posted once only, and its status is left as it was ("emailed"),
   so a repeated payment event from Stripe still finds it already handled. ---- */
export const CARRIERS = {
  royalmail: ["Royal Mail", "https://www.royalmail.com/track-your-item#/tracking-results/"],
  evri: ["Evri", "https://www.evri.com/track/parcel/"],
  dpd: ["DPD", "https://track.dpd.co.uk/parcels/"],
  parcelforce: ["Parcelforce", "https://www.parcelforce.com/track-trace?trackNumber="],
  ups: ["UPS", "https://www.ups.com/track?loc=en_GB&tracknum="],
  dhl: ["DHL", "https://www.dhl.com/gb-en/home/tracking/tracking-parcel.html?submit=1&tracking-id="],
  other: ["", ""],
};
// what the customer is told: { carrier, name, number, link }, or { error }
export function tracking({ carrier, tracking: num, link, other } = {}) {
  const key = String(carrier || "");
  if (!Object.prototype.hasOwnProperty.call(CARRIERS, key)) return { error: "Choose who you posted it with." };
  const number = String(num || "").replace(/\s+/g, "").toUpperCase();
  if (number && !/^[A-Z0-9-]{4,40}$/.test(number)) return { error: "That tracking number doesn't look right: letters and numbers only." };
  if (key !== "other") return { carrier: key, name: CARRIERS[key][0], number, link: number ? CARRIERS[key][1] + encodeURIComponent(number) : "" };
  const name = cleanName(other).slice(0, 40), raw = String(link || "").trim();
  let url = "";
  if (raw) {
    try { const u = new URL(raw); if (u.protocol !== "https:" || raw.length > 500) throw 0; url = u.href; }
    catch (e) { return { error: "The tracking link needs to be a full web address, starting https://" }; }
  }
  return { carrier: "other", name: name || "our courier", number, link: url };
}
const orderFirst = (o) => cleanName(String((o.shipTo && o.shipTo.name) || (o.customer && o.customer.name) || "").split(" ")[0]).slice(0, 30);
function orderAddress(o) {
  const a = (o.shipTo && o.shipTo.address) || (o.customer && o.customer.address) || {};
  return { a, lines: [(o.shipTo && o.shipTo.name) || (o.customer && o.customer.name), a.line1, a.line2, a.city, a.state, a.postal_code, a.country && countryName(a.country)].filter(Boolean).map((x) => String(x).slice(0, 120)) };
}
function orderRow(o, origin) {
  const p = o.price || {}, cur = p.currency || PRICING.currency, { a } = orderAddress(o);
  return { id: o.id, number: o.number || o.id.slice(0, 8), paid: o.paid || o.created,
    name: String((o.shipTo && o.shipTo.name) || (o.customer && o.customer.name) || "").slice(0, 80), first: orderFirst(o), town: String(a.city || "").slice(0, 60),
    models: o.items.length, total: money(o.amountPaid != null ? o.amountPaid : p.total, cur),
    delivery: p.shipping ? deliveryName(p.shipping.label) : "", time: (p.shipping && p.shipping.note) || "",
    pictures: o.items.slice(0, 4).map((id) => origin + "/api/items/" + id + "/preview.jpg"),
    canEmail: EMAIL.test(String((o.customer && o.customer.email) || "").toLowerCase()),
    step: stepOf(o), stepAt: o.stepAt || null,
    feedback: feedbackRow(o, origin), live: !!o.live, posted: o.posted || null,
    modelNames: o.items.map((id, i) => (o.names && o.names[i]) || "Model " + (i + 1)).slice(0, 6) };
}
export async function paidOrders(env, origin) {
  const keys = []; let cursor;
  for (let i = 0; i < 10; i++) {                                 // up to 10,000 orders: plenty for a long while
    const page = await env.ORDERS.list({ prefix: "orders/", limit: 1000, ...(cursor ? { cursor } : {}) });
    keys.push(...page.objects.map((o) => o.key).filter((k) => /^orders\/[0-9a-f-]{36}\.json$/.test(k)));
    if (!page.truncated) break; cursor = page.cursor;
  }
  const out = [];
  for (let i = 0; i < keys.length; i += 25) {
    const batch = await Promise.all(keys.slice(i, i + 25).map((k) => readJSON(env, k).catch(() => null)));
    for (const o of batch) if (o && o.status === "emailed" && Array.isArray(o.items)) out.push(orderRow(o, origin));
  }
  return out.sort((x, y) => String(y.paid).localeCompare(String(x.paid)));
}
export function postedEmail(o, words) {
  // o: { number, date, first, carrier, number, track: { name, number, link }, items: [{ name, picture, size }], delivery: { name, time }, address: [..] }
  // words: the wording from the admin page's Emails tab (emailWords), else as built
  const F = MAIL_FONT, INK = MAIL_INK, MUTED = MAIL_MUTED, LINE = MAIL_LINE, t = o.track;
  const W = words || emailWords({}, "orderPosted");
  const V = { "first name": o.first || "", "order number": o.number, carrier: t.name, delivery: o.delivery.time ? o.delivery.name : "", "delivery time": o.delivery.time || "" };
  const hello = fillText(W.heading, V);
  const nb = (s) => `<span style="white-space:nowrap">${esc(s)}</span>`;
  const rows = o.items.map((it, i) => `<tr><td style="padding:12px 0;${i === o.items.length - 1 ? "border-bottom:1px solid " + LINE : ""}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td class="pic" width="96" style="width:96px;vertical-align:top;padding-right:14px">${it.picture ? `<img src="${esc(it.picture)}" width="96" alt="${esc(it.name)}" style="width:100%;max-width:96px;height:auto;border-radius:8px;display:block;border:0">` : ""}</td>
<td style="vertical-align:top;font:400 14px/21px ${F};color:${MUTED}"><b style="display:block;font:700 16px/22px ${F};color:${INK}">${esc(it.name)}</b>${esc(it.size)}</td></tr></table></td></tr>`).join("");
  const box = t.number || t.link ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 18px" bgcolor="#FFF3EE"><tr>
<td style="padding:16px 18px;border-radius:12px 0 0 12px;background:#FFF3EE;font:400 14px/21px ${F};color:${INK}"><b style="display:block;font:700 14px/21px ${F}">${esc(t.name)} tracking</b>${t.number ? esc(t.number) : "Follow it with the link"}</td>
<td style="padding:16px 18px;border-radius:0 12px 12px 0;background:#FFF3EE;text-align:right;vertical-align:middle">${t.link ? `<a href="${esc(t.link)}" style="display:inline-block;padding:10px 16px;border-radius:10px;background:${MAIL_TONES.customer.band};color:#ffffff;font:700 14px/18px ${F};text-decoration:none;white-space:nowrap">Track your parcel</a>` : ""}</td></tr></table>` : "";
  const body = mailP(fillHtml(W.body, V).split(esc(o.delivery.time || "\u0000")).join(o.delivery.time ? nb(o.delivery.time) : ""), !box)
    + box + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px">${rows}</table>`
    + mailTwo(mailLabel("Posting to") + (o.address.length ? o.address.map(plainAddr).join("<br>") : "The address you gave at checkout"),
              mailLabel("Delivery") + esc(o.delivery.name) + (o.delivery.time ? "<br>" + mailMuted(nb(o.delivery.time)) : ""));
  const html = cardEmail({ tone: "customer", kicker: "Order " + esc(o.number), date: esc(o.date), title: esc(hello), body, preheader: esc(hello),
    footer: custFoot(fillHtml(W.footer, V) + `<br><br>`) });
  const text = [hello, "Order " + o.number + ", " + o.date, "", fillText(W.body, V),
    ...(t.number ? ["", t.name + " tracking: " + t.number] : []), ...(t.link ? ["Track your parcel: " + t.link] : []), "",
    ...o.items.map((it) => it.name + "  " + it.size), "", "Posting to:", ...(o.address.length ? o.address : ["The address you gave at checkout"]), "",
    fillText(W.footer, V), "", "Misogi Model  misogimodel.com"].join("\n");
  return { subject: fillText(W.subject, V).replace(/\s+/g, " "), html, text };
}
/* (16 Dec, ID107) "How did we do?": a few days after an order is posted, the customer is asked for
   stars, a comment and photos. Each star is a button to the feedback page with that star already
   picked. Built and testable from the admin page's Emails tab; the automatic sending and the feedback
   page come next. */
export function feedbackEmail(o, words) {
  // o: { number, date, first, link: base address for the feedback page, items: [{ name, picture, size }] }
  // words: the wording from the admin page's Emails tab (emailWords), else as built
  const F = MAIL_FONT, INK = MAIL_INK, MUTED = MAIL_MUTED, LINE = MAIL_LINE, band = MAIL_TONES.customer.band;
  const W = words || emailWords({}, "feedbackRequest");
  const V = { "first name": o.first || "", "order number": o.number, models: o.items.length > 1 ? "models" : "model" };
  const fill = (t) => fillText(t, V), lines = (t) => fillHtml(t, V);
  const hello = fill(W.heading);
  const go = (n) => o.link + (o.link.includes("?") ? "&" : "?") + "stars=" + n;
  const stars = [1, 2, 3, 4, 5].map((n) => `<td style="padding:0 4px;text-align:center"><a href="${esc(go(n))}" style="display:block;width:56px;height:56px;border-radius:12px;background:#FFF3EE;color:${band};font:400 30px/56px Arial,sans-serif;text-decoration:none" aria-label="${n} star${n > 1 ? "s" : ""}">&#9733;</a><div style="padding-top:6px;font:600 13px/16px ${F};color:${MUTED}">${n}</div></td>`).join("");
  const rows = o.items.map((it) => `<tr><td style="padding:12px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td class="pic" width="96" style="width:96px;vertical-align:top;padding-right:14px">${it.picture ? `<img src="${esc(it.picture)}" width="96" alt="${esc(it.name)}" style="width:100%;max-width:96px;height:auto;border-radius:8px;display:block;border:0">` : ""}</td>
<td style="vertical-align:middle;font:400 14px/21px ${F};color:${MUTED}"><b style="display:block;font:700 16px/22px ${F};color:${INK}">${esc(it.name)}</b>${esc(it.size)}</td></tr></table></td></tr>`).join("");
  const body = mailP(lines(W.body), false)
    + `<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:4px auto 0"><tr>${stars}</tr></table>`
    + `<p style="margin:10px 0 18px;text-align:center;font:400 14px/20px ${F};color:${MUTED}">${lines(W.hint)}</p>`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid ${LINE}">${rows}</table>`;
  const html = cardEmail({ tone: "customer", kicker: "Order " + esc(o.number), date: esc(o.date), title: esc(hello), body, preheader: esc(hello + " Tap a star: it takes about a minute."),
    footer: custFoot(lines(W.footer) + `<br><br>`) });
  const text = [hello, "Order " + o.number + ", " + o.date, "", fill(W.body), "", fill(W.hint),
    ...[5, 4, 3, 2, 1].map((n) => "★".repeat(n) + "  " + go(n)), "", ...o.items.map((it) => it.name + "  " + it.size), "",
    fill(W.footer), "", "Misogi Model  misogimodel.com"].join("\n");
  return { subject: fill(W.subject).replace(/\s+/g, " ").trim(), html, text };
}
/* ---- (17 Dec, ID107) Feedback: the customer's page, the admin page's Feedback tab and the daily ask ----
   Each order has its own private feedback link (/feedback/?o=<order>&k=<signature>), so only the person
   emailed can leave feedback on it, and they can come back to the same link to change it. A reply is kept
   on the order: { asked, rating 1-5, comment, share (OK to share their comment and photos, first name only;
   ticked to start on the page, 17 Dec; only a clear "yes" counts), photos: [{ id, bytes }], at, updated, seen }. Photos are made into JPEGs on their
   phone or computer (which also drops where they were taken) and kept privately under feedback/<order>/. */
const feedbackSig = (env, id) => hmac(env.ORDER_SECRET, id + ":feedback");
export async function feedbackLink(env, origin, id) { return origin + "/feedback/?o=" + id + "&k=" + await feedbackSig(env, id); }
const FB_MAX_PHOTOS = 3, FB_MAX_BYTES = 10 * 1024 * 1024, FB_MAX_COMMENT = 2000;
const photoKey = (id, pid) => "feedback/" + id + "/" + pid + ".jpg";
function feedbackRow(o, origin) {
  const f = o.feedback;
  if (!f) return null;
  if (!f.rating) return f.asked ? { asked: f.asked } : null;
  return { rating: f.rating, at: f.at, updated: f.updated || f.at, asked: f.asked || null, comment: f.comment || "", share: !!f.share, seen: !!f.seen,
           photos: (f.photos || []).map((p) => origin + "/api/admin/orders/" + o.id + "/photo/" + p.id) };
}
const FB_SAMPLE = { number: "MM-AB12C", first: "Sam", items: [{ name: "Matterhorn", size: "The Expedition (25 cm \u00d7 25 cm)", picture: "/images/email/hero-hornli.jpg" }], posted: "" };
// the order behind a feedback link, or why there isn't one
async function feedbackOrder(env, id, k) {
  if (!ID.test(String(id || "")) || typeof k !== "string" || !sameText(k, await feedbackSig(env, id))) return { error: [403, "This feedback link isn't right. Please use the link in your email."] };
  const o = await readJSON(env, orderKey(id));
  if (!o || o.status !== "emailed" || !Array.isArray(o.items)) return { error: [404, "We couldn't find that order."] };
  if (o.step === "cancelled") return { error: [410, "That order was cancelled, so there's nothing to review."] };
  return { o };
}
function feedbackView(o, origin, id, k) {
  const p = o.price || {}, f = o.feedback && o.feedback.rating ? o.feedback : null;
  return { number: o.number || o.id.slice(0, 8), first: orderFirst(o), posted: o.posted ? o.posted.at : "",
    items: o.items.slice(0, 6).map((itemId, i) => ({ name: (o.names && o.names[i]) || "Model " + (i + 1), picture: origin + "/api/items/" + itemId + "/preview.jpg",
      size: p.items && p.items[i] && p.items[i].size ? p.items[i].size.name + " (" + p.items[i].size.dims + ")" : "" })),
    feedback: f ? { rating: f.rating, comment: f.comment || "", share: !!f.share,
      photos: (f.photos || []).map((x) => ({ id: x.id, url: origin + "/api/feedback/photo?o=" + id + "&k=" + k + "&p=" + x.id })) } : null };
}
const isJpeg = (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const newPhotoId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((x) => x.toString(16).padStart(2, "0")).join("");
async function feedbackRoute(request, env, url, m, parts, wait) {
  const test = url.searchParams.get("test") === "1";
  if (parts.length === 1 && m === "GET") {
    if (test) return json({ test: true, ...FB_SAMPLE, feedback: null });
    const id = url.searchParams.get("o") || "", k = url.searchParams.get("k") || "", { o, error } = await feedbackOrder(env, id, k);
    if (error) return fail(...error);
    return json(feedbackView(o, url.origin, id, k));
  }
  if (parts.length === 2 && parts[1] === "photo" && m === "GET") {
    const id = url.searchParams.get("o") || "", k = url.searchParams.get("k") || "", pid = url.searchParams.get("p") || "", { o, error } = await feedbackOrder(env, id, k);
    if (error) return fail(...error);
    if (!/^[0-9a-f]{16}$/.test(pid) || !((o.feedback && o.feedback.photos) || []).some((x) => x.id === pid)) return fail(404, "No such photo.");
    return photoResponse(env, id, pid);
  }
  if (parts.length === 1 && m === "POST") {
    if (Number(request.headers.get("content-length") || 0) > FB_MAX_PHOTOS * FB_MAX_BYTES + 200000) return fail(413, "Those photos are too big all together: please use smaller ones.");
    let form; try { form = await request.formData(); } catch (e) { return fail(400, "That didn't come through properly. Please try again."); }
    const rating = Number(form.get("rating")), comment = String(form.get("comment") || "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return fail(400, "Please pick a star rating.");
    if (comment.length > FB_MAX_COMMENT) return fail(400, "Please keep your comment under " + FB_MAX_COMMENT + " characters.");
    const share = form.get("share") === "yes", keep = String(form.get("keep") || "").split(",").filter((x) => /^[0-9a-f]{16}$/.test(x));
    const files = form.getAll("photo").filter((x) => x && typeof x === "object" && typeof x.arrayBuffer === "function");
    const photos = [];
    for (const f of files) {
      if (f.size > FB_MAX_BYTES) return fail(413, "One of the photos is over 10 MB: please pick a smaller one.");
      const b = new Uint8Array(await f.arrayBuffer());
      if (!isJpeg(b)) return fail(400, "One of the photos couldn't be read: please use a JPG or PNG.");
      photos.push(b);
    }
    if (test) {
      if (keep.length + photos.length > FB_MAX_PHOTOS) return fail(400, "Up to " + FB_MAX_PHOTOS + " photos, please.");
      return json({ ok: true, test: true, rating, photos: photos.length });
    }
    const id = String(form.get("o") || ""), k = String(form.get("k") || ""), { o, error } = await feedbackOrder(env, id, k);
    if (error) return fail(...error);
    const before = (o.feedback && o.feedback.photos) || [], kept = before.filter((x) => keep.includes(x.id));
    if (kept.length + photos.length > FB_MAX_PHOTOS) return fail(400, "Up to " + FB_MAX_PHOTOS + " photos, please.");
    const added = [];
    for (const b of photos) { const pid = newPhotoId(); await env.ORDERS.put(photoKey(id, pid), b, { httpMetadata: { contentType: "image/jpeg" } }); added.push({ id: pid, bytes: b.length }); }
    for (const x of before) if (!keep.includes(x.id)) await env.ORDERS.delete(photoKey(id, x.id)).catch(() => {});
    const now = new Date().toISOString(), was = o.feedback || {};
    // read again just before writing, so a step change made meanwhile on the admin page isn't lost
    const fresh = (await readJSON(env, orderKey(id))) || o;
    fresh.feedback = { asked: was.asked || null, rating, comment, share, photos: [...kept, ...added], at: was.at || now, updated: now, seen: false };
    await writeJSON(env, orderKey(id), fresh);
    const job = later(wait, Promise.all([syncSheet(env, id), feedbackNote(env, url.origin, fresh, !!was.rating).catch(() => {})])); if (job) await job;
    return json({ ok: true, rating, photos: fresh.feedback.photos.length, share });
  }
  return fail(405, "Not allowed.");
}
/* (17 Dec) "New feedback", to you only: who, which order, the stars, their comment, OK to share or Private,
   and their photos attached (up to 3, within 15 MB all together; any left out are on the Feedback tab).
   Sent when a customer sends their feedback, and again (marked "changed") if they change it. Reply goes
   to the customer. */
export function feedbackNoteEmail(f, words) {
  // f: { name, email, number, models: [names], rating, comment, share, photos: count, changed, link }
  const W = words || emailWords({}, "feedbackNote"), first = String(f.name || "").split(" ")[0] || "A customer";
  const stars = "★".repeat(f.rating) + "☆".repeat(5 - f.rating);
  const V = { name: f.name || "A customer", "first name": first, "order number": f.number, stars };
  const F = MAIL_FONT, ok = f.share;
  const body = `<p style="margin:0 0 16px;font:400 30px/34px Arial,sans-serif;letter-spacing:3px;color:#E4572E">${"&#9733;".repeat(f.rating)}<span style="color:#DDD7CC">${"&#9733;".repeat(5 - f.rating)}</span>
<span style="font:700 15px/20px ${F};letter-spacing:0;color:${MAIL_INK};vertical-align:middle;padding-left:8px">${f.rating} out of 5</span></p>`
    + mailTwo(mailLabel("From") + esc(f.name || "A customer") + (f.email ? "<br>" + mailMuted(esc(f.email)) : ""),
              mailLabel("Order") + esc(f.number) + (f.models && f.models.length ? "<br>" + mailMuted(esc(f.models.join(", "))) : ""))
    + `<p style="margin:12px 0 18px"><span style="display:inline-block;padding:4px 10px;border-radius:999px;font:700 13px/18px ${F};background:${ok ? "#E6F4EA" : "#F1EFEA"};color:${ok ? "#1E7B3A" : "#5B6470"}">${ok ? "OK to share" : "Private: not to be shared"}</span></p>`
    + (f.comment ? mailLabel("Their comment") + msgBox(f.comment) : `<p style="margin:14px 0 0;font:400 15px/22px ${F};color:${MAIL_MUTED}">No comment, just stars.</p>`)
    + `<p style="margin:14px 0 0;font:400 14px/21px ${F};color:${MAIL_MUTED}">${f.photos ? f.photos + (f.photos === 1 ? " photo" : " photos") + (f.attached < f.photos ? ", " + f.attached + " attached (the rest are on the Feedback tab)" : ", attached") : "No photos"}</p>`
    + (f.link ? `<p style="margin:18px 0 0;text-align:right"><a href="${esc(f.link)}" style="display:inline-block;padding:9px 14px;border-radius:8px;background:${MAIL_TONES.you.band};color:#ffffff;font:700 14px/18px ${F};text-decoration:none">Open the Feedback tab</a></p>` : "");
  return { subject: (f.changed ? "Changed: " : "") + fillText(W.subject, V).replace(/\s+/g, " "),
    html: cardEmail({ tone: "you", kicker: f.changed ? "Feedback changed" : "New feedback", date: esc(mailDate()), title: fillHtml(W.heading, V), body,
      footer: fillHtml(W.footer, V) + "<br><br>" + YOU_FOOT }),
    text: [(f.changed ? "Feedback changed: " : "New feedback: ") + stars + " " + f.rating + "/5", "From: " + (f.name || "A customer") + (f.email ? " <" + f.email + ">" : ""),
      "Order: " + f.number + (f.models && f.models.length ? " (" + f.models.join(", ") + ")" : ""), ok ? "OK to share" : "Private: not to be shared", "",
      f.comment || "No comment, just stars.", "", f.photos ? f.photos + (f.photos === 1 ? " photo" : " photos") : "No photos", ...(f.link ? ["", "Feedback tab: " + f.link] : [])].join("\n") };
}
const NOTE_ATTACH_BUDGET = 15 * 1024 * 1024;
async function feedbackNote(env, origin, o, changed) {
  if (!env.RESEND_API_KEY || !env.ORDER_EMAIL_TO) return;
  const settings = await loadSettings(env, siteOf(origin)), set = emailSetting(settings, "feedbackNote");
  if (!set.on) return;
  const f = o.feedback, attachments = [];
  let budget = NOTE_ATTACH_BUDGET;
  for (const [i, ph] of (f.photos || []).entries()) {
    const obj = await env.ORDERS.get(photoKey(o.id, ph.id)).catch(() => null); if (!obj) continue;
    const b = new Uint8Array(await obj.arrayBuffer()); if (b.length > budget) continue; budget -= b.length;
    let bin = ""; for (let j = 0; j < b.length; j += 0x8000) bin += String.fromCharCode.apply(null, b.subarray(j, j + 0x8000));
    attachments.push({ filename: (o.number || o.id.slice(0, 8)) + "-photo-" + (i + 1) + ".jpg", content: btoa(bin) });
  }
  const email = String((o.customer && o.customer.email) || "").trim();
  const m = feedbackNoteEmail({ name: String((o.customer && o.customer.name) || (o.shipTo && o.shipTo.name) || "").slice(0, 80), email: EMAIL.test(email.toLowerCase()) ? email : "",
    number: o.number || o.id.slice(0, 8), models: o.items.map((x, i) => (o.names && o.names[i]) || "Model " + (i + 1)).slice(0, 6), rating: f.rating, comment: f.comment, share: f.share,
    photos: (f.photos || []).length, attached: attachments.length, changed, link: origin + "/admin/#feedback" }, emailWords(settings, "feedbackNote"));
  const r = await resendPost(env, { from: env.ORDER_EMAIL_FROM || "misogimodel orders <orders@send.misogimodel.com>", to: [env.ORDER_EMAIL_TO], ...copies(set, true),
    ...(EMAIL.test(email.toLowerCase()) ? { reply_to: email } : {}), subject: m.subject, html: m.html, text: m.text, ...(attachments.length ? { attachments } : {}) });
  if (!r.ok) console.log("email: the new feedback note wasn't sent, Resend said " + r.status);
}
async function photoResponse(env, id, pid) {
  const obj = await env.ORDERS.get(photoKey(id, pid));
  if (!obj) return fail(404, "No such photo.");
  return new Response(obj.body, { headers: { "content-type": "image/jpeg", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "content-disposition": 'inline; filename="' + id.slice(0, 8) + "-" + pid.slice(0, 6) + '.jpg"' } });
}
/* Sends "How did we do?" for one order and notes when. Used by the daily run and the admin page's "Ask for
   feedback". Says why not if it can't. */
async function askFeedback(env, origin, o, settings) {
  const set = emailSetting(settings, "feedbackRequest"), email = String((o.customer && o.customer.email) || "").trim();
  if (!set.on) return "the How did we do? email is switched off on the Emails tab";
  if (!o.posted) return "it isn't posted yet";
  if (o.step === "cancelled") return "it's cancelled";
  if (o.feedback && (o.feedback.asked || o.feedback.rating)) return "they've been asked already";
  if (!EMAIL.test(email.toLowerCase()) || !env.RESEND_API_KEY) return "there's no email address for them";
  const d = postedDetails(o, origin, {}), m = feedbackEmail({ number: d.number, date: mailDate(), first: d.first, link: await feedbackLink(env, origin, o.id), items: d.items },
    emailWords(settings, "feedbackRequest"));
  const r = await resendPost(env, { from: env.ORDER_EMAIL_FROM || "misogimodel orders <orders@send.misogimodel.com>", to: [email], ...copies(set, false),
    reply_to: replyTo(env), subject: m.subject, html: m.html, text: m.text });
  if (!r.ok) return "Resend didn't send it (" + r.status + ")";
  const fresh = (await readJSON(env, orderKey(o.id))) || o;
  fresh.feedback = { ...(fresh.feedback || {}), asked: new Date().toISOString() };
  await writeJSON(env, orderKey(o.id), fresh);
  return "";
}
export const FEEDBACK_AFTER_DAYS = 7;
/* (17 Dec) The daily run: a small Cloudflare Worker (workers/feedback-cron) calls POST /api/cron/feedback on
   the live site each morning with CRON_SECRET. Every real (live-payment) order posted 7 or more days ago,
   not cancelled and not yet asked, is sent "How did we do?" once. At most 40 a day; the rest go the next day. */
export async function feedbackDue(env, origin, now = Date.now()) {
  const settings = await loadSettings(env, siteOf(origin));
  if (!emailSetting(settings, "feedbackRequest").on) return { sent: [], skipped: "switched off" };
  const keys = []; let cursor;
  for (let i = 0; i < 10; i++) {
    const page = await env.ORDERS.list({ prefix: "orders/", limit: 1000, ...(cursor ? { cursor } : {}) });
    keys.push(...page.objects.map((x) => x.key).filter((k) => /^orders\/[0-9a-f-]{36}\.json$/.test(k)));
    if (!page.truncated) break; cursor = page.cursor;
  }
  const due = [];
  for (let i = 0; i < keys.length; i += 25) {
    const batch = await Promise.all(keys.slice(i, i + 25).map((k) => readJSON(env, k).catch(() => null)));
    for (const o of batch) if (o && o.status === "emailed" && o.live === true && o.posted && o.posted.at && o.step !== "cancelled" && !(o.feedback && (o.feedback.asked || o.feedback.rating))
      && now - Date.parse(o.posted.at) >= FEEDBACK_AFTER_DAYS * 86400000) due.push(o);
  }
  due.sort((a, b) => String(a.posted.at).localeCompare(String(b.posted.at)));
  const sent = [], failed = [];
  for (const o of due.slice(0, 40)) {
    const why = await askFeedback(env, origin, o, settings);
    if (why) failed.push((o.number || o.id.slice(0, 8)) + ": " + why);
    else { sent.push(o.number || o.id.slice(0, 8)); await syncSheet(env, o.id).catch(() => {}); }
  }
  return { sent, failed, waiting: Math.max(0, due.length - 40) };
}
function postedDetails(order, origin, track) {
  const p = order.price || {}, cur = p.currency || PRICING.currency;
  return { number: order.number || order.id.slice(0, 8), date: mailDate(), first: orderFirst(order), track,
    items: order.items.map((itemId, i) => ({ name: (order.names && order.names[i]) || "Model " + (i + 1), picture: origin + "/api/items/" + itemId + "/preview.jpg",
      size: p.items && p.items[i] && p.items[i].size ? p.items[i].size.name + " (" + p.items[i].size.dims + ")" : "" })),
    delivery: { name: p.shipping ? deliveryName(p.shipping.label) : "Delivery", time: (p.shipping && p.shipping.note) || "" }, address: orderAddress(order).lines };
}
async function markPosted(env, origin, id, body, who, wait) {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) return fail(400, "That isn't an order number.");
  const order = await readJSON(env, orderKey(id));
  if (!order || order.status !== "emailed") return fail(404, "There's no paid order like that.");
  if (order.posted) return fail(409, "That order is already marked as posted.");
  if (order.step === "cancelled") return fail(409, "That order is cancelled: change its step first if it's going out after all.");
  const track = tracking(body);
  if (track.error) return fail(400, track.error);
  const email = String((order.customer && order.customer.email) || "").trim(), settings = await loadSettings(env, siteOf(origin)), set = emailSetting(settings, "orderPosted");
  let emailed = false;
  if (body.email !== false && set.on && EMAIL.test(email.toLowerCase()) && env.RESEND_API_KEY) {
    const m = postedEmail(postedDetails(order, origin, track), emailWords(settings, "orderPosted"));
    const r = await resendPost(env, { from: env.ORDER_EMAIL_FROM || "misogimodel orders <orders@send.misogimodel.com>", to: [email], ...copies(set, false),
      reply_to: replyTo(env), subject: m.subject, html: m.html, text: m.text });
    if (!r.ok) return fail(502, "The email to the customer couldn't be sent, so the order isn't marked as posted yet. Please try again.");
    emailed = true;
  }
  order.posted = { at: new Date().toISOString(), by: String(who || "").trim().toLowerCase(), carrier: track.carrier, name: track.name, number: track.number, link: track.link, emailed };
  order.step = "posted"; order.stepAt = order.posted.at;
  await writeJSON(env, orderKey(id), order);
  const job = later(wait, syncSheet(env, id)); if (job) await job;   // the sheet follows, without holding the page up
  return json({ order: orderRow(order, origin) });
}

async function setStep(env, origin, id, body, who, wait) {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) return fail(400, "That isn't an order number.");
  const step = String((body && body.step) || "");
  if (!STEPS.some((x) => x[0] === step)) return fail(400, "There's no step called that.");
  if (step === "posted") return fail(400, "Use Mark as posted: it records how it went and can email the customer.");
  const order = await readJSON(env, orderKey(id));
  if (!order || order.status !== "emailed") return fail(404, "There's no paid order like that.");
  if (order.posted) return fail(409, "That order has been posted, so its step can't change.");
  order.step = step; order.stepAt = new Date().toISOString(); order.stepBy = String(who || "").trim().toLowerCase();
  await writeJSON(env, orderKey(id), order);
  const job = later(wait, syncSheet(env, id)); if (job) await job;   // the sheet follows, without holding the page up
  return json({ order: orderRow(order, origin) });
}

async function adminView(env, site) {
  const other = site === "Live" ? "Preview" : "Live";
  const mine = await loadSettings(env, site), theirs = await loadSettings(env, other);
  const savedObj = env.ORDERS ? await env.ORDERS.head(settingsKey(site)) : null;
  return json({ site, other, settings: mine, otherSettings: theirs, same: sameSections(mine, theirs), sections: SECTIONS,
                saved: savedObj && savedObj.uploaded ? new Date(savedObj.uploaded).toISOString() : null });
}
async function adminRoute(request, env, parts, m, wait) {
  const who = await verifyAccess(request, env);
  if (!who.ok) return fail(403, who.why);
  if (!env.ORDERS) return fail(503, "The settings storage (ORDERS) isn't connected on this site.");
  const site = siteOf(new URL(request.url).origin);
  if (parts[1] === "settings" && parts.length === 2) {
    if (m === "GET") return adminView(env, site);
    if (m === "PUT") {
      let body; try { body = await request.json(); } catch (e) { return fail(400, "Those settings didn't come through properly."); }
      if (!body || typeof body.settings !== "object") return fail(400, "There were no settings.");
      const wrong = checkSettings(body.settings);
      if (wrong.length) return fail(400, wrong[0].msg);
      const was = await loadSettings(env, site), now = sanitise(body.settings);
      await writeJSON(env, settingsKey(site), now);
      await recordChange(env, { site, who: who.email, action: "save", before: was, after: now });
      return adminView(env, site);
    }
    return fail(405, "Not allowed.");
  }
  if (parts[1] === "history" && parts.length === 2 && m === "GET") return history(env, new URL(request.url));
  // (26 Nov) an order's print files, for the page that joins them into one (/admin/combine/?order=…):
  // only links are handed out; the joining happens in your browser, never here
  if (parts[1] === "orders" && parts.length === 4 && parts[3] === "files" && m === "GET") {
    const id = parts[2];
    if (!/^[0-9a-f-]{36}$/.test(id)) return fail(400, "That isn't an order number.");
    const order = await readJSON(env, orderKey(id));
    if (!order) return fail(404, "No such order.");
    const origin = new URL(request.url).origin, short = order.number || id.slice(0, 8), files = [];
    for (let i = 0; i < order.items.length; i++) {
      const itemId = order.items[i];
      files.push({ n: i + 1, name: short + "-" + (i + 1), url: origin + "/api/items/" + itemId + "/model?key=" + await modelKey(env, itemId) });
    }
    return json({ order: short, files });
  }
  if (parts[1] === "orders" && parts.length === 2 && m === "GET") return json({ orders: await paidOrders(env, new URL(request.url).origin), carriers: CARRIERS, steps: STEPS });
  if (parts[1] === "orders" && parts.length === 4 && parts[3] === "step" && m === "POST") {
    let body; try { body = await request.json(); } catch (e) { body = {}; }
    return setStep(env, new URL(request.url).origin, parts[2], body || {}, who.email, wait);
  }
  if (parts[1] === "orders" && parts.length === 4 && parts[3] === "posted" && m === "POST") {
    let body; try { body = await request.json(); } catch (e) { body = {}; }
    return markPosted(env, new URL(request.url).origin, parts[2], body || {}, who.email, wait);
  }
  if (parts[1] === "orders" && parts.length === 5 && parts[3] === "photo" && m === "GET") {   // (17 Dec) a feedback photo
    const id = parts[2], pid = parts[4];
    if (!ID.test(id) || !/^[0-9a-f]{16}$/.test(pid)) return fail(400, "That isn't a photo.");
    const o = await readJSON(env, orderKey(id));
    if (!o || !((o.feedback && o.feedback.photos) || []).some((x) => x.id === pid)) return fail(404, "No such photo.");
    return photoResponse(env, id, pid);
  }
  if (parts[1] === "orders" && parts.length === 4 && parts[3] === "ask" && m === "POST") {      // (17 Dec) Ask for feedback now
    const id = parts[2]; if (!ID.test(id)) return fail(400, "That isn't an order number.");
    const o = await readJSON(env, orderKey(id)); if (!o || o.status !== "emailed") return fail(404, "There's no paid order like that.");
    const origin = new URL(request.url).origin, why = await askFeedback(env, origin, o, await loadSettings(env, site));
    if (why) return fail(409, "It wasn't sent: " + why + ".");
    const job = later(wait, syncSheet(env, id)); if (job) await job;
    return json({ order: orderRow(await readJSON(env, orderKey(id)), origin) });
  }
  if (parts[1] === "feedback" && parts[2] === "seen" && parts.length === 3 && m === "POST") {  // (17 Dec) the Feedback tab's new replies have been seen
    let body; try { body = await request.json(); } catch (e) { body = {}; }
    const ids = Array.isArray(body && body.ids) ? body.ids.filter((x) => ID.test(String(x))).slice(0, 200) : [];
    let n = 0;
    for (const id of ids) { const o = await readJSON(env, orderKey(id)); if (o && o.feedback && o.feedback.rating && !o.feedback.seen) { o.feedback.seen = true; await writeJSON(env, orderKey(id), o); n++; } }
    return json({ seen: n });
  }
  if (parts[1] === "parts-file" && parts.length === 2 && m === "POST") {   // (1 Jan) pins and staples, printed in batches
    let body; try { body = await request.json(); } catch (e) { body = {}; }
    return sendPartsFile(env, body || {});
  }
  if (parts[1] === "test-email" && parts.length === 2 && m === "POST") {
    let body; try { body = await request.json(); } catch (e) { body = {}; }
    return testEmail(env, new URL(request.url).origin, String((body && body.email) || ""));
  }
  if (parts[1] === "copy" && parts.length === 2 && m === "POST") {
    if (site !== "Live") return fail(400, "Copying only goes from Preview to Live, on the live site's admin page.");
    let body; try { body = await request.json(); } catch (e) { body = {}; }
    const section = String((body && body.section) || "");
    if (section !== "all" && !SECTIONS.includes(section)) return fail(400, "There's no section called that.");
    const live = await loadSettings(env, "Live"), preview = await loadSettings(env, "Preview"), now = copySections(live, preview, section);
    await writeJSON(env, settingsKey("Live"), now);
    await recordChange(env, { site: "Live", who: who.email, action: "copy", section, before: live, after: now });
    return adminView(env, site);
  }
  return fail(404, "Not found.");
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url), m = request.method;
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "contact" && parts.length === 1) {          // needs none of the ordering set-up
    if (m === "GET") return json({ turnstile: env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET ? String(env.TURNSTILE_SITE_KEY) : null });   // (16 Dec) the page asks whether to show the bot check
    if (m !== "POST") return fail(405, "Not allowed.");
    try { return await contact(request, env); } catch (err) { return fail(502, "Your message couldn't be sent just now. Please try again in a little while."); }
  }
  if (parts[0] === "unsubscribe" && parts.length === 1) {      // needs none of the ordering set-up
    if (m !== "GET" && m !== "POST") return fail(405, "Not allowed.");
    try { return await unsubscribe(request, env, url); }
    catch (err) { return page(502, "Please try again", "<h1>That didn't work just now</h1><p>Please try again in a little while.</p>"); }
  }
  if (parts[0] === "settings" && parts.length === 1) {         // what's on offer: anyone may read it
    if (m !== "GET") return fail(405, "Not allowed.");
    return json(publicView(await loadSettings(env, siteOf(url.origin))));
  }
  if (parts[0] === "admin") {                                  // the admin page's: only with your Cloudflare Access pass
    try { return await adminRoute(request, env, parts, m, context.waitUntil ? context.waitUntil.bind(context) : null); } catch (err) { return fail(500, "The settings couldn't be saved: " + (err && err.message ? err.message : "unknown")); }
  }
  if (parts[0] === "newsletter" && parts.length === 1) {       // needs none of the ordering set-up
    if (m === "GET") return json({ turnstile: env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET ? String(env.TURNSTILE_SITE_KEY) : null });   // the page asks whether to show the check
    if (m !== "POST") return fail(405, "Not allowed.");
    try { return await newsletter(request, env); } catch (err) { return fail(502, "We couldn't sign you up just now. Please try again in a little while."); }
  }
  if (parts[0] === "feedback" && parts.length <= 2) {          // (17 Dec) the customer's feedback page
    if (!env.ORDERS || !env.ORDER_SECRET) return fail(503, "Feedback isn't switched on just yet.");
    try { return await feedbackRoute(request, env, url, m, parts, context.waitUntil ? context.waitUntil.bind(context) : null); }
    catch (err) { return fail(500, "Your feedback couldn't be saved just now. Please try again in a little while."); }
  }
  if (parts[0] === "cron" && parts[1] === "feedback" && parts.length === 2) {   // (17 Dec) the daily "How did we do?" run
    if (m !== "POST") return fail(405, "Not allowed.");
    if (!env.CRON_SECRET || !env.ORDERS || !env.ORDER_SECRET) return fail(503, "The daily feedback emails aren't set up on this site (CRON_SECRET).");
    if (!sameText(request.headers.get("authorization") || "", "Bearer " + env.CRON_SECRET)) return fail(403, "Not allowed.");
    return json(await feedbackDue(env, url.origin));
  }
  // Not set up yet (no storage bound, or no secrets): say so plainly rather than failing half way.
  const missing = ["ORDERS", "ORDER_SECRET"].concat(parts[0] === "checkout" ? ["STRIPE_SECRET_KEY"] : [])
    .concat(parts[0] === "stripe-webhook" ? ["STRIPE_WEBHOOK_SECRET", "RESEND_API_KEY", "ORDER_EMAIL_TO"] : [])
    .filter((k) => !env[k]);
  if (missing.length) {
    console.log("misogimodel orders are not set up: missing " + missing.join(", "));
    // On the test sites (*.pages.dev) say which settings are missing, to make setting up easier;
    // the live site keeps the plain message.
    const test = url.hostname.endsWith(".pages.dev");
    return fail(503, "Ordering isn't switched on just yet" + (test ? " (missing on this site: " + missing.join(", ") + ")" : ""));
  }
  try {
    if (parts[0] === "stripe-webhook" && m === "POST") return await webhook(request, env);
    if (parts[0] === "checkout" && m === "POST") return await checkout(request, env);
    if (parts[0] === "basket-check" && m === "POST") return await basketCheck(request, env);
    if (parts[0] !== "items") return fail(404, "Not found.");
    if (parts.length === 1 && m === "POST") return await createItem(request, env);
    const id = parts[1] || "";
    if (!ID.test(id)) return fail(404, "Not found.");
    if (m === "GET" && parts[2] === "preview.jpg") return await serve(env, id, "preview", request);
    if (m === "GET" && parts[2] === "model") return await serve(env, id, "model", request);
    const token = url.searchParams.get("token") || "";
    if (!sameText(token, await uploadToken(env, id))) return fail(403, "That link isn't valid.");
    if (m === "PUT" && (parts[2] === "model" || parts[2] === "preview")) return await upload(request, env, id, parts[2]);
    return fail(404, "Not found.");
  } catch (err) {
    return fail(500, "Something went wrong with the order: " + (err && err.message ? err.message : "unknown"));
  }
}
