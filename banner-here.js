/* (21 Dec) "You are here" in the banner: the link to the page you're on is marked (underlined in orange),
   and in the studio Start designing turns into its outline, so it stays in its place without competing
   with Add to basket. The links stay where they are on every page. */
(() => {
  const here = location.pathname.replace(/index\.html$/, "").replace(/\/?$/, "/");
  document.querySelectorAll(".site-banner a[href], .site-menu a[href]").forEach((a) => {
    const u = new URL(a.getAttribute("href"), location.href);
    if (u.hash || u.pathname === "/") return;                     // the homepage's sections and the logo mark nothing
    if (u.pathname.replace(/\/?$/, "/") === here) a.setAttribute("aria-current", "page");
  });
})();
