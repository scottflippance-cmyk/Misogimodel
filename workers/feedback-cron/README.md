# misogimodel-feedback-cron

A tiny Cloudflare Worker that runs every morning at 10:07 UK time (cron `7 10 * * *` in UTC: 10:07 in
winter, 11:07 in summer) and asks the live site to send any "How did we do?" emails that are due.

Setting up (once):
1. Make a long random password, for example in a password manager.
2. Cloudflare > Workers & Pages > misogimodel > Settings > Variables and Secrets > Production: add a
   secret `CRON_SECRET` with that password.
3. Cloudflare > Workers & Pages > misogimodel-feedback-cron > Settings > Variables and Secrets: add the
   same `CRON_SECRET`.
Never paste the password into chat, the repo or the HTML.
