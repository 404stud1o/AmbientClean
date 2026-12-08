/* Light / dark theme, the same behaviour as the other 404 Studio apps.
   Follows the system setting until the user toggles it; toggling back to the
   system's own theme returns to following the system. Loaded as a classic
   script in <head> so a saved choice applies before the first paint.
   Fires a "themechange" event on window whenever the effective theme changes. */
(function (global) {
  "use strict";

  const root = document.documentElement;
  const media = global.matchMedia("(prefers-color-scheme: dark)");
  const BAR = { light: "#f6f4f0", dark: "#141312" };      // browser UI colour, = --bg

  function stored() {
    try { return localStorage.getItem("theme"); } catch { return null; }
  }
  function store(value) {
    try { value ? localStorage.setItem("theme", value) : localStorage.removeItem("theme"); }
    catch { /* storage unavailable: the choice still applies for this visit */ }
  }
  const system = () => (media.matches ? "dark" : "light");
  const effective = () => root.dataset.theme || system();

  function apply() {
    // the two <meta name="theme-color"> tags follow the system; an override pins both
    const forced = root.dataset.theme;
    document.querySelectorAll('meta[name="theme-color"]').forEach(m => {
      m.content = forced ? BAR[forced] : BAR[m.media.includes("dark") ? "dark" : "light"];
    });
    global.dispatchEvent(new CustomEvent("themechange", { detail: effective() }));
  }

  function toggle() {
    const next = effective() === "dark" ? "light" : "dark";
    if (next === system()) { delete root.dataset.theme; store(null); }
    else { root.dataset.theme = next; store(next); }
    apply();
  }

  const saved = stored();
  if (saved === "light" || saved === "dark") root.dataset.theme = saved;
  media.addEventListener?.("change", apply);
  document.addEventListener("DOMContentLoaded", apply, { once: true });

  global.Theme = { effective, toggle };
})(window);
