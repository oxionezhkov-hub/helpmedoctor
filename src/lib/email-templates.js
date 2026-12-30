import { productLabel, TRIAL } from "../config.js";
import { emailHtml } from "./email.js";

// Одни и те же шаблоны для обычной отправки и тестов в админке.
export function winbackMessage(mail, site, button, unsub) {
  return {
    subject: mail.subject,
    html: emailHtml({ ...mail, button, unsub, site }),
    text: [mail.title, ...mail.paragraphs, `${button.text}: ${button.url}`, `Не присылать напоминания: ${unsub}`].join("\n\n"),
    headers: { "List-Unsubscribe": `<${unsub}&one=1>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

export function activationMail(plan, until, renewal, url, site) {
  const trial = plan === TRIAL.key;
  const subject = trial ? "Премиум на 7 дней включён" : "Подписка активирована";
  return {
    subject, title: trial ? subject + " 🎉" : subject,
    paragraphs: [
      `Тариф: ${productLabel(plan)}. Доступ ${until}.`,
      ...(renewal ? [`Дальше — автопродление: ${renewal.price} ₽ в месяц, первое списание ${renewal.when}. Отключить можно в профиле → «Подписка».`] : []),
    ],
    button: { text: "Принять пациента", url }, hero: "ok", site,
  };
}

export function studentNotice(ok, price, paidAhead) {
  return ok
    ? { kind: "ok", title: "Студенческий подтверждён 🎓", text: `Вам доступен студенческий премиум — ${price} ₽ в месяц.`, button: { text: "Оформить", go: "/plans" } }
    : { kind: "warn", title: "Студенческий не подтвердили", text: `По фото не получилось проверить билет.${paidAhead ? " Оплаченный месяц остаётся, а автопродление по студенческой цене мы выключили." : ""} Загрузите другое фото — чтобы были видны ФИО, вуз и срок действия.`, button: { text: "Загрузить снова", go: "/plans" } };
}

export function studentMail(notice, url, site) {
  const ok = notice.kind === "ok";
  return {
    subject: ok ? "Студенческий подтверждён — премиум за 100 ₽ в месяц" : "Студенческий не подтвердили",
    title: notice.title, paragraphs: [notice.text], button: { text: notice.button.text, url }, hero: ok ? "ok" : "", site,
  };
}

export function subscriptionMail(type, url, when, price) {
  const button = { text: "Управлять подпиской", url };
  if (type === "trialEnd") {
    const title = `Пробный премиум заканчивается ${when}`;
    return { subject: title, title, button, paragraphs: [
      `Дальше подписка продлится автоматически: ${price} ₽ в месяц.`, "Отключить автопродление можно в любой момент в профиле → «Подписка».",
    ] };
  }
  if (type === "renewed") {
    const title = "Подписка продлена";
    return { subject: title, title, button, paragraphs: [
      `Списано ${price} ₽, премиум действует до ${when}.`, "Отключить автопродление можно в профиле → «Подписка».",
    ] };
  }
  if (type === "failed") {
    const title = "Автопродление отключено";
    return { subject: title, title, button: { text: "Открыть тарифы", url },
      paragraphs: ["Банк трижды отклонил списание за подписку. Премиум действует до конца оплаченного срока, продлить можно вручную в «Тарифах»."] };
  }
  throw new Error("Unknown subscription email");
}
