import { PLANS } from "../config.js";
import { emailHtml, DEFAULT_FROM, sendEmailResult } from "./email.js";
import { activationMail, studentMail, studentNotice, subscriptionMail, winbackMessage } from "./email-templates.js";
import { winbackEmail } from "./winback.js";
import { json } from "./util.js";

const templates = {
  custom: "Своё письмо",
  s1: "1 день · Серия под угрозой",
  s3: "3 дня · Три дня без приёма",
  s7: "7 дней · Неделя тишины",
  s14: "14 дней · Две недели без вас",
  s30: "30 дней · Последнее напоминание",
  first: "Первый учебный приём",
  resume: "Продолжить начатый приём",
  trial: "Пробный премиум включён",
  activated: "Подписка активирована",
  trialEnd: "Пробный премиум заканчивается",
  renewed: "Подписка продлена",
  failed: "Автопродление отключено",
  studentYes: "Студенческий подтверждён",
  studentNo: "Студенческий не подтвердили",
};

function compose(env, { template, subject, text }) {
  const site = (env.PUBLIC_URL || "https://helpmedoctor.ru").replace(/\/$/, "");
  if (typeof template !== "string" || !Object.hasOwn(templates, template)) return null;
  if (template === "custom") {
    if (typeof subject !== "string" || !subject.trim() || subject.length > 150 || /[\x00-\x1f\x7f]/.test(subject)) return null;
    if (typeof text !== "string" || !text.trim() || text.length > 10000) return null;
    const paragraphs = text.trim().split(/\r?\n\s*\n/);
    return {
      subject: subject.trim(), text: text.trim(), replyTo: env.EMAIL_REPLY_TO?.trim(),
      html: emailHtml({ site, paragraphs, standalone: true }),
    };
  }

  // Никаких профилей, идентификаторов пациентов и подписанных ссылок.
  const link = path => `${site}/app?go=${encodeURIComponent(path)}`;
  if (/^s\d+$/.test(template) || template === "first" || template === "resume") {
    const stage = Number(template.slice(1)) || 3;
    const mail = winbackEmail({ xp: 0, streak: stage === 1 ? 3 : 0 }, stage, template === "first" || template === "resume" ? template : "");
    const button = { text: mail.button.text, url: link(mail.button.go) };
    return winbackMessage(mail, site, button, site + "/api/email/off?test=1");
  }

  const month = String(Number(PLANS.month.price));
  const plans = link("/plans");
  let mail;
  if (template === "studentYes" || template === "studentNo") {
    const notice = studentNotice(template === "studentYes", String(Number(PLANS.student.price)), false);
    mail = studentMail(notice, plans, site);
  } else if (template === "trial" || template === "activated") {
    mail = activationMail(template === "trial" ? "trial" : "month", "до 15 мая", { price: month, when: "15 мая" }, link("/"), site);
  } else {
    mail = subscriptionMail(template, plans, "15 мая", month);
  }
  // Служебные примеры нельзя принять за подтверждение реальной оплаты.
  return { subject: "[Тест] " + mail.subject, html: emailHtml({ ...mail, site }) };
}

export function validRecipient(to) {
  if (typeof to !== "string" || to.length > 254 || /[\s,;<>\x00-\x1f\x7f]/.test(to)) return false;
  const [local, domain, extra] = to.split("@");
  if (!local || !domain || extra !== undefined || local.length > 64 || !domain.includes(".")) return false;
  return local.split(".").every(part => /^[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+$/i.test(part))
    && domain.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
}

export async function adminEmail(env, hub, admin, action, args) {
  if (action === "options") return json({ templates, from: env.EMAIL_FROM || DEFAULT_FROM, ready: !!env.RESEND_API_KEY });
  const mail = compose(env, args);
  if (!mail) return json({ error: "Проверьте шаблон, тему и текст письма." }, 400);
  if (action === "preview") return json({ subject: mail.subject, html: mail.html });
  const { to, requestId, template } = args;
  if (action !== "send" || !validRecipient(to) || typeof requestId !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId)) {
    return json({ error: "Укажите один корректный адрес получателя." }, 400);
  }
  if (!env.RESEND_API_KEY) return json({ error: "Отправка через Resend не настроена." }, 503);
  const receipt = await sendEmailResult(env, { ...mail, to, idempotencyKey: `admin-mail/${admin}/${requestId}` });
  await hub.admin("audit", { action: "admin_email", details: { template, ok: receipt.ok, id: receipt.id || null } }, admin)
    .catch(() => console.warn("admin_email audit failed"));
  if (!receipt.ok) return json({ error: receipt.retry ? "Resend не подтвердил отправку. Проверьте журнал перед повтором." : "Resend отклонил письмо." }, 502);
  return json({ ok: true, id: receipt.id });
}
