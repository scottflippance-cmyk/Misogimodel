/* misogimodel policies (20 Dec): the built-in wording of the four pages linked at the foot of every page.
   The admin page (/admin, Policies) can rewrite any of them; until it does, these are what the site shows.

   How the text is written (the same on the admin page):
     # A heading          a line starting with # is a heading
     - A point            lines starting with - are a list
     a blank line         starts a new paragraph
     {delivery options}   on a line of its own: the delivery options switched on in Shop, with their times and prices
     web and email addresses become links on their own.

   A first draft, written from how the site works on 20 Dec 2026. It is not legal advice: read it through
   before it goes live, and fill in anything in [square brackets]. */

export const POLICY_DATE = "2026-12-20";             // "Last updated" for the built-in wording
export const POLICY_MAX = 20000;                      // characters in one page

// [key, name on the admin page, address, what it covers]
export const POLICIES = [
  ["privacy", "Privacy policy", "/privacy", "What we collect, why, who helps us run the shop, how long we keep it, and people's rights."],
  ["deliveryReturns", "Delivery and returns", "/delivery-returns", "How long making and delivery take, what it costs, and what happens if something's wrong."],
  ["terms", "Terms of service", "/terms", "The agreement for buying from the site: orders, prices, made-to-order goods, legal rights and liability."],
  ["cookies", "Cookies", "/cookies", "What the site keeps in the browser and why. It only uses what it needs to work, so no cookie notice is needed."],
];

