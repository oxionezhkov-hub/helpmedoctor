// Отчёты и операции админки поверх SQLite HubDO.
// Все функции получают hub (с методами all/one/sql) — выполняются внутри HubDO.
import { AI_CAP_DEFAULT, AI_DEFAULT_MODEL, AI_FALLBACKS, AI_FREE_NEURONS_PER_DAY, AI_MODELS, AI_ROUTING_DEFAULT, AI_STEPS, AI_USD_PER_1000_NEURONS, PLANS, SPECIALIZATIONS, DOCTOR_LEVELS } from "../config.js";
import { mskDate, mskMidnight, toTelegramHtml, utcDate } from "./util.js";
import { modelFor } from "./ai.js";
import GENERATED_HISTORY from "../data/history.json" with { type: "json" };
import { mdPlain } from "./md-plain.js";

const DAY = 86400000;
const MSK = 3 * 3600000;
const ERROR_TYPES = ["ai_error", "ai_fallback", "patient_failed", "pay_error", "stt_error", "bot_blocked"];

// ---------------------------------------------------
// Фильтры
// ---------------------------------------------------
function activeSubSql(now) {
  return `(u.sub_until = -1 OR u.sub_until > ${Number(now)})`;
}

/** WHERE для таблицы users (алиас u) по фильтру списка пользователей / сегмента рассылки */
export function userWhere(f = {}) {
  const w = ["1 = 1"];
  const args = [];
  const now = Date.now();
  if (f.q) {
    const q = String(f.q).trim().replace(/^@/, "").toLowerCase();
    // Поиск и по почте из Google/Яндекс
    w.push("(u.search LIKE ? OR u.uid = ? OR u.uid IN (SELECT uid FROM identities WHERE LOWER(email) LIKE ?))");
    args.push(`%${q}%`, q, `%${q}%`);
  }
  if (f.reg_from) { w.push("u.registered_at >= ?"); args.push(Number(f.reg_from)); }
  if (f.reg_to) { w.push("u.registered_at < ?"); args.push(Number(f.reg_to)); }
  if (f.active === "today") { w.push("u.last_active >= ?"); args.push(dayStart(now)); }
  if (f.active === "7d") { w.push("u.last_active >= ?"); args.push(now - 7 * DAY); }
  if (f.active === "sleep14") { w.push("COALESCE(u.last_active, 0) < ?"); args.push(now - 14 * DAY); }
  if (f.active === "sleep7") { w.push("COALESCE(u.last_active, 0) < ?"); args.push(now - 7 * DAY); }
  if (f.tariff === "paid") w.push(`${activeSubSql(now)} AND COALESCE(u.sub_plan, '') != 'gift'`);
  if (f.tariff === "gift") w.push(`${activeSubSql(now)} AND u.sub_plan = 'gift'`);
  if (f.tariff === "sub") w.push(activeSubSql(now));
  if (f.tariff === "free") w.push(`NOT ${activeSubSql(now)}`);
  if (f.tariff === "expired") w.push(`u.sub_until > 0 AND u.sub_until < ${now}`);
  if (f.level) { w.push("u.level = ?"); args.push(f.level); }
  if (f.profession) { w.push("u.prof_lc LIKE ?"); args.push(`%${String(f.profession).trim().toLowerCase()}%`); }
  if (f.cons_min != null && f.cons_min !== "") { w.push("COALESCE(u.cons, 0) >= ?"); args.push(Number(f.cons_min)); }
  if (f.cons_max != null && f.cons_max !== "") { w.push("COALESCE(u.cons, 0) <= ?"); args.push(Number(f.cons_max)); }
  if (f.rating_min != null && f.rating_min !== "") { w.push("u.ratings_count > 0 AND u.avg_rating >= ?"); args.push(Number(f.rating_min)); }
  if (f.rating_max != null && f.rating_max !== "") { w.push("u.ratings_count > 0 AND u.avg_rating <= ?"); args.push(Number(f.rating_max)); }
  if (f.onboarding === "yes") w.push("(COALESCE(u.about, '') != '' OR COALESCE(u.expectations, '') != '')");
  if (f.onboarding === "no") w.push("COALESCE(u.about, '') = '' AND COALESCE(u.expectations, '') = ''");
  if (f.feedback === "yes") w.push("COALESCE(u.feedback_count, 0) > 0");
  if (f.feedback === "no") w.push("COALESCE(u.feedback_count, 0) = 0");
  if (f.bot_blocked === "yes") w.push("COALESCE(u.bot_blocked, 0) = 1");
  if (f.bot_blocked === "no") w.push("COALESCE(u.bot_blocked, 0) = 0");
  if (f.blocked === "yes") w.push("COALESCE(u.blocked, 0) = 1");
  if (f.source) { w.push("u.last_source = ?"); args.push(f.source); }
  // Исключения: конкретные uid и совпадения в имени / @username (например, свои и тестовые аккаунты)
  if (Array.isArray(f.exclude_uids) && f.exclude_uids.length) {
    const ids = f.exclude_uids.map(String).slice(0, 5000);
    w.push(`u.uid NOT IN (${ids.map(() => "?").join(",")})`);
    args.push(...ids);
  }
  for (const pat of Array.isArray(f.exclude_like) ? f.exclude_like.slice(0, 50) : []) {
    w.push("LOWER(COALESCE(u.name, '') || ' ' || COALESCE(u.username, '')) NOT LIKE ?");
    args.push(String(pat).toLowerCase());
  }
  if (Array.isArray(f.uids)) {
    const ids = f.uids.map(String).slice(0, 5000);
    if (!ids.length) w.push("0 = 1");
    else { w.push(`u.uid IN (${ids.map(() => "?").join(",")})`); args.push(...ids); }
  }
  return { where: w.join(" AND "), args };
}

/** Фильтры отчётов: источник действия + уровень/специальность/тариф пользователя */
function evWhere(f = {}, alias = "e") {
  const w = [`${alias}.ts >= ?`, `${alias}.ts < ?`];
  const args = [Number(f.from), Number(f.to)];
  if (f.source) { w.push(`${alias}.source = ?`); args.push(f.source); }
  const uw = userWhere({ level: f.level, profession: f.profession, tariff: f.tariff });
  if (uw.args.length || uw.where !== "1 = 1") {
    w.push(`${alias}.uid IN (SELECT u.uid FROM users u WHERE ${uw.where})`);
    args.push(...uw.args);
  }
  return { where: w.join(" AND "), args };
}

function dayStart(ts) {
  return Math.floor((ts + MSK) / DAY) * DAY - MSK;
}

function daysBetween(from, to) {
  const out = [];
  for (let t = dayStart(from); t < to; t += DAY) out.push(mskDate(t));
  return out;
}

function meta(row) {
  try { return JSON.parse(row.meta || "{}") || {}; } catch { return {}; }
}

const round = (x, n = 1) => (x == null ? null : Math.round(Number(x) * 10 ** n) / 10 ** n);
const usd = (neurons) => (Math.max(0, neurons) / 1000) * AI_USD_PER_1000_NEURONS;

// ---------------------------------------------------
// Дашборд
// ---------------------------------------------------
function tiles(h, from, to) {
  const n = (q, ...a) => h.one(q, ...a)?.n || 0;
  const evCount = (type) => n("SELECT COUNT(*) AS n FROM events WHERE type = ? AND ts >= ? AND ts < ?", type, from, to);
  const firstPaid = n(`SELECT COUNT(*) AS n FROM (SELECT uid, MIN(updated_at) AS t FROM payments WHERE status = 'paid' GROUP BY uid) WHERE t >= ? AND t < ?`, from, to);
  const newUsers = n("SELECT COUNT(*) AS n FROM users WHERE registered_at >= ? AND registered_at < ?", from, to);
  return {
    new_users: newUsers,
    // Активный — сам что-то делал; напоминания, письма, автопродления (source = 'system') и действия админа не в счёт
    active: n("SELECT COUNT(DISTINCT uid) AS n FROM events WHERE ts >= ? AND ts < ? AND uid != '' AND COALESCE(source, '') NOT IN ('system', 'admin')", from, to),
    patients: evCount("patient_ready"),
    finished: evCount("finish"),
    avg_rating: round(h.one("SELECT AVG(val) AS n FROM events WHERE type = 'evaluation' AND ts >= ? AND ts < ?", from, to)?.n, 2),
    revenue: n("SELECT COALESCE(SUM(amount), 0) AS n FROM payments WHERE status = 'paid' AND updated_at >= ? AND updated_at < ?", from, to),
    first_paid: firstPaid,
    conversion: newUsers ? round((firstPaid / newUsers) * 100, 1) : null,
    errors: n(`SELECT COUNT(*) AS n FROM events WHERE type IN (${ERROR_TYPES.map(() => "?").join(",")}) AND ts >= ? AND ts < ?`, ...ERROR_TYPES, from, to)
      + n("SELECT COUNT(*) AS n FROM ai_usage WHERE ok = 0 AND ts >= ? AND ts < ?", from, to),
    neurons: round(n("SELECT COALESCE(SUM(neurons), 0) AS n FROM ai_usage WHERE ts >= ? AND ts < ?", from, to), 0),
    ai_requests: n("SELECT COUNT(*) AS n FROM ai_usage WHERE ts >= ? AND ts < ?", from, to),
  };
}

export function dashboard(h, { from, to }) {
  from = Number(from); to = Number(to);
  const len = to - from;
  const cur = tiles(h, from, to);
  const prev = tiles(h, from - len, from);
  const now = Math.min(Date.now(), to);
  const act = (days) => h.one("SELECT COUNT(DISTINCT uid) AS n FROM events WHERE ts >= ? AND ts < ? AND uid != ''", now - days * DAY, now)?.n || 0;
  const dau = act(1), wau = act(7), mau = act(30);
  const subs = h.one(`SELECT SUM(COALESCE(sub_plan, '') != 'gift') AS paid, SUM(sub_plan = 'gift') AS gift FROM users u WHERE ${activeSubSql(Date.now())}`) || {};
  const today = utcDate();
  const aiToday = h.one("SELECT COALESCE(SUM(neurons), 0) AS n FROM ai_usage WHERE day_utc = ?", today)?.n || 0;
  const days = daysBetween(from, to);
  const byDay = (q, ...a) => Object.fromEntries(h.all(q, ...a).map((r) => [r.day, r]));

  const newU = {};
  for (const r of h.all("SELECT registered_at FROM users WHERE registered_at >= ? AND registered_at < ?", from, to)) {
    const d = mskDate(r.registered_at);
    newU[d] = (newU[d] || 0) + 1;
  }
  const actD = byDay("SELECT day, COUNT(DISTINCT uid) AS n FROM events WHERE ts >= ? AND ts < ? AND uid != '' GROUP BY day", from, to);
  const fin = {};
  for (const r of h.all("SELECT day, meta FROM events WHERE type = 'finish' AND ts >= ? AND ts < ?", from, to)) {
    const t = meta(r).type || "diagnosis";
    fin[r.day] = fin[r.day] || { diagnosis: 0, referral: 0, discharge: 0 };
    fin[r.day][t] = (fin[r.day][t] || 0) + 1;
  }
  const rev = {};
  for (const r of h.all("SELECT updated_at, plan, amount FROM payments WHERE status = 'paid' AND updated_at >= ? AND updated_at < ?", from, to)) {
    const d = mskDate(r.updated_at);
    rev[d] = rev[d] || { day: 0, week: 0, month: 0, forever: 0 };
    rev[d][r.plan] = (rev[d][r.plan] || 0) + Number(r.amount || 0);
  }
  const src = {};
  for (const r of h.all("SELECT day, source, COUNT(DISTINCT uid) AS n FROM events WHERE ts >= ? AND ts < ? AND uid != '' AND source IS NOT NULL GROUP BY day, source", from, to)) {
    src[r.day] = src[r.day] || {};
    src[r.day][r.source] = r.n;
  }
  // ИИ — по суткам UTC: так Cloudflare считает бесплатный лимит
  const aiDays = [];
  for (let t = Date.parse(`${utcDate(from)}T00:00:00Z`); t < to; t += DAY) aiDays.push(utcDate(t));
  const ai = Object.fromEntries(h.all("SELECT day_utc AS day, SUM(neurons) AS n, COUNT(*) AS req FROM ai_usage WHERE ts >= ? AND ts < ? GROUP BY day_utc", from, to).map((r) => [r.day, r]));

  return {
    tiles: cur, prev,
    dau, wau, mau, stickiness: mau ? round((dau / mau) * 100, 1) : null,
    subs_paid: subs.paid || 0, subs_gift: subs.gift || 0,
    ai_today: { neurons: round(aiToday, 0), free: AI_FREE_NEURONS_PER_DAY, left: Math.max(0, round(AI_FREE_NEURONS_PER_DAY - aiToday, 0)), usd_over: round(usd(aiToday - AI_FREE_NEURONS_PER_DAY), 4) },
    series: {
      days,
      new_users: days.map((d) => newU[d] || 0),
      active: days.map((d) => actD[d]?.n || 0),
      finish: days.map((d) => fin[d] || { diagnosis: 0, referral: 0, discharge: 0 }),
      revenue: days.map((d) => rev[d] || { day: 0, week: 0, month: 0, forever: 0 }),
      sources: days.map((d) => src[d] || {}),
      ai_days: aiDays,
      ai: aiDays.map((d) => round(ai[d]?.n || 0, 0)),
    },
    funnel: funnel(h, from, to),
    backfill: h.getMeta("backfill"),
    events_since: h.one("SELECT MIN(ts) AS t FROM events WHERE meta IS NULL OR meta NOT LIKE '%\"backfill\":1%'")?.t || null,
  };
}

/** Канал по метке из ссылки на бота (t.me/<бот>?start=<метка>), если человек не заходил через сайт */
const REF_LABELS = { tg_ch: "Telegram-канал", channel: "Telegram-канал", site: "Сайт → бот", dzen: "Дзен" };
export function refChannel(ref) {
  const r = String(ref || "").trim();
  if (!r) return "Бот напрямую (без метки)";
  if (r.startsWith("r_")) return "Партнёрская ссылка";
  if (REF_LABELS[r]) return REF_LABELS[r];
  if (/^(site|web|from)[_-]/.test(r)) return `Сайт → бот (${r})`;
  return `Метка: ${r}`;
}

