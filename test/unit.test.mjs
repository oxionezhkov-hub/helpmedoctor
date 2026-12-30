// Юнит-тесты чистых функций: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { parseJsonLoose } from "../src/lib/ai.js";
import * as G from "../src/lib/game.js";
import { daysBetween, mskDate, UserError, userError } from "../src/lib/util.js";
import { webhookOperationId, planFromPurpose } from "../src/lib/tochka.js";
import { b64u, encryptPayload, validSubscription } from "../src/lib/webpush.js";
import nodeCrypto from "node:crypto";
import { STOP_PHRASES, styleIssues } from "../scripts/site/style.mjs";
import { mdPlain } from "../src/lib/md-plain.js";
import { firstLetter, followUp, OFF_TARGET } from "../content/outreach/mailing/templates.mjs";
import { readFileSync } from "node:fs";
import { vkParts } from "../src/lib/vkfeed.js";

test("parseJsonLoose достаёт JSON из болтовни модели", () => {
  assert.deepEqual(parseJsonLoose('Вот:\n```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonLoose('{"b":[1,2]}'), { b: [1, 2] });
  assert.throws(() => parseJsonLoose("нет json"));
});

test("уровни и XP", () => {
  assert.equal(G.levelInfo(0).level, 1);
  assert.equal(G.levelInfo(100).level, 2);
  assert.equal(G.levelInfo(99).level, 1);
  assert.equal(G.streakBonus(14), 0.2);
  assert.equal(G.streakBonus(100), 0.5);
});

test("стрик по московским дням", () => {
  const p = G.newProfile("1");
  const day = Date.parse("2026-09-20T10:00:00Z");
  G.applyStreak(p, day);
  assert.equal(p.streak, 1);
  G.applyStreak(p, day + 3600e3);
  assert.equal(p.streak, 1, "в тот же день не растёт");
  G.applyStreak(p, day + 86400e3);
  assert.equal(p.streak, 2);
  G.applyStreak(p, day + 4 * 86400e3);
  assert.equal(p.streak, 1);
  assert.equal(p.streak_before_break, 2);
});

test("лимит бесплатных пациентов и подписка", () => {
  const p = G.newProfile("1");
  assert.equal(G.canAcceptPatient(p), true, "бесплатно 1 пациент в день");
  p.daily_patients = [Date.now()];
  assert.equal(G.canAcceptPatient(p), false);
  // Оценка от 4,5 — ещё один пациент сегодня, не больше одного бонуса в день
  assert.equal(G.grantRatingBonus(p, 4.4), false);
  assert.equal(G.grantRatingBonus(p, 4.5), true);
  assert.equal(G.canAcceptPatient(p), true);
  assert.equal(G.freeLimitToday(p), 2);
  assert.equal(G.grantRatingBonus(p, 5), false);
  assert.equal(G.bonusToday(p), 1);
  p.bonus_patients = null;
  p.sub_until = -1;
  assert.equal(G.grantRatingBonus(p, 5), false, "с премиумом бонус не нужен");
  assert.equal(G.canAcceptPatient(p), true);
  p.sub_until = Date.now() - 1;
  assert.equal(G.canAcceptPatient(p), false);
});

test("тест по ошибкам и разбор по КР — раз в день бесплатно", () => {
  const p = G.newProfile("1");
  assert.equal(G.freePerkLeft(p, "quiz"), 1);
  assert.equal(G.useFreePerk(p, "quiz"), true);
  assert.equal(G.useFreePerk(p, "quiz"), false, "второй тест за день — в премиуме");
  assert.equal(G.freePerkLeft(p, "guide"), 1, "разбор считается отдельно");
  assert.equal(G.useFreePerk(p, "guide"), true);
  assert.equal(G.freePerkLeft(p, "quiz", Date.now() + 86400000), 1, "назавтра снова доступен");
  p.sub_until = -1;
  assert.equal(G.freePerkLeft(p, "quiz"), 0, "с премиумом бесплатные открытия не тратятся");
});

test("задание дня засчитывается", () => {
  const p = G.newProfile("1");
  G.ensureDailyTask(p);
  p.daily_task = { ...p.daily_task, type: "tests_per_consult", target: 2, xp: 30, progress: 0, done: false };
  const facts = { tests: ["КТ", "МРТ"], physicals: [], diagnosis: null, treatment: null, referrals: [], doctorMessages: [], isAlien: false };
  assert.equal(G.applyDailyTask(p, facts, 3), true);
  assert.equal(p.xp, 30);
  assert.equal(G.applyDailyTask(p, facts, 3), false, "повторно не даёт XP");
});

test("даты по Москве", () => {
  assert.equal(mskDate(Date.parse("2026-09-24T21:30:00Z")), "2026-09-25");
  assert.equal(daysBetween("2026-09-24", "2026-09-25"), 1);
  assert.equal(daysBetween(null, "2026-09-25"), Infinity);
});

test("UserError переживает RPC (только message)", () => {
  const e = new Error(new UserError("Лимит", "limit").message);
  assert.deepEqual(userError(e), { code: "limit", message: "Лимит" });
  assert.equal(userError(new Error("boom")), null);
});

test("вебхук Точки: operationId из JWT и JSON", () => {
  const jwt = ["x", Buffer.from(JSON.stringify({ operationId: "op1" })).toString("base64url"), "y"].join(".");
  assert.equal(webhookOperationId(jwt), "op1");
  assert.equal(webhookOperationId('{"operationId":"op2"}'), "op2");
  assert.equal(planFromPurpose("HelpMeDoctor uid1: 1 неделя"), "week");
  assert.equal(planFromPurpose("… Навсегда"), "forever");
  assert.equal(planFromPurpose("HelpMeDoctor uid1: Предзаказ доступа к комьюнити"), "community");
});

test("анкета: новым — показываем, старым из KV — нет", () => {
  assert.equal(G.newProfile("1").onboarding_done, false);
  assert.equal(G.normalizeProfile({ uid: "2", name: "Анна" }).onboarding_done, true);
});

test("просьба об отзыве: через 2 дня, один раз и только активным", () => {
  const now = Date.parse("2026-09-24T07:00:00Z");
  const p = G.newProfile("1");
  p.registered_at = now - 1 * 86400000;
  p.last_active = now;
  assert.equal(G.shouldAskReview(p, now), false, "рано");
  p.registered_at = now - 2 * 86400000;
  assert.equal(G.shouldAskReview(p, now), true);
  p.last_active = now - 30 * 86400000;
  assert.equal(G.shouldAskReview(p, now), false, "давно не заходил");
  p.last_active = now;
  p.review_asked = true;
  assert.equal(G.shouldAskReview(p, now), false, "уже спрашивали");
});

test("обследования: метод определяет, какие данные можно показывать", async () => {
  const { methodKind } = await import("../src/lib/prompts.js");
  assert.equal(methodKind("УЗИ").kind, "imaging");
  assert.equal(methodKind("Эхо-КГ").kind, "imaging");
  assert.equal(methodKind("рентген кисти").kind, "imaging");
  assert.equal(methodKind("Анализ крови").kind, "lab");
  assert.equal(methodKind("Онкомаркеры").kind, "lab");
  assert.equal(methodKind("ЭКГ").kind, "ecg");
  assert.equal(methodKind("Биопсия").kind, "pathology");
});

test("из ответа ИИ убираются иероглифы", async () => {
  const { cleanText } = await import("../src/lib/ai.js");
  assert.equal(cleanText("как мы можем一起 работать."), "как мы можем работать.");
  assert.equal(cleanText("Норма: 3,3–5,5 ммоль/л"), "Норма: 3,3–5,5 ммоль/л");
});

test("из ответов ИИ убираются иероглифы и другие чужие письменности", async () => {
  const { stripForeignScripts: f } = await import("../src/lib/util.js");
  assert.equal(f("можем一起 работать"), "можем работать");
  assert.equal(f("Да，конечно。").trim(), "Да, конечно.");
  assert.equal(f("Пациент จะ жалуется"), "Пациент жалуется");
  assert.equal(f("β-блокатор, HbA1c 7%, t° 38,5 👋"), "β-блокатор, HbA1c 7%, t° 38,5 👋");
});

test("обследование: эндоскопия отдельно от КТ/УЗИ, находки не переносятся на другой орган", async () => {
  const { methodKind, testResultPrompt } = await import("../src/lib/prompts.js");
  assert.equal(methodKind("Фгдс").kind, "endoscopy");
  assert.equal(methodKind("Колоноскопия").kind, "endoscopy");
  assert.equal(methodKind("КТ").kind, "imaging");
  const pat = { name: "А", age: 40, sex: "female", chief_complaint: "", true_diagnosis: "Узловой зоб", findings: { imaging: "УЗИ щитовидной железы: узел 12 мм", endoscopy: "" } };
  const p = testResultPrompt(pat, "ФГДС").prompt;
  assert.ok(!p.includes("узел 12 мм"), "находки щитовидки не попадают в ФГДС");
  assert.ok(p.includes("НОРМУ именно этой области"));
  const old = { ...pat, true_diagnosis: "Язва ДПК", findings: { imaging: "ФГДС: язва 8 мм" } };
  assert.ok(testResultPrompt(old, "ФГДС").prompt.includes("язва 8 мм"), "старые пациенты: эндоскопия из визуализации");
});

test("сложность пациентов: выбранная или по роли", () => {
  assert.equal(G.complexityFor({ level: "студент", difficulty: "" }), "easy");
  assert.equal(G.complexityFor({ level: "студент", difficulty: "hard" }), "medium_hard", "«Очень сложная» — только в премиуме");
  assert.equal(G.complexityFor({ level: "студент", difficulty: "hard", sub_until: Date.now() + 86400000 }), "hard");
  assert.equal(G.complexityFor({ level: "врач", difficulty: "нет такой" }), "medium_hard");
});

test("страницы сайта пересобраны после изменений (node scripts/build-site.mjs)", async () => {
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-"));
  execFileSync(process.execPath, ["scripts/build-site.mjs"], { env: { ...process.env, SITE_OUT: dir } });
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(dir)) {
    const rel = path.relative(dir, f);
    assert.equal(fs.readFileSync(path.join("public", rel), "utf8"), fs.readFileSync(f, "utf8"), `public/${rel} устарел — запустите node scripts/build-site.mjs`);
  }
  fs.rmSync(dir, { recursive: true });
});

test("ИИ: модель по шагу — умолчания и настройка админки", async () => {
  const { modelFor } = await import("../src/lib/ai.js");
  assert.equal(modelFor("reply").id, "@cf/google/gemma-4-26b-a4b-it");
  assert.equal(modelFor("evaluation").key, "llama70");
  assert.equal(modelFor("evaluation", { evaluation: "qwen3" }).key, "gemma4", "сохранённый выбор Qwen3 переходит на Gemma 4");
  assert.equal(modelFor("reply", { reply: "llama70" }).key, "llama70");
  assert.equal(modelFor("reply", { reply: "нет такой" }).key, "gemma4", "неизвестная модель — умолчание");
});

test("ИИ: ответ в формате OpenAI и блок <think> у Qwen3", async () => {
  const { responseToText } = await import("../src/lib/ai.js");
  assert.equal(responseToText({ choices: [{ message: { content: "<think>\n\n</think>\n\nБолит справа." } }] }), "Болит справа.");
  assert.equal(responseToText({ response: "Просто текст" }), "Просто текст");
});

test("ИИ: лимит Cloudflare → запасной провайдер, затем сразу запасной", async () => {
  const { aiText, resetAiRoute } = await import("../src/lib/ai.js");
  resetAiRoute();
  const calls = { cf: 0, ext: [], blocked: 0, inputs: [] };
  const hubState = { cf_blocked: false };
  const hub = {
    aiRoute: async () => ({ routing: {}, cf_blocked: hubState.cf_blocked }),
    aiCfBlocked: async () => { calls.blocked++; hubState.cf_blocked = true; },
    logAi: async () => {},
  };
  const env = {
    AI: { run: async (model, input) => { calls.cf++; calls.inputs.push(input); throw new Error("AiError: 4006: you have used up your daily free allocation of 10,000 neurons"); } },
    HUB: { idFromName: () => "hub", get: () => hub },
    CEREBRAS_API_KEY: "test-key",
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.ext.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ choices: [{ message: { content: "«Болит второй день»" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  try {
    assert.equal(await aiText(env, { prompt: "Где болит?", kind: "reply" }), "Болит второй день");
    assert.equal(calls.cf, 1, "при лимите Cloudflare не повторяем");
    assert.equal(calls.inputs[0].messages.at(-1).content, "Где болит?");
    assert.equal(calls.inputs[0].chat_template_kwargs.enable_thinking, false, "Gemma 4 без рассуждений");
    assert.equal(calls.blocked, 1);
    assert.equal(calls.ext[0].url, "https://api.cerebras.ai/v1/chat/completions");
    assert.equal(calls.ext[0].body.model, "gpt-oss-120b");
    await aiText(env, { prompt: "Ещё вопрос", kind: "reply" });
    assert.equal(calls.cf, 1, "до конца суток Cloudflare пропускаем");
    assert.equal(calls.ext.length, 2);
  } finally {
    globalThis.fetch = realFetch;
    resetAiRoute();
  }
});

test("ИИ: без ключей запасного — ошибка Cloudflare пробрасывается", async () => {
  const { aiText, resetAiRoute } = await import("../src/lib/ai.js");
  resetAiRoute();
  const env = { AI: { run: async () => { throw new Error("4006: daily free allocation"); } } };
  await assert.rejects(aiText(env, { prompt: "x", kind: "reply" }), /4006/);
});

test("лица пациентов: детерминированы, учитывают пол, возраст и самочувствие", async () => {
  const { faceSvg, faceOptions } = await import("../src/lib/face.js");
  const a = faceSvg({ s: "pat_1", g: "m", a: 47 });
  assert.match(a, /^<svg/);
  assert.equal(a, faceSvg({ s: "pat_1", g: "m", a: 47 }), "одинаковый пациент — одинаковое лицо");
  assert.notEqual(a, faceSvg({ s: "pat_2", g: "m", a: 47 }));
  assert.equal(faceOptions({ g: "f", a: 30 }).facialHairProbability, 0, "без бороды у женщин");
  assert.ok(faceOptions({ g: "m", a: 75 }).headVariant.every((h) => /gray|noHair/.test(h)), "пожилые — седые или лысые");
  assert.equal(faceOptions({ g: "m", a: 8 }).maskProbability, 0);
  assert.ok(faceOptions({ m: "good" }).expressionVariant.smile > 0);
});

test("тарифы: цены и продление не дороже текущей цены", async () => {
  const { planPrice, renewPrice, TRIAL } = await import("../src/config.js");
  assert.equal(planPrice("month"), "200.00");
  assert.equal(planPrice("year"), "1000.00");
  assert.equal(planPrice("student"), "100.00");
  assert.equal(renewPrice("month", 249), 200, "старые подписчики по ранней цене продлеваются по новой, меньшей");
  assert.equal(renewPrice("month", 150), 150);
  assert.equal(renewPrice("student", 100), 100);
  assert.equal(planPrice(TRIAL.key), "1.00");
  assert.equal(planPrice("patients3"), "39.00");
  assert.equal(planPrice("нет такого"), null);
});

test("стрик: заморозка закрывает пропущенный день", () => {
  const day = 86400000, t0 = Date.parse("2026-10-01T12:00:00+03:00");
  const p = { streak: 5, last_consult_date: mskDate(t0), streak_freezes: 1 };
  G.applyStreak(p, t0 + 2 * day);
  assert.equal(p.streak, 6, "один пропущенный день закрыт заморозкой");
  assert.equal(p.streak_freezes, 0);
  G.applyStreak(p, t0 + 5 * day);
  assert.equal(p.streak, 1, "без заморозок стрик сгорает");
});

test("лимит: купленные пациенты сверх бесплатного", () => {
  const now = Date.now();
  const p = { daily_patients: [now - 2000, now - 1000], patient_credits: 0 };
  assert.equal(G.canAcceptPatient(p, now), false);
  p.patient_credits = 2;
  assert.equal(G.canAcceptPatient(p, now), true);
  assert.equal(G.needsPatientCredit(p, now), true);
  assert.equal(G.needsPatientCredit({ ...p, sub_until: now + 1000 }, now), false, "с подпиской кредиты не тратятся");
});

test("оценка приёма считается формулой и не спорит с верностью диагноза", () => {
  const facts = (n, o = {}) => ({ doctorMessages: Array(n).fill("вопрос"), tests: ["КТ"], physicals: ["осмотр"], diagnosis: "д", treatment: "л", referrals: [], ...o });
  const ev = (dx, d, c, t, extra = {}) => ({ axes: { diagnosis: d, communication: c, treatment: t }, diagnosis_correct: dx, ...extra });
  assert.equal(G.scoreConsultation(ev("yes", 5, 4, 4), facts(5)).rating, 4.5);
  assert.equal(G.scoreConsultation(ev("yes", 5, 5, 5), facts(5)).rating, 5);
  // Неверный диагноз — не выше 2.5, даже если модель завысила оси; ось «диагностика» ≤ 2
  const wrong = G.scoreConsultation(ev("no", 5, 5, 5), facts(6));
  assert.equal(wrong.rating, 2.5);
  assert.equal(wrong.axes.diagnosis, 2);
  // Верный диагноз — не ниже 3.5
  assert.equal(G.scoreConsultation(ev("yes", 3, 1, 0), facts(1, { physicals: [], tests: [] })).rating, 3.5);
  assert.ok(G.scoreConsultation(ev("partial", 3, 4, 3), facts(6)).rating <= 4);
  assert.equal(G.scoreConsultation(ev("yes", 5, 5, 1, { critical_error: "вредное назначение" }), facts(6)).rating, 2);
  assert.equal(G.scoreConsultation(ev("none", 0, 3, 0), facts(4, { diagnosis: "" })).rating <= 2, true);
  // Мало вопросов — минус полбалла
  assert.equal(G.scoreConsultation(ev("yes", 5, 4, 4), facts(2)).rating, 4);
});

test("статьи блога из scripts/site/posts отвечают редакционным требованиям", async () => {
  const fsm = await import("node:fs");
  const { ARTICLES } = await import("../scripts/site/articles.mjs");
  const { articleImageDir } = await import("../scripts/site/publication.mjs");
  const slugs = ARTICLES.map((a) => a.slug);
  assert.equal(new Set(slugs).size, slugs.length, "slug статей уникальны");
  assert.equal(new Set(ARTICLES.map((a) => a.title)).size, ARTICLES.length, "заголовки статей уникальны");
  for (const a of ARTICLES.filter((x) => x.file)) {
    const at = `статья ${a.file}`;
    assert.equal(a.file, `${a.slug}.mjs`, `${at}: имя файла = slug`);
    assert.match(a.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${at}: slug латиницей через дефис`);
    assert.match(a.date, /^\d{4}-\d{2}-\d{2}$/, `${at}: дата`);
    assert.ok(a.title.length <= 70, `${at}: title до 70 символов (сейчас ${a.title.length})`);
    assert.ok(a.h1 && a.h1.length <= 90, `${at}: h1`);
    assert.ok(a.description.length >= 120 && a.description.length <= 170, `${at}: description 120–170 символов (сейчас ${a.description.length})`);
    assert.ok(a.tags.length >= 2 && a.tags.length <= 5, `${at}: 2–5 тегов`);
    assert.ok(a.summary?.length >= 3 && a.summary.length <= 5, `${at}: «Коротко» — 3–5 пунктов`);
    assert.ok(a.faq?.length >= 3 && a.faq.length <= 6 && a.faq.every(([q, ans]) => q.endsWith("?") && ans.length >= 60), `${at}: 3–6 вопросов FAQ с развёрнутыми ответами`);
    assert.ok(a.sources?.length >= 2 && a.sources.every(([t, u]) => t && (!u || u.startsWith("https://"))), `${at}: минимум 2 источника`);
    assert.ok(a.cover?.says?.length === 2 && a.cover.patient && a.cover.doctor, `${at}: обложка`);
    const images = articleImageDir(a.slug);
    assert.ok(fsm.existsSync(`${images}/cover.jpg`) && fsm.existsSync(`${images}/og.jpg`), `${at}: картинки обложки — node scripts/build-images.mjs ${a.slug}`);
    const body = a.body;
    assert.ok(!/<h1|<script|<style|style="/i.test(body), `${at}: без h1, скриптов и инлайн-стилей`);
    assert.ok(/^\s*<p class="lead">/.test(body), `${at}: начинается с лида <p class="lead">`);
    assert.ok((body.match(/<h2>/g) || []).length >= 4, `${at}: минимум 4 раздела <h2>`);
    const text = body.replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/g, " ");
    const words = text.toLowerCase().match(/[а-яёa-z0-9-]+/g) || [];
    assert.ok(words.length >= 1200, `${at}: минимум 1200 слов (сейчас ${words.length})`);
    assert.ok(Math.abs(a.minutes - Math.round(words.length / 180)) <= 2, `${at}: minutes ≈ слов/180 (${Math.round(words.length / 180)})`);
    // Без переспама: ни одно значимое слово не занимает больше 2,5% текста
    const freq = {};
    for (const w of words) if (w.length >= 6) freq[w] = (freq[w] || 0) + 1;
    const [top, n] = Object.entries(freq).sort((x, y) => y[1] - x[1])[0] || ["", 0];
    assert.ok(n / words.length <= 0.025, `${at}: переспам слова «${top}» — ${(100 * n / words.length).toFixed(1)}%`);
    for (const [, href] of body.matchAll(/href="(\/blog\/[^"#]+)"/g)) {
      assert.ok(slugs.some((s) => href === `/blog/${s}/`), `${at}: внутренняя ссылка ${href} ведёт на существующую статью`);
    }
    // Правила после аудита блога (новые и обновлённые с 27.09.2026 статьи): против шаблонности и «машинного» почерка
    // SEO-план 2026–2027: короткие title и description, кластер из плана — для новых статей с 09.10.2026
    if (a.date >= "2026-10-09") {
      assert.ok(a.title.length <= 60, `${at}: title до 60 символов по SEO-плану (сейчас ${a.title.length})`);
      assert.ok(a.description.length <= 160, `${at}: description до 160 символов по SEO-плану (сейчас ${a.description.length})`);
      assert.ok(["ЗАД", "СИМ", "АНЛ", "АКК", "ОРД", "УЧБ", "НЕО", "EN"].includes(a.cluster), `${at}: cluster — один из кластеров плана (content/blog-plan-2026-2027.md)`);
    }
    if ((a.updated || a.date) >= "2026-09-27") {
      assert.ok(words.length >= 1400, `${at}: минимум 1400 слов (сейчас ${words.length})`);
      const dashes = (body.match(/—/g) || []).length;
      assert.ok(dashes / words.length <= 0.02, `${at}: тире не больше 2 на 100 слов (сейчас ${(100 * dashes / words.length).toFixed(1)})`);
      const low = text.toLowerCase().replace(/\s+/g, " ");
      for (const ph of STOP_PHRASES) assert.ok(!low.includes(ph), `${at}: стоп-фраза «${ph}»`);
      // С 02.10.2026 — ещё и кальки с английского и канцелярит (scripts/site/style.mjs)
      if ((a.updated || a.date) >= "2026-10-02") assert.deepEqual(styleIssues(body, { calques: true }).filter((x) => !x.startsWith("стоп-фраза")), [], `${at}: живой язык`);
      assert.ok(!/эксперт[а-я]* (после|отдельно|показ|разбира|оценива)/.test(low), `${at}: разбор в тренажёре делает ИИ — пишите «ИИ-разбор», не «эксперт»`);
      const own = grams(words);
      for (const o of ARTICLES) {
        if (o.slug === a.slug) continue;
        const other = grams(o.body.replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/g, " ").toLowerCase().match(/[а-яёa-z0-9-]+/g) || []);
        let c = 0;
        for (const g of own) if (other.has(g)) c++;
        assert.ok(c / own.size <= 0.008, `${at}: ${(100 * c / own.size).toFixed(1)}% совпадающих оборотов (5 слов подряд) со статьёй ${o.slug} — перепишите общие куски`);
      }
    }
  }
});

const grams = (w) => { const s = new Set(); for (let i = 0; i + 5 <= w.length; i++) s.add(w.slice(i, i + 5).join(" ")); return s; };

test("клинические рекомендации: поиск КР по диагнозу и МКБ, выжимка тезисов и доз", async () => {
  const { matchKr, mkbCodes, krDigest } = await import("../src/lib/kr.js");
  assert.deepEqual(mkbCodes("К26.3 / J18"), ["K26.3", "J18"], "кириллическая К — тоже код МКБ");
  assert.equal(matchKr({ diagnosis: "Внебольничная пневмония, нетяжёлое течение", mkb: "J18.9" }).name, "Внебольничная пневмония у взрослых");
  assert.match(matchKr({ diagnosis: "Внебольничная пневмония", mkb: "J18", pediatric: true }).name, /Пневмония \(внебольничная\)/, "ребёнку — детская КР");
  assert.match(matchKr({ diagnosis: "Артериальная гипертензия 2 степени" }).name, /Артериальная гипертензия у взрослых/, "без кода — по словам");
  assert.match(matchKr({ diagnosis: "Острый инфаркт миокарда с подъёмом ST", mkb: "I21.1" }).url, /^https:\/\/cr\.minzdrav\.gov\.ru\/view-cr\/\d+_\d+$/);
  assert.equal(matchKr({ diagnosis: "Синдром Мюнхгаузена у инопланетянина" }), null);
  const html = `<h2>3.1 Лечение</h2><p>Общие слова о лечении без тезиса.</p><ul><li><p>Рекомендуется амоксициллин** 500 мг 3 раза в сутки [1, 3] для лечения, не позднее</p></li></ul><p>8 ч с момента диагноза.</p><p><strong>Уровень убедительности рекомендаций C (уровень достоверности доказательств – 5)</strong></p><p>Комментарии: доза 1000 мг 2 раза в сутки при ожирении.</p>`;
  const d = krDigest(html, 2000);
  assert.ok(d.includes("## 3.1 Лечение"));
  assert.ok(d.includes("Рекомендуется амоксициллин** 500 мг 3 раза в сутки для лечения, не позднее 8 ч"), d);
  assert.ok(d.includes("1000 мг 2 раза в сутки"), "комментарий с дозой сохраняется");
  assert.ok(!/Уровень убедительности|Общие слова|\[1/.test(d), "без уровней доказательности, воды и ссылок на литературу");
});

test("подсказки на приёме снижают оценку и опыт", async () => {
  const G = await import("../src/lib/game.js");
  const facts = (hints) => ({ doctorMessages: ["1", "2", "3", "4"], tests: ["ЭГДС"], physicals: ["Пальпация живота"], diagnosis: "Язва ДПК", treatment: "ИПП", referrals: [], discharged: false, hints });
  const ev = { axes: { diagnosis: 5, communication: 5, treatment: 5 }, diagnosis_correct: "yes" };
  assert.equal(G.scoreConsultation(ev, facts([])).rating, 5);
  assert.equal(G.scoreConsultation(ev, facts(["a", "b"])).rating, 4.6);
  const prof = { level: "студент", streak: 0 };
  assert.ok(G.consultationXp(prof, facts(["a"]), 4.8) < G.consultationXp(prof, facts([]), 4.8));
});

test("звания по уровням", () => {
  assert.equal(G.rankInfo(1).title, "Боюсь пациентов");
  assert.equal(G.rankInfo(2).index, 0);
  assert.deepEqual(G.rankInfo(3), { index: 1, title: "Пропедевт", from: 3, to: 6 });
  assert.equal(G.rankInfo(200).title, "Живая легенда");
  assert.equal(G.rankInfo(200).to, null);
});

test("Web Push: сообщение расшифровывается как в браузере (RFC 8291)", async () => {
  // «Браузер»: ключи подписки
  const ua = nodeCrypto.createECDH("prime256v1");
  ua.generateKeys();
  const auth = nodeCrypto.randomBytes(16);
  const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: b64u.encode(ua.getPublicKey()), auth: b64u.encode(auth) } };
  assert.ok(validSubscription(sub));
  assert.ok(!validSubscription({ ...sub, endpoint: "https://evil.example.com/x" }));

  const body = Buffer.from(await encryptPayload(sub, JSON.stringify({ title: "Пациент ждёт" })));
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const cipher = body.subarray(21 + idlen);
  const shared = ua.computeSecret(asPublic);
  const hk = (s, ikm, info, n) => Buffer.from(nodeCrypto.hkdfSync("sha256", ikm, s, info, n));
  const ikm = hk(auth, shared, Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic]), 32);
  const cek = hk(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hk(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const d = nodeCrypto.createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(cipher.subarray(cipher.length - 16));
  const plain = Buffer.concat([d.update(cipher.subarray(0, cipher.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2);
  assert.deepEqual(JSON.parse(plain.subarray(0, -1).toString()), { title: "Пациент ждёт" });
});

test("календарь приёмов: дни МСК за 60 дней", () => {
  const prof = { consult_days: { "2020-01-01": 3 } };
  const now = Date.UTC(2026, 8, 27, 22, 30); // 01:30 МСК 28 сентября
  G.recordConsultDay(prof, now);
  G.recordConsultDay(prof, now);
  assert.deepEqual(prof.consult_days, { "2026-09-28": 2 });
});

test("карточка пациента: профиль приёма вместо раздела, который подсказывает диагноз", async () => {
  const { specialtyOf } = await import("../src/config.js");
  assert.equal(specialtyOf({ specialization: "гипертензия" }), "кардиология");
  assert.equal(specialtyOf({ specialization: "инсульт" }), "неврология");
  assert.equal(specialtyOf({ specialization: "детская инфекция" }), "педиатрия");
  assert.equal(specialtyOf({ specialization: "гастроэнтерология", specialty: "что угодно" }), "гастроэнтерология");
  assert.equal(specialtyOf({ specialization: "урогинекология", specialty: "урология" }), "урология", "свой раздел — профиль от ИИ");
  assert.equal(specialtyOf({ specialization: "урогинекология" }), "урогинекология", "старый пациент без профиля — как было");
});

test("откуда пришёл: канал по сайту-источнику и UTM", async () => {
  const { channelOf, cleanAttribution } = await import("../src/lib/attribution.js");
  assert.equal(channelOf("yandex.ru"), "Поиск: Яндекс");
  assert.equal(channelOf("www.google.com".replace(/^www\./, "")), "Поиск: Google");
  assert.equal(channelOf("t.me"), "Telegram");
  assert.equal(channelOf("dzen.ru"), "Дзен");
  assert.equal(channelOf("", ""), "Прямой заход");
  assert.equal(channelOf("example.org"), "Сайт: example.org");
  assert.equal(channelOf("yandex.ru", "source=vk&medium=cpc"), "UTM: vk / cpc", "UTM важнее сайта-источника");
  assert.equal(channelOf("", "yclid=123"), "Реклама: Яндекс Директ");
  assert.equal(cleanAttribution({ r: "YANDEX.RU<script>", l: "/blog/a/\"><b>", cid: "12ab34" }).land, "/blog/a/b");
});

test("письма «вернись»: этапы 1/3/7/14/30, без повторов, стрик на 1-й день, новая серия после возвращения", async () => {
  const { winbackStage, winbackEmail } = await import("../src/lib/winback.js");
  const p = { last_active: 1000, streak: 0, xp: 0, name: "Мария Иванова", active_patient_ids: ["a"] };
  assert.equal(winbackStage(p, 0), null);
  assert.equal(winbackStage(p, 1), null, "день 1 — только если горит стрик");
  assert.equal(winbackStage({ ...p, streak: 3 }, 1), 1);
  assert.equal(winbackStage(p, 4), 3);
  p.winback = { since: 1000, stage: 3 };
  assert.equal(winbackStage(p, 5), null, "этап 3 уже отправлен");
  assert.equal(winbackStage(p, 9), 7);
  assert.equal(winbackStage({ ...p, last_active: 2000 }, 3), 3, "вернулся и снова пропал — серия заново");
  assert.equal(winbackStage(p, 90), null, "давно ушедшим не пишем");
  for (const s of [1, 3, 7, 14, 30]) {
    const m = winbackEmail({ ...p, streak: 5, weaknesses: ["Сбор анамнеза"] }, s);
    assert.ok(m.subject && m.title && m.paragraphs.length && m.button.go, `этап ${s}`);
    assert.deepEqual(styleIssues(m.paragraphs.join(" ") + m.subject), [], `этап ${s}: живой язык`);
  }
  assert.ok(winbackEmail(p, 3).paragraphs[0].includes("1 пациент ждёт"));
});

test("страницы входа: сколько дошли до приложения", async () => {
  const { withApp } = await import("../src/lib/analytics.js");
  const pages = [{ name: "/", visits: 100, users: 90, bounce: 50 }, { name: "/app", visits: 80, users: 60, bounce: 30 }, { name: "/blog/x/", visits: 10, users: 10, bounce: 70 }];
  const r = withApp(pages, [{ name: "/", visits: 25, users: 20 }, { name: "/app", visits: 80, users: 60 }]);
  assert.deepEqual(r.map((p) => [p.name, p.app, p.app_pct]), [["/", 25, 25], ["/app", null, null], ["/blog/x/", 0, 0]]);
  assert.equal(withApp(pages, null)[0].app, null, "Метрика не ответила — прочерк, а не ноль");
});

test("голос пациента: по полу и возрасту, один и тот же на весь приём, чистый текст для озвучки", async () => {
  const { voiceFor, speakableText, synthesize } = await import("../src/lib/tts.js");
  const man = voiceFor({ sex: "male", age: 40, seed: "p2" });
  assert.match(man.name, /^ru-RU-Wavenet-[BD]$/);
  assert.deepEqual(voiceFor({ sex: "male", age: 40, seed: "p2" }), man, "тот же пациент — тот же голос");
  assert.match(voiceFor({ sex: "female", age: 30, seed: "x" }).name, /^ru-RU-Wavenet-[ACE]$/);
  const kid = voiceFor({ sex: "male", age: 6, seed: "p3" });
  assert.match(kid.name, /^ru-RU-Wavenet-[ACE]$/, "ребёнку — высокий голос");
  assert.ok(kid.pitch > 0 && kid.rate > 1);
  const old = voiceFor({ sex: "male", age: 80, seed: "p4" });
  assert.ok(old.pitch < 0 && old.rate < 1);
  const chirp = voiceFor({ sex: "female", age: 80, seed: "p1" }, "chirp");
  assert.match(chirp.name, /Chirp3-HD/);
  assert.equal(chirp.pitch, 0, "Chirp 3 HD высоту не меняет");
  assert.equal(voiceFor({ sex: "male", age: 40 }, "нет такого").quality, "wavenet");
  assert.equal(speakableText("Ну... *кашляет* болит (показывает на грудь) вот тут 😣"), "Ну... болит вот тут");

  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response(JSON.stringify({ audioContent: "QUJD" })); };
  try {
    const r = await synthesize({ GOOGLE_TTS_API_KEY: "k&1" }, "Болит *охает* тут", old);
    assert.equal(r.audio, "QUJD");
    assert.equal(r.chars, "Болит тут".length);
    assert.ok(calls[0].url.endsWith("?key=k%261"));
    assert.deepEqual(calls[0].body.voice, { languageCode: "ru-RU", name: old.name });
    assert.equal(calls[0].body.audioConfig.audioEncoding, "MP3");
    assert.equal(calls[0].body.audioConfig.pitch, old.pitch);
    await assert.rejects(synthesize({}, "текст", old), /GOOGLE_TTS_API_KEY/);
    globalThis.fetch = async () => new Response("bad key", { status: 403 });
    await assert.rejects(synthesize({ GOOGLE_TTS_API_KEY: "k" }, "текст", old), /HTTP 403/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("причина отказа Google TTS — понятным текстом", async () => {
  const { ttsErrorReason } = await import("../src/lib/tts.js");
  assert.match(ttsErrorReason('Google TTS HTTP 403: {"error":{"status":"PERMISSION_DENIED","details":[{"reason":"SERVICE_DISABLED"}]}}'), /не включён Cloud Text-to-Speech/);
  assert.match(ttsErrorReason("Google TTS HTTP 400: API key not valid. Please pass a valid API key."), /неверный/);
  assert.match(ttsErrorReason("Google TTS HTTP 403: Requests from referer <empty> are blocked."), /по сайтам/);
  assert.match(ttsErrorReason("Google TTS HTTP 403: Requests to this API texttospeech.googleapis.com method are blocked."), /запрещён/);
  assert.match(ttsErrorReason("Google TTS HTTP 403: This API method requires billing to be enabled."), /платёжный/);
  assert.match(ttsErrorReason("Google TTS HTTP 400: Voice 'ru-RU-X' does not exist."), /голос недоступен/);
  assert.equal(ttsErrorReason("Google TTS HTTP 500: oops"), "Google ответил ошибкой 500");
});

test("искажённые медицинские термины исправляются", async () => {
  const { fixMedTerms } = await import("../src/lib/util.js");
  assert.equal(fixMedTerms("Дыхание велосипедное, хрипов нет."), "Дыхание везикулярное, хрипов нет.");
  assert.equal(fixMedTerms("Велосипедное дыхание над всеми полями"), "Везикулярное дыхание над всеми полями");
  assert.equal(fixMedTerms("Весикулярное дыхание"), "Везикулярное дыхание");
  assert.equal(fixMedTerms("Велоэргометрия: проба отрицательная"), "Велоэргометрия: проба отрицательная");
});

test("пустышки от ИИ в сильных сторонах и пробелах отбрасываются", async () => {
  const { meaningfulItems } = await import("../src/lib/util.js");
  assert.deepEqual(meaningfulItems(["Нет", "Нет выявленных пробелов в знаниях", "—", "Нетипичная клиника: не заподозрил", "Сбор анамнеза"]), ["Нетипичная клиника: не заподозрил", "Сбор анамнеза"]);
});

test("тест по ошибкам строится по тексту КР", async () => {
  const P = await import("../src/lib/prompts.js");
  const pat = { true_diagnosis: "Язвенная болезнь", age: 40, sex: "male", name: "Иван", specialization: "Гастроэнтерология" };
  const withText = P.quizPrompt(pat, ["эрадикация"], { text: { diagnostics: "ЭГДС с биопсией", treatment: "амоксициллин 1000 мг 2 раза в сутки 14 дней" } }, "Язвенная болезнь");
  assert.ok(withText.prompt.includes("амоксициллин 1000 мг") && withText.prompt.includes("ЕДИНСТВЕННЫЙ источник"));
  const noText = P.quizPrompt(pat, ["эрадикация"], null, "Язвенная болезнь");
  assert.ok(!noText.prompt.includes("ЕДИНСТВЕННЫЙ источник") && noText.prompt.includes("«Язвенная болезнь»"));
});

test("«Кто круче?»: победитель по оценке, при равной — по времени, иначе ничья", async () => {
  const { decideWinner } = await import("../src/lib/battles.js");
  assert.equal(decideWinner({ rating: 4.5, ms: 900000 }, { rating: 4, ms: 60000 }), "owner", "оценка важнее скорости");
  assert.equal(decideWinner({ rating: 3.9, ms: 1 }, { rating: 4.1, ms: 9e6 }), "guest");
  assert.equal(decideWinner({ rating: 4, ms: 300000 }, { rating: 4, ms: 240000 }), "guest", "при равной оценке — кто быстрее");
  assert.equal(decideWinner({ rating: 4, ms: 300000 }, { rating: 4, ms: 302000 }), "draw", "разница меньше 5 секунд — ничья");
  assert.equal(decideWinner({ rating: 2 }, null), "owner", "второй не закончил");
  assert.equal(decideWinner(null, null), "draw");
});

test("итоги дня: дата без года, сначала воронка, ИИ в процентах лимита", async () => {
  const { daySummaryText, dayTitle } = await import("../src/lib/analytics.js");
  assert.equal(dayTitle("2026-10-04"), "4 октября");
  const t = daySummaryText({ site: { visits: 120, users: 95 }, new_users: 3, active: 5, nudged: 11, returned: 2, finished: 1, avg_rating: 4.2, quizzes: 0, revenue: 0, payments: 0, feedback: 1, feedback_avg: 5, ai_pct: 2, errors: 0, tasks_due: 0 }, "2026-10-04");
  assert.ok(t.startsWith("📊 <b>Итоги дня · 4 октября</b>"));
  assert.ok(t.indexOf("Сайт: 120 визитов") < t.indexOf("Регистраций: 3") && t.indexOf("Регистраций") < t.indexOf("Приёмов"));
  assert.ok(t.includes("Пытались вернуть: 11 · вернулись 2") && t.includes("ИИ: 2% дневного лимита") && !t.includes("нейрон"));
});

test("описание PR без markdown для задач в админке", () => {
  const t = mdPlain("**Промокоды**\n- **Админка → «Промокоды»**\n  - Создать: `код`, [ссылка](https://x.ru)\n### Проверка\nЗадачи: #12\n2 * 3 = 6");
  assert.equal(t, "Промокоды\n• Админка → «Промокоды»\n  • Создать: код, ссылка\nПроверка\nЗадачи: #12\n2 * 3 = 6");
});

test("осмотр: у каждого приёма своя область, без чужих находок", async () => {
  const { examScope } = await import("../src/lib/prompts.js");
  assert.match(examScope("Измерить давление и пульс").scope, /артериальное давление/);
  assert.ok(examScope("Измерить давление и пульс").short);
  assert.match(examScope("Измерить температуру").scope, /температура тела/);
  assert.match(examScope("Аускультация лёгких").scope, /хрипы/);
  assert.match(examScope("Аускультация сердца").scope, /тоны сердца/);
  assert.match(examScope("Пальпация живота").scope, /живот/);
  assert.match(examScope("Пальпация щитовидной железы").scope, /этого приёма/);
});

test("мини-приложение открывается с APP_URL, сайт — с PUBLIC_URL", async () => {
  const { miniAppBase } = await import("../src/config.js");
  const { appUrl } = await import("../src/bot/render.js");
  const env = { PUBLIC_URL: "https://helpmedoctor.ru", APP_URL: "https://helpmedoctor.oxion-ezhkov.workers.dev/" };
  assert.equal(miniAppBase(env), "https://helpmedoctor.oxion-ezhkov.workers.dev");
  assert.equal(appUrl(env, "/plans"), "https://helpmedoctor.oxion-ezhkov.workers.dev/app?go=%2Fplans");
  assert.equal(miniAppBase({ PUBLIC_URL: "https://helpmedoctor.ru/" }), "https://helpmedoctor.ru");
});

test("документы админки: заголовок из .md и идея в раздел «Идеи»", async () => {
  const { splitTitle, appendIdea } = await import("../src/lib/docs.js");
  assert.deepEqual(splitTitle("# Стратегия\n\nТекст"), { title: "Стратегия", body: "Текст" });
  assert.equal(splitTitle("Без заголовка").title, "");
  assert.equal(appendIdea("Текст", "- [ ] идея"), "Текст\n\n## Идеи\n\n- [ ] идея\n");
  assert.equal(appendIdea("## Идеи\n\n- [ ] а\n\n## Потом\n\nх", "- [ ] б"), "## Идеи\n\n- [ ] а\n- [ ] б\n\n## Потом\n\nх\n");
});


test("рассылка: новые письма просят только рассказать студентам онлайн, без выступлений и статей", () => {
  const cfg = { sender_name: "Нина Королева", sender_about: "студентка", app_url: "https://x/app?from=em_{id}", pdf_url: "https://x/p.pdf", signature: [] };
  const base = { id: "t1", subject: "Тема", hook: "Привет.", questions: "Можно ли рассказать студентам?" };
  for (const offer of ["event", "forum", "media", "journal", "sno", "sim"]) {
    assert.doesNotMatch(firstLetter({ ...base, offer }, cfg).text, OFF_TARGET, offer);
  }
  // уже отправленные (v: 1) напоминание цитирует как было, а просьбу берёт из followup
  const v1 = firstLetter({ ...base, offer: "forum", v: 1 }, cfg).text;
  assert.match(v1, /докладом/);
  const fu = followUp({ ...base, offer: "forum", v: 1, followup: "Можно ли рассказать участникам в рассылке?" }, cfg, Date.now()).text;
  assert.match(fu, /Можно ли рассказать участникам в рассылке\?/);
  const letters = JSON.parse(readFileSync(new URL("../content/outreach/mailing/letters.json", import.meta.url), "utf8"));
  const bad = letters.filter((l) => !l.skip && l.v !== 1 && OFF_TARGET.test(`${l.subject} ${l.hook} ${l.questions || ""}`)).map((l) => l.id);
  assert.deepEqual(bad, []);
});

test("лента ВК: вопрос, ссылка в тренажёр и хештеги — в пост, в статье только материал", () => {
  const text = "Заголовок\n\nПервый абзац.\n\nРазбор.\n\nПотренировать на ИИ-пациенте: https://helpmedoctor.ru/app?from=vk_group\n\nА ты как думаешь? 👇\n\n#длябудущихврачей #клинслучай";
  const p = vkParts({ id: "x", title: "Заголовок", text, img: { len: 1 } }, "https://s");
  assert.equal(p.post, "Первый абзац.\n\nПотренировать на ИИ-пациенте: https://helpmedoctor.ru/app?from=vk_group\n\nА ты как думаешь? 👇\n\n#длябудущихврачей #клинслучай");
  assert.equal(p.html, '<figure><img src="https://s/vk/img/x.jpg" alt="Заголовок"></figure><p>Первый абзац.</p><p>Разбор.</p>');
  const q = vkParts({ id: "x", title: "Заголовок", text, ask: "Что думаешь? Пиши в комментариях 👇" }, "");
  assert.equal(q.ask, "Что думаешь? Пиши в комментариях 👇");
  assert.doesNotMatch(q.html, /как думаешь/);
});

test("очередь блога выпускает до десяти материалов и повторяет тот же выпуск после сбоя", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { ARTICLES } = await import("../scripts/site/articles.mjs");
  const { INITIAL_QUEUE, articleImageDir, prepareRelease, markPublished, publishedArticles, readArticle, readState, moscowDay } =
    await import("../scripts/site/publication.mjs");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blog-publication-"));
  const state = path.join(root, "state");
  const queue = path.join(root, "queue");
  const slug = "test-published-article";
  const candidate = path.join(queue, `2026-11-25_${slug}`);
  fs.mkdirSync(state);
  fs.mkdirSync(candidate, { recursive: true });
  const sample = ARTICLES.find((a) => a.slug === INITIAL_QUEUE[0]);
  fs.writeFileSync(path.join(candidate, "article.json"), JSON.stringify({
    ...sample, slug, body: sample.body + '<p onclick="alert(1)">Пример <a href="javascript:alert(1)">ссылка</a></p><script>alert(1)</script>',
  }));
  for (const image of ["cover.jpg", "og.jpg"]) {
    fs.copyFileSync(path.join(articleImageDir(sample.slug), image), path.join(candidate, image));
  }
  const queued = [slug];
  for (const suffix of ["a", "b", "c", "d", "e"]) {
    const next = `${slug}-${suffix}`;
    const dir = path.join(queue, `2026-11-25_${next}`);
    fs.cpSync(candidate, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "article.json"), JSON.stringify({ ...sample, slug: next }));
    queued.push(next);
  }
  fs.cpSync(candidate, path.join(queue, `2026-11-26_${slug}`), { recursive: true });

  try {
    assert.equal(moscowDay(new Date("2026-11-24T21:00:00Z")), "2026-11-25");
    assert.ok(!publishedArticles(ARTICLES).some((a) => INITIAL_QUEUE.includes(a.slug)));
    assert.ok(prepareRelease(state, queue, ARTICLES, "2026-11-25"));
    const first = [...INITIAL_QUEUE, ...queued.slice(0, 4)];
    assert.equal(first.length, 10);
    assert.deepEqual(readState(state).articles.map((a) => a.slug), first);
    fs.writeFileSync(path.join(candidate, "article.json"), "{}");
    assert.ok(prepareRelease(state, queue, ARTICLES, "2026-11-26"), "повтор использует сохранённые снимки");
    assert.deepEqual(readState(state).articles.map((a) => a.slug), first);
    markPublished(state, "2026-11-26");
    assert.equal(prepareRelease(state, queue, ARTICLES, "2026-11-26"), false);
    assert.ok(prepareRelease(state, queue, ARTICLES, "2026-11-27"));
    assert.deepEqual(readState(state).articles.map((a) => a.slug), [...INITIAL_QUEUE, ...queued]);
    const external = publishedArticles(ARTICLES, state).find((a) => a.slug === slug);
    assert.equal(external.date, "2026-11-25");
    assert.doesNotMatch(external.body, /javascript:|<script|onclick/);
    assert.throws(() => readArticle(candidate, slug), /метаданные/);
    assert.equal(publishedArticles(ARTICLES, state).find((a) => a.slug === slug).body, external.body);
    const out = path.join(root, "site");
    execFileSync(process.execPath, ["scripts/build-site.mjs"], {
      env: { ...process.env, SITE_OUT: out, BLOG_PUBLICATION_DIR: state },
    });
    assert.ok(fs.existsSync(path.join(out, "blog", slug, "og.jpg")));
    assert.match(fs.readFileSync(path.join(out, "sitemap.xml"), "utf8"), new RegExp(`/blog/${slug}/<`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ответы основателя привязаны к личному чату и исходному сообщению", async () => {
  const { founderReply } = await import("../src/lib/founder.js");
  const env = { ADMIN_ID: "42,43", FOUNDER_MAILBOX: {}, SESSION_SECRET: "test-secret" };
  const target = { id: "brief-2026-11-25", thread: "brief-2026-11-25", text: "1. Упростить регистрацию" };
  const inbox = new Map();
  const sent = [];
  const hub = {
    founderTarget: async (uid, mid) => uid === "42" && mid === 17 ? target : null,
    founderRecorded: async (id) => inbox.has(id),
    founderRecord: async (id, event) => { inbox.set(id, event); return true; },
    founderRemember: async (uid, mid, context) => { assert.deepEqual([uid, mid, context], ["42", 21, target]); },
  };
  const bot = { send: async (...args) => { sent.push(args); return 21; } };
  const msg = { chat: { type: "private", id: 42 }, message_id: 20, text: "Делаем первый пункт", reply_to_message: { message_id: 17 } };
  assert.equal(await founderReply(env, bot, hub, "43", msg), false);
  assert.equal(await founderReply(env, bot, hub, "42", { ...msg, reply_to_message: { message_id: 99 } }), false);
  assert.equal(await founderReply(env, bot, hub, "42", msg), true);
  assert.equal(await founderReply(env, bot, hub, "42", msg), true);
  assert.deepEqual(inbox.get("reply-42-20"), { kind: "reply", target, text: msg.text, messageId: 20 });
  assert.equal(inbox.size, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][3].reply_parameters.message_id, 20);
});

test("D1 связывает первый приём и действия в наблюдаемой московской когорте", async () => {
  const { firstConsultationCohort, firstConsultationCohortText } = await import("../src/lib/analytics.js");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE users (uid TEXT PRIMARY KEY, registered_at INTEGER);
      CREATE TABLE aliases (from_uid TEXT PRIMARY KEY, to_uid TEXT);
      CREATE TABLE events (id INTEGER PRIMARY KEY, uid TEXT, ts INTEGER, type TEXT, meta TEXT);
      CREATE INDEX ev_uid ON events (uid, ts);
      CREATE INDEX ev_type ON events (type, ts);
    `);
    const hub = { all: (query, ...args) => db.prepare(query).all(...args) };
    const day = 24 * 3600000;
    const minute = 60000;
    const midnight = Date.parse("2026-11-30T00:00:00+03:00");
    const start = midnight + minute;
    const eveningBrief = Date.parse("2026-12-02T21:00:00+03:00");
    const user = db.prepare("INSERT INTO users VALUES (?, ?)");
    const event = db.prepare("INSERT INTO events (uid, ts, type, meta) VALUES (?, ?, ?, ?)");
    const log = (uid, ts, type, details = {}) => event.run(uid, ts, type, JSON.stringify({ patient: uid, ...details }));
    const begin = (uid, ts = start, details = {}) => log(uid, ts, "consult_start", { new: true, n: 1, ...details });

    for (const uid of ["direct-finish", "no-finish", "slow-finish", "other-patient", "next-consult", "late", "unverified", "future", "missing-first"]) {
      user.run(uid, midnight);
    }
    user.run("merged", start - day); // Ровно 24 ч от регистрации, включая переход через полночь.
    db.prepare("INSERT INTO aliases VALUES (?, ?)").run("old-web-id", "merged");
    begin("old-web-id", start);
    begin("old-web-id", start + minute, { new: false });
    begin("merged", start + 2 * minute, { patient: "old-web-id" }); // Дубликат того же номера.
    log("merged", start + 5 * minute, "test", { patient: "old-web-id" });
    log("merged", start + day, "finish", { patient: "old-web-id" });

    log("direct-finish", start, "message"); // То же время до начала в порядке записи.
    begin("direct-finish");
    log("direct-finish", start + minute, "finish");

    begin("no-finish");
    begin("no-finish", start + minute, { patient: "additional" });
    log("no-finish", start + 2 * minute, "exam");

    begin("slow-finish");
    log("slow-finish", start + 5 * minute + 1, "message");
    log("slow-finish", start + day, "finish");

    begin("other-patient");
    log("other-patient", start + minute, "hint");
    log("other-patient", start + minute, "message", { patient: "additional" });
    log("other-patient", start + minute, "exam", { backfill: 1 });
    log("stranger", start + minute, "finish", { patient: "other-patient" });

    begin("next-consult");
    begin("next-consult", start + 1, { n: 2 });
    log("next-consult", start + minute, "message");
    log("next-consult", start + minute, "finish");

    const lateStart = midnight + day - 1;
    begin("late", lateStart);
    log("late", lateStart + 5 * minute + 1, "message");
    log("late", lateStart + day + 1, "finish");

    begin("unverified", start, { new: 1 });
    begin("unverified", start + 1, { new: "true" });
    log("unverified", start + 2, "consult_start", { backfill: 1 });
    event.run("unverified", start + 3, "consult_start", '{');
    log("unverified", start + 4, "finish");

    user.run("earlier-start", midnight - minute);
    begin("earlier-start", midnight - 1);
    begin("earlier-start", start, { n: 2 });
    user.run("late-registration-window", start - day - 1);
    begin("late-registration-window");
    begin("future", midnight + day);
    begin("missing-first", start, { n: 2 });
    begin("missing-first", start + minute, { patient: "additional" });

    const result = firstConsultationCohort(hub, eveningBrief);
    assert.deepEqual(result, {
      day: "2026-11-30", started: 7, action_5m: 3, finished_24h: 3, action_5m_and_finished_24h: 2, unfinished_without_action_5m: 3,
    });
    assert.match(firstConsultationCohortText(result), /D1 · 30 ноября \(МСК\).* — 7\n.*3\/7.*3\/7/);
    assert.deepEqual(firstConsultationCohort(hub, midnight + 2 * day - 1), {
      day: "2026-11-29", started: 1, action_5m: 0, finished_24h: 0, action_5m_and_finished_24h: 0, unfinished_without_action_5m: 1,
    });
    assert.equal(firstConsultationCohort(hub, midnight + 2 * day).day, "2026-11-30");
  } finally {
    db.close();
  }
});

test("секрет подписи Telegram выводится отдельно от ключа сессий", async () => {
  const { founderWebhookToken } = await import("../src/lib/founder-webhook.js");
  const expected = nodeCrypto.createHmac("sha256", "test-key").update("helpmedoctor:telegram-webhook:v1").digest("hex");
  assert.equal(await founderWebhookToken("test-key"), expected);
  assert.equal(await founderWebhookToken(), "");
});

test("письма новичку и продолжение приёма ведут к нужному сценарию", async () => {
  const { winbackEmail } = await import("../src/lib/winback.js");
  const profile = { active_patient_ids: ["pat_1", "pat_2"] };
  const first = winbackEmail(profile, 3, "first");
  assert.equal(first.button.go, "/patient/pat_1");
  assert.equal(first.stats.length, 0);
  assert.equal(winbackEmail(profile, 3, "resume", "pat_2").button.go, "/consult/pat_2");
  assert.equal(winbackEmail(profile, 3).button.go, "/patients");
});

test("вебхук Resend принимает подпись только для исходного тела и текущего времени", async () => {
  const { verifyEmailWebhook, emailProviderColumn, emailBucket } = await import("../src/lib/email-funnel.js");
  const raw = '{"type":"email.delivered"}';
  const now = 1760000000000;
  const key = Buffer.alloc(32, 7);
  const secret = "whsec_" + key.toString("base64");
  const stamp = String(now / 1000);
  const sig = nodeCrypto.createHmac("sha256", key).update(`msg_example.${stamp}.${raw}`).digest("base64");
  const headers = new Headers({ "svix-id": "msg_example", "svix-timestamp": stamp, "svix-signature": `v1,bad v1,${sig}` });
  assert.equal(await verifyEmailWebhook(secret, headers, raw, now), true);
  assert.equal(await verifyEmailWebhook(secret, headers, raw + " ", now), false);
  assert.equal(await verifyEmailWebhook(secret, headers, raw, now + 301000), false);
  assert.equal(emailProviderColumn("email.delivered"), "delivered_at");
  assert.equal(emailProviderColumn("__proto__"), null);
  const bucket = await emailBucket("42");
  assert.ok(["control", "treatment"].includes(bucket));
  assert.equal(await emailBucket("42"), bucket);
});

test("путь от поиска через статью до регистрации сохраняется без токенов", async () => {
  const { runInNewContext } = await import("node:vm");
  const { cleanAttribution, attributionLines } = await import("../src/lib/attribution.js");
  const script = readFileSync(new URL("../public/traffic.js", import.meta.url), "utf8");
  const data = new Map();
  function visit(path, referrer, qs = "") {
    const window = { __hmdQs: qs };
    runInNewContext(script, {
      URL, URLSearchParams, window, location: new URL(path, "https://helpmedoctor.ru"),
      document: { referrer, querySelector: () => ({ textContent: "Чтение ЭКГ" }) },
      localStorage: { getItem: k => data.get(k), setItem: (k,v) => data.set(k,v) },
    });
    return window.__hmdTraffic;
  }
  visit("/blog/ekg/", "https://www.google.com/search?q=учить+ЭКГ&token=private");
  visit("/", "https://helpmedoctor.ru/blog/ekg/");
  const src = cleanAttribution(visit("/app", "https://helpmedoctor.ru/", "?login=private"));
  assert.equal(src.last, "/");
  const lines = attributionLines(src, "home", "yandex");
  assert.ok(lines.includes("Запрос: учить ЭКГ") && lines.includes("Регистрация: Яндекс"));
  assert.deepEqual(lines.filter(s => s.includes("/blog/")), ["Статья входа: Чтение ЭКГ · /blog/ekg/"]);
  assert.doesNotMatch(JSON.stringify([...data]), /private/);
  data.clear();
  const vk = cleanAttribution(visit("/app", "", "?utm_source=vk&utm_term=a%26b&code=private"));
  assert.ok(attributionLines(vk).includes("Источник: ВКонтакте"));
  assert.ok(attributionLines(vk).includes("Ключ UTM: a&b"));
  assert.doesNotMatch(JSON.stringify(vk), /private/);
});

test("способ входа и рекламное слово не подменяют поисковую фразу", async () => {
  const { cleanAttribution, attributionLines } = await import("../src/lib/attribution.js");
  assert.deepEqual(attributionLines(null, "oauth_yandex"), ["Источник: не передан", "Регистрация: Яндекс"]);
  const lines = attributionLines(cleanAttribution({r: "ya.ru", u: "term=лекция"}));
  assert.ok(lines.includes("Запрос: поисковик не передал") && lines.includes("Ключ UTM: лекция"));
  assert.equal(cleanAttribution({r: "google.com.example.org", q: "private"}).query, "");
  assert.ok(attributionLines(null, "vk_group", "bot").includes("Источник: ВКонтакте"));
  assert.ok(attributionLines(null, "site_b_ekg", "bot").includes("Статья: /blog/ekg/"));
});

test("Админка: каталог тестовых писем, только один адрес, без личных ссылок", async (t) => {
  const { adminEmail, validRecipient } = await import("../src/lib/admin-email.js");
  const env = { RESEND_API_KEY: "mock" };
  const logs = [], calls = [];
  const hub = { admin: async (...args) => logs.push(args) };
  const call = (action, args, settings = env) => adminEmail(settings, hub, "42", action, args);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body) });
    return Response.json({ id: "mock-id" });
  });
  const { templates, from } = await (await call("options")).json();
  assert.equal(from, "Help me, Doctor <noreply@helpmedoctor.ru>");
  assert.equal(Object.keys(templates).length, 15);
  for (const template of Object.keys(templates).filter(k => k !== "custom")) {
    const data = await (await call("preview", { template, name: "PRIVATE", uid: "987654" })).json();
    assert.ok(data.subject && data.html.includes("logo.png"), template);
    assert.doesNotMatch(data.html, /email_ref|off\?t=|PRIVATE|987654|undefined/);
  }
  const body = { template: "s3", requestId: nodeCrypto.randomUUID(), to: "test-abc@srv1.mail-tester.com" };
  for (const to of ["", ["a@b.ru"], "a@example.com,b@test.com", "a@b.ru\r\nBcc: b@b.ru", "a@b..ru", "a..b@c.ru", "a@@b.ru"]) {
    assert.equal(validRecipient(to), false);
    assert.equal((await call("send", { ...body, to })).status, 400);
  }
  for (const patch of [{ template: { toString: null } }, { template: "__proto__" }, { template: "s4" }, { requestId: "" }, { template: "custom", subject: "a\nb", text: "c" }]) {
    assert.equal((await call("send", { ...body, ...patch })).status, 400);
  }
  assert.equal((await call("send", body, {})).status, 503);
  assert.equal(calls.length, 0);
  assert.equal((await (await call("send", { ...body, from: "x", html: "<script>", bcc: ["x"] })).json()).id, "mock-id");
  const mail = calls[0].body;
  assert.deepEqual(mail.to, [body.to]);
  assert.equal(mail.from, from);
  assert.ok(!mail.bcc && !mail.html.includes("<script>"));
  assert.match(mail.text, /Три дня без приёма/);
  assert.match(mail.html, /email\/s3.png/);
  assert.equal(mail.headers["List-Unsubscribe"], "<https://helpmedoctor.ru/api/email/off?test=1&one=1>");
  assert.equal(mail.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.equal(calls[0].headers["Idempotency-Key"], "admin-mail/42/" + body.requestId);
  const custom = { ...body, template: "custom", subject: "Вопрос", text: "<b>Привет</b>\nВторая строка", requestId: nodeCrypto.randomUUID() };
  await call("send", custom);
  assert.match(calls[1].body.html, /&lt;b&gt;Привет&lt;\/b&gt;<br>Вторая строка/);
  assert.doesNotMatch(calls[1].body.html, /вошли в тренажёр/);
  assert.equal(calls[1].body.text, custom.text);
  assert.equal(logs.length, 2);
  assert.doesNotMatch(JSON.stringify(logs), /mail-tester|Вопрос|Привет/);
  globalThis.fetch.mock.mockImplementation(async () => new Response("", { status: 429 }));
  assert.equal((await call("send", body)).status, 502);
});

test("Дневные напоминания ограничены периодом, ящиком и полной проверкой Gmail", async () => {
  const { inWindow, candidates, scan } = await import("../scripts/creator-reminders.mjs");
  for (const day of ["2026-12-30", "2027-01-08", "2027-01-16", "2027-02-01"]) assert.equal(inWindow(day), false);
  for (const day of ["2027-01-11", "2027-01-29"]) assert.equal(inWindow(day), true);
  assert.throws(() => candidates({ user: "wrong@example.org" }), /Ящик/);
  await assert.rejects(scan({ list: async () => [] }), /папка/);
  let released = false;
  const client = {
    list: async () => [{ specialUse: "\\All", path: "all" }],
    getMailboxLock: async () => ({ release() { released = true; } }),
    search: async () => [1,2],
    async *fetch() {},
  };
  await assert.rejects(scan(client), /Не все/);
  assert.ok(released);
});