export const POLICY_TEXT = {
privacy: `Misogi Model makes 3D printed terrain models to order. We're based in Reading, United Kingdom, and we're responsible for the personal information you give us through misogimodel.com. This page explains what we collect, why, and what you can ask us to do with it.

# What we collect

When you order a model:
- your name, email address, delivery address and, if you give one, your phone number
- the design you made in the studio, including any GPX route you uploaded
- what you ordered, what you paid and how it was delivered

We never see or store your card details. Payment is handled by Stripe.

When you send us a message: your name, email address and what you write.

When you sign up for news: your email address and, if you give it, your first name.

When you tell us how we did: your rating, your comment, any photos you add, and whether you're happy for us to share them.

# Why we use it

- To make and deliver your model, and to email you about your order. We need this to carry out our contract with you.
- To answer your messages. This is in our legitimate interest in running the shop and helping you.
- To send you news, only if you've signed up. You can unsubscribe from any email, at any time.
- To keep the records the law requires, such as orders and payments for tax.

We only share your feedback photos or comments publicly if you tick "OK to share", and never with your full name or address.

# Who helps us

We use a few trusted services to run the shop. Each only gets what it needs:
- Stripe takes payment
- Resend sends our emails
- Cloudflare hosts the website and stores orders and designs
- Google Sheets keeps our list of orders to print
- the delivery company gets your name and address to deliver your parcel

When you use the studio, your browser also loads the map from Mapbox, place search from OpenStreetMap, height data from national mapping agencies and fonts from Google Fonts. These services see your internet address, as any website you visit does, but we don't send them anything about you.

Some of these services are based outside the UK. Where they are, they protect your information with the safeguards UK law requires.

We never sell your information.

# How long we keep it

- Orders: six years after the order, as tax law requires.
- Messages: up to two years after we last hear from you.
- News sign-ups: until you unsubscribe.
- Feedback: as long as the order record, unless you ask us to remove it sooner.

# Your rights

You can ask us for a copy of the information we hold about you, and ask us to correct it, delete it or stop using it. Use our contact page at https://misogimodel.com/contact or email scott@misogimodel.com. We'll reply within a month.

If you're unhappy with how we've handled your information, you can complain to the Information Commissioner's Office at https://ico.org.uk.`,

deliveryReturns: `# Making your model

Every model is 3D printed just for you after you order. We aim to post it within [X to Y] working days.

# Delivery

We deliver to addresses in the United Kingdom. These times are from when we post your model:

{delivery options}

We'll email you when your model is on its way, with tracking where the carrier provides it.

# If something's wrong

If your model arrives damaged, faulty or not as you ordered it, contact us within 30 days of delivery. Use our contact page at https://misogimodel.com/contact or reply to your order email, and include your order number and a photo. We'll put it right with a replacement or a refund.

# Changing your mind

Because each model is made to your own design, you can't cancel once we've started making it or return it if you change your mind. This is allowed under the Consumer Contracts Regulations for goods made to a customer's specification, and it doesn't affect your other legal rights.

If you need to change your order, get in touch as soon as you can. If we haven't started printing, we'll do our best to help.

# What to expect

Each model is printed layer by layer, so fine layer lines and small marks are a normal part of the process, not a fault. Colours can look different under different lighting and on different screens. Terrain and map features come from public data, which may be simplified or out of date in places.`,

terms: `These terms apply when you buy from misogimodel.com. Please read them before you order.

# About us

Misogi Model is based in Reading, United Kingdom. You can reach us through https://misogimodel.com/contact or at scott@misogimodel.com.

# Your order

When you place an order, you're offering to buy the models in your basket. Our contract starts when we email to confirm your order. If we can't make a model, we'll tell you and refund you in full.

You're responsible for checking your design before you order: the place, the size, the route, any text and the colours. We make your model exactly as you designed it.

# Prices and payment

Prices are in pounds sterling and are shown in the studio and your basket before you pay, with delivery shown separately. You pay in full when you order, by card through Stripe.

# Making and delivery

We make each model to order and post it to the address you give. Times and costs are on our delivery and returns page at https://misogimodel.com/delivery-returns. The model is yours, and your responsibility, once it's delivered.

# Made to your design

Because each model is made to your own specification, you can't cancel once we've started making it, and we can't take it back if you change your mind. This doesn't affect your legal rights if a model is damaged, faulty or not as described: see our delivery and returns page.

# Your rights

Nothing in these terms affects your legal rights under the Consumer Rights Act 2015. If a model is faulty or not as described, you're entitled to a repair, replacement or refund.

# Routes and designs you upload

You must have the right to use any GPX route or text you add. We only use your design to make your model and to help you with your order.

# Map data

Terrain and map features come from public sources, including national mapping agencies and OpenStreetMap. They're usually very accurate, but can be simplified or out of date in places. Our models are decorative and must never be used for navigation.

# Safety

Our models are decorative and not toys. They're not suitable for children under 14, as they can have small or sharp parts.

# Our responsibility to you

If we break these terms, we're responsible for loss or damage you suffer that was a foreseeable result. We're not responsible for loss that wasn't foreseeable, or for business losses. Nothing here limits our responsibility for death or personal injury caused by our negligence, for fraud, or for anything else the law doesn't allow us to limit.

# Changes and law

We may update these terms from time to time; the version on this page when you order is the one that applies. These terms are governed by the law of England and Wales. If you live in Scotland or Northern Ireland, you can also bring a claim in your local courts.`,

cookies: `We only use what the website needs to work. We don't use advertising or tracking cookies, and we don't follow you around the web.

# What we keep in your browser

These are kept in your own browser, on your device, and never sent to us unless you order:
- Your basket, so your models are still there when you come back.
- Designs you save in the studio, so you can carry on later.
- Your choice of light or dark studio, and whether to keep map tiles to load faster.

# Other services

- Stripe runs our checkout on its own secure page, and uses its own cookies to take payment safely and prevent fraud.
- Cloudflare, which hosts the site, may use a cookie to tell people from bots and keep the site secure.
- Cloudflare Turnstile checks that messages sent through our contact page come from people, not bots.
- In the studio, your browser loads the map from Mapbox, place search from OpenStreetMap and fonts from Google Fonts.

All of these are needed for the site to work, so UK law doesn't require us to ask first.

# Clearing them

You can clear these at any time in your browser's settings. Your basket and saved designs will be emptied if you do.

If anything here changes, we'll update this page. Questions? Use our contact page at https://misogimodel.com/contact.`,
};