/** Страницы входа из Метрики: без домена, параметров и #хвоста (Telegram дописывает огромный #tgWebAppData), одинаковые — вместе */
function mergePages(pages) {
  const m = new Map();
  for (const x of pages) {
    const name = String(x.name).replace(/^https?:\/\/[^/]+/, "").replace(/[?#].*$/, "") || "/";
    const p = m.get(name) || { name, visits: 0, users: 0, bw: 0 };
    p.visits += x.m[0] || 0; p.users += x.m[1] || 0; p.bw += (x.m[2] || 0) * (x.m[0] || 0);
    m.set(name, p);
  }
  return [...m.values()].map((p) => ({ name: p.name, visits: p.visits, users: p.users, bounce: p.visits ? round(p.bw / p.visits, 1) : null })).sort((a, b) => b.visits - a.visits);
}

// К страницам входа добавляет, сколько визитов и посетителей дошли до приложения (null — Метрика не ответила)
export function withApp(pages, app) {
  const m = new Map((app || []).map((x) => [x.name, x]));
  return pages.map((p) => {
    if (!app || p.name === "/app") return { ...p, app: null, app_users: null, app_pct: null };
    const a = m.get(p.name);
    const visits = Math.min(a?.visits || 0, p.visits), users = Math.min(a?.users || 0, p.users);
    return { ...p, app: visits, app_users: users, app_pct: p.visits ? round((visits / p.visits) * 100, 1) : null };
  });
}

function funnel(h, from, to, { channel = null, payClick = false } = {}) {
  const cohort = h.all(`SELECT uid, registered_at, about, expectations, onboarding_done, patients, cons, quizzes FROM users WHERE registered_at >= ? AND registered_at < ?${channel ? " AND src_channel = ?" : ""}`, from, to, ...(channel ? [channel] : []));
  if (!cohort.length) return { total: 0, steps: [] };
  const ids = cohort.map((u) => u.uid);
  const inList = (col) => `${col} IN (${ids.map(() => "?").join(",")})`;
  const setOf = (q) => new Set(h.all(q, ...ids).map((r) => r.uid));
  const started = setOf(`SELECT DISTINCT uid FROM events WHERE type = 'consult_start' AND ${inList("uid")}`);
  const plans = setOf(`SELECT DISTINCT uid FROM events WHERE type IN ('plans_open', 'pay_click') AND ${inList("uid")}`);
  const paid = setOf(`SELECT DISTINCT uid FROM payments WHERE status = 'paid' AND ${inList("uid")}`);
  const clicked = payClick ? setOf(`SELECT DISTINCT uid FROM events WHERE type = 'pay_click' AND ${inList("uid")}`) : null;
  const days = {};
  for (const r of h.all(`SELECT uid, day FROM active WHERE ${inList("uid")}`, ...ids)) (days[r.uid] = days[r.uid] || new Set()).add(r.day);
  const steps = [
    ["signup", "Запустил бота", () => true],
    // Анкета пройдена: выбрал роль, специальность и разделы (поля «о себе» и «ожидания» необязательные — по ним не считаем)
    ["onboarding", "Прошёл анкету", (u) => u.onboarding_done === 1 || !!(u.about || u.expectations) || u.patients > 0],
    ["patient", "Получил пациента", (u) => u.patients > 0],
    ["consult", "Начал приём", (u) => started.has(u.uid) || u.cons > 0],
    ["finished", "Завершил приём", (u) => u.cons > 0],
    ["quiz", "Прошёл тест", (u) => u.quizzes > 0],
    ["returned", "Вернулся на 2-й день", (u) => [...(days[u.uid] || [])].some((d) => d > mskDate(u.registered_at))],
    ["plans", "Открыл тарифы", (u) => plans.has(u.uid) || paid.has(u.uid)],
    ...(clicked ? [["pay_click", "Нажал «Оплатить»", (u) => clicked.has(u.uid) || paid.has(u.uid)]] : []),
    ["paid", "Оплатил", (u) => paid.has(u.uid)],
  ].map(([key, label, test]) => {
    const users = cohort.filter(test).map((u) => u.uid);
    return { key, label, count: users.length, uids: users.slice(0, 500) };
  });
  return { total: cohort.length, steps };
}

export function live(h, { limit = 50 } = {}) {
  return h.all(`SELECT e.id, e.ts, e.uid, e.type, e.source, e.meta, e.val, u.name, u.username FROM events e LEFT JOIN users u ON u.uid = e.uid
    ORDER BY e.id DESC LIMIT ?`, Math.min(200, Number(limit) || 50)).map((r) => ({ ...r, meta: meta(r) }));
}

// ---------------------------------------------------
// Отчёты
// ---------------------------------------------------
const METRIKA_COUNTER = 113057442; // счётчик сайта и приложения

// Запросы к Reporting API Метрики с кэшем на 30 минут
async function metrikaFetch(h, f, token) {
  const d1 = mskDate(Number(f.from)), d2 = mskDate(Math.min(Number(f.to), Date.now()) - 1);
  const key = `metrika2:${d1}:${d2}`;
  const cached = h.getMeta(key);
  if (cached && Date.now() - cached.at < 30 * 60000) return cached.data;
  const get = async (dimensions, metrics, limit = 30, filters = "") => {
    const q = new URLSearchParams({ ids: String(METRIKA_COUNTER), date1: d1, date2: d2, dimensions, metrics, limit: String(limit), sort: `-${metrics.split(",")[0]}`, accuracy: "full", lang: "ru" });
    if (filters) q.set("filters", filters);
    const r = await fetch(`https://api-metrika.yandex.net/stat/v1/data?${q}`, { headers: { Authorization: `OAuth ${token}` } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Метрика ${r.status}: ${j.message || j.errors?.[0]?.message || ""}`.trim());
    return (j.data || []).map((x) => ({ name: x.dimensions?.[0]?.name ?? "—", m: x.metrics || [] }));
  };
  try {
    const [sources, engines, phrases, pages, totals, toApp] = await Promise.all([
      get("ym:s:lastTrafficSource", "ym:s:visits,ym:s:users,ym:s:bounceRate,ym:s:avgVisitDurationSeconds", 20),
      get("ym:s:lastSearchEngine", "ym:s:visits,ym:s:users", 15),
      get("ym:s:lastSearchPhrase", "ym:s:visits,ym:s:users,ym:s:bounceRate", 100),
      get("ym:s:startURL", "ym:s:visits,ym:s:users,ym:s:bounceRate", 50),
      get("ym:s:date", "ym:s:visits,ym:s:users", 400),
      // визиты, в которых был просмотр приложения (/app) — сколько со страницы входа дошли до приложения
      get("ym:s:startURL", "ym:s:visits,ym:s:users", 100, `EXISTS(ym:pv:URL=@'helpmedoctor.ru/app')`).catch(() => null),
    ]);
    const data = {
      configured: true, date1: d1, date2: d2,
      sources: sources.map((x) => ({ name: x.name, visits: x.m[0], users: x.m[1], bounce: round(x.m[2], 1), duration: Math.round(x.m[3] || 0) })),
      engines: engines.map((x) => ({ name: x.name, visits: x.m[0], users: x.m[1] })),
      phrases: phrases.map((x) => ({ name: x.name, visits: x.m[0], users: x.m[1], bounce: round(x.m[2], 1) })),
      pages: withApp(mergePages(pages), toApp && mergePages(toApp)),
      days: totals.map((x) => ({ day: x.name, visits: x.m[0], users: x.m[1] })).sort((a, b) => a.day.localeCompare(b.day)),
    };
    h.setMeta(key, { at: Date.now(), data });
    return data;
  } catch (e) {
    return { configured: true, error: String(e.message || e).slice(0, 300) };
  }
}

const REPORTS = {
  retention(h, f) {
    const weekStart = (ts) => {
      const d = new Date(ts + MSK);
      const dow = (d.getUTCDay() + 6) % 7;
      return Math.floor((ts + MSK) / DAY - dow) * DAY - MSK;
    };
    const from = weekStart(Number(f.from));
    const users = h.all("SELECT uid, registered_at FROM users WHERE registered_at >= ? AND registered_at < ?", from, Number(f.to));
    const act = {};
    for (const r of h.all("SELECT uid, day FROM active WHERE day >= ?", mskDate(from))) (act[r.uid] = act[r.uid] || []).push(Date.parse(`${r.day}T00:00:00Z`) - MSK);
    const cohorts = {};
    for (const u of users) {
      const w = weekStart(u.registered_at);
      const c = (cohorts[w] = cohorts[w] || { week: mskDate(w), size: 0, weeks: Array(9).fill(0), d1: 0, d7: 0, d14: 0, d30: 0 });
      c.size++;
      const days = act[u.uid] || [];
      const seen = new Set();
      for (const t of days) {
        const k = Math.floor((t - w) / (7 * DAY));
        if (k >= 0 && k < 9 && !seen.has(k)) { seen.add(k); c.weeks[k]++; }
      }
      const reg = dayStart(u.registered_at);
      const on = (n) => days.some((t) => t >= reg + n * DAY);
      if (on(1)) c.d1++;
      if (on(7)) c.d7++;
      if (on(14)) c.d14++;
      if (on(30)) c.d30++;
    }
    return { cohorts: Object.values(cohorts).sort((a, b) => a.week.localeCompare(b.week)) };
  },

  consultations(h, f) {
    const { where, args } = evWhere(f);
    const cnt = (type) => h.one(`SELECT COUNT(*) AS n FROM events e WHERE ${where} AND e.type = ?`, ...args, type).n;
    const starts = cnt("consult_start"), finishes = cnt("finish");
    const fins = h.all(`SELECT e.meta, e.source FROM events e WHERE ${where} AND e.type = 'finish'`, ...args).map(meta);
    const msgs = h.all(`SELECT e.meta FROM events e WHERE ${where} AND e.type = 'message'`, ...args).map(meta);
    const avg = (arr) => (arr.length ? round(arr.reduce((a, b) => a + b, 0) / arr.length, 1) : null);
    const byType = { diagnosis: 0, referral: 0, discharge: 0 };
    for (const m of fins) byType[m.type || "diagnosis"] = (byType[m.type || "diagnosis"] || 0) + 1;
    return {
      starts, finishes, abandoned: Math.max(0, starts - finishes),
      by_type: byType,
      with_treatment: fins.filter((m) => m.treatment).length,
      avg_minutes: avg(fins.map((m) => m.minutes).filter((x) => x != null)),
      avg_questions: avg(fins.map((m) => m.msgs).filter((x) => x != null)),
      avg_tests: avg(fins.map((m) => m.tests).filter((x) => x != null)),
      avg_exams: avg(fins.map((m) => m.exams).filter((x) => x != null)),
      messages: msgs.length,
      voice_share: msgs.length ? round((msgs.filter((m) => m.voice).length / msgs.length) * 100, 1) : null,
      reply_ms: round(h.one(`SELECT AVG(e.dur) AS n FROM events e WHERE ${where} AND e.type = 'reply'`, ...args).n, 0),
    };
  },

  quality(h, f) {
    const { where, args } = evWhere(f);
    const rows = h.all(`SELECT e.meta, e.val, u.level, u.profession FROM events e LEFT JOIN users u ON u.uid = e.uid WHERE ${where} AND e.type = 'evaluation'`, ...args);
    const group = (keyFn) => {
      const g = {};
      for (const r of rows) {
        const m = meta(r);
        const k = keyFn(r, m) || "—";
        const x = (g[k] = g[k] || { key: k, count: 0, sum: 0, correct: 0, diag: 0, comm: 0, treat: 0 });
        x.count++; x.sum += Number(r.val) || 0;
        if (m.correct === "yes") x.correct++;
        x.diag += m.axes?.diagnosis || 0; x.comm += m.axes?.communication || 0; x.treat += m.axes?.treatment || 0;
      }
      return Object.values(g).map((x) => ({
        key: x.key, count: x.count, avg: round(x.sum / x.count, 2), correct_pct: round((x.correct / x.count) * 100, 0),
        diagnosis: round(x.diag / x.count, 1), communication: round(x.comm / x.count, 1), treatment: round(x.treat / x.count, 1),
      })).sort((a, b) => b.count - a.count);
    };
    const levelLabel = Object.fromEntries(DOCTOR_LEVELS.map((l) => [l.key, l.label]));
    const weak = {};
    for (const r of rows) for (const w of meta(r).weaknesses || []) weak[w] = (weak[w] || 0) + 1;
    return {
      total: rows.length,
      avg: rows.length ? round(rows.reduce((a, r) => a + (Number(r.val) || 0), 0) / rows.length, 2) : null,
      by_section: group((r, m) => m.spec),
      by_profession: group((r) => r.profession),
      by_level: group((r) => levelLabel[r.level] || r.level),
      weaknesses: Object.entries(weak).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([name, count]) => ({ name, count })),
    };
  },

  procedures(h, f) {
    const { where, args } = evWhere(f);
    const agg = (type) => {
      const g = {};
      for (const r of h.all(`SELECT e.meta, e.dur FROM events e WHERE ${where} AND e.type = ?`, ...args, type)) {
        const m = meta(r);
        const k = m.name || "—";
        const x = (g[k] = g[k] || { name: k, count: 0, custom: !!m.custom, ms: 0, msN: 0 });
        x.count++;
        if (r.dur) { x.ms += r.dur; x.msN++; }
      }
      return g;
    };
    const tests = agg("test"), exams = agg("exam");
    // Средняя оценка приёмов, где это назначали
    for (const r of h.all(`SELECT e.meta, e.val FROM events e WHERE ${where} AND e.type = 'evaluation'`, ...args)) {
      const m = meta(r);
      for (const [list, g] of [[m.tests, tests], [m.exams, exams]]) {
        for (const name of list || []) {
          if (!g[name]) continue;
          g[name].rs = (g[name].rs || 0) + (Number(r.val) || 0);
          g[name].rn = (g[name].rn || 0) + 1;
        }
      }
    }
    const out = (g) => Object.values(g).map((x) => ({ name: x.name, count: x.count, custom: x.custom, avg_ms: x.msN ? Math.round(x.ms / x.msN) : null, avg_rating: x.rn ? round(x.rs / x.rn, 2) : null }))
      .sort((a, b) => b.count - a.count);
    return { tests: out(tests), exams: out(exams) };
  },

  specialties(h) {
    const known = new Set(Object.keys(SPECIALIZATIONS));
    const knownSections = new Set(Object.values(SPECIALIZATIONS).flat());
    const prof = h.all("SELECT profession AS name, COUNT(*) AS users, AVG(NULLIF(avg_rating, 0)) AS rating, SUM(cons) AS cons FROM users WHERE profession IS NOT NULL GROUP BY profession ORDER BY users DESC")
      .map((r) => ({ ...r, rating: round(r.rating, 2), custom: !known.has(r.name) }));
    const sec = {};
    for (const r of h.all("SELECT specs FROM users WHERE specs IS NOT NULL")) {
      let list = [];
      try { list = JSON.parse(r.specs) || []; } catch {}
      for (const s of list) sec[s] = (sec[s] || 0) + 1;
    }
    return {
      professions: prof,
      sections: Object.entries(sec).map(([name, users]) => ({ name, users, custom: !knownSections.has(name) })).sort((a, b) => b.users - a.users),
    };
  },

  quizzes(h, f) {
    const { where, args } = evWhere(f);
    const cnt = (type) => h.one(`SELECT COUNT(*) AS n FROM events e WHERE ${where} AND e.type = ?`, ...args, type).n;
    const done = h.all(`SELECT e.val FROM events e WHERE ${where} AND e.type = 'quiz_done'`, ...args);
    const q = {};
    for (const r of h.all(`SELECT e.meta FROM events e WHERE ${where} AND e.type = 'quiz_answer'`, ...args)) {
      const m = meta(r);
      if (!m.q) continue;
      const x = (q[m.q] = q[m.q] || { question: m.q, answers: 0, wrong: 0 });
      x.answers++;
      if (!m.correct) x.wrong++;
    }
    return {
      ready: cnt("quiz_ready"), opened: cnt("quiz_open"), done: done.length,
      avg_score: done.length ? round(done.reduce((a, r) => a + (Number(r.val) || 0), 0) / done.length, 2) : null,
      pass_pct: done.length ? round((done.filter((r) => Number(r.val) >= 4).length / done.length) * 100, 0) : null,
      hardest: Object.values(q).filter((x) => x.answers >= 1).map((x) => ({ ...x, wrong_pct: round((x.wrong / x.answers) * 100, 0) }))
        .sort((a, b) => b.wrong_pct - a.wrong_pct || b.answers - a.answers).slice(0, 15),
    };
  },

  gamification(h, f) {
    const { where, args } = evWhere(f);
    const lv = h.all("SELECT lvl, COUNT(*) AS n FROM users GROUP BY lvl ORDER BY lvl");
    const buckets = [[0, 0, "0"], [1, 2, "1–2"], [3, 6, "3–6"], [7, 13, "7–13"], [14, 29, "14–29"], [30, 1e9, "30+"]];
    const streaks = buckets.map(([a, b, label]) => ({ label, n: h.one("SELECT COUNT(*) AS n FROM users WHERE COALESCE(streak, 0) BETWEEN ? AND ?", a, b).n }));
    const tasks = {};
    for (const r of h.all(`SELECT e.meta FROM events e WHERE ${where} AND e.type = 'task_done'`, ...args)) {
      const m = meta(r);
      tasks[m.desc || m.id] = (tasks[m.desc || m.id] || 0) + 1;
    }
    return {
      levels: lv.map((r) => ({ label: `Ур. ${r.lvl || 1}`, n: r.n })),
      streaks,
      level_ups: h.one(`SELECT COUNT(*) AS n FROM events e WHERE ${where} AND e.type = 'level_up'`, ...args).n,
      streaks_lost: h.one(`SELECT COUNT(*) AS n FROM events e WHERE ${where} AND e.type = 'streak_lost'`, ...args).n,
      daily_tasks: Object.entries(tasks).map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n),
    };
  },

  money(h, f) {
    const from = Number(f.from), to = Number(f.to);
    const paid = h.all("SELECT uid, plan, amount, updated_at FROM payments WHERE status = 'paid' AND updated_at >= ? AND updated_at < ?", from, to);
    const byPlan = {};
    for (const p of paid) {
      const x = (byPlan[p.plan] = byPlan[p.plan] || { plan: p.plan, label: PLANS[p.plan]?.label || p.plan, count: 0, sum: 0 });
      x.count++; x.sum += Number(p.amount) || 0;
    }
    const allPaid = h.all("SELECT uid, COUNT(*) AS n, MIN(updated_at) AS first FROM payments WHERE status = 'paid' GROUP BY uid");
    const repeat = allPaid.filter((r) => r.n > 1).length;
    const clicks = h.all("SELECT DISTINCT uid FROM events WHERE type = 'pay_click' AND ts >= ? AND ts < ?", from, to).map((r) => r.uid);
    const paidSet = new Set(allPaid.map((r) => r.uid));
    const firstDays = allPaid.map((r) => {
      const u = h.one("SELECT registered_at FROM users WHERE uid = ?", r.uid);
      return u?.registered_at ? (r.first - u.registered_at) / DAY : null;
    }).filter((x) => x != null && x >= 0);
    const total = paid.reduce((a, p) => a + (Number(p.amount) || 0), 0);
    return {
      total, payments: paid.length, avg_check: paid.length ? round(total / paid.length, 0) : null,
      by_plan: Object.values(byPlan),
      payers: allPaid.length, repeat_payers: repeat,
      clicked_not_paid: clicks.filter((u) => !paidSet.has(u)).length, clicked: clicks.length,
      avg_days_to_first: firstDays.length ? round(firstDays.reduce((a, b) => a + b, 0) / firstDays.length, 1) : null,
      gifts: h.one("SELECT COUNT(*) AS n FROM payments WHERE status = 'gift' AND created_at >= ? AND created_at < ?", from, to).n,
      errors: h.one("SELECT COUNT(*) AS n FROM payments WHERE status = 'error' AND created_at >= ? AND created_at < ?", from, to).n,
    };
  },

  ai(h, f) {
    const from = Number(f.from), to = Number(f.to);
    const kinds = h.all(`SELECT kind, COUNT(*) AS requests, SUM(ok = 0) AS errors, AVG(ms) AS ms, SUM(tin) AS tin, SUM(tout) AS tout,
      SUM(audio_sec) AS audio_sec, SUM(neurons) AS neurons, SUM(estimated) AS estimated FROM ai_usage WHERE ts >= ? AND ts < ? GROUP BY kind ORDER BY neurons DESC`, from, to)
      .map((r) => ({ ...r, ms: Math.round(r.ms || 0), neurons: round(r.neurons, 1), usd: round(usd(r.neurons), 4), error_pct: r.requests ? round((r.errors / r.requests) * 100, 1) : 0 }));
    const users = h.all(`SELECT a.uid, u.name, u.username, COUNT(*) AS requests, SUM(a.neurons) AS neurons FROM ai_usage a LEFT JOIN users u ON u.uid = a.uid
      WHERE a.ts >= ? AND a.ts < ? AND a.uid != '' GROUP BY a.uid ORDER BY neurons DESC LIMIT 15`, from, to).map((r) => ({ ...r, neurons: round(r.neurons, 1) }));
    const perDay = h.all("SELECT day_utc AS day, SUM(neurons) AS neurons, COUNT(*) AS requests FROM ai_usage WHERE ts >= ? AND ts < ? GROUP BY day_utc ORDER BY day_utc", from, to)
      .map((r) => ({ ...r, neurons: round(r.neurons, 0), over: round(Math.max(0, r.neurons - AI_FREE_NEURONS_PER_DAY), 0), usd: round(usd(r.neurons - AI_FREE_NEURONS_PER_DAY), 4) }));
    const models = h.all(`SELECT model, COUNT(*) AS requests, SUM(ok = 0) AS errors, AVG(ms) AS ms, SUM(neurons) AS neurons FROM ai_usage
      WHERE ts >= ? AND ts < ? AND model != '' GROUP BY model ORDER BY requests DESC`, from, to)
      .map((r) => ({ ...r, ms: Math.round(r.ms || 0), neurons: round(r.neurons, 1), error_pct: r.requests ? round((r.errors / r.requests) * 100, 1) : 0 }));
    const totalN = kinds.reduce((a, k) => a + (k.neurons || 0), 0);
    const activeUsers = h.one("SELECT COUNT(DISTINCT uid) AS n FROM ai_usage WHERE ts >= ? AND ts < ? AND uid != ''", from, to).n;
    return {
      kinds, users, models, per_day: perDay, setup: aiModels(h),
      total_neurons: round(totalN, 0), total_requests: kinds.reduce((a, k) => a + k.requests, 0),
      usd_over_free: round(perDay.reduce((a, d) => a + (d.usd || 0), 0), 4),
      per_user: activeUsers ? round(totalN / activeUsers, 1) : null,
      free_per_day: AI_FREE_NEURONS_PER_DAY,
      cloudflare: h.getSetting("cf_ai_cache", null),
    };
  },

  // Яндекс Метрика (Reporting API): источники трафика, поисковые фразы, поисковики и страницы входа за период.
  // Токен OAuth с правом metrika:read — секрет YANDEX_METRIKA_TOKEN; ответ кэшируется на 30 минут.
  async metrika(h, f) {
    const token = String(h.env.YANDEX_METRIKA_TOKEN || "").trim();
    if (!token) return { configured: false };
    const data = await metrikaFetch(h, f, token);
    if (!data.pages) return data;
    // регистрации берём из нашей базы: первая страница сайта, с которой человек пришёл в приложение
    const regs = new Map();
    for (const r of h.all("SELECT src_land AS land, COUNT(*) AS n FROM users WHERE registered_at >= ? AND registered_at < ? AND src_land IS NOT NULL GROUP BY src_land", Number(f.from), Number(f.to))) {
      const k = String(r.land).replace(/[?#].*$/, "") || "/";
      regs.set(k, (regs.get(k) || 0) + r.n);
    }
    return { ...data, pages: data.pages.map((p) => ({ ...p, regs: p.name === "/app" ? null : regs.get(p.name) || 0 })) };
  },

  // Откуда пришли зарегистрировавшиеся за период: канал и первая страница сайта, сколько дошли до приёма и до оплаты
  sources(h, f) {
    const from = Number(f.from), to = Number(f.to);
    const rows = h.all(`SELECT u.uid, u.src_channel, u.ref, u.src_land AS land, u.cons, EXISTS(SELECT 1 FROM payments p WHERE p.uid = u.uid AND p.status = 'paid') AS paid
      FROM users u WHERE u.registered_at >= ? AND u.registered_at < ?`, from, to).map((r) => ({ ...r, channel: r.src_channel || refChannel(r.ref) }));
    const group = (key) => {
      const m = new Map();
      for (const r of rows) {
        const k = r[key] || "—";
        const x = m.get(k) || { key: k, users: 0, active: 0, paid: 0 };
        x.users++; if (r.cons > 0) x.active++; if (r.paid) x.paid++;
        m.set(k, x);
      }
      return [...m.values()].sort((a, b) => b.users - a.users);
    };
    return { total: rows.length, channels: group("channel"), pages: group("land").filter((x) => x.key !== "—").slice(0, 40) };
  },

  // CJM по каналу (по умолчанию — Яндекс Директ): воронка, путь каждого пользователя по событиям, время до ключевых шагов, лендинги и способы входа
  cjm(h, f) {
    const from = Number(f.from), to = Number(f.to);
    const channels = h.all("SELECT src_channel AS name, COUNT(*) AS n FROM users WHERE registered_at >= ? AND registered_at < ? AND src_channel IS NOT NULL GROUP BY src_channel ORDER BY n DESC", from, to);
    const channel = String(f.channel || "Реклама: Яндекс Директ");
    const users = h.all(`SELECT u.*, (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.uid = u.uid AND p.status = 'paid') AS paid_total, ${LOGINS_SQL}
      FROM users u WHERE u.registered_at >= ? AND u.registered_at < ? AND u.src_channel = ? ORDER BY u.registered_at`, from, to, channel).map(publicUserRow);
    const base = { channel, channels, total: users.length };
    if (!users.length) return { ...base, funnel: { total: 0, steps: [] }, users: [] };
    const ids = users.map((u) => u.uid);
    const marks = ids.map(() => "?").join(",");
    // Путь: события пользователя по порядку, без служебных (напоминания, ответы ИИ по одному)
    const SKIP = ["reply", "reminder", "quiz_answer", "message", "test", "exam", "pause", "streak_up", "email", "winback"];
    const evs = h.all(`SELECT uid, type, ts, source FROM events WHERE uid IN (${marks}) AND type NOT IN (${SKIP.map(() => "?").join(",")}) ORDER BY ts`, ...ids, ...SKIP);
    const counts = h.all(`SELECT type, COUNT(*) AS n, COUNT(DISTINCT uid) AS users FROM events WHERE uid IN (${marks}) GROUP BY type ORDER BY users DESC, n DESC`, ...ids);
    const pays = h.all(`SELECT uid, plan, status, amount, created_at, error FROM payments WHERE uid IN (${marks}) ORDER BY created_at`, ...ids);
    const byUid = {};
    for (const e of evs) (byUid[e.uid] = byUid[e.uid] || []).push(e);
    const first = (uid, types) => (byUid[uid] || []).find((e) => types.includes(e.type))?.ts || null;
    const utmOf = (s) => { const q = new URLSearchParams(String(s || "")); return { campaign: q.get("campaign") || q.get("utm_campaign") || "", content: q.get("content") || q.get("utm_content") || "", term: q.get("term") || q.get("utm_term") || "" }; };
    const rows = users.map((u) => {
      const path = byUid[u.uid] || [];
      const t = {
        consult: first(u.uid, ["consult_start"]), finish: first(u.uid, ["finish"]), plans: first(u.uid, ["plans_open"]),
        pay_click: first(u.uid, ["pay_click"]), paid: pays.find((p) => p.uid === u.uid && p.status === "paid")?.created_at || null,
      };
      const mins = (ts) => (ts && u.registered_at ? Math.max(0, Math.round((ts - u.registered_at) / 60000)) : null);
      return {
        uid: u.uid, name: u.name, username: u.username, registered_at: u.registered_at, last_active: u.last_active, last_source: u.last_source,
        land: u.src_land, last: u.src_last, utm: utmOf(u.src_utm), logins: u.logins, email: u.email,
        patients: u.patients || 0, cons: u.cons || 0, quizzes: u.quizzes || 0, paid_total: u.paid_total || 0, sub_plan: u.sub_plan, sub_until: u.sub_until,
        active_days: new Set(path.map((e) => mskDate(e.ts))).size,
        pay_errors: pays.filter((p) => p.uid === u.uid && p.status === "error").length,
        to: { consult: mins(t.consult), finish: mins(t.finish), plans: mins(t.plans), pay_click: mins(t.pay_click), paid: mins(t.paid) },
        path: path.slice(0, 80).map((e) => ({ type: e.type, ts: e.ts, source: e.source })),
      };
    });
    const median = (arr) => { const a = arr.filter((x) => x != null).sort((x, y) => x - y); return a.length ? a[Math.floor((a.length - 1) / 2)] : null; };
    const group = (fn) => { const m = new Map(); for (const r of rows) for (const k of [].concat(fn(r))) m.set(k || "—", (m.get(k || "—") || 0) + 1); return [...m.entries()].map(([k, n]) => ({ k, n })).sort((a, b) => b.n - a.n); };
    const days = {};
    for (const r of rows) { const d = mskDate(r.registered_at); days[d] = (days[d] || 0) + 1; }
    return {
      ...base,
      funnel: funnel(h, from, to, { channel, payClick: true }),
      timing: Object.fromEntries(["consult", "finish", "plans", "pay_click", "paid"].map((k) => [k, { median: median(rows.map((r) => r.to[k])), n: rows.filter((r) => r.to[k] != null).length }])),
      by_day: Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).map(([day, n]) => ({ day, n })),
      lands: group((r) => String(r.land || "").replace(/[?#].*$/, "")),
      campaigns: group((r) => r.utm.campaign),
      logins: group((r) => (r.logins.length ? r.logins.map((l) => l.provider) : ["—"])),
      where: group((r) => r.last_source),
      events: counts,
      payments: pays.map((p) => ({ ...p, name: users.find((u) => u.uid === p.uid)?.name || "" })),
      users: rows,
    };
  },

  channels(h, f) {
    const { where, args } = evWhere({ ...f, source: "" });
    return {
      channels: h.all(`SELECT COALESCE(e.source, '—') AS source, COUNT(DISTINCT e.uid) AS users, COUNT(*) AS events,
        SUM(e.type = 'finish') AS finished, AVG(CASE WHEN e.type = 'evaluation' THEN e.val END) AS rating FROM events e WHERE ${where} GROUP BY e.source ORDER BY users DESC`, ...args)
        .map((r) => ({ ...r, rating: round(r.rating, 2) })),
    };
  },

  heatmap(h, f) {
    const { where, args } = evWhere(f);
    const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
    for (const r of h.all(`SELECT e.dow, e.hour, COUNT(*) AS n FROM events e WHERE ${where} AND e.uid != '' GROUP BY e.dow, e.hour`, ...args)) grid[r.dow][r.hour] = r.n;
    return { grid };
  },

  errors(h, f) {
    const from = Number(f.from), to = Number(f.to);
    const ev = h.all(`SELECT e.id, e.ts, e.uid, e.type, e.meta, u.name FROM events e LEFT JOIN users u ON u.uid = e.uid
      WHERE e.type IN (${ERROR_TYPES.map(() => "?").join(",")}) AND e.ts >= ? AND e.ts < ? ORDER BY e.id DESC LIMIT 300`, ...ERROR_TYPES, from, to)
      .map((r) => ({ id: `e${r.id}`, ts: r.ts, uid: r.uid, name: r.name, type: r.type, text: meta(r).error || meta(r).message || "" }));
    const ai = h.all(`SELECT a.id, a.ts, a.uid, a.kind, a.err, u.name FROM ai_usage a LEFT JOIN users u ON u.uid = a.uid WHERE a.ok = 0 AND a.ts >= ? AND a.ts < ? ORDER BY a.id DESC LIMIT 300`, from, to)
      .map((r) => ({ id: `a${r.id}`, ts: r.ts, uid: r.uid, name: r.name, type: `ai:${r.kind}`, text: r.err || "" }));
    const pay = h.all(`SELECT p.op, p.created_at AS ts, p.uid, p.error, u.name FROM payments p LEFT JOIN users u ON u.uid = p.uid WHERE p.status = 'error' AND p.created_at >= ? AND p.created_at < ? ORDER BY p.created_at DESC LIMIT 100`, from, to)
      .map((r) => ({ id: r.op, ts: r.ts, uid: r.uid, name: r.name, type: "pay_error", text: r.error || "" }));
    const tgFail = h.all(`SELECT c.id, c.ts, c.uid, c.err, u.name FROM chat c LEFT JOIN users u ON u.uid = c.uid WHERE c.ok = 0 AND c.ts >= ? AND c.ts < ? ORDER BY c.id DESC LIMIT 200`, from, to)
      .map((r) => ({ id: `c${r.id}`, ts: r.ts, uid: r.uid, name: r.name, type: "telegram", text: r.err || "" }));
    const list = [...ev, ...ai, ...pay, ...tgFail].sort((a, b) => b.ts - a.ts);
    const groups = {};
    for (const x of list) groups[x.type] = (groups[x.type] || 0) + 1;
    return { list: list.slice(0, 400), groups: Object.entries(groups).map(([type, n]) => ({ type, n })).sort((a, b) => b.n - a.n) };
  },
};

export function report(h, f) {
  const fn = REPORTS[f.name];
  if (!fn) throw new Error(`unknown report ${f.name}`);
  return fn(h, { ...f, from: Number(f.from), to: Number(f.to) });
}

// ---------------------------------------------------
// Итоги дня
// ---------------------------------------------------
export async function daySummary(h, day) {
  const from = Date.parse(`${day}T00:00:00Z`) - MSK;
  const to = from + DAY;
  const t = tiles(h, from, to);
  const fb = h.one("SELECT COUNT(*) AS n, ROUND(AVG(rating), 1) AS avg FROM feedback WHERE ts >= ? AND ts < ?", from, to);
  const neurons = h.one("SELECT COALESCE(SUM(neurons), 0) AS n FROM ai_usage WHERE ts >= ? AND ts < ?", from, to).n;
  // Попытки вернуть: напоминания в боте и письма «вернись»; вернулись — после этого сами что-то сделали в тот же день
  const nudged = h.all("SELECT uid, MIN(ts) AS ts FROM events WHERE type IN ('reminder', 'winback') AND ts >= ? AND ts < ? AND uid != '' GROUP BY uid", from, to);
  const returned = nudged.filter((r) => h.one("SELECT 1 AS x FROM events WHERE uid = ? AND ts > ? AND ts < ? AND COALESCE(source, '') NOT IN ('system', 'admin') LIMIT 1", r.uid, r.ts, to)).length;
  // Сайт — из Метрики (если подключена): визиты и посетители за день
  let site = null;
  const token = String(h.env?.YANDEX_METRIKA_TOKEN || "").trim();
  if (token) {
    const m = await metrikaFetch(h, { from, to }, token).catch(() => null);
    const row = m?.days?.find((x) => x.day === day);
    if (row) site = { visits: row.visits || 0, users: row.users || 0 };
  }
  return {
    site, new_users: t.new_users, active: t.active, nudged: nudged.length, returned,
    finished: t.finished, avg_rating: t.avg_rating, revenue: t.revenue,
    payments: h.one("SELECT COUNT(*) AS n FROM payments WHERE status = 'paid' AND updated_at >= ? AND updated_at < ?", from, to).n,
    quizzes: h.one("SELECT COUNT(*) AS n FROM events WHERE type = 'quiz_done' AND ts >= ? AND ts < ?", from, to).n,
    feedback: fb.n, feedback_avg: fb.avg, neurons, ai_pct: Math.round((neurons / AI_FREE_NEURONS_PER_DAY) * 100),
    errors: t.errors, tasks_due: h.one("SELECT COUNT(*) AS n FROM tasks WHERE due = ? AND status NOT IN ('done', 'rejected')", day).n,
  };
}

/** Когорта для личной сводки: последние московские сутки, после которых прошло 24 ч. */
export function firstConsultationCohort(h, now = Date.now()) {
  const to = mskMidnight(now - DAY);
  const from = to - DAY;
  const fiveMinutes = 5 * 60000;
  // При склейке аккаунтов история остаётся под старыми uid, а id пациентов сохраняются.
  const events = h.all(`
    WITH recent_users AS (
      SELECT uid, registered_at FROM users WHERE registered_at >= ? AND registered_at < ? AND uid != ''
    ), account_ids AS (
      SELECT uid, registered_at, uid AS event_uid FROM recent_users
      UNION ALL
      SELECT u.uid, u.registered_at, a.from_uid FROM recent_users u JOIN aliases a ON a.to_uid = u.uid
    ), recent_events AS (
      SELECT a.uid, a.registered_at, e.id, e.ts, e.type, CASE WHEN json_valid(e.meta) THEN e.meta END AS meta
      FROM account_ids a JOIN events e ON e.uid = a.event_uid AND e.ts >= a.registered_at
      WHERE e.ts >= ? AND e.ts < ? AND e.type IN ('consult_start', 'message', 'test', 'exam', 'finish')
    )
    SELECT uid, registered_at, ts, type, json_extract(meta, '$.patient') AS patient,
           json_type(meta, '$.new') = 'true' AS is_new, json_extract(meta, '$.n') AS consult_number
    FROM recent_events
    WHERE json_type(meta, '$.patient') = 'text' AND COALESCE(json_extract(meta, '$.backfill'), 0) = 0
    ORDER BY ts, id
  `, from - DAY, to, from - DAY, to + DAY);

  const first = new Map();
  for (const event of events) {
    const { patient, consult_number: number } = event;
    if (!patient) continue;
    const consult = first.get(event.uid);
    if (event.type === "consult_start") {
      if (!event.is_new) continue;
      if (!first.has(event.uid)) {
        const laterConsult = Number.isInteger(number) && number > 1;
        const inCohort = !laterConsult && event.ts >= from && event.ts < to && event.ts - event.registered_at <= DAY;
        first.set(event.uid, inCohort ? { patient, number, ts: event.ts, closed: false, action: false, finished: false } : null);
      } else if (consult?.patient === patient && !(Number.isInteger(number) && number === consult.number)) {
        consult.closed = true;
      }
      continue;
    }
    if (!consult || consult.closed || consult.patient !== patient) continue;
    const elapsed = event.ts - consult.ts;
    if (elapsed > DAY) continue;
    if (elapsed <= fiveMinutes) consult.action = true;
    if (event.type === "finish") {
      consult.finished = true;
      consult.closed = true;
    }
  }

  const counts = { day: mskDate(from), started: 0, action_5m: 0, finished_24h: 0, action_5m_and_finished_24h: 0, unfinished_without_action_5m: 0 };
  for (const consult of first.values()) {
    if (!consult) continue;
    counts.started++;
    if (consult.action) counts.action_5m++;
    if (consult.finished) counts.finished_24h++;
    if (consult.action && consult.finished) counts.action_5m_and_finished_24h++;
    if (!consult.action && !consult.finished) counts.unfinished_without_action_5m++;
  }
  return counts;
}

const MONTHS_GEN = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
/** «2026-10-04» → «4 октября» */
export function dayTitle(day) {
  const [, m, d] = String(day).split("-").map(Number);
  return `${d} ${MONTHS_GEN[m - 1] || ""}`.trim();
}

export function firstConsultationCohortText(d) {
  return [
    `🩺 <b>D1 · ${dayTitle(d.day)} (МСК)</b> · начали первый приём за 24 ч от регистрации — ${d.started}`,
    `Действие за 5 мин — ${d.action_5m}/${d.started} · завершили за 24 ч — ${d.finished_24h}/${d.started}`,
  ].join("\n");
}

/** Текст «Итоги дня» для админов: сначала воронка, потом приёмы, тесты, деньги, отзывы, ИИ */
export function daySummaryText(d, day) {
  const dec = (v) => String(v).replace(".", ",");
  const lines = [`📊 <b>Итоги дня · ${dayTitle(day)}</b>`, "", "<b>Воронка</b>"];
  if (d.site) lines.push(`🌐 Сайт: ${d.site.visits} визитов · ${d.site.users} посетителей`);
  lines.push(`🆕 Регистраций: ${d.new_users}`, `👥 Активных: ${d.active}`);
  lines.push(`🔔 Пытались вернуть: ${d.nudged}${d.nudged ? ` · вернулись ${d.returned}` : ""}`);
  lines.push("", `🩺 Приёмов: ${d.finished}${d.finished && d.avg_rating != null ? ` (оценка ${dec(d.avg_rating)})` : ""}`);
  lines.push(`📝 Тестов пройдено: ${d.quizzes}`, `💰 Выручка: ${d.revenue} ₽ (${d.payments} оплат)`);
  lines.push(`⭐ Отзывов: ${d.feedback}${d.feedback_avg ? ` (средняя ${dec(d.feedback_avg)})` : ""}`);
  lines.push(`🤖 ИИ: ${d.ai_pct}% дневного лимита`);
  if (d.errors) lines.push(`⚠️ Ошибок: ${d.errors}`);
  if (d.tasks_due) lines.push(`📌 Задач со сроком сегодня: ${d.tasks_due}`);
  return lines.join("\n");
}

// ---------------------------------------------------
// Пользователи
// ---------------------------------------------------
const USER_SORT = {
  registered_at: "u.registered_at", last_active: "u.last_active", name: "u.search", xp: "u.xp", streak: "u.streak",
  cons: "u.cons", avg_rating: "u.avg_rating", sub_until: "CASE WHEN u.sub_until = -1 THEN 9e15 ELSE u.sub_until END", paid_total: "paid_total", lvl: "u.lvl",
};

function users(h, { filter = {}, sort = "last_active", dir = "desc", limit = 50, offset = 0 } = {}) {
  const { where, args } = userWhere(filter);
  const order = USER_SORT[sort] || USER_SORT.last_active;
  const d = dir === "asc" ? "ASC" : "DESC";
  const total = h.one(`SELECT COUNT(*) AS n FROM users u WHERE ${where}`, ...args).n;
  const rows = h.all(`SELECT u.*, (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.uid = u.uid AND p.status = 'paid') AS paid_total, ${LOGINS_SQL}
    FROM users u WHERE ${where} ORDER BY ${order} ${d} NULLS LAST, u.uid LIMIT ? OFFSET ?`, ...args, Math.min(5000, Number(limit) || 50), Number(offset) || 0);
  return { total, rows: rows.map(publicUserRow) };
}

// Способы входа: Google/Яндекс из identities («provider|email» через «;»), Telegram — если uid числовой
const LOGINS_SQL = "(SELECT GROUP_CONCAT(i.provider || '|' || COALESCE(i.email, ''), ';') FROM identities i WHERE i.uid = u.uid) AS logins_raw";
const isTgUid = (uid) => /^\d+$/.test(String(uid));
function loginsOf(u) {
  const list = String(u.logins_raw || "").split(";").filter(Boolean).map((x) => { const [provider, email = ""] = x.split("|"); return { provider, email }; });
  return isTgUid(u.uid) ? [{ provider: "telegram", email: "" }, ...list] : list;
}

export function publicUserRow(u) {
  if (!u) return null;
  let specs = [];
  try { specs = JSON.parse(u.specs || "[]") || []; } catch {}
  const now = Date.now();
  const logins = loginsOf(u);
  const { logins_raw, ...rest } = u;
  return { ...rest, specs, sub_active: u.sub_until === -1 || u.sub_until > now, logins, email: logins.find((l) => l.email)?.email || "" };
}

function userHub(h, { uid }) {
  uid = String(uid);
  const row = h.one(`SELECT u.*, (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.uid = u.uid AND p.status = 'paid') AS paid_total, ${LOGINS_SQL} FROM users u WHERE u.uid = ?`, uid);
  if (!row) return null;
  return {
    user: publicUserRow(row),
    signupSource: h.one("SELECT source FROM events WHERE uid = ? AND type = 'signup' ORDER BY ts LIMIT 1", uid)?.source,
    // Все привязанные входы с датой и именем в аккаунте + веб-аккаунты, склеенные с этим профилем
    identities: h.all("SELECT provider, email, name, created_at FROM identities WHERE uid = ? ORDER BY created_at", uid),
    aliases: h.all("SELECT from_uid, created_at FROM aliases WHERE to_uid = ? ORDER BY created_at", uid),
    notes: h.all("SELECT * FROM notes WHERE uid = ? ORDER BY ts DESC", uid),
    payments: h.all("SELECT * FROM payments WHERE uid = ? ORDER BY created_at DESC", uid),
    feedback: h.all("SELECT * FROM feedback WHERE uid = ? ORDER BY ts DESC", uid),
    activity: h.all("SELECT day, COUNT(*) AS n FROM events WHERE uid = ? AND ts >= ? GROUP BY day", uid, Date.now() - 91 * DAY),
    counts: h.one("SELECT COUNT(*) AS events, MIN(ts) AS first FROM events WHERE uid = ?", uid),
    chat_count: h.one("SELECT COUNT(*) AS n FROM chat WHERE uid = ?", uid).n,
  };
}

function chat(h, { uid, before = null, limit = 300 }) {
  const rows = h.all(`SELECT * FROM chat WHERE uid = ? ${before ? "AND id < ?" : ""} ORDER BY id DESC LIMIT ?`, String(uid), ...(before ? [Number(before)] : []), Math.min(1000, Number(limit) || 300));
  return { rows: rows.reverse(), more: rows.length >= (Number(limit) || 300) };
}

function events(h, { uid, type = "", before = null, limit = 300 }) {
  const w = ["uid = ?"];
  const a = [String(uid)];
  if (type) { w.push("type = ?"); a.push(type); }
  if (before) { w.push("id < ?"); a.push(Number(before)); }
  const rows = h.all(`SELECT * FROM events WHERE ${w.join(" AND ")} ORDER BY id DESC LIMIT ?`, ...a, Math.min(1000, Number(limit) || 300));
  return { rows: rows.map((r) => ({ ...r, meta: meta(r) })), more: rows.length >= (Number(limit) || 300) };
}

// ---------------------------------------------------
// Подписки, платежи
// ---------------------------------------------------
function subscriptions(h, { expiring = false } = {}) {
  const now = Date.now();
  const rows = h.all(`SELECT u.uid, u.name, u.username, u.sub_until, u.sub_plan, u.last_active,
    (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.uid = u.uid AND p.status = 'paid') AS paid_total
    FROM users u WHERE ${activeSubSql(now)} ${expiring ? `AND u.sub_until != -1 AND u.sub_until < ${now + 3 * DAY}` : ""}
    ORDER BY CASE WHEN u.sub_until = -1 THEN 9e15 ELSE u.sub_until END ASC LIMIT 2000`);
  return { rows };
}

function payments(h, { status = "", from = 0, to = Date.now() + DAY, limit = 500 } = {}) {
  const w = ["p.created_at >= ?", "p.created_at < ?"];
  const a = [Number(from) || 0, Number(to)];
  if (status) { w.push("p.status = ?"); a.push(status); }
  return {
    rows: h.all(`SELECT p.*, u.name, u.username FROM payments p LEFT JOIN users u ON u.uid = p.uid WHERE ${w.join(" AND ")} ORDER BY p.created_at DESC LIMIT ?`, ...a, Math.min(2000, Number(limit) || 500)),
    totals: h.one(`SELECT SUM(status = 'paid') AS paid, SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END) AS revenue, SUM(status = 'error') AS errors,
      SUM(status = 'link') AS links, SUM(status = 'gift') AS gifts, SUM(status = 'refunded') AS refunded FROM payments p WHERE ${w.slice(0, 2).join(" AND ")}`, ...a.slice(0, 2)),
  };
}

// ---------------------------------------------------
// Сообщения: входящие ответы, рассылки, шаблоны, тексты бота
// ---------------------------------------------------
function inbox(h) {
  // Переписки, где мы писали пользователю или он ответил на наше сообщение
  const rows = h.all(`SELECT c.uid, MAX(c.id) AS last_id, MAX(c.ts) AS last_ts,
      MAX(CASE WHEN c.dir = 'in' AND c.kind = 'reply' THEN c.ts END) AS last_in,
      MAX(CASE WHEN c.dir = 'out' AND c.kind = 'admin' THEN c.ts END) AS last_out,
      u.name, u.username
    FROM chat c LEFT JOIN users u ON u.uid = c.uid
    WHERE (c.kind = 'admin' OR c.kind = 'reply') GROUP BY c.uid ORDER BY last_ts DESC LIMIT 500`);
  return {
    rows: rows.map((r) => {
      const last = h.one("SELECT text, dir, kind FROM chat WHERE uid = ? AND kind IN ('admin', 'reply') ORDER BY id DESC LIMIT 1", r.uid) || {};
      return { ...r, unanswered: !!(r.last_in && (!r.last_out || r.last_in > r.last_out)), last_text: last.text, last_dir: last.dir };
    }).sort((a, b) => (b.unanswered - a.unanswered) || (b.last_ts - a.last_ts)),
  };
}

function broadcasts(h) {
  return { rows: h.all("SELECT * FROM broadcasts ORDER BY id DESC LIMIT 200").map((b) => ({ ...b, buttons: JSON.parse(b.buttons || "[]"), filter: JSON.parse(b.filter || "{}") })) };
}

function broadcast(h, { id }) {
  const b = h.one("SELECT * FROM broadcasts WHERE id = ?", Number(id));
  if (!b) return null;
  const targets = h.all("SELECT t.*, u.name, u.username FROM bc_targets t LEFT JOIN users u ON u.uid = t.uid WHERE t.bid = ? ORDER BY t.ts DESC", b.id);
  const sent = targets.filter((t) => t.status === "sent");
  // Реакция каждого получателя: вернулся за 48 ч, провёл приём за 48 ч, оплатил за 7 дней
  for (const t of sent) {
    t.returned = h.one("SELECT 1 AS x FROM events WHERE uid = ? AND ts > ? AND ts < ? AND type NOT IN ('reminder', 'bot_blocked') LIMIT 1", t.uid, t.ts, t.ts + 2 * DAY) ? 1 : 0;
    t.consulted = t.returned && h.one("SELECT 1 AS x FROM events WHERE uid = ? AND type = 'finish' AND ts > ? AND ts < ? LIMIT 1", t.uid, t.ts, t.ts + 2 * DAY) ? 1 : 0;
    t.paid = h.one("SELECT 1 AS x FROM payments WHERE uid = ? AND status = 'paid' AND updated_at > ? AND updated_at < ? LIMIT 1", t.uid, t.ts, t.ts + 7 * DAY) ? 1 : 0;
  }
  const returned48 = sent.filter((t) => t.returned).length;
  const consult48 = sent.filter((t) => t.consulted).length;
  const paid7 = sent.filter((t) => t.paid).length;
  return {
    ...b, buttons: JSON.parse(b.buttons || "[]"), filter: JSON.parse(b.filter || "{}"),
    stats: {
      total: targets.length, sent: sent.length, failed: targets.filter((t) => t.status === "failed").length, pending: targets.filter((t) => t.status === "pending").length,
      clicked: targets.filter((t) => t.clicked > 0).length, returned48, consult48, paid7,
    },
    targets: targets.slice(0, 1000),
  };
}

export const SYSTEM_TEXTS = {
  streak_reminder: { label: "Напоминание о стрике (утро, 10:00)", def: "🔥 <b>Стрик {стрик} {дней} — не дайте ему сгореть!</b>\n\nПримите хотя бы одного пациента сегодня, чтобы сохранить серию." },
  streak_warning: { label: "Стрик сгорит сегодня (вечер, 20:00)", def: "⚠️ <b>Осталось 4 часа!</b>\n\n🔥 Стрик {стрик} {дней} сгорит в полночь. Один короткий приём — и серия сохранена." },
  streak_lost: { label: "Стрик сгорел", def: "😔 <b>Стрик сгорел</b>\n\nВы пропустили 2 дня и потеряли серию {стрик} {дней}.\nНачните новую сегодня — регулярная практика делает диагнозы точнее." },
  review_request: { label: "Просьба оценить (через 2 дня после старта)", def: "👋 {имя}, вы пользуетесь «Help me, Doctor» уже пару дней.\n\n<b>Как вам тренажёр?</b> Оцените от 1 до 5 — это займёт секунду и очень поможет сделать его лучше." },
  review_first: { label: "Просьба оценить (после первого разбора в боте)", def: "🙏 {имя}, это был ваш первый разобранный приём.\n\n<b>Как вам тренажёр?</b> Оцените от 1 до 5 — это займёт секунду и очень поможет сделать его лучше." },
  gift: { label: "Подарок подписки", def: "🎁 <b>Вам подарок — безлимитный доступ на {срок}!</b>\n\nПринимайте сколько угодно пациентов — в боте и в приложении.\nДоступ до: {до}" },
};

// ---------------------------------------------------
// Отзывы и анкеты
// ---------------------------------------------------
function feedback(h, { rating = "", has_text = "", source = "", status = "", from = 0, to = Date.now() + DAY } = {}) {
  const w = ["f.ts >= ?", "f.ts < ?"];
  const a = [Number(from) || 0, Number(to)];
  if (rating) { w.push("f.rating = ?"); a.push(Number(rating)); }
  if (has_text === "yes") w.push("COALESCE(f.text, '') != ''");
  if (has_text === "no") w.push("COALESCE(f.text, '') = ''");
  if (source) { w.push("f.source = ?"); a.push(source); }
  if (status) { w.push("COALESCE(f.status, 'new') = ?"); a.push(status); }
  const rows = h.all(`SELECT f.*, u.name, u.username, u.cons, u.avg_rating, u.sub_until, u.sub_plan FROM feedback f LEFT JOIN users u ON u.uid = f.uid
    WHERE ${w.join(" AND ")} ORDER BY f.ts DESC LIMIT 1000`, ...a).map((r) => {
    const req = h.one("SELECT 1 AS x FROM chat WHERE uid = ? AND kind = 'bot' AND text LIKE '%Как вам тренажёр%' AND ts < ? LIMIT 1", r.uid, r.ts);
    return { ...r, origin: req ? "request" : "button", sub_active: r.sub_until === -1 || r.sub_until > Date.now() };
  });
  const dist = [1, 2, 3, 4, 5].map((s) => h.one("SELECT COUNT(*) AS n FROM feedback WHERE rating = ? AND ts >= ? AND ts < ?", s, a[0], a[1]).n);
  const avg = h.one("SELECT ROUND(AVG(rating), 2) AS v, COUNT(*) AS n FROM feedback WHERE ts >= ? AND ts < ?", a[0], a[1]);
  return { rows, dist, avg: avg.v, total: avg.n, summary: h.getSetting("ai_feedback_summary", null) };
}

function onboarding(h) {
  const rows = h.all(`SELECT uid, name, username, level, about, expectations, registered_at, onboarding_done FROM users
    WHERE COALESCE(about, '') != '' OR COALESCE(expectations, '') != '' ORDER BY registered_at DESC LIMIT 2000`);
  const since = h.one("SELECT MIN(registered_at) AS t FROM users WHERE onboarding_done = 0 OR COALESCE(about, '') != '' OR COALESCE(expectations, '') != ''")?.t || 0;
  const newTotal = h.one("SELECT COUNT(*) AS n FROM users WHERE registered_at >= ?", since).n;
  const levels = h.all("SELECT level, COUNT(*) AS n FROM users WHERE registered_at >= ? GROUP BY level", since);
  const skipped = h.one("SELECT COUNT(*) AS n FROM users WHERE registered_at >= ? AND onboarding_done = 1 AND COALESCE(about, '') = '' AND COALESCE(expectations, '') = ''", since).n;
  const labels = Object.fromEntries(DOCTOR_LEVELS.map((l) => [l.key, l.label]));
  return {
    rows, total_new: newTotal, skipped, answered: rows.length,
    levels: levels.map((l) => ({ label: labels[l.level] || l.level || "—", n: l.n })),
  };
}

// ---------------------------------------------------
// Задачи
// ---------------------------------------------------
export const TASK_STATUSES = ["idea", "backlog", "doing", "review", "done", "rejected"];
const TASK_FIELDS = ["title", "descr", "type", "status", "priority", "assignee", "due", "labels", "impact", "effort", "links", "checklist", "sort"];

function taskOut(t) {
  const j = (s, d) => { try { return JSON.parse(s || "null") ?? d; } catch { return d; } };
  return { ...t, labels: j(t.labels, []), links: j(t.links, []), checklist: j(t.checklist, []) };
}

const SEED_TASKS = [
  { title: "Проверить оплату после исправления", descr: "Попробовать оплатить любой тариф. Если банк откажет — админам придёт текст ошибки Точки.", type: "bug", status: "backlog", priority: "high" },
  { title: "Проверить качество ответов ИИ на новых промптах", descr: "Пройти 2–3 приёма: обследования и осмотры должны показывать только данные своего метода.", type: "feature", status: "backlog", priority: "medium" },
  { title: "Выпустить токен Cloudflare для точного расхода ИИ", descr: "Деплойному токену CLOUDFLARE_API_TOKEN выдать право Account Analytics: Read и перезапустить деплой.", type: "feature", status: "backlog", priority: "medium" },
  { title: "Обновить меню команд бота", descr: "Запустить node scripts/set-webhook.mjs — появятся /feedback и /idea.", type: "feature", status: "backlog", priority: "low" },
];

// Разовые импорты задач (например, итоги созвонов): каждый добавляется один раз, даже если трекер уже заполнен
const OLEG = "1326867567", SASHA = "1062804986";
const CALL_0924 = "созвон 24.09";
const TASK_IMPORTS = {
  call_2026_09_24: [
    // Олег
    { title: "Прислать Александру договор (ГПХ / самозанятость)", descr: "Как только Александр пришлёт паспортные данные, ИНН и реквизиты.", type: "org", status: "backlog", priority: "high", assignee: OLEG },
    { title: "Иероглифы / китайские символы в ответах ИИ на русском", descr: "Сделано: ответы ИИ очищаются от символов CJK (обновление бота от 24.09).", type: "bug", status: "done", priority: "high", assignee: OLEG },
    { title: "Продумать монетизацию и подписку", descr: "Решение со созвона: поверх бесплатного бота — платные «программы» по специализациям.", type: "idea", status: "backlog", priority: "high", assignee: OLEG },
    { title: "Стартовый вопрос в боте: кто пользователь и какая специальность", descr: "Сделано: анкета при первом входе (студент / ординатор / врач, где учится или работает, ожидания) и выбор специальности с разделами в профиле.", type: "feature", status: "done", priority: "high", assignee: OLEG },
    { title: "Уведомления Александру о новых пользователях и отзывах", descr: "Сделано: Саша в админах, получает все уведомления; включить или выключить отдельные виды можно в «Настройках».", type: "feature", status: "done", priority: "medium", assignee: OLEG },
    { title: "Предлагать оставить отзыв после первого завершённого пациента", descr: "Сейчас бот просит оценку через 2 дня после старта и принимает /feedback. Нужно добавить просьбу сразу после первого разбора.", type: "feature", status: "backlog", priority: "medium", assignee: OLEG },
    { title: "Дашборд с аналитикой и общий трекер задач", descr: "Сделано: админка /admin — дашборд, аналитика, пользователи и переписка, задачи.", type: "feature", status: "done", priority: "high", assignee: OLEG },
    { title: "Три посадочные страницы: кардиология, терапия, неврология", descr: "Для SEO и таргетированной рекламы. Материалы собирает Александр.", type: "marketing", status: "backlog", priority: "medium", assignee: OLEG },
    { title: "Купить домен и запустить SEO через статьи", descr: "Статьи и полезные материалы по специальностям.", type: "marketing", status: "backlog", priority: "medium", assignee: OLEG },
    { title: "Разослать ~54 пользователям уведомление об обновлении сервиса", descr: "Админка → Сообщения → Новая рассылка. Сначала «Отправить себе».", type: "marketing", status: "backlog", priority: "high", assignee: OLEG },
    { title: "Выдать неделю премиума одногруппнику Александра", descr: "После того как Александр пришлёт его Telegram: /grant @username 7 в боте или «Подписка» в карточке пользователя.", type: "org", status: "backlog", priority: "medium", assignee: OLEG },
    { title: "Скинуть саммари встречи 24.09", descr: "", type: "org", status: "backlog", priority: "low", assignee: OLEG },
    // Александр (Саша)
    { title: "Прислать Telegram одногруппника, который тестировал бота", descr: "Ему выдадим неделю премиума.", type: "org", status: "backlog", priority: "medium", assignee: SASHA },
    { title: "Прислать паспортные данные, ИНН и реквизиты для договора", descr: "Реквизиты: номер карты или телефон для Сбера.", type: "org", status: "backlog", priority: "high", assignee: SASHA },
    { title: "Собрать материалы: кардиология, терапия, неврология", descr: "Примерно по 5 материалов на тему — для посадочных страниц и статей.", type: "content", status: "backlog", priority: "medium", assignee: SASHA },
    { title: "Найти примеры платных Telegram-каналов с медицинским контентом", descr: "Посмотреть, как оформлены и как продают доступ.", type: "marketing", status: "backlog", priority: "medium", assignee: SASHA },
    { title: "Проверить у знакомого гипотезу «стартового пациента» при первом входе", descr: "Результат написать на следующий день после созвона.", type: "idea", status: "backlog", priority: "medium", assignee: SASHA, due: "2026-09-25" },
    { title: "Подготовить вопросы для нетворкинга на бизнес-фестивале 29.09", descr: "", type: "marketing", status: "backlog", priority: "medium", assignee: SASHA, due: "2026-09-28" },
    // Решения
    { title: "Договорённости созвона 24.09", descr: "• Прибыль делится 50/50 за вычетом расходов (например, на маркетинг).\n• Фокус пока на B2C, B2B — позже.\n• Название сервиса пока не меняем, ребрендинг возможен в будущем.\n• Поверх бесплатного бота делаем платные «программы» по специализациям.", type: "org", status: "done", priority: "low" },
  ],
};

// Разовые смены статусов (по названию задачи): что уже сделано в коде
const TASK_STATUS_UPDATES = {
  done_2026_09_25: [
    ["Проверить оплату после исправления", "Оплата работает через посредника в Yandex Cloud."],
    ["Выпустить токен Cloudflare для точного расхода ИИ", "Деплойный токен читает аналитику — «Расход ИИ» → «Загрузить из Cloudflare»."],
    ["Обновить меню команд бота", "Меню и кнопка приложения обновляются при каждом деплое."],
    ["Купить домен и запустить SEO через статьи", "helpmedoctor.ru: главная, блог из 5 статей, sitemap, IndexNow, Яндекс Метрика."],
    ["Предлагать оставить отзыв после первого завершённого пациента", "Бот просит оценку сразу после первого разбора; на сайте форма отзыва появляется, пока эксперт пишет разбор."],
  ],
};
const UPDATE_0925 = "обновление 25.09";
const DONE_0925 = [
  { title: "Запасной ИИ и модели по шагам", descr: "Qwen3 по умолчанию, разбор эксперта — Llama 70B; при исчерпании лимита Cloudflare — Cerebras / Groq. Настройка в «Расход ИИ».", type: "feature" },
  { title: "Мини-приложение: кнопка «Открыть на сайте»", descr: "Открывает сайт в браузере сразу с входом (одноразовый код).", type: "feature" },
  { title: "Фото профиля из Telegram и своё", descr: "Фото подтягивается из Telegram, в «Настройках» можно загрузить своё или убрать.", type: "feature" },
  { title: "Удаление пациентов и тестов", descr: "Кнопка в карточке пациента и в тесте; опыт и статистика сохраняются.", type: "feature" },
  { title: "Новая главная и профиль", descr: "Главная: один пациент на приёме, один новый, один тест. Профиль — меню: подписка, статистика, настройки, отзыв, Telegram, выход. Списки — по 5 с кнопкой «Показать все».", type: "feature" },
  { title: "Диалог: анимации и сводка пациента", descr: "Реплика пациента выводится по словам, результаты обследований — построчно; сводка открывается поверх чата; скруглённая шапка, без полосы прокрутки; плавные переходы между экранами.", type: "feature" },
];

function runTaskStatusUpdates(h) {
  const now = Date.now();
  for (const [key, list] of Object.entries(TASK_STATUS_UPDATES)) {
    if (h.getMeta(`task_update:${key}`)) continue;
    h.setMeta(`task_update:${key}`, now);
    for (const [title, note] of list) {
      for (const t of h.all("SELECT id, status FROM tasks WHERE title = ? AND status NOT IN ('done', 'rejected')", title)) {
        h.sql.exec("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?", now, t.id);
        h.sql.exec("INSERT INTO task_history (task_id, ts, admin, field, old, new) VALUES (?, ?, 'system', 'status', ?, 'done')", t.id, now, t.status);
        h.sql.exec("INSERT INTO task_comments (task_id, ts, admin, text) VALUES (?, ?, 'system', ?)", t.id, now, `✅ ${note}`);
      }
    }
    if (key === "done_2026_09_25") {
      DONE_0925.forEach((t, i) => h.sql.exec(
        "INSERT INTO tasks (title, descr, type, status, priority, assignee, labels, links, checklist, created_by, created_at, updated_at, sort) VALUES (?, ?, ?, 'done', 'medium', ?, ?, '[]', '[]', 'system', ?, ?, ?)",
        t.title, t.descr, t.type, OLEG, JSON.stringify([UPDATE_0925]), now, now, -2000 + i,
      ));
    }
  }
}

// Саша вышел из проекта (21.10): его открытые задачи остаются без исполнителя, с пометкой — один раз
function runFormerAdminTasks(h) {
  if (h.getMeta("former_admin:sasha_2026_10_21")) return;
  const now = Date.now();
  h.setMeta("former_admin:sasha_2026_10_21", now);
  for (const t of h.all("SELECT id FROM tasks WHERE assignee = ? AND status NOT IN ('done', 'rejected')", SASHA)) {
    h.sql.exec("UPDATE tasks SET assignee = NULL, updated_at = ? WHERE id = ?", now, t.id);
    h.sql.exec("INSERT INTO task_history (task_id, ts, admin, field, old, new) VALUES (?, ?, 'system', 'assignee', ?, NULL)", t.id, now, SASHA);
    h.sql.exec("INSERT INTO task_comments (task_id, ts, admin, text) VALUES (?, ?, 'system', ?)", t.id, now, "Александр вышел из проекта — задача без исполнителя.");
  }
}

// ---------- История проекта из PR и идеи (26.09) ----------
// Каждый пункт — одна законченная вещь с датой мержа и ссылками на PR. Если такая задача уже была в трекере
// (match — её название), она не дублируется: закрывается и получает ссылки на PR и комментарий с датой.
const PR = (n) => ({ kind: "url", url: `https://github.com/oxionezhkov-hub/helpmedoctor/pull/${n}`, label: `PR #${n}` });
const HISTORY_LABEL = "история";
const PROJECT_HISTORY = [
  { date: "2026-09-24T14:35:39Z", prs: [1, 2], type: "bug", title: "Исправления по отзыву тестировщика, плавная плашка ожидания", descr: "Ожидание ответа ИИ — ровная полоса без мерцания и скачков; правки по первому тестированию бота." },
  { date: "2026-09-25T10:47:27Z", prs: [2, 5], match: "Стартовый вопрос в боте: кто пользователь и какая специальность", note: "Анкета при первом входе (роль, специальность, разделы, сложность) и сразу первый пациент под профиль." },
  { date: "2026-09-25T06:53:33Z", prs: [3], type: "feature", title: "Команда /grant, второй админ, пациенты без «инопланетян», исправление оплаты", descr: "Выдача премиума командой /grant @username N, Саша — второй админ, убраны шуточные пациенты-инопланетяне." },
  { date: "2026-09-25T10:12:34Z", prs: [4], match: "Дашборд с аналитикой и общий трекер задач", note: "Админка /admin: аналитика, пользователи, переписка, подписки, рассылки, задачи." },
  { date: "2026-09-25T10:47:27Z", prs: [5], match: "Иероглифы / китайские символы в ответах ИИ на русском", note: "Чистка чужих письменностей в ответах ИИ и распознавании речи." },
  { date: "2026-09-25T10:47:27Z", prs: [5], type: "feature", title: "Эндоскопия — отдельный метод обследования, вход на сайт без новой вкладки", descr: "ФГДС, колоноскопия, бронхоскопия больше не смешиваются с УЗИ/КТ; вход через бота открывает сайт в той же вкладке." },
  { date: "2026-09-25T16:34:18Z", prs: [5, 18], type: "feature", title: "Оплата через Точку: посредник в Yandex Cloud, подписки с автопродлением", descr: "Cloudflare не доверяет сертификату Точки — запросы идут через функцию в Yandex Cloud; выкладка функции через GitHub Actions." },
  { date: "2026-09-25T13:42:30Z", prs: [6, 7, 8, 9, 10, 11], match: "Купить домен и запустить SEO через статьи", note: "helpmedoctor.ru через прокси на VPS (в РФ режут Cloudflare), главная, блог, sitemap, IndexNow, Яндекс Метрика." },
  { date: "2026-09-25T14:02:58Z", prs: [12], match: "Запасной ИИ и модели по шагам", note: "Qwen3 по умолчанию, модели по шагам в админке, запасной ИИ Cerebras/Groq." },
  { date: "2026-09-25T15:03:05Z", prs: [13], match: "Новая главная и профиль", note: "Вместе с этим PR: отзыв после разбора, аватар, удаление пациентов и тестов, анимации диалога." },
  { date: "2026-09-25T15:44:24Z", prs: [14, 15, 16], type: "feature", title: "Лица пациентов (Open Peeps) и обложки статей блога", descr: "Рисованные лица по полу, возрасту и самочувствию; спокойные выражения, естественные цвета волос; обложки и OG-картинки статей." },
  { date: "2026-09-25T17:05:52Z", prs: [17, 20], match: "Продумать монетизацию и подписку", note: "Пробный премиум 7 дней за 1 ₽ с автопродлением, тарифы с ранними ценами, премиум-функции, разовые покупки (+3 пациента, заморозка стрика), оплата внутри приложения." },
  { date: "2026-09-25T16:39:31Z", prs: [19], type: "org", title: "Оферта и политика конфиденциальности, правки мини-приложения", descr: "Публичная оферта, политика обработки ПДн, согласие на автосписания при оплате." },
  { date: "2026-09-25T17:05:52Z", prs: [20], type: "feature", title: "Оценка приёма по формуле", descr: "ИИ ставит баллы по осям (диагностика, лечение, общение) по якорям, итог считает формула с «потолками» за неверный диагноз и опасную ошибку — одинаковые приёмы получают одинаковые оценки." },
  { date: "2026-09-26T06:12:36Z", prs: [20, 21, 25, 26], type: "content", title: "Блог: 11 статей под поисковые запросы и ежедневная рутина", descr: "ЭКГ, биохимия, ОАМ, газы крови, коагулограмма, рентген лёгких и 5 базовых статей. Рутина публикует статью каждый день; после SEO-аудита — правила против шаблонности (стоп-фразы, уникальность, E-E-A-T) и очередь обновления старых статей." },
  { date: "2026-09-25T19:22:23Z", prs: [22], match: "Три посадочные страницы: кардиология, терапия, неврология", note: "Сделано шире: 10 страниц специальностей, посадочные для студентов, ординаторов и врачей, аккредитация, клинические задачи." },
  { date: "2026-09-25T19:22:23Z", prs: [22], type: "feature", title: "Вход через Google и Яндекс с привязкой Telegram", descr: "Веб-аккаунт без Telegram; позже Telegram привязывается в «Способах входа», данные складываются." },
  { date: "2026-09-25T20:13:31Z", prs: [22, 23, 24], type: "marketing", title: "Новый сайт: демо-приём без регистрации, конверсионные блоки", descr: "Дизайн без «ИИ-вида», демо-приём, липкая кнопка, окно при уходе, CTA в статьях; чистый первый экран, тарифы с преимуществами." },
  { date: "2026-09-25T19:22:23Z", prs: [22], type: "content", title: "Материалы для Telegram-канала: подборка ресурсов и PDF-чек-лист", descr: "content/telegram-channel: ресурсы с описаниями и чек-лист «Сбор анамнеза за 10 минут» в фирменном PDF." },
  { date: "2026-09-26T06:12:36Z", prs: [26], type: "feature", title: "Тёмная тема, пациент-всплывашка на сайте, поддержка @oleg_ezhkov", descr: "Переключатель темы с запоминанием, клинический случай в углу сайта с таймером, контакт поддержки на сайте и в приложении." },
  { date: "2026-09-26T09:22:08Z", prs: [27], type: "feature", status: "review", title: "Подсказки на приёме, разбор и тесты по КР Минздрава", descr: "Три подсказки наставника на пациента (−0,2 к оценке каждая); разбор по тексту действующей КР из рубрикатора: чек-лист, диагностика, препараты и дозы; тесты с упором на лечение и диагностику. После мержа — перенести в «Готово»." },
];

const IDEAS_0926 = [
  { title: "Telegram-канал + Дзен: контент-воронка с автопостингом", type: "marketing", priority: "high", descr: `Зачем: бесплатная органика от студентов-медиков в тренажёр.
Как устроено:
• База — Telegram-канал. Посты публикует наш бот (Bot API); готовить пост каждый день может рутина Claude.
• Дзен забирает посты из Telegram сам: в студии Дзена подключается импорт канала через бота (официальный способ, открытого API у Дзена нет). Лента рекомендаций Дзена даёт охват даже без подписчиков.
• ВК (клипы и посты) — через VK API или SMMplanner / Postmypost (~1200 ₽/мес, одно окно для ВК, TG, Дзена, OK, TenChat, YouTube, Rutube).
• Пикабу, форумы, чаты вузов — только вручную и без ссылки в первом сообщении, иначе бан.
Темы — боль студента, а не теория: «как студенту-медику не загнуться к 4 курсу», «нет практики — иди сюда», «первый самостоятельный пациент: что идёт не так», «станция анамнеза: за что снимают баллы», «пациент говорит… твой первый вопрос?» (опрос, ответ завтра), «угадай диагноз по трём фразам», «обязательная отработка после вуза», юмор с нашими пациентами-персонажами.
Готово: content/telegram-channel — подборка ресурсов и PDF-чек-лист.
Нужно от нас: создать канал, добавить бота админом, прислать ID канала и токен сообщества ВК — тогда собрать рутину автопостинга.
Метрики: подписчики, переходы /app?from=tg и from=dzen, регистрации.` },
  { title: "Вести Telegram и Дзен от лица выдуманной студентки-медика", type: "marketing", priority: "high", descr: `Зачем: личный голос вовлекает сильнее бренда — студенты подписываются на «свою».
Персона (черновик): Аня, 5 курс лечфака, готовится к аккредитации; пишет про учёбу, дежурства, провалы и лайфхаки. Тренажёр — её инструмент, а не реклама: упоминание примерно в каждом 4–5-м посте.
Рубрики: «разбор моей ошибки», «пациент дня», «как я готовлюсь», опросы и «угадай диагноз».
Оформление: аватар в стиле наших лиц Open Peeps, единый тон, без реального вуза.
Честность: в описании канала указать, что это персонаж проекта Help me, Doctor. Выдавать вымышленного человека за реального и давать от её имени медицинские советы нельзя — и репутационно, и по закону о рекламе.
Решить: имя, внешность, курс, город; кто утверждает посты.` },
  { title: "Сценарии рилсов и клипов — снимаем сами", type: "content", priority: "medium", descr: `Площадки: VK Клипы (главная органика у студентов-медиков), YouTube Shorts, ролики в Дзене; Reels — по желанию.
Форматы 20–45 секунд:
1. «Пациент говорит… а ты что спросишь?» — фраза на экране, пауза 3 с, верный вопрос и почему, в конце «потренируйся на таких».
2. «Угадай диагноз за 3 подсказки»: жалоба → анамнез → анализ, ответ в конце или в комментариях.
3. «Ошибка, за которую снимают баллы на аккредитации».
4. Запись экрана тренажёра: приём за 30 секунд и оценка.
5. Юмор: «пациенты, которые приходят к каждому врачу».
6. «Так / не так»: как не надо и как надо спросить.
Производство: хук в первые 2 секунды, одна мысль на ролик, субтитры, вертикаль 9:16; снимаем на телефон, озвучиваем сами; 3 ролика в неделю.
Следующий шаг: Claude пишет 10 сценариев с раскадровкой и текстом субтитров → выбираем и снимаем пилотные 3.` },
  { title: "Картинки для каруселей (Instagram и ВК)", type: "content", priority: "medium", descr: `Формат: 5–8 слайдов 1080×1350 в стиле сайта — бумага, шрифт Literata, зелёный и красный акценты, лица Open Peeps.
Темы: «Сбор анамнеза за 10 минут» (из PDF-чек-листа), «ОАК: что смотреть первым», «5 ошибок на станции анамнеза», «Красные флаги боли в груди», «Схема лечения по КР: язвенная болезнь» (из разборов тренажёра), клинический случай «что бы вы сделали?» с ответом на последнем слайде.
Как делать: HTML-шаблон → PNG, как обложки блога (scripts/build-images.mjs) — Claude генерирует пачку автоматически.
Важно: Meta (Instagram) в РФ признана экстремистской организацией — реклама и ссылки там рискованны. Основное место для каруселей — ВК (посты-карусели) и альбомы в Telegram; Instagram — вторично.` },
];

// Партнёрская программа (27.09): набор партнёров — Олегу, блогеры — в бэклог
const PARTNER_TASKS = [
  { title: "Набор партнёров-студентов: вакансии, скрипты, онбординг", type: "marketing", status: "backlog", priority: "high", assignee: OLEG,
    checklist: [
      "Прочитать /partneram/ и /partner-oferta/, пройти путь партнёра самому (заявка → одобрение в админке → раздел в приложении)",
      "Написать 20 самым активным пользователям (серия от 7 дней, от 5 приёмов) — скрипт 1",
      "Разместить вакансию в 10 студенческих чатах / пабликах медвузов — тексты A и B",
      "Разместить вакансию на hh.ru и в каналах подработки для студентов — текст C",
      "Пост в канале @i_am_doctorrr «Нина ищет ребят в команду» — текст D",
      "Разбирать заявки в админке «Партнёры» каждый день (ответ ≤ 24 ч) — скрипты 2 и 3",
      "Создать чат партнёров в Telegram, добавлять каждого одобренного",
      "Раз в неделю: сводка в чат партнёров, топ-3, новые тексты под сезон",
      "Выплаты: проверять вкладку «Выплаты» 2 раза в неделю, переводить и нажимать «Выплачено»",
      "Через 2 недели — метрики воронки и решение по ставкам",
    ].map((text) => ({ text, done: false })),
    descr: `ЦЕЛЬ: 20–50 партнёров из разных вузов и курсов за месяц. Каждый охватывает свою группу, поток и чаты курса.

ЧТО УЖЕ ГОТОВО В ПРОДУКТЕ
• Страница для партнёров: https://helpmedoctor.ru/partneram/ — условия, как приглашать, готовые тексты, FAQ, кнопка «Стать партнёром».
• Соглашение: https://helpmedoctor.ru/partner-oferta/ — можем менять ставки, исключать, аннулировать начисления; налоги — на партнёре.
• В приложении: Профиль → «Партнёрская программа» — ссылка, кнопки «Поделиться», готовые тексты, список приглашённых с суммами, баланс, вывод на карту / СБП, заявка в партнёры. В боте — /partner.
• Условия: любой пользователь — 30% с первой оплаты друга и 15% со всех следующих; партнёр — 50% с каждой оплаты навсегда + бессрочный доступ. Холд 14 дней, вывод от 500 ₽.
• Админка → «Партнёры»: заявки (Одобрить / Отклонить / Исключить / Ставка), выплаты с реквизитами (Копировать → перевести → «Выплачено»), начисления (Аннулировать).
• Заявки и запросы выплат приходят уведомлением в Telegram (тип «Партнёрка» в настройках уведомлений).
• Ссылка на заявку для постов: https://helpmedoctor.ru/partneram/ (кнопка «Стать партнёром» открывает форму в приложении).

ШАГ 1. ГДЕ ИСКАТЬ (по приоритету)
1. Наши активные пользователи — самые честные амбассадоры. Админка → Пользователи → фильтр: серия ≥ 7 или приёмов ≥ 5. Пишем лично (скрипт 1).
2. Студенческие чаты и паблики медвузов: «Подслушано <вуз>», профкомы, студсоветы, СНО, чаты потоков. Сначала пишем админу (скрипт 4) — админу предлагаем стать партнёром самому.
3. Каналы и чаты подработки для студентов в Telegram и ВК; hh.ru — «подработка, удалённо, без опыта».
4. Наш канал @i_am_doctorrr — пост от Нины.
5. Личные контакты: старосты, волонтёры-медики, организаторы олимпиад и школ.

ШАГ 2. ТЕКСТЫ ВАКАНСИИ
— Текст A (чаты и паблики вузов, короткий):
«Ищем студентов-медиков в EdTech-проект — удалённо, доход с продаж.
Help me, Doctor — тренажёр приёма: ИИ-пациенты, анализы, диагноз и разбор по клиническим рекомендациям Минздрава.
Нужно рассказать о тренажёре своей группе и потоку. Даём 50% с каждой оплаты тех, кто придёт по вашей ссылке, — навсегда, бесплатный доступ и готовые тексты.
Подробности и заявка (2 минуты): https://helpmedoctor.ru/partneram/»

— Текст B (длинный, для пабликов с постами):
«🩺 Нет практики? А у нас есть — и мы ищем тех, кто расскажет об этом однокурсникам.
Help me, Doctor — тренажёр врача: принимаешь ИИ-пациента с характером, расспрашиваешь (можно голосом), назначаешь анализы, ставишь диагноз — и сразу получаешь разбор по клиническим рекомендациям Минздрава с дозами.
Ищем амбассадоров в медвузах. Что даём:
• 50% с каждой оплаты приглашённых — навсегда, а не только с первой
• бессрочный премиум
• готовые тексты и идеи для сторис
• вывод на карту или по СБП от 500 ₽
Кого ищем: студентов 2–6 курсов, ординаторов, старост — тех, кого слушают однокурсники. Опыт продаж не нужен.
Заявка: https://helpmedoctor.ru/partneram/»

— Текст C (hh.ru / каналы подработки):
Название: «Амбассадор EdTech-проекта для студентов-медиков (удалённо, % с продаж)».
Обязанности: рассказывать о тренажёре в своей группе, на потоке, в студенческих чатах и соцсетях. Условия: 50% с каждой оплаты привлечённых пользователей бессрочно, бесплатный доступ к сервису, готовые материалы, гибкий график, выплаты на карту / СБП. Требования: студент медвуза или ординатор, активен в студенческих сообществах. Отклик — заявка на https://helpmedoctor.ru/partneram/

— Текст D (канал, от лица Нины):
«Ребята, ищу себе команду 🙌 Если вы учитесь в меде и вам зашёл тренажёр — расскажите о нём своей группе. Проект платит 50% с каждой оплаты тех, кто придёт по вашей ссылке, и даёт бессрочный доступ. Подробности и заявка — https://helpmedoctor.ru/partneram/»

ШАГ 3. СКРИПТЫ ПЕРЕПИСКИ
— Скрипт 1 (активному пользователю, лично в Telegram):
«Привет, {имя}! Это Олег из Help me, Doctor. Вижу, ты уже {N} дней подряд принимаешь пациентов — это круто 🙌 Хочешь рассказать о тренажёре своей группе? Мы платим 50% с каждой оплаты тех, кто придёт по твоей ссылке, навсегда, и даём бессрочный доступ. Всё описано здесь: https://helpmedoctor.ru/partneram/ — если интересно, подай заявку, одобрю сразу.»

— Скрипт 2 (после одобрения, если человек молчит 2 дня):
«{имя}, привет! Ты уже партнёр — ссылка и готовые тексты в приложении: Профиль → «Партнёрская программа». Самое простое — отправить текст «В чат группы» и выложить сторис со своим разбором. Если есть вопросы или идеи — пиши, помогу.»

— Скрипт 3 (отказ, если нет аудитории или признаки спама):
«Спасибо за заявку! Пока не можем дать статус партнёра, но твоя личная ссылка уже работает: 30% с первой оплаты друга и 15% со всех следующих. Если появится своя аудитория (чат потока, канал) — подай заявку снова.»

— Скрипт 4 (админу студенческого паблика или чата):
«Здравствуйте! Мы делаем тренажёр для студентов-медиков — приём ИИ-пациентов с разбором по КР Минздрава, один пациент в день бесплатно. Можно разместить у вас пост? Или, если хотите, станьте нашим партнёром: 50% с каждой оплаты подписчиков, пришедших по вашей ссылке, навсегда. Условия: https://helpmedoctor.ru/partneram/»

— Частые вопросы:
• «Это пирамида?» — Нет: платим только с реальных оплат приглашённых, без взносов и «уровней».
• «Надо ли оформлять самозанятость?» — Выплаты делаем всем; налоги партнёр платит сам, проще всего через «Мой налог».
• «Сколько можно заработать?» — Пример: 10 оплачивающих однокурсников на месячной подписке ≈ 1 245 ₽ в месяц. Не обещаем доход — это зависит от человека.

ШАГ 4. ОБРАБОТКА ЗАЯВОК (админка → «Партнёры»)
• Одобрять: пробовал тренажёр, есть где рассказать (чат группы, потока, канал), адекватная заявка.
• Отклонять: пустая заявка, «буду рассылать в личку всем подряд», явный бот. Отказ сохраняет обычные 30/15.
• При одобрении бот сам отправит приветствие и первые шаги, а автосписания карты отключатся (доступ бессрочный).
• Сразу добавить человека в чат партнёров.

ШАГ 5. УДЕРЖАНИЕ
• Чат партнёров: сводка раз в неделю (сколько пришло и оплатило в целом), топ-3 месяца, новые тексты под сезон (сессия, аккредитация, начало семестра, практика).
• Кто 30 дней никого не привёл — написать скрипт 2 с новым текстом; дальше не трогать.
• Идеи партнёров — в задачи.

ШАГ 6. ВЫПЛАТЫ
• Вкладка «Выплаты»: скопировать реквизиты → перевести с карты или счёта ИП → «Выплачено». Бот сам пишет партнёру.
• Неверные реквизиты — «Отклонить» с причиной, сумма вернётся на баланс.
• Подозрение на накрутку (регистрации без приёмов, оплата с возвратом) — вкладка «Начисления» → «Аннулировать».
• Бухгалтерия: уточнить у бухгалтера учёт выплат физлицам с ИП (самозанятым — по чекам).

МЕТРИКИ (через 2 недели)
Отклики → заявки → одобрены → привели хотя бы одну регистрацию → привели оплату → активны через месяц. Ориентир: из 100 откликов — 30 заявок, 20 одобренных, 8–10 с оплатами. Смотреть в админке «Партнёры → Все приглашающие». Если одобренные не приводят оплаты — улучшать тексты и помогать первым шагом, а не повышать ставку.` },
  { title: "Партнёрка для блогеров (позже)", type: "marketing", status: "backlog", priority: "low", assignee: null, checklist: [],
    descr: `Отложено: сейчас запускаем партнёрку для студентов и пользователей.
Идея: медицинские и студенческие блогеры (Telegram, ВК, YouTube, VK Клипы).
• Промокод −20% на первый месяц или квартал для аудитории + 30–40% с оплат по ссылке или промокоду.
• Фикс за интеграцию — только крупным и после пробной интеграции «за процент».
• Формат — нативный: блогер сам проходит приём и показывает разбор.
• Обязательно: маркировка рекламы (erid, ОРД) и требования к блогерам с аудиторией 10 000+ (реестр РКН).
Что нужно в продукте: промокоды при оплате и отчёт по промокодам.
Первый шаг, когда вернёмся: список 30–50 блогеров, 5 пробных интеграций за процент.` },
];

// Партнёрства с компаниями (27.09): обмен аудиторией и совместные предложения
const B2B_TASKS = [
  { title: "Партнёрства с компаниями: медодежда, медиа, приложения для врачей — обмен аудиторией", type: "marketing", status: "backlog", priority: "medium", assignee: OLEG,
    checklist: [
      "Собрать таблицу 40–60 компаний: название, аудитория, контакт (почта / Telegram / форма), кто ЛПР",
      "Подготовить одностраничник о нас: аудитория, цифры, что предлагаем (текст ниже)",
      "Магазины медодежды и товаров для медиков — написать 15 компаниям (скрипт A)",
      "Медицинские и студенческие медиа, паблики, подкасты — написать 15 (скрипт B)",
      "Приложения и сервисы для врачей и студентов — написать 15 (скрипт C)",
      "Курсы подготовки к аккредитации, учебные центры, книжные магазины медлитературы — написать 10 (скрипт A/C)",
      "Через 5 рабочих дней — повторное письмо всем без ответа (скрипт D)",
      "Каждой договорённости — своя партнёрская ссылка (партнёр в админке) и промокод/метка ?from=<компания>",
      "Через месяц — итог: переходы, регистрации, оплаты по каждому партнёру; оставить работающих",
    ].map((text) => ({ text, done: false })),
    descr: `ЦЕЛЬ: бесплатный приток студентов-медиков и врачей через компании, у которых та же аудитория, но другой продукт. Мы не конкуренты — делимся аудиторией и зарабатываем друг на друге.

КОМУ ПИСАТЬ
1. Медодежда и товары для медиков: халаты, медицинские костюмы, обувь, фонендоскопы, сумки, именные бейджи, наборы для студентов.
2. Медиа: медицинские СМИ и журналы, студенческие медиа медвузов, крупные паблики и Telegram-каналы для медиков, подкасты, YouTube-каналы.
3. Приложения и сервисы: медицинские справочники и калькуляторы, подготовка к аккредитации и тестам, платформы НМО, приложения для заметок и расписания ординаторов, сервисы вакансий для медиков.
4. Образование: курсы подготовки к аккредитации и ординатуре, учебные центры, симуляционные центры, книжные магазины и издательства медлитературы, СНО и студсоветы медвузов.

ЧТО ПРЕДЛАГАЕМ (варианты — подбираем под компанию)
• Обмен аудиторией: пост о них в нашем канале @i_am_doctorrr и рассылке бота ↔ пост о тренажёре у них.
• Промокоды: их покупателям — скидка на наш премиум (или неделя бесплатно), нашим пользователям — их скидка (в канале и в приложении).
• Вложение в заказ: карточка с QR «7 дней тренажёра бесплатно» в посылку с халатом — для магазинов.
• Партнёрская ссылка: 50% с каждой оплаты пришедших от них пользователей навсегда (статус партнёра в админке, выплаты на счёт компании или ИП).
• Совместный контент: чек-листы и разборы случаев под их бренд, статья в блог, «задача недели» для их канала.
• Для приложений: интеграция-ссылка «потренироваться на пациенте» рядом с их справочником по заболеванию; взаимные упоминания.

ОДНОСТРАНИЧНИК О НАС (прикладывать к письмам)
Help me, Doctor — тренажёр врача для студентов-медиков, ординаторов и врачей: ИИ-пациенты с характером, расспрос текстом и голосом, анализы под скрытый диагноз, диагноз и лечение, затем разбор по клиническим рекомендациям Минздрава с дозами. Работает в браузере и Telegram. Аудитория: студенты медвузов 1–6 курсов, ординаторы, молодые врачи. Сайт: https://helpmedoctor.ru · бот: @helpmedoctor_aibot · канал: @i_am_doctorrr. (Добавить актуальные цифры: пользователи, приёмы, подписчики канала.)

СКРИПТ A — магазины медодежды и товаров (почта / Telegram / форма «для партнёров»):
Тема: Партнёрство: студенты-медики — ваша и наша аудитория
«Здравствуйте! Меня зовут Олег, я делаю Help me, Doctor — тренажёр для студентов-медиков и ординаторов: они принимают ИИ-пациентов и получают разбор по клиническим рекомендациям. Наша аудитория — те же люди, что покупают у вас первый халат и фонендоскоп.
Предлагаю обмен без денег: мы рассказываем о вашем магазине и промокоде в нашем канале и приложении, вы — о тренажёре (пост или карточка с QR «7 дней бесплатно» в заказ). Если удобнее — дадим партнёрскую ссылку: 50% с каждой оплаты пришедших от вас пользователей.
Удобно созвониться на 15 минут на этой неделе? Сайт: https://helpmedoctor.ru»

СКРИПТ B — медиа, паблики, каналы, подкасты:
«Здравствуйте! Я Олег из Help me, Doctor — тренажёра приёма для студентов-медиков: ИИ-пациенты, анализы, диагноз и разбор по КР Минздрава. Думаю, вашей аудитории будет полезно.
Можем предложить: 1) обмен постами с нашим каналом @i_am_doctorrr; 2) эксклюзивный материал для вас — разбор клинического случая или «задачу недели» с разбором; 3) партнёрскую ссылку — 50% с каждой оплаты ваших читателей навсегда; 4) промокод для ваших читателей.
Что вам интереснее? Могу прислать пример материала.»

СКРИПТ C — приложения и сервисы для врачей и студентов:
«Здравствуйте! Я Олег, основатель Help me, Doctor — тренажёра клинического мышления: пользователь принимает ИИ-пациента и получает разбор по клиническим рекомендациям. Мы не пересекаемся с вами по продукту, но аудитория у нас общая — студенты, ординаторы и молодые врачи.
Предлагаю перекрёстное продвижение: взаимные упоминания и промокоды для пользователей, ссылка «потренироваться на пациенте» рядом с вашим материалом по заболеванию, а мы — ваш сервис там, где он полезен нашим пользователям. Возможна и партнёрская модель: 50% с оплат пришедших от вас пользователей.
Обсудим за 15 минут?»

СКРИПТ D — напоминание через 5 рабочих дней:
«Здравствуйте! Возвращаюсь к письму о партнёрстве с Help me, Doctor — тренажёром приёма для студентов-медиков. Если сейчас неактуально — просто дайте знать, не буду беспокоить. Если интересно — пришлю короткое предложение под ваш формат.»

КАК ОФОРМЛЯТЬ ДОГОВОРЁННОСТИ
• Каждому партнёру — отдельная метка: ссылка https://helpmedoctor.ru/app?from=<компания> или партнёрская ссылка (админка → «Партнёры» → «Сделать партнёром по uid»: сначала компания регистрируется в тренажёре).
• Промокод для их аудитории — пока выдаём вручную через «Выдать подписку» в админке (промокоды в продукте — в бэклоге вместе с блогерами).
• Рекламные посты у них и у нас — с маркировкой, если это реклама по закону (erid через ОРД).
• Итоги считать по метке from и по разделу «Партнёры»: регистрации → оплаты → выручка.

МЕТРИКИ
Писем отправлено → ответов → созвонов → договорённостей → переходов → регистраций → оплат. Ориентир: из 50 писем 10 ответов и 3–5 договорённостей.` },
];

function runB2bTasks(h) {
  const key = "task_import:b2b_0927";
  if (h.getMeta(key)) return;
  const now = Date.now();
  h.setMeta(key, now);
  B2B_TASKS.forEach((t, i) => {
    if (h.one("SELECT id FROM tasks WHERE title = ? LIMIT 1", t.title)) return;
    h.sql.exec(
      "INSERT INTO tasks (title, descr, type, status, priority, assignee, labels, links, checklist, created_by, created_at, updated_at, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'system', ?, ?, ?)",
      t.title, t.descr, t.type, t.status, t.priority, t.assignee, JSON.stringify(["партнёрка"]),
      JSON.stringify([{ kind: "url", url: "https://helpmedoctor.ru/partneram/", label: "Страница для партнёров" }]),
      JSON.stringify(t.checklist), now, now, -5100 + i,
    );
  });
}

function runPartnerTasks(h) {
  const key = "task_import:partners_0927";
  if (h.getMeta(key)) return;
  const now = Date.now();
  h.setMeta(key, now);
  PARTNER_TASKS.forEach((t, i) => {
    if (h.one("SELECT id FROM tasks WHERE title = ? LIMIT 1", t.title)) return;
    h.sql.exec(
      "INSERT INTO tasks (title, descr, type, status, priority, assignee, labels, links, checklist, created_by, created_at, updated_at, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'system', ?, ?, ?)",
      t.title, t.descr, t.type, t.status, t.priority, t.assignee, JSON.stringify(["партнёрка"]),
      JSON.stringify([{ kind: "url", url: "https://helpmedoctor.ru/partneram/", label: "Страница для партнёров" }, { kind: "url", url: "https://helpmedoctor.ru/partner-oferta/", label: "Партнёрское соглашение" }]),
      JSON.stringify(t.checklist), now, now, -5000 + i,
    );
  });
}

function runHistoryImport(h) {
  const key = "task_import:history_0926";
  if (h.getMeta(key)) return;
  const now = Date.now();
  h.setMeta(key, now);
  PROJECT_HISTORY.forEach((it, i) => {
    const ts = Date.parse(it.date);
    const links = it.prs.map(PR);
    const prText = it.prs.map((n) => `#${n}`).join(", ");
    const day = new Date(ts).toLocaleDateString("ru", { day: "numeric", month: "long", timeZone: "Europe/Moscow" });
    const found = it.match && h.one("SELECT id, status, links FROM tasks WHERE title = ? ORDER BY id LIMIT 1", it.match);
    if (found) {
      let old = [];
      try { old = JSON.parse(found.links || "[]"); } catch {}
      const merged = [...old, ...links.filter((l) => !old.some((o) => o.url === l.url))];
      h.sql.exec("UPDATE tasks SET status = 'done', links = ?, updated_at = ?, done_at = ? WHERE id = ?", JSON.stringify(merged), ts, ts, found.id);
      if (found.status !== "done") h.sql.exec("INSERT INTO task_history (task_id, ts, admin, field, old, new) VALUES (?, ?, 'system', 'status', ?, 'done')", found.id, now, found.status);
      h.sql.exec("INSERT INTO task_comments (task_id, ts, admin, text) VALUES (?, ?, 'system', ?)", found.id, now, `✅ ${day}, PR ${prText}. ${it.note || ""}`.trim());
      return;
    }
    if (!it.title || h.one("SELECT id FROM tasks WHERE title = ? LIMIT 1", it.title)) return;
    h.sql.exec(
      "INSERT INTO tasks (title, descr, type, status, priority, assignee, labels, links, checklist, created_by, created_at, updated_at, done_at, sort) VALUES (?, ?, ?, ?, 'medium', ?, ?, ?, '[]', 'system', ?, ?, ?, ?)",
      it.title, `${it.descr}\n\n${day} · PR ${prText}`, it.type, it.status || "done", OLEG, JSON.stringify([HISTORY_LABEL]), JSON.stringify(links), ts, ts, (it.status || "done") === "done" ? ts : null, -3000 + i,
    );
  });
  IDEAS_0926.forEach((t, i) => {
    if (h.one("SELECT id FROM tasks WHERE title = ? LIMIT 1", t.title)) return;
    h.sql.exec(
      "INSERT INTO tasks (title, descr, type, status, priority, labels, links, checklist, created_by, created_at, updated_at, sort) VALUES (?, ?, ?, 'idea', ?, ?, '[]', '[]', 'system', ?, ?, ?)",
      t.title, t.descr, t.type, t.priority, JSON.stringify(["маркетинг 26.09"]), now, now, -4000 + i,
    );
  });
}

/**
 * История из src/data/history.json (scripts/build-history.mjs пересобирает его при каждом деплое): все PR в main,
 * статьи блога и публикации в Telegram. Недостающие записи досоздаются как выполненные задачи с датой мержа.
 * Не дублирует: запись с тем же ключом, PR, уже привязанный к задаче (кроме статей блога — у них своя запись), и то же название.
 */
function runHistorySync(h, items = GENERATED_HISTORY) {
  // Задачи из PR, созданные до чистки markdown, показывали «**» и «###» — один раз переписываем описания
  if (!h.getMeta("history_md_plain")) {
    for (const t of h.all("SELECT id, descr FROM tasks WHERE created_by = 'system' AND descr LIKE '%**%' OR created_by = 'system' AND descr LIKE '%#%'")) {
      const clean = mdPlain(t.descr);
      if (clean !== t.descr) h.sql.exec("UPDATE tasks SET descr = ? WHERE id = ?", clean, t.id);
    }
    h.setMeta("history_md_plain", Date.now());
  }
  const seen = new Set(h.getMeta("history_keys", []) || []);
  const before = seen.size;
  const now = Date.now();
  closeTasksFromHistory(h, items, now);
  const tasks = h.all("SELECT id, title, status, links, created_by FROM tasks");
  const titles = new Set(tasks.map((t) => String(t.title).trim().toLowerCase()));
  items.forEach((it, i) => {
    if (seen.has(it.key)) return;
    seen.add(it.key);
    const ts = Date.parse(it.date) || now;
    const url = it.url || "";
    if (it.pr && it.type !== "content") {
      const linked = tasks.filter((t) => String(t.links || "").includes(`/pull/${it.pr}"`));
      if (linked.length) {
        // Задача ждала мержа («на проверке») — PR смержен, переносим в «Готово»
        for (const t of linked) {
          if (t.created_by === "system" && t.status === "review") {
            h.sql.exec("UPDATE tasks SET status = 'done', done_at = ?, updated_at = ? WHERE id = ?", ts, now, t.id);
            h.sql.exec("INSERT INTO task_history (task_id, ts, admin, field, old, new) VALUES (?, ?, 'system', 'status', 'review', 'done')", t.id, now);
          }
        }
        return;
      }
    }
    if (titles.has(String(it.title).trim().toLowerCase())) return;
    titles.add(String(it.title).trim().toLowerCase());
    const label = it.pr ? `PR #${it.pr}` : it.key.startsWith("tg:") ? "Ветка публикации" : "Коммит";
    h.sql.exec(
      "INSERT INTO tasks (title, descr, type, status, priority, assignee, labels, links, checklist, created_by, created_at, updated_at, done_at, sort) VALUES (?, ?, ?, 'done', 'medium', NULL, ?, ?, '[]', 'system', ?, ?, ?, ?)",
      String(it.title).slice(0, 300), String(it.descr || ""), it.type || "feature", JSON.stringify(it.labels || [HISTORY_LABEL]),
      JSON.stringify(url ? [{ kind: "url", url, label }] : []), ts, ts, ts, -6000 + i,
    );
  });
  if (seen.size !== before) h.setMeta("history_keys", [...seen]);
}

/**
 * Задачи и идеи, которые закрыл смерженный PR (в описании «Задачи: #75, #79»): переносим в «Готово» с датой мержа,
 * добавляем ссылку на PR, запись в истории изменений и комментарий. Каждая пара «PR — задача» применяется один раз.
 */
function closeTasksFromHistory(h, items, now) {
  const done = new Set(h.getMeta("history_task_links", []) || []);
  const before = done.size;
  for (const it of items) {
    for (const id of it.tasks || []) {
      const k = `${it.key}>${id}`;
      if (done.has(k)) continue;
      done.add(k);
      const t = h.one("SELECT id, status, links FROM tasks WHERE id = ?", Number(id));
      if (!t) continue;
      const ts = Date.parse(it.date) || now;
      const links = (() => { try { return JSON.parse(t.links || "[]"); } catch { return []; } })();
      if (it.url && !links.some((l) => l.url === it.url)) links.push({ kind: "url", url: it.url, label: it.pr ? `PR #${it.pr}` : "Коммит" });
      if (t.status !== "done") {
        h.sql.exec("UPDATE tasks SET status = 'done', done_at = ?, updated_at = ?, links = ? WHERE id = ?", ts, now, JSON.stringify(links), t.id);
        h.sql.exec("INSERT INTO task_history (task_id, ts, admin, field, old, new) VALUES (?, ?, 'system', 'status', ?, 'done')", t.id, now, t.status);
      } else {
        h.sql.exec("UPDATE tasks SET links = ?, updated_at = ? WHERE id = ?", JSON.stringify(links), now, t.id);
      }
      h.sql.exec("INSERT INTO task_comments (task_id, ts, admin, text) VALUES (?, ?, 'system', ?)", t.id, now,
        `Сделано${it.pr ? ` в PR #${it.pr}` : ""}: ${String(it.title).slice(0, 200)}`);
    }
  }
  if (done.size !== before) h.setMeta("history_task_links", [...done]);
}

function runTaskImports(h) {
  const now = Date.now();
  for (const [key, list] of Object.entries(TASK_IMPORTS)) {
    if (h.getMeta(`task_import:${key}`)) continue;
    h.setMeta(`task_import:${key}`, now);
    list.forEach((t, i) => h.sql.exec(
      "INSERT INTO tasks (title, descr, type, status, priority, assignee, due, labels, links, checklist, created_by, created_at, updated_at, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', 'system', ?, ?, ?)",
      t.title, t.descr, t.type, t.status, t.priority, t.assignee || null, t.due || null, JSON.stringify([CALL_0924]), now, now, -1000 + i,
    ));
  }
  runTaskStatusUpdates(h); // после импортов: обновляет и только что добавленные задачи
  runFormerAdminTasks(h);
  runHistoryImport(h);
  runHistorySync(h);
  runPartnerTasks(h);
  runB2bTasks(h);
}

/**
 * Ответы пользователей на рассылки и сообщения команды (через «Ответить» в Telegram) — для цитат в блоге и канале.
 * Только имя (без фамилии, username и uid), роль и специальность: в выгрузку попадает минимум данных.
 */
function repliesExport(h, { days = 30 } = {}) {
  const since = Date.now() - Math.min(Math.max(Number(days) || 30, 1), 365) * 86400000;
  const rows = h.all(`SELECT c.ts, c.text, u.name, u.level, u.profession, m.text AS question
    FROM chat c LEFT JOIN users u ON u.uid = c.uid LEFT JOIN chat m ON m.id = CAST(c.ref AS INTEGER)
    WHERE c.dir = 'in' AND c.kind = 'reply' AND c.ts >= ? ORDER BY c.ts DESC LIMIT 500`, since);
  return { rows: rows.map((r) => ({ ...r, name: String(r.name || "").trim().split(/\s+/)[0] || "", question: String(r.question || "").slice(0, 300) })) };
}

function tasks(h, { status = "", assignee = "", type = "", q = "" } = {}) {
  if (!h.getMeta("tasks_seeded")) {
    h.setMeta("tasks_seeded", 1);
    if (!h.one("SELECT 1 AS x FROM tasks LIMIT 1")) {
      const now = Date.now();
      SEED_TASKS.forEach((t, i) => h.sql.exec(
        "INSERT INTO tasks (title, descr, type, status, priority, labels, links, checklist, created_by, created_at, updated_at, sort) VALUES (?, ?, ?, ?, ?, '[]', '[]', '[]', 'system', ?, ?, ?)",
        t.title, t.descr, t.type, t.status, t.priority, now, now, i,
      ));
    }
  }
  runTaskImports(h);
  const w = ["1 = 1"];
  const a = [];
  if (status) { w.push("status = ?"); a.push(status); }
  if (assignee) { w.push(assignee === "none" ? "assignee IS NULL" : "assignee = ?"); if (assignee !== "none") a.push(assignee); }
  if (type) { w.push("type = ?"); a.push(type); }
  let rows = h.all(`SELECT t.*, (SELECT COUNT(*) FROM task_comments c WHERE c.task_id = t.id) AS comments FROM tasks t WHERE ${w.join(" AND ")} ORDER BY sort ASC, id DESC LIMIT 2000`, ...a);
  // Поиск в JS: SQLite lower()/LIKE не различают регистр кириллицы
  const ql = String(q || "").trim().toLowerCase();
  if (ql) rows = rows.filter((t) => `${t.title || ""} ${t.descr || ""}`.toLowerCase().includes(ql));
  return { rows: rows.map(taskOut) };
}

function task(h, { id }) {
  const t = h.one("SELECT * FROM tasks WHERE id = ?", Number(id));
  if (!t) return null;
  return {
    ...taskOut(t),
    comments_list: h.all("SELECT * FROM task_comments WHERE task_id = ? ORDER BY ts", t.id),
    history: h.all("SELECT * FROM task_history WHERE task_id = ? ORDER BY ts DESC LIMIT 100", t.id),
  };
}

function normTask(p) {
  const out = {};
  for (const k of TASK_FIELDS) {
    if (p[k] === undefined) continue;
    let v = p[k];
    if (["labels", "links", "checklist"].includes(k)) v = JSON.stringify(Array.isArray(v) ? v.slice(0, 50) : []);
    else if (["impact", "effort"].includes(k)) v = v === "" || v == null ? null : Math.max(1, Math.min(5, Number(v)));
    else if (k === "sort") v = Number(v) || 0;
    else v = v == null || v === "" ? null : String(v).slice(0, k === "descr" ? 20000 : 300);
    if (k === "status" && !TASK_STATUSES.includes(v)) continue;
    out[k] = v;
  }
  return out;
}

export async function taskCreate(h, p, admin) {
  const t = normTask({ status: "idea", priority: "medium", type: "idea", ...p });
  if (!t.title) throw new Error("title required");
  const now = Date.now();
  const cols = Object.keys(t);
  const id = h.one(`INSERT INTO tasks (${cols.join(", ")}, created_by, created_at, updated_at) VALUES (${cols.map(() => "?").join(", ")}, ?, ?, ?) RETURNING id`,
    ...cols.map((c) => t[c]), admin, now, now).id;
  h.audit(admin, "task_create", id, { title: t.title });
  if (t.assignee && t.assignee !== admin) await notifyTaskAssigned(h, id, t.title, t.assignee);
  return task(h, { id });
}

async function notifyTaskAssigned(h, id, title, assignee) {
  await h.notifyAdmin(`📌 На вас задача: <b>${escHtml(title)}</b>`, "task", { only: [String(assignee)], kb: [[{ text: "Открыть", url: h.adminUrl(`/tasks/${id}`) }]] });
}

function escHtml(t) {
  return String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function taskUpdate(h, { id, patch }, admin) {
  const cur = h.one("SELECT * FROM tasks WHERE id = ?", Number(id));
  if (!cur) throw new Error("task not found");
  const t = normTask(patch || {});
  const cols = Object.keys(t).filter((c) => String(t[c] ?? "") !== String(cur[c] ?? ""));
  if (!cols.length) return task(h, { id });
  h.sql.exec(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = ? WHERE id = ?`, ...cols.map((c) => t[c]), Date.now(), cur.id);
  for (const c of cols) {
    if (c === "sort") continue;
    h.sql.exec("INSERT INTO task_history (task_id, ts, admin, field, old, new) VALUES (?, ?, ?, ?, ?, ?)", cur.id, Date.now(), admin, c,
      String(cur[c] ?? "").slice(0, 500), String(t[c] ?? "").slice(0, 500));
  }
  // Дата закрытия — для «Истории»: ставится при переходе в «Готово», снимается при возврате
  if (cols.includes("status")) h.sql.exec("UPDATE tasks SET done_at = ? WHERE id = ?", t.status === "done" ? Date.now() : null, cur.id);
  if (cols.includes("assignee") && t.assignee && t.assignee !== admin) await notifyTaskAssigned(h, cur.id, t.title || cur.title, t.assignee);
  return task(h, { id });
}

// ---------------------------------------------------
// Реестр операций (HubDO.admin(op, args, adminId))
// ---------------------------------------------------
export const ADMIN_OPS = {
  dashboard: (h, a) => dashboard(h, a),
  live: (h, a) => live(h, a),
  report: (h, a) => report(h, a),
  users: (h, a) => users(h, a),
  user_hub: (h, a) => userHub(h, a),
  chat: (h, a) => chat(h, a),
  events: (h, a) => events(h, a),
  subscriptions: (h, a) => subscriptions(h, a),
  payments: (h, a) => payments(h, a),
  inbox: (h) => inbox(h),
  broadcasts: (h) => broadcasts(h),
  broadcast: (h, a) => broadcast(h, a),
  segment_count: (h, a) => ({ count: h.segment(a.filter || {}).length }),
  broadcast_create: async (h, a, admin) => {
    const text = String(a.text || "").trim().slice(0, 4000);
    if (!text) throw new Error("Пустой текст рассылки");
    if (a.photo && text.length > 1024) throw new Error("С картинкой текст идёт подписью — не длиннее 1024 символов");
    const id = h.createBroadcast({ ...a, text: toTelegramHtml(text), admin });
    await h.startBroadcast(id);
    return { id };
  },
  broadcast_stop: (h, a, admin) => { h.stopBroadcast(Number(a.id), admin); return { ok: true }; },
  broadcast_test: (h, a, admin) => h.testBroadcast(admin, toTelegramHtml(String(a.text || "").slice(0, 4000)), a.buttons, a.photo),
  templates: (h) => ({ rows: h.all("SELECT * FROM templates ORDER BY name").map((t) => ({ ...t, buttons: JSON.parse(t.buttons || "[]") })) }),
  template_save: (h, a, admin) => {
    const now = Date.now();
    const name = String(a.name || "").slice(0, 100) || "Без названия";
    const text = String(a.text || "").slice(0, 4000);
    const buttons = JSON.stringify(a.buttons || []);
    if (a.id) h.sql.exec("UPDATE templates SET name = ?, text = ?, buttons = ?, updated_at = ? WHERE id = ?", name, text, buttons, now, Number(a.id));
    else a.id = h.one("INSERT INTO templates (name, text, buttons, updated_at) VALUES (?, ?, ?, ?) RETURNING id", name, text, buttons, now).id;
    h.audit(admin, "template_save", a.id, { name });
    return { id: a.id };
  },
  template_delete: (h, a, admin) => { h.sql.exec("DELETE FROM templates WHERE id = ?", Number(a.id)); h.audit(admin, "template_delete", a.id); return { ok: true }; },
  texts: (h) => {
    const cur = h.getSetting("texts", {});
    return { rows: Object.entries(SYSTEM_TEXTS).map(([key, t]) => ({ key, label: t.label, def: t.def, value: cur[key] || "" })) };
  },
  texts_save: (h, a, admin) => {
    const cur = h.getSetting("texts", {});
    for (const [k, v] of Object.entries(a.texts || {})) {
      if (!SYSTEM_TEXTS[k]) continue;
      // В интерфейсе тексты правят разметкой **жирный** / _курсив_; храним готовый HTML для Telegram
      const s = toTelegramHtml(String(v || "").trim().slice(0, 3000));
      if (s && s !== SYSTEM_TEXTS[k].def) cur[k] = s; else delete cur[k];
    }
    h.setSetting("texts", cur);
    h.audit(admin, "texts_save", "", { keys: Object.keys(a.texts || {}) });
    return { ok: true };
  },
  feedback: (h, a) => feedback(h, a),
  feedback_status: (h, a, admin) => {
    h.sql.exec("UPDATE feedback SET status = ? WHERE uid = ? AND ts = ?", String(a.status), String(a.uid), Number(a.ts));
    h.audit(admin, "feedback_status", a.uid, { ts: a.ts, status: a.status });
    return { ok: true };
  },
  onboarding: (h) => onboarding(h),
  notes_add: (h, a, admin) => {
    const text = String(a.text || "").trim().slice(0, 4000);
    if (!text) throw new Error("empty note");
    h.sql.exec("INSERT INTO notes (uid, ts, admin, text) VALUES (?, ?, ?, ?)", String(a.uid), Date.now(), admin, text);
    h.audit(admin, "note_add", a.uid);
    return { ok: true };
  },
  notes_delete: (h, a, admin) => { h.sql.exec("DELETE FROM notes WHERE id = ?", Number(a.id)); h.audit(admin, "note_delete", a.id); return { ok: true }; },
  tasks: (h, a) => tasks(h, a),
  task: (h, a) => task(h, a),
  replies_export: (h, a) => repliesExport(h, a),
  task_create: (h, a, admin) => taskCreate(h, a, admin),
  task_update: (h, a, admin) => taskUpdate(h, a, admin),
  task_delete: (h, a, admin) => {
    h.sql.exec("DELETE FROM tasks WHERE id = ?", Number(a.id));
    h.sql.exec("DELETE FROM task_comments WHERE task_id = ?", Number(a.id));
    h.audit(admin, "task_delete", a.id);
    return { ok: true };
  },
  task_comment: (h, a, admin) => {
    const text = String(a.text || "").trim().slice(0, 4000);
    if (!text) throw new Error("empty comment");
    h.sql.exec("INSERT INTO task_comments (task_id, ts, admin, text) VALUES (?, ?, ?, ?)", Number(a.id), Date.now(), admin, text);
    h.sql.exec("UPDATE tasks SET updated_at = ? WHERE id = ?", Date.now(), Number(a.id));
    return task(h, { id: a.id });
  },
  payment_status: (h, a, admin) => {
    if (!["refunded", "paid", "error", "link", "expired"].includes(a.status)) throw new Error("bad status");
    h.setPaymentStatus(String(a.op), a.status, a.note);
    h.audit(admin, "payment_status", a.op, { status: a.status, note: a.note });
    return { ok: true };
  },
  audit_log: (h, a) => ({
    rows: h.all(`SELECT * FROM admin_log ${a.before ? "WHERE id < ?" : ""} ORDER BY id DESC LIMIT ?`, ...(a.before ? [Number(a.before)] : []), Math.min(500, Number(a.limit) || 200)),
  }),
  notify_get: (h, a, admin) => ({ prefs: h.notifyPrefs(admin), kinds: NOTIFY_KINDS }),
  notify_save: (h, a, admin) => {
    const prefs = {};
    for (const k of Object.keys(NOTIFY_KINDS)) prefs[k] = a.prefs?.[k] !== false;
    h.setSetting(`notify:${admin}`, prefs);
    h.audit(admin, "notify_save", admin);
    return { prefs };
  },
  backfill_status: (h) => h.getMeta("backfill"),
  audit: (h, a, admin) => { h.audit(admin, a.action, a.target, a.details); return { ok: true }; },
  record_gift: (h, a, admin) => { h.recordGift(a.uid, a.days, admin, a.reason); return { ok: true }; },
  cf_cache_set: (h, a) => { h.setSetting("cf_ai_cache", a.value); return { ok: true }; },
  cf_cache_get: (h) => h.getSetting("cf_ai_cache", null),
  // Автопродления: список и запуск списаний вручную (в тестах можно передать now)
  autopay_list: (h) => ({ rows: h.all("SELECT a.*, u.name, u.username FROM autopay a LEFT JOIN users u ON u.uid = a.uid ORDER BY a.next_at") }),
  autopay_run: (h, a) => h.chargeDueSubs(h.env.AI_MOCK === "1" && a.now ? Number(a.now) : Date.now()),
  ai_models_get: (h) => aiModels(h),
  ai_models_set: (h, a, admin) => {
    const routing = {};
    for (const [k, v] of Object.entries(a.routing || {})) {
      if (Object.hasOwn(AI_STEPS, k) && (v === "qwen3" || Object.hasOwn(AI_MODELS, v))) routing[k] = modelFor(k, { [k]: v }).key;
    }
    h.setSetting("ai_routing", routing);
    if (a.cap != null) h.setSetting("ai_cap", Math.max(0, Math.round(Number(a.cap) || 0)));
    h.audit(admin, "ai_models", "", { routing, cap: a.cap });
    return aiModels(h);
  },
  set_setting: (h, a) => { h.setSetting(a.k, a.v); return { ok: true }; },
  get_setting: (h, a) => h.getSetting(a.k, null),
  day_summary: (h, a) => daySummary(h, a.day || mskDate()),
  counts: (h, a, admin) => ({
    unanswered: inbox(h).rows.filter((r) => r.unanswered).length,
    feedback_new: h.one("SELECT COUNT(*) AS n FROM feedback WHERE COALESCE(status, 'new') = 'new'").n,
    my_tasks: h.one("SELECT COUNT(*) AS n FROM tasks WHERE assignee = ? AND status NOT IN ('done', 'rejected')", admin).n,
    partners: h.one("SELECT (SELECT COUNT(*) FROM partners WHERE status = 'applied') + (SELECT COUNT(*) FROM ref_payouts WHERE status = 'requested') AS n").n,
    // Блогеры, у которых срок следующего шага уже прошёл
    bloggers: h.one("SELECT COUNT(*) AS n FROM bloggers WHERE next_at IS NOT NULL AND next_at < ? AND stage <> 'lost'", Date.now()).n,
  }),
};

/** Настройки моделей ИИ для админки */
function aiModels(h) {
  const saved = h.getSetting("ai_routing", {}) || {};
  const routing = Object.fromEntries(Object.keys(AI_STEPS).map((k) => [k, modelFor(k, saved).key]));
  return {
    steps: AI_STEPS, routing, defaults: Object.fromEntries(Object.keys(AI_STEPS).map((k) => [k, AI_ROUTING_DEFAULT[k] || AI_DEFAULT_MODEL])),
    models: Object.fromEntries(Object.entries(AI_MODELS).map(([k, m]) => [k, { label: m.label, note: m.note }])),
    cap: h.aiCap(), cap_default: AI_CAP_DEFAULT, used_today: round(h.aiUsedToday(), 0), cf_blocked: h.aiRoute().cf_blocked,
    fallbacks: AI_FALLBACKS.map((f) => ({ label: f.label, secret: f.secret, configured: !!h.env[f.secret] })),
  };
}

// Виды уведомлений админам (каждый админ включает/выключает у себя)
export const NOTIFY_KINDS = {
  new_user: "Новый пользователь",
  onboarding: "Анкета заполнена",
  first_patient: "Первый пациент пользователя",
  feedback: "Новый отзыв / отзыв дополнен",
  low_rating: "Низкая оценка сервиса (1–2 ★)",
  payment: "Оплата",
  payment_error: "Ошибка оплаты в банке",
  partner: "Партнёрка: заявки и запросы выплат",
  grant: "Подписка выдана другим админом",
  reply: "Ответ пользователя на наше сообщение",
  ai_errors: "Сбои ИИ (больше 5 за 10 минут)",
  ai_limit: "Расход ИИ: 80% бесплатного лимита, переключение на запасной ИИ",
  task: "Задача назначена на меня / срок сегодня",
  daily: "Итоги дня в 21:00",
  other: "Прочее",
};
