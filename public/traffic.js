// Общий для сайта и /app сбор первого касания. Не сохраняем URL реферера, коды входа и параметры OAuth.
(() => {
  const app = /^\/app(?:\.html)?\/?$/.test(location.pathname);
  const qs = new URLSearchParams(window.__hmdQs ?? location.search);
  if (app && /tgWebApp/.test(location.hash + qs.toString())) return;
  const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const set = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  let first, ref;
  try { first = JSON.parse(get("hmd_src")); } catch {}
  try { ref = new URL(document.referrer); } catch {}
  const host = ref?.hostname.replace(/^www\./, "") || "";
  const internal = host === location.hostname || /(^|\.)helpmedoctor\.ru$|^helpmedoctor\.oxion-ezhkov\.workers\.dev$/.test(host);
  const path = location.pathname;
  const title = /^\/blog\/[-\w]+\/?$/.test(path) ? document.querySelector("h1")?.textContent.trim().slice(0, 100) : "";
  if (!first?.l && !qs.has("login") && !qs.has("auth_error") && !qs.has("linked")) {
    const utm = new URLSearchParams();
    for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "yclid"]) {
      if (qs.get(key)) utm.set(key.replace(/^utm_/, ""), qs.get(key).slice(0, 60));
    }
    let q = "";
    if (!internal && ref && /^https?:$/.test(ref.protocol)) {
      if (/^(?:m\.)?(?:yandex\.(?:ru|com|by|kz|uz)|ya\.ru)$/.test(host)) q = ref.searchParams.get("text");
      if (/^(?:google\.(?:com|ru|[a-z]{2}|co\.uk|com\.au)|bing\.com|duckduckgo\.com|go\.mail\.ru|search\.mail\.ru)$/.test(host)) q = ref.searchParams.get("q");
    }
    first = { r: internal ? "" : host, l: internal && app && ref.pathname !== path ? ref.pathname : path,
      title, u: utm.toString(), q: (q || "").slice(0, 120), from: (qs.get("from") || "").slice(0, 80), at: Date.now() };
    set("hmd_src", JSON.stringify(first));
  }
  if (!app) {
    set("hmd_last_page", path);
    if (title) set("hmd_article", JSON.stringify({ path, title }));
  } else {
    let article;
    try { article = JSON.parse(get("hmd_article")); } catch {}
    const p = internal && ref.pathname !== path ? ref.pathname : get("hmd_last_page") || "";
    window.__hmdTraffic = { ...first, p, article };
  }
})();
