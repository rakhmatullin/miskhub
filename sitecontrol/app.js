import { newOperation, StorageError } from "../storage/workspace.js";
import { inspectBackup, localProvider, restoreWorkspace } from "../storage/local-provider.js";
import { memoryProvider } from "../storage/memory-provider.js";
import { folderPreference } from "../storage/folder-preference.js";
import {
  TOOL_ID, activeShift, carryover, closeWarnings, contactsFor, dueAt, normalizePhone, sitecontrol, statuses, workDate,
} from "./domain.js";
import { populateDemo } from "./demo.js";
import { contactCard, qrImage } from "./qr.js";
import { button, checkbox, download, el, field, input, link, muted, panel, row, select, stack } from "./ui.js";

const app = document.querySelector("#app");
const nav = document.querySelector("#navigation");
const indicator = document.querySelector("#storage-status");
const dialog = document.querySelector("#dialog");
const tools = { [TOOL_ID]: sitecontrol };
const uuid = () => crypto.randomUUID();
const current = (rows, id) => rows.find(item => item.id === id);
const folderSupported = typeof window.showDirectoryPicker === "function" && navigator.locks;
let session, state, remembered, objectId, enrollmentId, view = "shift";
let busy = false, search = "", pending = null, selection = new Set();

function status(message, error = false) {
  indicator.textContent = message;
  indicator.classList.toggle("error", error);
}

function saved() {
  const localMessage = incompleteWrites ? `Local · Незавершённые записи в журнале · ${incompleteWrites}` :
    "Local · Сохранено в рабочей папке";
  status(session.capabilities().persistent ? localMessage : "Демо · Данные в памяти до перезагрузки", incompleteWrites > 0);
}

