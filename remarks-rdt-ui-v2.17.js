const RemarkRdtUI = (() => {
  const dialog = $("remark-rdt-preview");
  const heading = $("remark-rdt-title");
  const status = $("remark-rdt-status");
  const content = $("remark-rdt-content");
  const mailSection = $("remark-rdt-mail");
  const expanded = new Set();
  let current, sending = false;

  function node(tag, text) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    return el;
  }

  function button(label, action) {
    const el = node("button", label);
    el.type = "button";
    el.onclick = action;
    return el;
  }

  function input([name, label, placeholder, multiline], value = "") {
    const wrapper = node("label", label);
    const field = node(multiline ? "textarea" : "input");
    field.name = name;
    field.value = value;
    if (placeholder) field.placeholder = placeholder;
    if (multiline) field.rows = name === "body" ? 5 : 2;
    if (name === "password" || name === "token") field.type = "password";
    field.autocomplete = "off";
    wrapper.append(field);
    return wrapper;
  }

  function formFields(form, definitions, values) {
    for (const definition of definitions) form.append(input(definition, values[definition[0]]));
  }

  function formValues(form) {
    return Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, ["password", "body"].includes(key) ? value : value.trim()]));
  }

  function setStatus(output, message, bad = false) {
    output.textContent = message;
    output.classList.toggle("bad", bad);
  }

  function settingsForm(host, definitions, load, save, extras, note) {
    const fields = node("div");
    fields.className = "rdt-fields";
    const form = node("form"), output = node("p", "Загружаем настройки…");
    output.role = "status";
    const submit = node("button", "Сохранить настройки");
    submit.type = "submit";
    form.append(fields, output, submit);
    if (note) form.prepend(node("p", note));
    host.replaceChildren(form);
    submit.disabled = true;
    load().then(values => {
      if (!host.isConnected) return;
      formFields(fields, definitions, values);
      extras?.(form, output);
      setStatus(output, "");
      submit.disabled = false;
    }).catch(error => setStatus(output, error.message, true));
    form.onsubmit = async event => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await save(formValues(form));
        for (const key of ["password", "token"]) {
          const field = form.elements.namedItem(key);
          if (field) field.value = "";
        }
        setStatus(output, "Сохранено.");
      } catch (error) {
        setStatus(output, error.message, true);
      } finally {
        submit.disabled = false;
      }
    };
  }

  function responsibleSettings(person) {
    const folder = dirHandle;
    const el = node("details"), panel = node("div");
    el.className = "rdt-settings";
    el.open = expanded.has(person.id);
    let prepared = false;
    function prepare() {
      if (prepared || !el.open) return;
      prepared = true;
      settingsForm(panel, [...RemarkRdtDocument.fields, ...RemarkRdtMail.personFields],
        async () => (await RemarkRdtStore.settings(folder)).people[person.id] || {},
        values => RemarkRdtStore.saveSettings(folder, data => {
          data.people[person.id] = {...data.people[person.id], ...values};
        }), null,
        "Данные из замечания и предписания подставляются автоматически. В полях «Кому» и «Копия» можно указать по одному адресу на строку. В теме и тексте {номер} заменяется номером замечания.");
    }
    el.ontoggle = () => {
      if (el.open) expanded.add(person.id);
      else expanded.delete(person.id);
      prepare();
    };
    el.append(node("summary", "РДТ и письмо"), panel);
    return el;
  }

  function workspace(folder) {
    mailSection.hidden = !folder;
    $("remark-rdt-mail-details").open = false;
    $("remark-rdt-mail-form").replaceChildren();
  }

  $("remark-rdt-mail-details").ontoggle = event => {
    const host = $("remark-rdt-mail-form"), folder = dirHandle;
    if (!event.target.open || !folder || host.children.length) return;
    const defs = [...RemarkRdtMail.fields, ["password", "Пароль SMTP"], ["token", "Код подключения помощника"]];
    settingsForm(host, defs, async () => {
      const values = (await RemarkRdtStore.settings(folder)).mail;
      return {...values, port: values.port || "465"};
    }, async ({password, token, ...values}) => {
      if (!["465", "587"].includes(values.port)) throw new Error("Укажите SMTP-порт 465 или 587.");
      if (token && !/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error("Проверьте код подключения помощника.");
      await RemarkRdtStore.saveSettings(folder, data => { data.mail = {...data.mail, ...values}; });
      await RemarkRdtMail.saveCredentials({...password && {password}, ...token && {token}}, values.host, values.login);
    }, (form, output) => {
      const clear = button("Удалить пароль и код из браузера", async () => {
        try {
          await RemarkRdtMail.clearCredentials();
          setStatus(output, "Пароль и код удалены.");
        } catch (error) { setStatus(output, error.message, true); }
      });
      form.append(clear);
      RemarkRdtMail.credentials().then(secret => {
        const password = form.elements.namedItem("password");
        const token = form.elements.namedItem("token");
        if (secret.password) password.placeholder = "Сохранён в этом браузере";
        if (secret.token) token.placeholder = "Сохранён в этом браузере";
      }).catch(error => setStatus(output, error.message, true));
    }, "Адреса из этих списков добавляются к письмам каждого ответственного. Вводите по одному адресу на строку. Пароль и код подключения сохраняются в этом браузере.");
  };

  function objectUrl(ctx, blob) {
    const url = URL.createObjectURL(blob);
    ctx.urls.push(url);
    return url;
  }

  async function preview(kind, n, folder, id) {
    if (folder !== dirHandle || dialog.open) return;
    const ctx = current = {urls: []};
    heading.textContent = (kind === "act" ? "Предпросмотр акта" : "Предпросмотр письма и файла") + " · №" + n;
    content.replaceChildren();
    setStatus(status, "Подготавливаем документ…");
    dialog.showModal();
    dialog.scrollTop = 0;
    const alive = () => current === ctx && dialog.open && folder === dirHandle;
    try {
      if (kind === "act") {
        const doc = await makeAct(n, folder);
        if (!alive()) return;
        const page = node("article");
        page.className = "rdt-act-sheet";
        await RemarkRdtDocument.renderAct(doc, page, ctx.urls);
        if (!alive()) {
          ctx.urls.forEach(url => URL.revokeObjectURL(url));
          return;
        }
        content.append(button("Скачать акт Word", () => downloadFile(doc.blob, doc.name)), page);
      } else {
        const person = RemarksStore.forNumber(n) || {};
        const [settings, registry, source, detail] = await Promise.all([
          RemarkRdtStore.settings(folder), RemarkRdtStore.registry(folder),
          RemarkRdtStore.prescription(folder, n, id), lookup(n, folder)
        ]);
        const row = registry.remarks[n];
        const saved = {...row?.fields, ...Object.fromEntries(Object.entries(detail.act || {}).filter(([, value]) => value))};
        const own = settings.people[person.id] || {};
        const values = RemarkRdtDocument.documentData(person, own, saved, row?.files[id] || {});
        const attachment = await RemarkRdtDocument.create(n, values, saved, source);
        if (!alive()) return;
        const form = node("form");
        form.className = "rdt-fields";
        formFields(form, RemarkRdtMail.personFields, RemarkRdtMail.message(n, person, own, settings.mail));
        const frame = node("iframe");
        frame.title = "РДТ и предписание";
        const blob = new Blob([attachment.bytes], {type: "application/pdf"});
        frame.src = objectUrl(ctx, blob);
        const actions = node("div");
        actions.className = "toolbar";
        const send = node("button", "Отправить письмо");
        send.type = "submit";
        send.className = "primary";
        const download = button("Скачать РДТ с предписанием", () => downloadFile(blob, attachment.filename));
        actions.append(download, send);
        form.onsubmit = async event => {
          event.preventDefault();
          if (!alive() || sending || send.disabled) return;
          const mail = formValues(form);
          if (!mail.subject || !mail.to) {
            setStatus(status, "Заполните тему и хотя бы одного адресата.", true);
            return;
          }
          if (!confirm("Отправить письмо «" + mail.subject + "» указанным адресатам?")) return;
          sending = true;
          send.disabled = $("remark-rdt-close").disabled = true;
          setStatus(status, "Отправляем письмо…");
          try {
            const rejected = await RemarkRdtMail.send(settings.mail, mail, attachment);
            setStatus(status, rejected.length ? "Письмо отправлено. SMTP отклонил адреса: " + rejected.join(", ") :
              "Письмо принято сервером SMTP.", Boolean(rejected.length));
            send.textContent = "Отправлено";
          } catch (error) {
            setStatus(status, error.message, true);
            send.disabled = false;
          } finally {
            $("remark-rdt-close").disabled = sending = false;
          }
        };
        form.append(actions);
        content.append(form, frame);
      }
      setStatus(status, "");
    } catch (error) {
      if (alive()) setStatus(status, error.name === "NotFoundError" ? "Файл предписания отсутствует. Добавьте PDF или обновите реестр." :
        error.message, true);
    }
  }

  $("remark-rdt-close").onclick = () => { if (!sending) dialog.close(); };
  dialog.addEventListener("cancel", event => { if (sending) event.preventDefault(); });
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    current?.urls.forEach(url => URL.revokeObjectURL(url));
    current = null;
    content.replaceChildren();
  });

  function mount(host, n, folder) {
    const list = node("div"), output = node("p");
    const picker = node("input");
    picker.type = "file";
    picker.accept = ".pdf,application/pdf";
    picker.hidden = true;
    output.role = "status";
    const add = button("Добавить предписание PDF", () => picker.click());
    host.replaceChildren(node("strong", "Предписания"), list, add, picker, output);
    async function render() {
      try {
        const registry = await RemarkRdtStore.registry(folder);
        if (folder !== dirHandle || !host.isConnected) return;
        list.replaceChildren();
        const items = Object.entries(registry.remarks[n]?.files || {});
        if (!items.length) list.append(node("p", "Нет сохранённых предписаний."));
        for (const [id, item] of items) {
          const menu = node("details");
          menu.className = "rdt-prescription";
          const label = node("summary", item.name);
          menu.append(label, button("Предпросмотр акта", () => preview("act", n, folder)),
            button("Предпросмотр письма и файла", () => preview("mail", n, folder, id)),
            button("Скачать предписание", async () => {
              try {
                const file = await RemarkRdtStore.prescription(folder, n, id);
                if (folder === dirHandle) downloadFile(file, item.name);
              } catch (error) { setStatus(output, error.message, true); }
            }));
          list.append(menu);
        }
      } catch (error) {
        setStatus(output, error.message, true);
      }
    }
    picker.onchange = async () => {
      const file = picker.files[0];
      picker.value = "";
      if (!file || folder !== dirHandle) return;
      add.disabled = true;
      setStatus(output, "Сохраняем предписание…");
      try {
        const added = await RemarkRdtStore.savePrescription(folder, n, file);
        await render();
        setStatus(output, added ? "Предписание сохранено." : "Предписание уже было сохранено.");
      } catch (error) {
        setStatus(output, error.message, true);
      } finally {
        add.disabled = false;
      }
    };
    render();
  }

  return {responsibleSettings, workspace, mount, preview};
})();
