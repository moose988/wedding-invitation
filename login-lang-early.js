// Parser blocking, in the head of both sign in pages, before any stylesheet.
// Picks the language the same way login-i18n.js does (query, then the templates page
// choice, then the browser) so an Arabic visitor never sees an English first paint.
// login-i18n.js removes data-i18n-pending once the copy is in place; the CSS reveals
// the page on its own after a moment if that module ever fails to load.
(() => {
  let lang = "";
  try {
    const query = new URLSearchParams(window.location.search).get("lang");
    let stored = "";
    try { stored = window.localStorage.getItem("qd-templates-lang") || ""; } catch { /* storage may be blocked */ }
    lang = [query, stored].find((value) => value === "ar" || value === "en")
      || (String(window.navigator.language || "").toLowerCase().startsWith("ar") ? "ar" : "en");
  } catch { return; }
  if (lang !== "ar") return;
  const root = document.documentElement;
  root.lang = "ar";
  root.dir = "rtl";
  root.dataset.i18nPending = "";
})();