function objects() { return state.objects.filter(item => !item.archivedAt); }
function object() { return current(objects(), objectId); }
function shift() { return activeShift(state, objectId); }
function ctx(targetShift = shift(), entryId) {
  return { objectId, ...(targetShift && { shiftId: targetShift.id }), ...(entryId && { enrollmentId: entryId }) };
}
function formatTime(at, timezone = object()?.timezone ?? "Europe/Moscow") {
  return new Intl.DateTimeFormat("ru", { timeZone: timezone, hour: "2-digit", minute: "2-digit" }).format(new Date(at));
}
function formatDate(date) {
  return new Intl.DateTimeFormat("ru", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" })
    .format(new Date(date + "T00:00:00Z"));
}
function reportShift() {
  return shift() ?? state.shifts.filter(item => item.objectId === objectId).at(-1);
}

async function refresh() {
  ({ state, revision: visibleRevision, incomplete: incompleteWrites } = await session.query({ toolId: TOOL_ID }));
}

function lockUi(value) {
  busy = value;
  app.inert = value;
  nav.inert = value;
  dialog.inert = value;
  app.setAttribute("aria-busy", String(value));
}

async function attach(next) {
  [session, objectId, enrollmentId, view, search, pending] = [next, null, null, "shift", "", null];
  selection.clear();
  await refresh();
  if (objects().length === 1) objectId = objects()[0].id;
  saved();
  render();
}

async function connect(mode) {
  if (busy) return;
  lockUi(true);
  let next;
  try {
    if (mode === "demo") {
      next = await memoryProvider().openWorkspace(tools);
      await populateDemo(next);
    } else {
      const reconnect = mode === "remembered";
      const folder = reconnect ? remembered : await window.showDirectoryPicker({ mode: "readwrite" });
      if (reconnect && await folder.requestPermission({ mode: "readwrite" }) !== "granted") {
        throw new Error("Для открытия папки требуется разрешение на чтение и запись.");
      }
      next = await localProvider(folder).openWorkspace(tools, { create: mode === "create" });
      await folderPreference(TOOL_ID, folder).catch(() => {});
    }
    await attach(next);
  } catch (error) {
    next?.close();
    if (next === session) session = state = null;
    if (error.name !== "AbortError") status(error.message, true);
    render();
  } finally { lockUi(false); }
}

async function run(type, payload, success) {
  const operation = newOperation({ manifest: session.manifest, revision: visibleRevision }, { toolId: TOOL_ID, type, payload });
  return execute({ operation, success });
}

let visibleRevision = 0;
let incompleteWrites = 0;

async function execute(attempt) {
  if (busy || (pending && pending !== attempt)) return false;
  lockUi(true);
  status("Сохраняем…");
  try {
    await session.commit(attempt.operation);
    pending = null;
    await refresh();
    saved();
    if (dialog.open) dialog.close();
    lockUi(false);
    attempt.success?.();
    render();
    return true;
  } catch (error) {
    if (error instanceof StorageError && ["VALIDATION", "CONFLICT"].includes(error.code)) {
      pending = null;
      if (error.code === "CONFLICT") {
        try {
          await refresh();
          render();
          const recent = state.events.filter(event => event.objectId === attempt.operation.payload.objectId)
            .slice(-3).map(event => event.label);
          if (recent.length) {
            showProblem(error.message + " Последние события на объекте · " + recent.join(" · "));
            status(error.message, true);
            return false;
          }
        } catch (readError) {
          status(readError.message, true);
          showProblem(readError.message);
          return false;
        }
      }
      status(error.message, true);
      showProblem(error.message);
    } else {
      pending = attempt;
      const message = "Сохранение не подтверждено. Повторите проверку той же операции.";
      status(message + " " + error.message, true);
      showProblem(message);
      render();
    }
    return false;
  } finally { lockUi(false); }
}

function showProblem(message) {
  const area = dialog.querySelector(".problem");
  if (dialog.open && area) {
    document.activeElement?.blur();
    area.hidden = false;
    area.replaceChildren(el("p", { className: "error", tabindex: "-1" }, message));
    if (pending) area.append(button("Проверить и повторить", () => execute(pending), "soft"));
    area.querySelector("p").focus();
  }
}

function openDialog(title, body) {
  if (busy || pending) return;
  dialog.replaceChildren(el("div", { className: "stack loose" },
    el("div", { className: "section-head" }, el("h2", { id: "dialog-title", tabindex: "-1" }, title),
      button("×", () => dialog.close(), "plain dialog-close", { "aria-label": "Закрыть" })),
    el("div", { className: "problem", hidden: true, role: "alert" }), body));
  if (!dialog.open) dialog.showModal();
  dialog.querySelector("h2").focus();
}

function form(fields, label, handler) {
  return el("form", { className: "stack", onsubmit: event => {
    event.preventDefault();
    if (busy || pending) return;
    try {
      const data = new FormData(event.currentTarget);
      handler(Object.fromEntries(data), data);
    } catch (error) { showProblem(error.message); }
  } }, fields, el("button", { className: "primary", type: "submit" }, label));
}

function go(target, entry = null) {
  view = target;
  enrollmentId = entry;
  selection.clear();
  render();
  window.scrollTo(0, 0);
}

function choose(id) {
  objectId = id;
  search = "";
  if (id && session?.capabilities().persistent) {
    try { localStorage.setItem("miskhub:sitecontrol:last:" + session.manifest.id, id); }
    catch { /* Optional display preference. */ }
  }
  go("shift");
}

function setup() {
  const canReconnect = !!remembered && folderSupported;
  return panel(el("h1", {}, "SiteControl"),
    el("p", {}, "Участники, задания и контакты строительной смены."),
    folderSupported ? muted("Local хранит журнал в выбранной папке. Открывайте её из одного браузерного профиля.") :
      muted("Этот браузер не поддерживает рабочую папку. Для просмотра доступно демо в памяти."),
    row(canReconnect && button("Продолжить с рабочей папкой", () => connect("remembered"), "primary"),
      folderSupported && button("Открыть папку", () => connect("open"), canReconnect ? "" : "primary"),
      folderSupported && button("Создать в папке", () => connect("create")),
      folderSupported && button("Восстановить из JSON", restoreForm),
      button("Открыть демо", () => connect("demo"), "soft")));
}

function restoreForm() {
  const file = input("backup", "", { type: "file", accept: ".json,application/json" });
  const result = el("div", { className: "stack", "aria-live": "polite" });
  file.addEventListener("change", async () => {
    const source = file.files[0];
    result.replaceChildren();
    if (!source) return;
    try {
      if (source.size > 64 * 1024 * 1024) throw new Error("Для JSON-восстановления доступно до 64 МБ. Для больших журналов используйте копию папки.");
      const backup = JSON.parse(await source.text());
      const info = await inspectBackup(backup, tools);
      if (file.files[0] !== source) return;
      result.append(muted(`Журнал проверен · ${info.operations} операций. Выберите новую пустую папку.`),
        button("Выбрать папку и восстановить", async () => {
          if (busy) return;
          lockUi(true);
          let next;
          try {
            const folder = await window.showDirectoryPicker({ mode: "readwrite" });
            next = await restoreWorkspace(folder, backup, tools);
            await attach(next);
            await folderPreference(TOOL_ID, folder).catch(() => {});
            dialog.close();
          } catch (error) {
            next?.close();
            if (next === session) session = state = null;
            if (error.name !== "AbortError") showProblem(error.message);
          } finally { lockUi(false); }
        }, "primary"));
    } catch (error) {
      if (file.files[0] === source) result.append(el("p", { className: "error" }, error.message));
    }
  });
  openDialog("Восстановить из JSON", stack(
    muted("Проверим журнал перед записью. Восстановленная папка получит новое поколение данных."),
    field("Резервный журнал MISKHub", file), result));
}

function objectForm(first = false) {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Moscow";
  openDialog(first ? "Настроить первый объект" : "Добавить объект", form([
    field("Название", input("name", first ? "Мой объект" : "", { maxlength: 120, required: true })),
    field("Часовой пояс объекта", input("timezone", timezone, { maxlength: 80, required: true })),
    first && field("Имя инженера", input("engineer", "", { maxlength: 120 })),
    first && field("Рабочий номер инженера", input("phone", "", { type: "tel", maxlength: 80 })),
    first && field("Объекты", select("objectMode", [["single", "Один объект"], ["multiple", "Несколько объектов"]], "single")),
  ], "Создать объект", values => {
    const id = uuid();
    run("createObject", { ...values, id }, () => choose(id));
  }));
}

function objectChooser() {
  let last;
  try { if (session.capabilities().persistent) last = localStorage.getItem("miskhub:sitecontrol:last:" + session.manifest.id); }
  catch { /* Optional display preference. */ }
  const visible = objects().sort((a, b) => Number(b.id === last) - Number(a.id === last));
  return stack(el("h1", {}, "Объекты"),
    !visible.length ? panel(el("p", {}, "Добавьте объект, чтобы открыть первую смену."),
      button("Настроить объект", () => objectForm(true), "primary")) :
      el("div", { className: "cards" }, visible.map(item => {
        const open = activeShift(state, item.id);
        const attention = open ? state.enrollments.filter(entry => entry.shiftId === open.id && needsAttention(entry)).length : 0;
        return panel(el("h2", {}, item.name), muted(open ? formatDate(open.localWorkDate) : "Нет открытой смены"),
          attention > 0 && el("span", { className: "pill attention" }, "Требуют внимания · " + attention),
          button("Открыть объект", () => choose(item.id), "soft"));
      })),
    visible.length > 0 && state.settings.objectMode === "multiple" && button("Добавить объект", () => objectForm()));
}

function openShift() {
  const target = object();
  const candidates = carryover(state, target.id);
  openDialog("Открыть смену", form([
    muted(target.name),
    field("Рабочая дата", input("date", workDate(Date.now(), target.timezone), { type: "date", required: true })),
    candidates.resources.length > 0 && el("fieldset", {}, el("legend", {}, "Ожидаемые регулярные участники"),
      candidates.resources.map(item => checkbox("resource", item.name, true, item.id))),
    candidates.tasks.length > 0 && el("fieldset", {}, el("legend", {}, "Продолжить незавершённые задания"),
      candidates.tasks.map(item => checkbox("task", item.description, false, item.id))),
    candidates.resources.length > 0 && muted("Снимите отметки, чтобы начать смену без участников. Прибытие подтверждается отдельно."),
  ], "Открыть смену", (values, data) => run("openShift", {
    id: uuid(), objectId: target.id, date: values.date,
    resources: data.getAll("resource").map(resourceId => ({ id: uuid(), resourceId })), tasks: data.getAll("task"),
  })));
}

function closeShift() {
  const context = ctx();
  const counts = closeWarnings(state, context.shiftId);
  const warnings = [
    counts.tasks && `Незавершённые задания · ${counts.tasks}`,
    counts.trips && `Открытые визиты · ${counts.trips}`,
    counts.intervals && `Открытые простои · ${counts.intervals}`,
  ].filter(Boolean);
  openDialog("Закрыть смену", form([muted(object().name),
    warnings.length ? stack(warnings.map(warning => el("p", {}, warning)),
      checkbox("keepOpen", "Оставить незавершённые события без времени окончания")) : el("p", {}, "Смена останется в журнале."),
  ], "Закрыть смену", values => run("closeShift", { ...context, keepOpen: !!values.keepOpen })));
}

function addResource() {
  const context = ctx();
  const recent = state.resources.filter(resource => resource.objectId === objectId && !resource.archivedAt &&
    !state.enrollments.some(entry => entry.shiftId === context.shiftId && entry.resourceId === resource.id)).slice(-8).reverse();
  const categories = state.categories.filter(category => !category.archived);
  function add(categoryId, values = {}) {
    const id = uuid();
    run("addResource", { ...context, id, resourceId: uuid(), categoryId, name: values.name,
      plate: values.plate, regular: !!values.regular }, () => go("resource", id));
  }
  openDialog("Добавить участника", stack(muted(object().name),
    row(categories.slice(0, 4).map(category => button(category.name, () => add(category.id), "soft"))),
    recent.length > 0 && el("details", {}, el("summary", {}, "Из справочника"), stack(recent.map(resource => button(resource.name, () => {
      const id = uuid();
      run("enrollResource", { ...context, id, resourceId: resource.id }, () => go("resource", id));
    })))),
    form([
      field("Категория", select("categoryId", categories.map(category => [category.id, category.name]))),
      field("Название", input("name", "", { maxlength: 120, placeholder: "Предложим по категории" })),
      checkbox("regular", "Регулярный участник"),
    ], "Добавить", values => add(values.categoryId, values))));
}

function callQR(entry = null, rememberedFormat = "tel") {
  const phone = normalizePhone(state.settings.phone, state.settings.country);
  const name = state.settings.engineer || "Инженер";
  const resource = entry && current(state.resources, entry.resourceId);
  if (!phone) {
    openDialog("QR для звонка", stack(el("p", {}, "Укажите номер инженера, чтобы показать QR для дозвона."),
      button("Настроить номер", () => settingsForm(() => callQR(entry)), "primary"),
      entry && button("Ввести номер участника", () => contactForm(entry), "soft")));
    return;
  }
  const card = contactCard(name, phone);
  const payload = rememberedFormat === "tel" ? "tel:" + phone.dial : card;
  const copy = button("Копировать номер", async () => {
    try {
      await navigator.clipboard.writeText(phone.dial);
      copy.textContent = "Номер скопирован";
    } catch {
      const fallback = dialog.querySelector("input");
      fallback.hidden = false;
      fallback.focus();
      fallback.select();
    }
  });
  openDialog("QR для звонка", stack(muted([object()?.name, resource?.name].filter(Boolean).join(" · ")),
    row(button("Позвонить", () => callQR(entry, "tel"), rememberedFormat === "tel" ? "soft" : ""),
      button("Визитка", () => callQR(entry, "vcard"), rememberedFormat === "vcard" ? "soft" : "")),
    el("div", { className: "qr" }, el("img", { alt: rememberedFormat === "tel" ? "QR для звонка инженеру" : "QR визитки инженера", src: qrImage(payload) }),
      el("strong", {}, name), link(phone.dial, "tel:" + phone.dial, "number")),
    row(copy, rememberedFormat === "vcard" && button("Скачать контакт", () => download("engineer.vcf", card, "text/vcard;charset=utf-8"))),
    input("copy", phone.dial, { hidden: true, readonly: true, "aria-label": "Номер для копирования" }),
    muted("Звонок не сохраняет номер автоматически. QR содержит ваш номер. Получатель может сохранить и переслать его."),
    muted("Регистрация по QR доступна после подключения сервера."),
    button(entry ? "Вставить номер участника" : "Добавить номер в справочник", () => contactForm(entry), "primary")));
}

function contactForm(entry = null) {
  const context = entry ? ctx(shift(), entry.id) : {};
  const name = entry && current(state.resources, entry.resourceId).name;
  const phone = input("phone", "", { type: "tel", inputmode: "tel", autocomplete: "tel", maxlength: 80, required: true });
  const matches = el("div", { className: "stack", "aria-live": "polite" });
  const pasteHint = muted("");
  const refreshMatches = () => {
    const number = normalizePhone(phone.value, state.settings.country);
    const existing = number ? state.phones.filter(item => item.dial === number.dial) : [];
    matches.replaceChildren();
    if (existing.length) matches.append(muted("Есть совпадения. Выберите контакт или создайте отдельный с причиной."),
      field("Совпадение", select("candidate", [
        ["", "Выберите действие"],
        ...existing.map(item => [item.id, current(state.people, item.personId).name || item.dial]),
        ["separate", "Создать отдельный контакт"],
      ])), el("div", { className: "reason", hidden: true },
        field("Причина создания отдельного контакта", input("reason", "", { maxlength: 200 }))));
    matches.querySelector("select")?.addEventListener("change", event => {
      matches.querySelector(".reason").hidden = event.target.value !== "separate";
    });
  };
  phone.addEventListener("input", refreshMatches);
  openDialog("Добавить номер", form([
    muted(entry ? `${object().name} · ${name}` : "Справочник рабочего пространства"),
    field("Номер телефона", phone),
    button("Вставить из буфера", async () => {
      try {
        const value = await navigator.clipboard.readText();
        if (!normalizePhone(value, state.settings.country)) {
          pasteHint.textContent = "В буфере нет одного распознаваемого номера. Вставьте или введите нужный номер вручную.";
        } else {
          phone.value = value.trim();
          pasteHint.textContent = "";
          refreshMatches();
        }
      } catch {
        pasteHint.textContent = "Автоматическая вставка недоступна. Вставьте номер через меню поля или введите вручную.";
        phone.focus();
      }
    }, "soft"),
    pasteHint, matches, field("Имя или роль", input("name", "", { maxlength: 120 })),
    entry && contactsFor(state, entry.resourceId).length > 0 && checkbox("primary", "Сделать основным"),
  ], "Сохранить номер", values => run("assignContact", {
    ...context, phone: values.phone, name: values.name, primary: !!values.primary,
    existingPhoneId: values.candidate && values.candidate !== "separate" ? values.candidate : null,
    separate: values.candidate === "separate", separateReason: values.reason,
    personId: uuid(), phoneId: uuid(), assignmentId: uuid(),
  })));
}

function settingsForm(onSave) {
  const values = state.settings;
  openDialog("Настройки рабочего пространства", form([
    field("Имя инженера", input("engineer", values.engineer, { maxlength: 120 })),
    field("Рабочий номер инженера", input("phone", values.phone, { type: "tel", maxlength: 80 })),
    field("Формат номера", select("country", [["RU", "Россия (+7)"], ["INT", "Международный (+ код страны)"]], values.country)),
    field("Объекты", select("objectMode", [["single", "Один объект"], ["multiple", "Несколько объектов"]], values.objectMode)),
  ], "Сохранить настройки", values => run("settings", values, onSave)));
}

function locationOptions(target = object()) {
  const locations = state.locations.filter(place => place.objectId === target.id);
  function path(place) {
    return place.parentId ? path(current(locations, place.parentId)) + " / " + place.name : place.name;
  }
  return [["", "Не указан"], ...locations.map(place => [place.id, path(place)])];
}

function resourceForm(entry, resource, category) {
  const context = ctx(shift(), entry.id);
  const fields = category.fields.map(definition => {
    const value = resource.values[definition.id];
    const control = definition.type === "flag"
      ? select(definition.id, [["", "Не указано"], ["true", "Да"], ["false", "Нет"]], value === undefined ? "" : String(value))
      : input(definition.id, value ?? "", definition.type === "number" ? { type: "number", step: "any" } : { maxlength: 250 });
    return field(definition.name, control);
  });
  openDialog("Детали участника", form([
    muted(object().name),
    field("Название", input("name", resource.name, { required: true, maxlength: 120 })),
    field("Организация", input("organization", resource.organization ?? "", { maxlength: 120 })),
    category.trips && field("Госномер", input("plate", resource.plate, { maxlength: 24 })),
    locationOptions().length > 1 && field("Участок", select("locationId", locationOptions(), entry.locationId ?? "")),
    checkbox("regular", "Регулярный участник", resource.regular),
    fields,
  ], "Сохранить детали", values => {
    const customValues = Object.fromEntries(category.fields.map(definition => {
      const value = values[definition.id];
      return [definition.id, value === "" || definition.type === "text" ? value :
        definition.type === "number" ? Number(value) : value === "true"];
    }));
    run("resourceDetails", { ...context, name: values.name, organization: values.organization,
      plate: values.plate, locationId: values.locationId, regular: !!values.regular, values: customValues });
  }));
}

function statusForm(entry) {
  const context = ctx(shift(), entry.id);
  const resource = current(state.resources, entry.resourceId);
  openDialog("Статус участника", form([
    muted(`${object().name} · ${resource.name}`),
    field("Статус", select("status", Object.entries(statuses), entry.status)),
    field("Источник", select("source", [["observed", "Наблюдение инженера"], ["reported", "Со слов участника"]])),
    field("Комментарий или причина простоя", input("reason", "", { maxlength: 250 })),
  ], "Сохранить статус", values => run("changeStatus", { ...context, ...values })));
}

function taskForm(entry = null) {
  const context = ctx(shift(), entry?.id);
  openDialog("Новое задание", form([
    muted(entry ? `${object().name} · ${current(state.resources, entry.resourceId).name}` : object().name),
    field("Что нужно сделать", el("textarea", { name: "description", maxlength: 1000, required: true })),
  ], "Назначить задание", values => run("createTask", { ...context, id: uuid(), description: values.description })));
}

const taskNames = {
  planned: "Запланировано", assigned: "Назначено", in_progress: "В работе",
  blocked: "Заблокировано", verified_done: "Подтверждено", cancelled: "Отменено",
};

function editTask(task) {
  const context = ctx();
  const candidates = state.enrollments.filter(entry => entry.shiftId === context.shiftId && entry.attendance !== "departed");
  openDialog("Изменить задание", form([
    muted(task.description),
    field("Исполнитель", select("enrollmentId", [["", "Без исполнителя"], ...candidates.map(entry => [
      entry.id, current(state.resources, entry.resourceId).name,
    ])], task.enrollmentId || "")),
    field("Состояние", select("status", Object.entries(taskNames), task.status)),
  ], "Сохранить задание", values => run("setTask", { ...context, ...values, id: task.id, reassign: true })));
}

function newTrip(entry = null) {
  const context = ctx(shift(), entry?.id);
  openDialog("Зафиксировать приезд", form([
    muted(entry ? `${object().name} · ${current(state.resources, entry.resourceId).name}` : `${object().name} · Без идентификации машины`),
    field("Груз, если известен", input("cargo", "", { maxlength: 160 })),
  ], "Прибыл", values => run("recordTrip", { ...context, id: uuid(), cargo: values.cargo })));
}

function tasksList(tasks, editable) {
  return stack(tasks.map(task => el("div", { className: "panel stack" },
    el("strong", {}, task.description), muted(taskNames[task.status]),
    editable && !["verified_done", "cancelled"].includes(task.status) &&
      button("Изменить задание", () => editTask(task), "soft"))));
}

function tripsList(trips, editable) {
  return stack(trips.map(trip => {
    const name = current(state.resources, trip.resourceId)?.name ?? "Машина без идентификации";
    return el("div", { className: "panel stack" }, el("strong", {}, name), trip.cargo && el("p", {}, trip.cargo),
      muted(`Прибыл в ${formatTime(trip.arrivedAt)}` + (trip.departedAt ? ` · Выехал в ${formatTime(trip.departedAt)}` : "")),
      editable && !trip.departedAt && button("Выехал", () => run("departTrip", { ...ctx(), id: trip.id }), "soft"));
  }));
}

function needsAttention(entry) {
  const due = dueAt(state, entry);
  return entry.status === "idle" || (!!due && Date.parse(due) <= Date.now());
}

function pill(entry) {
  return el("span", { className: "pill " + (needsAttention(entry) ? "attention" : entry.status === "active" ? "active" : "") },
    statuses[entry.status]);
}

function statusEvidence(entry) {
  const due = dueAt(state, entry);
  return muted(`${entry.statusSource} · ${formatTime(entry.statusAt)}` +
    (entry.attendance === "unconfirmed" ? " · Явка не подтверждена" : "") +
    (due && Date.parse(due) <= Date.now() ? " · Срок проверки истёк" : ""));
}

function card(entry) {
  const resource = current(state.resources, entry.resourceId);
  const category = current(state.categories, resource.categoryId);
  const main = contactsFor(state, resource.id)[0];
  const task = state.tasks.find(item => item.enrollmentId === entry.id && !["verified_done", "cancelled"].includes(item.status));
  const place = current(state.locations, entry.locationId);
  return el("article", { className: "card" },
    el("div", { className: "section-head" }, pill(entry),
      entry.attendance === "present" && el("label", { className: "check" },
        el("input", { type: "checkbox", checked: selection.has(entry.id), "aria-label": "Выбрать для проверки · " + resource.name,
          onchange: event => {
            if (event.target.checked) selection.add(entry.id);
            else selection.delete(entry.id);
            const bulk = document.querySelector("#bulk-check");
            bulk.hidden = selection.size === 0;
            bulk.textContent = "Проверить выбранных · " + selection.size;
          } }))),
    el("div", {}, muted([category.name, place?.name].filter(Boolean).join(" · ")),
      el("h3", {}, button(resource.name, () => go("resource", entry.id)))),
    task && el("p", { className: "small" }, task.description),
    statusEvidence(entry), main?.person.name && muted(main.person.name),
    row(main ? link("Позвонить", "tel:" + main.phone.dial, "soft") :
      button("Добавить номер", () => contactForm(entry), "soft"),
    entry.attendance === "present" && button("Проверен", () => run("recordChecks", { ...ctx(), ids: [entry.id] })),
    entry.attendance === "unconfirmed" && button("Прибыл", () => run("recordArrival", ctx(shift(), entry.id)))));
}

function resourceView() {
  const entry = current(state.enrollments, enrollmentId);
  if (!entry || entry.shiftId !== shift()?.id) return shiftView();
  const resource = current(state.resources, entry.resourceId);
  const category = current(state.categories, resource.categoryId);
  const contacts = contactsFor(state, resource.id);
  const tasks = state.tasks.filter(item => item.enrollmentId === entry.id);
  const trips = state.trips.filter(item => item.enrollmentId === entry.id);
  const due = dueAt(state, entry);
  const check = () => run("recordChecks", { ...ctx(), ids: [entry.id] });
  return stack(row(button("‹ Смена", () => go("shift"), "plain"), muted(object().name)),
    el("section", { className: "hero" }, el("div", { className: "stack" },
      muted(`${category.name} · ${resource.regular ? "Регулярный" : "Разовый"}`), el("h1", {}, resource.name),
      muted(formatDate(shift().localWorkDate))), button("QR", () => callQR(entry), "soft")),
    panel(row(pill(entry), statusEvidence(entry)), entry.reason && el("p", {}, entry.reason),
      entry.lastCheckAt && muted("Личный обход в " + formatTime(entry.lastCheckAt)),
      due && muted(`Следующая проверка в ${formatTime(due)}`),
      row(contacts[0] && link("Позвонить", "tel:" + contacts[0].phone.dial, "primary"),
        entry.attendance !== "present" && button("Подтвердить прибытие", () => run("recordArrival", ctx(shift(), entry.id)), "primary"),
        entry.attendance === "present" && button("Проверен", check, "primary"),
        button("Статус", () => statusForm(entry)), button("Задание", () => taskForm(entry)))),
    el("div", { className: "cards" },
      panel(el("h2", {}, "Контакты"), contacts.map(contact =>
        row(link(contact.person.name || contact.phone.dial, "tel:" + contact.phone.dial),
          contact.primary && el("span", { className: "pill" }, "Основной"))),
      button("Добавить номер", () => contactForm(entry), "soft")),
      tasks.length > 0 && panel(el("h2", {}, "Задания"), tasksList(tasks, true)),
      category.trips && panel(el("h2", {}, "Визиты"), tripsList(trips, true),
        !trips.some(trip => !trip.departedAt) && button("Прибыл · новый визит", () => newTrip(entry), "soft"))),
    row(button("Детали", () => resourceForm(entry, resource, category))));
}

function matchesSearch(entry) {
  if (!search.trim()) return true;
  const resource = current(state.resources, entry.resourceId);
  const contacts = contactsFor(state, resource.id);
  const query = search.trim().toLocaleLowerCase("ru");
  const values = [resource.name, resource.plate, resource.organization, current(state.categories, resource.categoryId).name,
    ...contacts.flatMap(item => [item.person.name, item.phone.raw, item.phone.dial])].filter(Boolean);
  if (values.some(value => value.toLocaleLowerCase("ru").includes(query))) return true;
  const digits = query.replace(/\D/g, "");
  return /^[\d+()\s-]+$/.test(query) && digits.length > 1 &&
    contacts.some(item => item.phone.number.replace(/\D/g, "").includes(digits));
}

function cardsSection(title, entries, collapsed = false) {
  if (!entries.length) return null;
  const heading = el("div", { className: "section-head" }, el("h2", {}, title), el("span", {}, entries.length));
  const cards = el("div", { className: "cards" }, entries.map(card));
  if (collapsed) return el("details", {}, el("summary", {}, `${title} · ${entries.length}`), cards);
  return el("section", { className: "stack" }, heading, cards);
}

function shiftView() {
  const selected = object();
  const active = shift();
  const last = reportShift();
  const head = el("section", { className: "hero" }, el("div", { className: "stack" }, el("h1", {}, selected.name),
    muted(active ? `${formatDate(active.localWorkDate)} · Открытая смена` : "Нет открытой смены")),
  button("QR", () => callQR(), "soft", { "aria-label": "QR для звонка" }));
  const changeObject = objects().length > 1 && button("Объекты", () => { objectId = null; go("shift"); }, "plain");
  if (!active) return stack(head, changeObject, panel(el("h2", {}, "Смена"),
    muted(last ? `Последняя смена закрыта · ${formatDate(last.localWorkDate)}` : "Откройте смену, чтобы добавить участников."),
    row(button("Открыть смену", openShift, "primary"), last && button("Сводка последней смены", () => go("report")))));
  const entries = state.enrollments.filter(entry => entry.shiftId === active.id);
  const tasks = state.tasks.filter(task => task.shiftId === active.id);
  const trips = state.trips.filter(trip => trip.shiftId === active.id);
  const groups = document.createElement("div");
  groups.className = "stack loose";
  function updateGroups() {
    const filtered = entries.filter(matchesSearch);
    const attention = filtered.filter(needsAttention);
    const rest = filtered.filter(entry => !needsAttention(entry));
    const present = rest.filter(entry => entry.attendance === "present" && !["available", "completed"].includes(entry.status));
    const expected = rest.filter(entry => entry.attendance === "unconfirmed" && entry.status === "expected");
    const unconfirmed = rest.filter(entry => entry.attendance === "unconfirmed" && entry.status !== "expected");
    groups.replaceChildren(...[
      attention.length > 0 && el("section", { className: "panel stack attention-box" },
        cardsSection("Требуют внимания", attention)),
      cardsSection("На объекте", present),
      cardsSection("Ожидаются", expected),
      cardsSection("Явка не подтверждена", unconfirmed),
      cardsSection("Свободны", rest.filter(entry => entry.attendance === "present" && entry.status === "available")),
      cardsSection("Завершили или убыли", rest.filter(entry => entry.attendance === "departed" ||
        (entry.attendance === "present" && entry.status === "completed")), true),
      !filtered.length && panel(el("p", {}, entries.length ? "По этому запросу ничего не найдено." : "В смене пока нет участников."),
        !entries.length && button("Добавить участника", addResource, "primary")),
      !search && tasks.some(task => !task.enrollmentId) &&
        panel(el("h2", {}, "Задания без исполнителя"), tasksList(tasks.filter(task => !task.enrollmentId), true)),
    ].filter(Boolean));
  }
  updateGroups();
  const searchBox = input("search", search, { className: "search", type: "search",
    "aria-label": "Поиск участников", placeholder: "Имя, номер или госномер",
    oninput: event => { search = event.target.value; updateGroups(); } });
  const count = (value, label) => el("div", {}, el("strong", {}, value), muted(label));
  return stack(head, changeObject,
    el("div", { className: "overview" },
      stack(entries.length > 0 && searchBox,
        button("Проверить выбранных · " + selection.size, () => {
          const ids = [...selection];
          openDialog("Подтвердить обход", form([
            muted(object().name),
            el("ul", {}, ids.map(id => el("li", {}, current(state.resources, current(state.enrollments, id).resourceId).name))),
          ], "Отметить проверенными", () => run("recordChecks", { ...ctx(), ids }, () => selection.clear())));
        }, "soft", { id: "bulk-check", hidden: !selection.size }),
        groups),
      el("aside", { className: "panel stack", "aria-label": "Сводка смены" },
        el("h2", {}, "Сводка смены"),
        el("div", { className: "summary" }, count(entries.filter(entry => entry.attendance === "present").length, "На объекте"),
          tasks.length > 0 && count(tasks.length, "Заданий"), trips.length > 0 && count(trips.length, "Визитов")),
        row(button("Задание", () => taskForm()), button("Сводка", () => go("report")), button("Закрыть смену", closeShift)),
        trips.length > 0 && el("details", {}, el("summary", {}, "Визиты · " + trips.length), tripsList(trips, true)))));
}

function contactsView() {
  const list = el("div", { className: "cards" });
  const filter = input("contact-search", "", { type: "search", className: "search",
    placeholder: "Имя или номер", "aria-label": "Поиск контактов", oninput: update });
  function update() {
    const query = filter.value.trim().toLocaleLowerCase("ru");
    const cards = state.phones.flatMap(phone => {
      const person = current(state.people, phone.personId);
      if (query && ![phone.raw, phone.dial, person.name].some(value => value.toLocaleLowerCase("ru").includes(query))) return [];
      return [panel(el("h2", {}, person.name || "Имя не указано"), link(phone.dial, "tel:" + phone.dial))];
    });
    list.replaceChildren(...cards.length ? cards : [muted(query ? "Совпадений нет." : "В справочнике пока нет номеров.")]);
  }
  update();
  return stack(el("div", { className: "section-head" }, el("h1", {}, "Контакты"),
    button("Добавить номер", () => contactForm(), "primary")), state.phones.length > 0 && filter, list);
}

function journalView() {
  const events = state.events.filter(event => event.objectId === objectId).slice().reverse();
  const container = stack();
  let shown = 0;
  const more = button("Показать ещё", display, "soft");
  function display() {
    const items = events.slice(shown, shown + 30);
    shown += items.length;
    container.append(...items.map(event => {
      const resource = current(state.resources, event.entityId);
      return panel(el("strong", {}, event.label), resource && el("p", {}, resource.name),
        muted(new Intl.DateTimeFormat("ru", { timeZone: object().timezone, dateStyle: "medium", timeStyle: "short" })
          .format(new Date(event.at)) + " · " + event.actor));
    }));
    more.hidden = shown >= events.length;
  }
  display();
  return stack(el("h1", {}, "Журнал"), muted(object().name), events.length ? container : muted("Событий пока нет."), more);
}

function reportView() {
  const active = reportShift();
  if (!active) return panel(el("h1", {}, "Сводка смены"), muted("Сначала откройте смену."));
  const entries = state.enrollments.filter(entry => entry.shiftId === active.id);
  const tasks = state.tasks.filter(task => task.history.some(item => item.shiftId === active.id));
  const trips = state.trips.filter(trip => trip.shiftId === active.id);
  const downtimes = state.downtimes.filter(interval => interval.shiftId === active.id);
  const carIds = trips.map(trip => trip.resourceId).filter(Boolean);
  const lines = [
    object().name, `Смена · ${formatDate(active.localWorkDate)} · ${active.state === "closed" ? "закрыта" : "открыта"}`,
    "Снимок журнала · ревизия " + visibleRevision,
    "", `Участий · ${entries.length}`,
    `Прибытие подтверждено · ${entries.filter(entry => entry.arrivedAt).length}`,
    entries.length > 0 && "", ...entries.map(entry =>
      `${current(state.resources, entry.resourceId).name} · ${statuses[entry.status]} · ${entry.statusSource}`),
    tasks.length > 0 && "", tasks.length > 0 && "Задания",
    ...tasks.map(task => {
      const detail = task.history.filter(item => item.shiftId === active.id).at(-1);
      const label = task.shiftId === active.id ? taskNames[task.status] : taskNames[detail?.status] || "Перенесено";
      return `${task.description} · ${label}`;
    }),
    trips.length > 0 && "", trips.length > 0 && `Визиты · ${trips.length} · Выезды · ${trips.filter(trip => trip.departedAt).length}`,
    carIds.length > 0 && `Идентифицированные машины · ${new Set(carIds).size}`,
    trips.length > carIds.length && `Неидентифицированные визиты · ${trips.length - carIds.length}`,
    downtimes.length > 0 && "",
    ...downtimes.map(interval => {
      const entry = current(entries, interval.enrollmentId);
      const minutes = interval.endAt ? Math.floor((Date.parse(interval.endAt) - Date.parse(interval.startAt)) / 60000) : null;
      return `Простой · ${current(state.resources, entry.resourceId).name} · ${interval.reason || "причина неизвестна"} · ${interval.source} · ${minutes === null ? "окончание неизвестно" : minutes + " мин"}`;
    }),
  ].filter(line => typeof line === "string").join("\n");
  return panel(el("h1", {}, "Сводка смены"), el("pre", { className: "report" }, lines),
    el("div", { className: "row no-print" }, button("Скачать текст", () => download("sitecontrol-shift.txt", lines), "primary"),
      button("Печать / PDF", () => window.print())));
}

function manageCategories() {
  const categoryField = select("id", [["", "Новая категория"], ...state.categories.map(item => [item.id, item.name])]);
  const name = input("name", "", { maxlength: 80, required: true });
  const archived = checkbox("archived", "Архивировать категорию");
  const trips = checkbox("trips", "Рейсы для новой категории");
  function sync() {
    const category = current(state.categories, categoryField.value);
    name.value = category?.name ?? "";
    archived.hidden = !category;
    archived.querySelector("input").checked = category?.archived ?? false;
    trips.hidden = !!category;
  }
  categoryField.addEventListener("change", sync);
  sync();
  openDialog("Категории", stack(
    form([field("Категория", categoryField), field("Название", name), archived, trips], "Сохранить категорию",
      values => run("saveCategory", { ...values, id: values.id || uuid(), trips: !!values.trips, archived: !!values.archived })),
    button("Добавить поле категории", () => openDialog("Поле категории", form([
      field("Категория", select("categoryId", state.categories.filter(item => !item.archived).map(item => [item.id, item.name]))),
      field("Название поля", input("name", "", { maxlength: 80, required: true })),
      field("Тип", select("type", [["text", "Текст"], ["number", "Число"], ["flag", "Флаг"]])),
    ], "Добавить поле", values => run("addField", { ...values, id: uuid() }))))));
}

function otherView() {
  const selected = object();
  return stack(el("h1", {}, "Ещё"),
    panel(el("h2", {}, "Объект"), muted(selected.name),
      row(state.settings.objectMode === "multiple" && button("Добавить объект", () => objectForm()),
        button("Добавить участок", () => openDialog("Добавить участок", form([
          field("Название участка", input("name", "", { maxlength: 100, required: true })),
          locationOptions().length > 1 && field("В составе участка", select("parentId", locationOptions())),
        ], "Сохранить участок", values => run("addLocation", { ...values, objectId: selected.id, id: uuid() })))),
        button("Интервал проверок", () => openDialog("Интервал проверок", form([
          field("Минуты для регулярного участника (0 — отключить)", input("checkMinutes", selected.checkMinutes,
            { type: "number", min: 0, max: 1440, required: true })),
        ], "Сохранить интервал", values => run("objectPolicy", { objectId: selected.id, checkMinutes: Number(values.checkMinutes) })))))),
    (objects().length > 1 || state.objects.some(item => item.archivedAt)) && panel(el("h2", {}, "Управление объектами"),
      objects().length > 1 && !shift() && button("Архивировать этот объект", () => openDialog("Архивировать объект", stack(
        el("p", {}, selected.name), muted("Объект исчезнет из активного обзора. Смены, незавершённые события и история сохранятся. Объект можно восстановить."),
        button("Архивировать", () => run("archiveObject", { objectId: selected.id },
          () => objects().length === 1 ? choose(objects()[0].id) : choose(null)), "primary")))),
      state.objects.filter(item => item.archivedAt).map(item => row(muted(item.name),
        state.settings.objectMode === "multiple" && button("Восстановить объект", () => run("restoreObject", { id: item.id }))))),
    panel(el("h2", {}, "Рабочее пространство"), row(button("Настройки", () => settingsForm()),
      button("Категории и поля", manageCategories),
      reportShift() && button("Сводка смены", () => go("report")))),
    panel(el("h2", {}, "Хранение"), muted(session.capabilities().persistent ?
      "Сохраните копию рабочей папки или выгрузите журнал JSON. Восстановление из JSON создаёт новое поколение в пустой папке." :
      "Демо хранится только до перезагрузки. Используйте искусственные данные."),
      incompleteWrites > 0 && muted("В .miskhub/journal есть незавершённые записи. Они не вошли в данные смены и экспорт. Сохраните копию папки для сверки."),
      row(session.capabilities().persistent && button("Выгрузить журнал JSON", async () => {
        if (busy) return;
        try {
          lockUi(true);
          const backup = await session.exportWorkspace();
          download("miskhub-workspace.json", JSON.stringify(backup, null, 2), "application/json");
          saved();
        } catch (error) { status(error.message, true); }
        finally { lockUi(false); }
      }),
      button("Закрыть пространство", () => openDialog("Закрыть пространство", stack(
        muted(session.capabilities().persistent ? "Папка останется доступна при следующем открытии." : "Данные демо будут удалены из памяти."),
        button("Закрыть пространство", async () => {
          lockUi(true);
          const old = session;
          session = state = null;
          old.close();
          dialog.close();
          remembered = await folderPreference(TOOL_ID).catch(() => undefined);
          lockUi(false);
          status("");
          render();
        }, "primary")))))));
}

function addMenu() {
  if (!shift()) { openShift(); return; }
  openDialog("Добавить в смену", stack(muted(object().name),
    button("Участник", addResource, "primary"), button("Задание", () => taskForm()),
    button("Неидентифицированный визит", () => newTrip())));
}

function render() {
  nav.hidden = !session || !object();
  if (!session) { app.replaceChildren(setup()); return; }
  if (!object()) { app.replaceChildren(objectChooser()); return; }
  const screens = {
    shift: shiftView, resource: resourceView, contacts: contactsView, journal: journalView, other: otherView, report: reportView,
  };
  const labels = [["shift", "Смена"], ["contacts", "Контакты"], ["journal", "Журнал"], ["other", "Ещё"]];
  const activeView = view === "resource" ? "shift" : view === "report" ? "other" : view;
  nav.replaceChildren(el("div", { className: "bottom-inner" },
    labels.map(([key, title]) => button(title, () => { if (!pending) go(key); }, "", { "aria-current": key === activeView ? "page" : null })),
    button("+", addMenu, "add primary", { "aria-label": "Добавить в смену" })));
  app.replaceChildren(pending && !dialog.open ? panel(muted("Есть операция с неподтверждённым сохранением."),
    button("Проверить и повторить", () => execute(pending), "soft")) : document.createDocumentFragment(), screens[view]());
}

window.addEventListener("beforeunload", event => {
  if (busy || pending || dialog.querySelector("form") && dialog.open) {
    event.preventDefault();
    event.returnValue = "";
  }
});

async function start() {
  render();
  if (!folderSupported) return;
  remembered = await folderPreference(TOOL_ID).catch(() => undefined);
  if (!remembered || session || busy) return;
  try {
    if (await remembered.queryPermission({ mode: "readwrite" }) === "granted" && !session && !busy) {
      lockUi(true);
      try { await attach(await localProvider(remembered).openWorkspace(tools)); }
      catch (error) {
        session?.close();
        session = state = null;
        status(error.message, true);
      } finally { lockUi(false); }
    }
  } catch { /* User can reopen the folder from the start screen. */ }
  render();
}

start();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
