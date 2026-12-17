/* (17 Dec, ID107) misogimodel-feedback-cron: once a day, asks the live site to send "How did we do?" to
   every real order posted 7 or more days ago that hasn't been asked yet (the site decides who; see
   feedbackDue in functions/api/[[path]].js). It holds nothing itself but CRON_SECRET, a Worker secret that
   must match the Pages project's CRON_SECRET on Production. Deployed on its own, not with the site. */
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env));
  },
};
async function run(env) {
  if (!env.CRON_SECRET) { console.log("feedback-cron: no CRON_SECRET, nothing sent"); return; }
  const site = env.SITE_URL || "https://misogimodel.com";
  const r = await fetch(site + "/api/cron/feedback", { method: "POST", headers: { authorization: "Bearer " + env.CRON_SECRET } });
  console.log("feedback-cron: " + r.status + " " + (await r.text()).slice(0, 500));
}
