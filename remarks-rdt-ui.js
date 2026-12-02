const RemarkRdtUI = (() => {
  const dialog = $("remark-rdt-preview");
  const heading = $("remark-rdt-title");
  const status = $("remark-rdt-status");
  const content = $("remark-rdt-content");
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
    const checkbox = multiline === "checkbox";
    const field = node(multiline && !checkbox ? "textarea" : "input");
    field.name = name;
    if (checkbox) {
      field.type = "checkbox";
      field.value = "on";
      field.checked = value !== "off";
      wrapper.className = "rdt-checkbox";
    } else {
      field.value = value;
      if (placeholder) field.placeholder = placeholder;
      if (multiline) field.rows = name === "body" ? 5 : ["recipient", "object", "footer"].includes(name) ? 3 : 2;
      if (name === "password") field.type = "password";
      if (name === "email") field.type = "email";
    }
    field.autocomplete = "off";
    wrapper.append(field);
    return wrapper;
  }

  function formFields(form, definitions, values) {
    for (const definition of definitions) form.append(input(definition, values[definition[0]]));
  }

  function formValues(form) {
    const values = Object.fromEntries([...new FormData(form)].map(([key, value]) =>
      [key, ["password", "body", "footer"].includes(key) ? value : value.trim()]));
    for (const box of form.querySelectorAll('input[type="checkbox"]')) values[box.name] = box.checked ? "on" : "off";
    return values;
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
        const password = form.elements.namedItem("password");
        if (password) password.value = "";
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
        async () => {
          const {people, common} = await RemarkRdtStore.settings(folder);
          const saved = people[person.id] || {};
          return {...saved, recipient: RemarkRdtDocument.recipient(person, saved), aosr: saved.aosr ?? common.aosr};
        },
        values => RemarkRdtStore.saveSettings(folder, data => {
          data.people[person.id] = {...data.people[person.id], ...values};
        }), null,
        "Поле «Кому» попадёт в правую часть бланка с сохранением переносов. В теме и тексте письма {номер} заменяется номером замечания.");
    }
    el.ontoggle = () => {
      if (el.open) expanded.add(person.id);
      else expanded.delete(person.id);
      prepare();
    };
    el.append(node("summary", "Предписание подрядчику и письмо"), panel);
    return el;
  }

  function workspace(folder) {
    expanded.clear();
    for (const key of ["mail", "common"]) {
      $("remark-rdt-" + key).hidden = !folder;
      $("remark-rdt-" + key + "-details").open = false;
      $("remark-rdt-" + key + "-form").replaceChildren();
    }
  }

  $("remark-rdt-common-details").ontoggle = event => {
    const host = $("remark-rdt-common-form"), folder = dirHandle;
    if (!event.target.open || !folder || host.children.length) return;
    settingsForm(host, RemarkRdtDocument.commonFields,
      async () => (await RemarkRdtStore.settings(folder)).common,
      values => RemarkRdtStore.saveSettings(folder, data => {
        for (const [key, value] of Object.entries(values)) {
          if (value || Object.hasOwn(data.common, key)) data.common[key] = value;
        }
      }));
  };

  $("remark-rdt-mail-details").ontoggle = event => {
    const host = $("remark-rdt-mail-form"), folder = dirHandle;
    if (!event.target.open || !folder || host.children.length) return;
    settingsForm(host, RemarkRdtMail.fields, async () => {
      const values = (await RemarkRdtStore.settings(folder)).mail;
      return {...values, email: values.email ?? values.login ?? ""};
    }, async ({password, ...values}) => {
      if (password && !values.email) throw new Error("Укажите почту отправителя.");
      const updated = await RemarkRdtStore.saveSettings(folder, data => {
        data.mail = {...data.mail, ...values};
        return data.mail;
      });
      await RemarkRdtMail.saveCredentials(password, RemarkRdtMail.connection(updated));
    }, (form, output) => {
      const clear = button("Удалить пароль из браузера", async () => {
        try {
          await RemarkRdtMail.clearCredentials();
          setStatus(output, "Пароль удалён.");
        } catch (error) { setStatus(output, error.message, true); }
      });
      form.append(clear);
      RemarkRdtMail.credentials().then(secret => {
        if (secret.password && secret.login === form.elements.email.value) {
          form.elements.password.placeholder = "Сохранён в этом браузере";
        }
      }).catch(error => setStatus(output, error.message, true));
    }, "Общие адресаты и копии добавляются к письмам каждого ответственного. Указывайте один адрес на строку.");
  };

  function show(title, notice = "") {
    current?.urls.forEach(url => URL.revokeObjectURL(url));
    const ctx = current = {urls: []};
    heading.textContent = title;
    content.replaceChildren();
    setStatus(status, notice);
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    return ctx;
  }

  const alive = (ctx, folder) => current === ctx && dialog.open && folder === dirHandle;

  async function showHistory(folder, {n, person} = {}) {
    if (folder !== dirHandle || dialog.open) return;
    const title = n === undefined ? RemarksStore.label(person) : "№" + n;
    const ctx = show("История отправок · " + title, "Загружаем историю…");
    try {
      const history = (await RemarkRdtStore.history(folder)).filter(entry =>
        n === undefined ? entry.personId === person.id : Number(entry.number) === n);
      if (!alive(ctx, folder)) return;
      if (!history.length) setStatus(status, "Отправок пока нет.");
      else {
        const labels = {sent: "Принято SMTP", partial: "Часть адресов отклонена",
          failed: "Ошибка отправки", pending: "Нет подтверждения"};
        const list = node("ol");
        list.className = "rdt-history";
        for (const item of history.reverse()) {
          const entry = node("li");
          const stamp = new Date(item.createdAt).toLocaleString("ru-RU");
          entry.append(node("strong", stamp + " · №" + item.number + " · " + labels[item.state]),
            node("p", item.subject), node("p", "Кому: " + item.to));
          if (item.cc) entry.append(node("p", "Копия: " + item.cc));
          if (item.details) entry.append(node("p", item.details));
          list.append(entry);
        }
        content.append(list);
        setStatus(status, "");
      }
    } catch (error) {
      if (alive(ctx, folder)) setStatus(status, error.message, true);
    }
  }

  async function canSend(folder, person) {
    if (!person?.id || !folder || folder !== dirHandle) return false;
    try {
      const {people, mail} = await RemarkRdtStore.settings(folder);
      return folder === dirHandle && RemarkRdtMail.primaryRecipients(people[person.id] || {}, mail).length > 0;
    } catch {
      return false;
    }
  }

  async function choosePrescription(folder, n, from) {
    const person = RemarksStore.forNumber(n);
    if (!person || folder !== dirHandle || (dialog.open && current !== from)) return;
    const ctx = show("Отправить · №" + n, "Ищем предписания…");
    try {
      const [{remarks: rows}, eligible] = await Promise.all([
        RemarkRdtStore.registry(folder), canSend(folder, person)
      ]);
      if (!alive(ctx, folder)) return;
      if (!eligible || RemarksStore.forNumber(n)?.id !== person.id) {
        setStatus(status, "Проверьте ответственного и адресатов письма для этого замечания.", true);
        return;
      }
      const files = Object.entries(rows[n]?.files || {});
      if (files.length === 1) return preview("mail", n, folder, files[0][0], ctx);
      if (!files.length) {
        setStatus(status, "");
        mount(content, n, folder);
        return;
      }
      for (const [id, item] of files) content.append(button(item.name, () => preview("mail", n, folder, id, ctx)));
      setStatus(status, "Выберите предписание.");
    } catch (error) {
      if (alive(ctx, folder)) setStatus(status, error.message, true);
    }
  }

  function personActions(person, numbers) {
    const folder = dirHandle;
    const menu = node("details");
    menu.className = "rdt-person-menu";
    const summary = node("summary", "⋯");
    summary.setAttribute("aria-label", "Действия ответственного");
    const options = node("div");
    options.append(button("История отправок", () => {
      menu.open = false;
      showHistory(folder, {person});
    }));
    const send = button("Отправить", () => {
      menu.open = false;
      if (numbers.length === 1) return choosePrescription(folder, numbers[0]);
      if (folder !== dirHandle || dialog.open) return;
      const ctx = show("Отправить · " + RemarksStore.label(person),
        numbers.length ? "Выберите замечание." : "У ответственного нет незакрытых актов.");
      for (const n of numbers) content.append(button("Замечание №" + n, () => choosePrescription(folder, n, ctx)));
    });
    send.hidden = true;
    options.prepend(send);
    let generation = 0;
    menu.addEventListener("toggle", async event => {
      if (event.target !== menu) return;
      const opened = ++generation;
      send.hidden = true;
      if (!menu.open) return;
      const eligible = await canSend(folder, person);
      if (generation === opened && menu.open) send.hidden = !eligible;
    });
    menu.append(summary, options);
    return menu;
  }

  function objectUrl(ctx, blob) {
    const url = URL.createObjectURL(blob);
    ctx.urls.push(url);
    return url;
  }

  async function preview(kind, n, folder, id, from) {
    if (folder !== dirHandle || (dialog.open && current !== from)) return;
    const ctx = show((kind === "act" ? "Предпросмотр акта" : "Предпросмотр письма и файла") + " · №" + n,
      "Подготавливаем документ…");
    const stillOpen = () => alive(ctx, folder);
    try {
      if (kind === "act") {
        const doc = await makeAct(n, folder);
        if (!stillOpen()) return;
        const page = node("article");
        page.className = "rdt-act-sheet";
        await RemarkRdtDocument.renderAct(doc, page, ctx.urls);
        if (!stillOpen()) {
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
        const values = RemarkRdtDocument.documentData(person, own, settings.common, saved, row?.files[id] || {});
        const attachment = await RemarkRdtDocument.create(n, values, source);
        if (!stillOpen()) return;
        const form = node("form");
        form.className = "rdt-fields";
        formFields(form, RemarkRdtMail.personFields, RemarkRdtMail.message(n, own, settings.mail));
        if (settings.mail.footer?.trim()) {
          const footer = input(RemarkRdtMail.footerField, settings.mail.footer);
          footer.className = "rdt-mail-footer";
          const textarea = footer.querySelector("textarea");
          textarea.readOnly = true;
          textarea.removeAttribute("name");
          form.append(footer);
        }
        const frame = node("iframe");
        frame.title = "Предписание подрядчику";
        const blob = new Blob([attachment.bytes], {type: "application/pdf"});
        frame.src = objectUrl(ctx, blob);
        const actions = node("div");
        actions.className = "toolbar";
        const send = node("button", "Отправить письмо");
        send.type = "submit";
        send.className = "primary";
        const download = button("Скачать предписание подрядчику", () => downloadFile(blob, attachment.filename));
        actions.append(download);
        if (person.id) {
          const to = form.elements.namedItem("to");
          const refreshSend = () => { send.hidden = !RemarkRdtMail.recipients({to: to.value}).to.length; };
          to.addEventListener("input", refreshSend);
          refreshSend();
          actions.append(send);
        }
        form.onsubmit = async event => {
          event.preventDefault();
          if (!stillOpen() || sending || send.disabled || send.hidden || !person.id) return;
          const mail = formValues(form);
          if (!mail.subject || !mail.to) {
            setStatus(status, "Заполните тему и хотя бы одного адресата.", true);
            return;
          }
          if (RemarksStore.forNumber(n)?.id !== person.id) {
            setStatus(status, "Ответственный изменился. Откройте предпросмотр заново.", true);
            return;
          }
          if (!confirm("Отправить письмо «" + mail.subject + "» указанным адресатам?")) return;
          sending = true;
          send.disabled = $("remark-rdt-close").disabled = true;
          setStatus(status, "Отправляем письмо…");
          let accepted = false;
          try {
            await navigator.locks.request("miskhub-prescription-mail-" + n, {ifAvailable: true}, async lock => {
              if (!lock) throw new Error("По этому замечанию уже выполняется отправка.");
              const {to, cc} = RemarkRdtMail.recipients(mail);
              const entry = await RemarkRdtStore.beginDispatch(folder, {
                personId: person.id, number: String(n), filename: attachment.filename,
                source: id, subject: mail.subject, to: to.join(", "), cc: cc.join(", ")
              });
              let rejected;
              try {
                rejected = await RemarkRdtMail.send(settings.mail, mail, attachment);
              } catch (error) {
                await RemarkRdtStore.finishDispatch(folder, entry, error.deliveryUnknown ? "pending" : "failed", error.message);
                throw error;
              }
              accepted = true;
              const note = rejected.length ? "SMTP отклонил адреса: " + rejected.join(", ") : "";
              await RemarkRdtStore.finishDispatch(folder, entry, rejected.length ? "partial" : "sent", note);
              setStatus(status, note || "Письмо принято сервером SMTP.", Boolean(note));
            });
            send.textContent = "Отправлено";
          } catch (error) {
            setStatus(status, accepted ? "SMTP принял письмо. Не удалось обновить историю: " + error.message : error.message, true);
            send.disabled = accepted || Boolean(error.deliveryUnknown);
          } finally {
            $("remark-rdt-close").disabled = sending = false;
          }
        };
        form.append(actions);
        content.append(form, frame);
      }
      setStatus(status, "");
    } catch (error) {
      if (stillOpen()) setStatus(status, error.name === "NotFoundError" ? "Файл предписания отсутствует. Добавьте PDF или обновите реестр." :
        error.message, true);
    }
  }

  $("remark-rdt-close").onclick = () => { if (!sending) dialog.close(); };
  dialog.addEventListener("cancel", event => { if (sending) event.preventDefault(); });
  window.addEventListener("beforeunload", event => {
    if (sending) {
      event.preventDefault();
      event.returnValue = true;
    }
  });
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
          menu.append(label, button("Предпросмотр акта", () => preview("act", n, folder, null, dialog.contains(host) ? current : undefined)),
            button("Предпросмотр письма и файла", () => preview("mail", n, folder, id, dialog.contains(host) ? current : undefined)),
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

  return {responsibleSettings, workspace, mount, preview, canSend, choosePrescription, showHistory, personActions};
})();
