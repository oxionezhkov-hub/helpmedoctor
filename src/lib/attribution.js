// Канал привлечения, страница и способ регистрации — разные данные.
import { clampStr } from "./util.js";

const SEARCH = [
  [/^(?:www\.|m\.)?(?:yandex\.(?:ru|com|by|kz|uz)|ya\.ru)$/, "Поиск: Яндекс"],
  [/^(?:www\.)?google\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/, "Поиск: Google"],
  [/^(?:www\.)?bing\.com$/, "Поиск: Bing"],
  [/^(go|search)\.mail\.ru$/, "Поиск: Mail.ru"],
  [/(^|\.)duckduckgo\.com$/, "Поиск: DuckDuckGo"],
];
const SOCIAL = [
  [/(^|\.)(t\.me|telegram\.org|telegram\.me)$/, "Telegram"],
  [/(^|\.)(vk\.com|vk\.ru|vk\.cc)$/, "ВКонтакте"],
  [/(^|\.)(dzen\.ru|zen\.yandex\.ru)$/, "Дзен"],
  [/(^|\.)(youtube\.com|youtu\.be)$/, "YouTube"],
  [/(^|\.)ok\.ru$/, "Одноклассники"],
  [/(^|\.)pikabu\.ru$/, "Пикабу"],
  [/(^|\.)instagram\.com$/, "Instagram"],
  [/(^|\.)facebook\.com$/, "Facebook"],
  [/(^|\.)tiktok\.com$/, "TikTok"],
  [/(^|\.)(x\.com|twitter\.com|t\.co)$/, "X (Twitter)"],
];

const text = (value, n) => clampStr(typeof value === "string" ? value.replace(/[\s\u0000-\u001f\u007f]+/g, " ") : "", n);
const path = (value) => text(value, 160).split(/[?#]/)[0].replace(/[^\w\-/.%~]/g, "");
const blog = (url) => /^\/blog\/[\w-]+\/?$/.test(url);
const search = (host) => SEARCH.find(([re]) => re.test(host))?.[1];

function taggedChannel(tag) {
  const value = String(tag || "").toLowerCase();
  if (value.startsWith("em_")) return "Email";
  if (value.startsWith("p_")) return "Партнёрская ссылка";
  if (value === "tg_ch") return "Telegram-канал";
  if (value === "site" || /^(site|web)_/.test(value)) return "Сайт Help me, Doctor";
  const name = value.split(/[_-]/)[0];
  return new Map([["vk", "ВКонтакте"], ["vkontakte", "ВКонтакте"], ["tg", "Telegram"], ["telegram", "Telegram"],
    ["channel", "Telegram-канал"], ["dzen", "Дзен"], ["zen", "Дзен"], ["ok", "Одноклассники"],
    ["youtube", "YouTube"], ["email", "Email"], ["instagram", "Instagram"], ["tiktok", "TikTok"]]).get(name);
}

export function channelOf(host = "", utm = "", ref = "") {
  const q = new URLSearchParams(utm);
  if (q.get("yclid")) return "Реклама: Яндекс Директ";
  if (q.get("source")) return `UTM: ${text(q.get("source"), 40)}${q.get("medium") ? ` / ${text(q.get("medium"), 30)}` : ""}`;
  const h = String(host || "").toLowerCase();
  if (h) return search(h) || SOCIAL.find(([re]) => re.test(h))?.[1] || `Сайт: ${h}`;
  return taggedChannel(ref) || (ref.startsWith("r_") ? "Партнёрская ссылка" : "Прямой заход");
}

// Временное хранение при входе и запись в профиль используют один и тот же белый список.
export function cleanAttribution(a = {}, ref = "") {
  const host = text(a?.r, 80).toLowerCase().replace(/[^a-z0-9.\-]/g, "");
  const params = new URLSearchParams(text(a?.u, 3000));
  const tags = new URLSearchParams();
  for (const key of ["source", "medium", "campaign", "content", "term", "yclid"]) {
    const v = text(params.get(key) || params.get("utm_" + key), 60);
    if (v) tags.set(key, v);
  }
  const utm = tags.toString();
  const from = text(a?.from, 80).replace(/[^\w-]/g, "");
  const land = path(a?.l), last = path(a?.p);
  const article = path(a?.article?.path);
  return {
    host, land, last, utm, from,
    title: blog(land) ? text(a?.title, 100) : "",
    article: blog(article) ? { path: article, title: text(a.article.title, 100) } : null,
    query: search(host) ? text(a?.q, 120) : "",
    cid: text(a?.cid, 60).replace(/\D/g, "").slice(0, 30),
    at: Number.isFinite(a?.at) && a.at > 0 ? a.at : null,
    channel: channelOf(host, utm, from || ref),
  };
}

// Одна сводка для админки и Telegram. Поддерживаем старые профили без новых полей.
export function attributionLines(src, ref = "", via = "") {
  const oauth = /^oauth_(google|yandex)$/.exec(ref)?.[1];
  const tag = oauth || /^(login|link)_/.test(ref) ? "" : text(ref, 64);
  const host = src?.host || "";
  const utm = new URLSearchParams(src?.utm || "");
  const source = utm.get("source") || utm.get("utm_source");
  const social = taggedChannel(source) || taggedChannel(src?.from) || taggedChannel(tag);
  const channel = channelOf(host, src?.utm, src?.from || tag);
  const lines = [];
  let origin = channel;
  if (source && !utm.has("yclid")) origin = taggedChannel(source) || text(source, 60);
  if (channel === "Прямой заход") origin = social || (src?.channel && src.channel !== channel ? src.channel : "не передан");
  if (origin === "не передан" && ["bot", "miniapp"].includes(via)) origin = "Telegram (без метки перехода)";
  lines.push("Источник: " + origin.replace(/^Поиск: (.+)$/, "$1 (поиск)"));
  if (host && !origin.includes(host)) lines.push("Переход: " + host);
  if (search(host)) lines.push("Запрос: " + (src.query || "поисковик не передал"));
  const seen = new Set();
  function page(label, url, title) {
    if (!url || seen.has(url)) return;
    seen.add(url);
    lines.push(label + ": " + (title ? title + " · " : "") + url);
  }
  page(blog(src?.land) ? "Статья входа" : "Вход", src?.land, src?.title);
  page("Статья", src?.article?.path, src?.article?.title);
  page(blog(src?.last) ? "Статья перед входом" : "До регистрации", src?.last);
  for (const [k, label] of [["medium", "Канал UTM"], ["campaign", "Кампания"], ["content", "Объявление"], ["term", "Ключ UTM"]]) {
    const v = text(utm.get(k) || utm.get("utm_" + k), 60);
    if (v) lines.push(label + ": " + v);
  }
  for (const t of new Set([src?.from, tag])) {
    if (!t) continue;
    if (/^site_b_[a-z0-9-]+$/.test(t)) page("Статья", "/blog/" + t.slice(7) + "/");
    else if (/^b_.+_(mid|end)$/.test(t) && ![...seen].some(blog)) lines.push("Метка статьи: " + t);
    else lines.push("Метка: " + t);
  }
  const method = new Map([["yandex", "Яндекс"], ["google", "Google"], ["bot", "Telegram-бот"], ["miniapp", "Telegram Mini App"], ["web_tg", "Сайт через Telegram"]]).get(via || oauth);
  if (method) lines.push("Регистрация: " + method);
  return lines;
}
