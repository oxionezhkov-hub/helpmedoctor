import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const topics = JSON.parse(readFileSync(new URL("../content/outreach/mailing/creator-reminders.json", import.meta.url)));
const hash = value => createHash("sha256").update(value).digest("hex");
const sender = "a55e3252a1073df1bd03034affcebae4c38d7b7dd742ac0bb7e7cf3de907fd92";
const norm = value => String(value || "").trim().toLowerCase();
const subject = value => norm(value).replace(/^(?:(?:re|fw|fwd|ответ|пересл)(?:\[\d+\])?:\s*)+/i, "");
const addresses = entries => (entries || []).map(x => norm(x.address)).filter(Boolean);

export function inWindow(iso) {
  return iso >= "2027-01-11" && iso <= "2027-01-29" && ![0,6].includes(new Date(iso).getUTCDay());
}

// A positive match requires the original Gmail message AND the original approved
// recipient. Never reconstruct addresses from the public campaign state.
export function candidates({ user, recipients, contacts, exclude, messages }) {
  if (hash(norm(user)) !== sender) throw new Error("Ящик не совпадает с исходной кампанией");
  const blocked = new Set(exclude.map(norm));
  const plan = [];
  for (const [id, row] of recipients) {
    const c = contacts[id], to = norm(row.to);
    if (c?.campaign !== "creators" || c.status !== "sent" || c.followup_at || c.to_hash !== hash(to)) continue;
    if (blocked.has(to) || blocked.has(to.split("@")[1])) continue;
    const sent = messages.filter(m => m.from.includes(norm(user)) && m.to.includes(to));
    if (sent.length !== 1) continue;
    const original = sent[0];
    if (!original.sent || original.to.length !== 1 || !original.mid || !original.thread || !row.subject ||
        norm(original.subject) !== norm(row.subject)) continue;
    const idea = topics[hash(original.mid + "|" + to)];
    if (!idea) continue;
    const replied = messages.some(m => m !== original && (
      m.thread === original.thread || m.refs.includes(original.mid) || m.from.includes(to) ||
      m.to.includes(to) || subject(m.subject) === subject(original.subject) ||
      m.body.includes(to) || m.body.includes(norm(original.subject)) || m.body.includes(norm(original.mid))
    ));
    if (!replied) plan.push({ id, to, mid: original.mid, subject: original.subject, idea });
  }
  return plan;
}

// Read-only. Recheck all three folders before every SMTP attempt, including
// forwarded replies and delivery reports. Missing folders or partial fetch abort.
export async function scan(client, parse) {
  const folders = await client.list();
  const result = [];
  for (const flag of ["\\All", "\\Junk", "\\Trash"]) {
    const folder = folders.find(f => f.specialUse === flag);
    if (!folder) throw new Error("Недоступна папка Gmail");
    const lock = await client.getMailboxLock(folder.path, { readOnly: true });
    try {
      const ids = await client.search({ since: new Date("2026-11-23T00:00:00Z") }, { uid: true });
      if (!Array.isArray(ids)) throw new Error("Поиск Gmail не завершён");
      if (!ids.length) continue;
      const pending = new Set(ids);
      for await (const m of client.fetch(ids, { envelope: true, threadId: true, labels: true, headers: ["References"] }, { uid: true })) {
        const e = m.envelope;
        if (!e || !m.threadId || !m.labels || !m.headers) throw new Error("Неполные заголовки Gmail");
        pending.delete(m.uid);
        result.push({ uid: m.uid, folder: folder.path, thread: String(m.threadId), mid: e.messageId,
          sent: m.labels.has("\\Sent"), from: addresses([...(e.from || []), ...(e.replyTo || [])]),
          to: addresses([...(e.to || []), ...(e.cc || []), ...(e.bcc || [])]),
          subject: e.subject, refs: [e.inReplyTo, m.headers.toString()].join(" "), body: "" });
      }
      if (pending.size) throw new Error("Не все письма проверены");
      // Earlier bodies were reconciled with the Takeout archive. Also scan the
      // overlap at the boundary for quotes from a different return address.
      const recent = await client.search({ since: new Date("2026-12-29T00:00:00Z") }, { uid: true });
      if (!Array.isArray(recent)) throw new Error("Не проверены новые письма");
      const byUid = new Map(result.filter(m => m.folder === folder.path).map(m => [m.uid,m]));
      for (const uid of recent) {
        const m = byUid.get(uid);
        if (!m) throw new Error("Почта изменилась, нужна новая проверка");
        const raw = await client.fetchOne(uid, { source: true, size: true }, { uid: true });
        if (!raw?.source || raw.source.length !== raw.size) throw new Error("Письмо недоступно");
        const mail = await parse(raw.source, { skipImageLinks: true });
        m.body = norm([mail.text, mail.html, raw.source.toString()].join(" "));
      }
    } finally { lock.release(); }
  }
  return result;
}

export async function runReminders({ cfg, user, client, parse, transport, recipients, contacts, cap, persist, wait, today }) {
  if (!inWindow(today()) || cap <= 0) return 0;
  const params = { user, recipients, contacts, exclude: cfg.exclude || [] };
  candidates({ ...params, messages: [] }); // verify the sender before logging in
  let count = 0;
  const day = today();
  await client.connect();
  try {
    while (count < cap) {
      if (count) await wait();
      if (day !== today()) break;
      const messages = await scan(client, parse);
      const next = candidates({ ...params, messages })[0];
      if (!next) break;
      const { id, to, mid, subject, idea } = next;
      const c = contacts[id];
      c.followup_at = new Date().toISOString();
      c.reminder = "attempted";
      persist(); // remote reservation before SMTP, including uncertain results
      const text = [
        "Добрый день!",
        "Предлагаю для вашей аудитории короткое задание — " + idea + ". Мы подготовим вымышленный диалог и один вопрос для зрителей. От автора нужен только короткий комментарий к выбору. Условия обсудим заранее.",
        "Прислать пример на одну страницу? Наш тренажёр — https://helpmedoctor.ru/",
        cfg.sender_name + "\nHelp me, Doctor",
      ].join("\n\n");
      const receipt = await transport.sendMail({ from: { name: cfg.from_name, address: user }, to,
        subject: "Re: " + subject, inReplyTo: mid, references: [mid], text });
      if (!receipt.accepted?.some(x => norm(x) === to)) throw new Error("Нет подтверждения SMTP");
      c.reminder = "accepted";
      persist();
      count++;
    }
  } finally { await client.logout(); }
  return count;
}
