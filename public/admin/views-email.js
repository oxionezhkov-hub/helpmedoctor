import { $, api, html, str, ic, confirmDialog } from "./core.js";

export async function viewEmail(el, ctx, head) {
  const { templates, from, ready } = await api("GET", "/email/options");
  if (!ctx.isCurrent()) return;
  el.innerHTML = str(html`${head}
    <div class="mail-layout">
      <form class="card stack" id="mail-form">
        <div class="card-head"><h2>Одно письмо</h2><span class="badge accent">Resend</span></div>
        <div class="field"><span class="label">Отправитель</span><span class="small">${from}</span></div>
        <label class="field"><span class="label">Кому</span>
          <input class="input" type="email" required maxlength="254" autocomplete="off" placeholder="Адрес почты или Mail-tester" name="to">
          <span class="hint">Получателю не нужен аккаунт в тренажёре.</span>
        </label>
        <label class="field"><span class="label">Содержание</span>
          <select class="input" name="template">${Object.entries(templates).map(([key, label]) => html`<option value="${key}">${label}</option>`)}</select>
        </label>
        <div class="stack" id="mail-custom">
          <label class="field"><span class="label">Тема</span><input class="input" name="subject" maxlength="150" required></label>
          <label class="field"><span class="label">Текст</span><textarea class="input" rows="7" name="text" maxlength="10000" required placeholder="Пишите обычным текстом"></textarea></label>
        </div>
        <p class="callout" id="mail-note" hidden>Тест с вымышленными данными. Ссылка отписки не меняет подписки, переходы не учитываются в отчёте о возврате.</p>
        ${ready ? "" : html`<p class="callout warn">Resend не настроен. Доступен только просмотр.</p>`}
        <div class="row wrap">
          <button type="button" class="btn ghost" id="mail-preview">${ic("eye","sm")}Посмотреть</button>
          <button type="submit" class="btn" disabled>${ic("send","sm")}Отправить</button>
        </div>
        <p role="status" class="small" id="mail-status"></p>
      </form>
      <section class="card stack">
        <div class="card-head"><h2>Предпросмотр</h2><span class="badge" id="mail-kind"></span></div>
        <p id="mail-subject" class="small"></p>
        <iframe title="Содержимое письма" sandbox="" referrerpolicy="no-referrer" hidden></iframe>
      </section>
    </div>`);
  const form = $("#mail-form", el);
  const { to, template, subject, text } = form.elements;
  const show = $("#mail-preview", el), send = $("button[type=submit]", form);
  const frame = $("iframe", el), caption = $("#mail-subject", el), status = $("#mail-status", el);
  let revision = 0, requestId, sending = false;
  const content = () => template.value === "custom"
    ? { template: "custom", subject: subject.value, text: text.value }
    : { template: template.value };

  function reset() {
    revision++;
    requestId = crypto.randomUUID();
    send.disabled = true;
    frame.hidden = true;
    frame.removeAttribute("srcdoc");
    status.textContent = "";
    caption.textContent = "Введите тему и текст, затем нажмите «Посмотреть».";
  }
  async function preview() {
    if (!subject.reportValidity() || !text.reportValidity()) return;
    const current = ++revision;
    caption.textContent = "Готовим письмо…";
    send.disabled = true;
    try {
      const data = await api("POST", "/email/preview", content());
      if (current !== revision || !ctx.isCurrent()) return;
      caption.textContent = data.subject;
      frame.srcdoc = data.html;
      frame.hidden = false;
      send.disabled = !ready;
    } catch (e) {
      if (current === revision) caption.textContent = e.message;
    }
  }
  template.onchange = () => {
    reset();
    const custom = template.value === "custom";
    $("#mail-custom", el).hidden = !custom;
    subject.disabled = text.disabled = !custom;
    $("#mail-note", el).hidden = custom;
    $("#mail-kind", el).textContent = custom ? "Своё письмо" : "Тест";
    show.hidden = !custom;
    if (!custom) preview();
  };
  subject.oninput = text.oninput = reset;
  to.oninput = () => { requestId = crypto.randomUUID(); status.textContent = ""; };
  show.onclick = preview;
  form.onsubmit = async event => {
    event.preventDefault();
    if (sending || send.disabled) return;
    const payload = { ...content(), to: to.value.trim(), requestId };
    sending = true;
    const controls = [to, template, subject, text, show, send].filter(c => !c.disabled);
    controls.forEach(c => c.disabled = true);
    try {
      if (!await confirmDialog("Отправить письмо?", `«${caption.textContent}» → ${payload.to}`, "Отправить") || !ctx.isCurrent()) return;
      status.textContent = "Отправляем…";
      const result = await api("POST", "/email/send", payload);
      if (!result.ok) throw new Error("Нет подтверждения отправки.");
      status.textContent = `Resend принял письмо для ${payload.to}.` + (result.id ? ` ID ${result.id}` : "");
      to.value = "";
      requestId = crypto.randomUUID();
    } catch (e) {
      status.textContent = e.code === "network" ? "Нет подтверждения. Проверьте журнал Resend перед повтором." : e.message;
    } finally {
      controls.forEach(c => c.disabled = false);
      sending = false;
    }
  };
  template.value = "s3";
  template.onchange();
}
