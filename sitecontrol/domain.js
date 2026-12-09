import { assertStorage, isId } from "../storage/workspace.js";

export const TOOL_ID = "sitecontrol";
export const statuses = Object.freeze({
  expected: "Ожидается", active: "Работает", waiting: "Ждёт", idle: "Простой",
  break: "Перерыв", moving: "В пути", available: "Свободен", completed: "Завершил",
  departed: "Убыл", unknown: "Не подтверждено",
});
const categories = [
  ["crew", "Бригада"], ["loader", "Погрузчик"], ["breaker", "Бетонолом"],
  ["truck", "Самосвал"], ["excavator", "Экскаватор"], ["crane", "Кран"],
  ["contractor", "Подрядчик"], ["security", "Охрана"], ["other", "Прочее"],
];
const done = task => ["verified_done", "cancelled"].includes(task.status);
const activePresence = entry => entry.attendance === "present";
const checkable = entry => ["active", "idle", "available"].includes(entry.status);

export function normalizePhone(input, region = "RU") {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw || raw.length > 80) return null;
  const match = raw.match(/^([+\d() .\-\u00a0\u202f]+?)(?:\s*(?:доб\.?|ext\.?|x|;ext=)\s*(\d{1,8}))?$/i);
  if (!match || /\r|\n/.test(raw)) return null;
  const compact = match[1].replace(/[() .\-\u00a0\u202f]/g, "");
  let number = compact;
  if (region === "RU" && /^[78]\d{10}$/.test(compact)) number = "+7" + compact.slice(1);
  if (region === "RU" && /^\d{10}$/.test(compact)) number = "+7" + compact;
  if (!/^\+[1-9]\d{6,14}$|^\d{2,6}$/.test(number)) return null;
  const extension = match[2] ?? "";
  return { raw, number, extension, dial: number + (extension ? ";ext=" + extension : "") };
}

export function workDate(timestamp, timezone) {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(({type, value}) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function activeShift(state, objectId) {
  return state.shifts.find(row => row.objectId === objectId && row.state === "open");
}

export function carryover(state, objectId) {
  const previous = state.shifts.filter(row => row.objectId === objectId && row.state === "closed")
    .sort((a, b) => b.localWorkDate.localeCompare(a.localWorkDate))[0];
  const resources = state.resources.filter(row => row.objectId === objectId && row.regular && !row.archivedAt &&
    !state.trips.some(trip => trip.resourceId === row.id && !trip.departedAt));
  const tasks = previous ? state.tasks.filter(row => row.shiftId === previous.id && !done(row)) : [];
  return { resources, tasks };
}

export function dueAt(state, entry) {
  const resource = state.resources.find(row => row.id === entry.resourceId);
  const object = state.objects.find(row => row.id === entry.objectId);
  const anchor = [entry.lastCheckAt, entry.checkStartedAt].filter(Boolean).sort().at(-1);
  if (!anchor || !activePresence(entry) || !checkable(entry) || !resource.regular || !object.checkMinutes) return null;
  return new Date(Date.parse(anchor) + object.checkMinutes * 60000).toISOString();
}

export function contactsFor(state, resourceId) {
  return state.assignments.filter(row => row.resourceId === resourceId && !row.endedAt)
    .map(row => ({
      ...row,
      person: state.people.find(person => person.id === row.personId),
      phone: state.phones.find(phone => phone.id === row.phoneId),
    })).sort((a, b) => Number(b.primary) - Number(a.primary));
}

export function closeWarnings(state, shiftId) {
  return {
    tasks: state.tasks.filter(row => row.shiftId === shiftId && !done(row)).length,
    trips: state.trips.filter(row => row.shiftId === shiftId && !row.departedAt).length,
    intervals: state.downtimes.filter(row => row.shiftId === shiftId && !row.endAt).length,
  };
}

function initial() {
  return {
    settings: { objectMode: "single", defaultObjectId: null, engineer: "", phone: "", country: "RU" },
    objects: [], locations: [], shifts: [], resources: [], enrollments: [],
    people: [], phones: [], assignments: [], tasks: [], trips: [], downtimes: [], events: [],
    categories: categories.map(([id, name]) => ({ id, name, trips: id === "truck", fields: [] })),
  };
}

const check = (condition, message) => assertStorage(condition, "VALIDATION", message);

function text(value, max, required = false) {
  check(value === undefined || typeof value === "string", "Ожидался текст.");
  const clean = (value ?? "").trim();
  check(clean.length <= max && (!required || clean.length > 0) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(clean),
    required ? `Введите текст до ${max} символов.` : `Допустимо до ${max} символов.`);
  return clean;
}

function byId(rows, id, label) {
  const row = rows.find(item => item.id === id);
  check(row, `${label} недоступен или больше не существует.`);
  return row;
}

function create(rows, id, fields) {
  check(isId(id) && !rows.some(row => row.id === id), "Некорректный или уже занятый идентификатор.");
  const row = { id, ...fields };
  rows.push(row);
  return row;
}

function boundedInteger(value, min, max, label) {
  check(Number.isInteger(value) && value >= min && value <= max, label);
  return value;
}

function list(value) {
  check(Array.isArray(value) && value.length <= 1000 && new Set(value).size === value.length, "Некорректный список.");
  return value;
}

function verifyDate(value) {
  check(typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value,
  "Укажите действительную рабочую дату.");
  return value;
}

function checkTimezone(value) {
  const timezone = text(value, 80, true);
  try { workDate(0, timezone); }
  catch { check(false, "Укажите существующий часовой пояс IANA, например Europe/Moscow."); }
  return timezone;
}

function enroll(state, resource, shift, id, now) {
  check(resource.objectId === shift.objectId && !resource.archivedAt, "Ресурс недоступен на этом объекте.");
  check(!state.enrollments.some(row => row.shiftId === shift.id && row.resourceId === resource.id),
    "Ресурс уже включён в эту смену.");
  return create(state.enrollments, id, {
    resourceId: resource.id, shiftId: shift.id, objectId: shift.objectId,
    status: "expected", attendance: "unconfirmed", statusAt: now,
    statusSource: "План смены", lastCheckAt: null, checkStartedAt: null,
  });
}

function updateStatus(state, entry, status, now, source, reason) {
  check(Object.hasOwn(statuses, status), "Неизвестный статус.");
  const previous = entry.status;
  const downtime = state.downtimes.find(row => row.enrollmentId === entry.id && !row.endAt);
  if (status === "idle" && !downtime) {
    state.downtimes.push({ enrollmentId: entry.id, shiftId: entry.shiftId, startAt: now, reason, source, endAt: null });
  }
  if (status !== "idle" && downtime) {
    check(now >= downtime.startAt, "Окончание простоя раньше начала.");
    downtime.endAt = now;
  }
  if (status === "departed") entry.attendance = "departed";
  if (!checkable(entry)) entry.checkStartedAt = now;
  Object.assign(entry, { status, statusAt: now, statusSource: source, reason });
  return { previous, status };
}

function assignContact(state, context) {
  const { p, now, entry, resource } = context;
  const phone = normalizePhone(p.phone, state.settings.country);
  check(phone, "Введите один номер с кодом страны или короткий служебный номер.");
  const matches = state.phones.filter(row => row.dial === phone.dial);
  let selected;
  if (p.existingPhoneId) {
    selected = byId(matches, p.existingPhoneId, "Совпадение");
  } else {
    check(!matches.length || (p.separate === true && text(p.separateReason, 200, true)),
      "Номер уже есть в справочнике. Выберите контакт или явно создайте отдельный.");
    const person = create(state.people, p.personId, { name: text(p.name, 120), createdAt: now });
    selected = create(state.phones, p.phoneId, { ...phone, personId: person.id, source: "Ввод инженером" });
  }
  if (!resource) return { label: "Добавлен контакт", entityId: selected.personId };
  const existing = state.assignments.filter(row => row.resourceId === resource.id && !row.endedAt);
  check(!existing.some(row => row.phoneId === selected.id), "Этот номер уже привязан к карточке.");
  const primary = !existing.length || p.primary === true;
  if (primary) existing.forEach(row => { row.primary = false; });
  create(state.assignments, p.assignmentId, {
    resourceId: resource.id, personId: selected.personId, phoneId: selected.id, primary,
    enrolledAt: now, nameAtAssignment: byId(state.people, selected.personId, "Контакт").name,
    phoneAtAssignment: selected.dial, shiftId: entry.shiftId,
  });
  return { label: "Контакт привязан", entityId: resource.id };
}

const handlers = {
  createObject(state, { p, now }) {
    check(state.settings.objectMode === "multiple" || !state.objects.some(row => !row.archivedAt), "Включите режим нескольких объектов.");
    const object = create(state.objects, p.id, {
      name: text(p.name, 120, true), timezone: checkTimezone(p.timezone), checkMinutes: 60, createdAt: now,
    });
    if (!state.settings.defaultObjectId) state.settings.defaultObjectId = object.id;
    if (state.objects.length === 1) {
      if (p.objectMode) handlers.settings(state, { p: { ...p, country: "RU" } });
    }
    return { label: "Создан объект", objectId: object.id };
  },
  settings(state, { p }) {
    check(["single", "multiple"].includes(p.objectMode), "Неизвестный режим объектов.");
    check(p.objectMode !== "single" || state.objects.filter(row => !row.archivedAt).length < 2,
      "Есть несколько активных объектов. Оставьте режим нескольких объектов.");
    check(["RU", "INT"].includes(p.country), "Неизвестный формат местных номеров.");
    const phone = text(p.phone, 80);
    check(!phone || normalizePhone(phone, p.country), "Некорректный номер инженера.");
    Object.assign(state.settings, { objectMode: p.objectMode, engineer: text(p.engineer, 120), phone, country: p.country });
    return { label: "Настройки обновлены" };
  },
  archiveObject(state, { object, now }) {
    check(!activeShift(state, object.id), "Сначала закройте открытую смену.");
    check(state.objects.some(row => row.id !== object.id && !row.archivedAt), "Оставьте хотя бы один активный объект.");
    object.archivedAt = now;
    if (state.settings.defaultObjectId === object.id) {
      state.settings.defaultObjectId = state.objects.find(row => !row.archivedAt).id;
    }
    return { label: "Объект архивирован" };
  },
  restoreObject(state, { p }) {
    const object = byId(state.objects, p.id, "Объект");
    check(object.archivedAt, "Объект уже активен.");
    check(state.settings.objectMode === "multiple", "Для восстановления включите режим нескольких объектов.");
    object.archivedAt = null;
    return { label: "Объект восстановлен", objectId: object.id };
  },
  objectPolicy(_state, { p, object }) {
    object.checkMinutes = boundedInteger(p.checkMinutes, 0, 1440, "Интервал должен быть от 0 до 1440 минут.");
    return { label: "Изменён интервал проверки" };
  },
  addLocation(state, { p, object }) {
    const parent = p.parentId ? byId(state.locations, p.parentId, "Участок") : null;
    check(!parent || parent.objectId === object.id, "Участок относится к другому объекту.");
    create(state.locations, p.id, { objectId: object.id, parentId: parent?.id ?? null, name: text(p.name, 100, true) });
    return { label: "Создан участок" };
  },
  saveCategory(state, { p }) {
    const name = text(p.name, 80, true);
    const category = state.categories.find(row => row.id === p.id);
    if (category) {
      category.name = name;
      category.archived = p.archived === true;
    } else {
      create(state.categories, p.id, { name, trips: p.trips === true, fields: [] });
    }
    return { label: "Изменён справочник категорий" };
  },
  addField(state, { p }) {
    const category = byId(state.categories, p.categoryId, "Категория");
    check(["text", "number", "flag"].includes(p.type), "Неизвестный тип поля.");
    create(category.fields, p.id, { name: text(p.name, 80, true), type: p.type });
    return { label: "Добавлено поле категории" };
  },
  openShift(state, { p, object, now }) {
    check(!activeShift(state, object.id), "На объекте уже есть открытая смена.");
    const localWorkDate = verifyDate(p.date || workDate(now, object.timezone));
    check(!state.shifts.some(row => row.objectId === object.id && row.localWorkDate === localWorkDate),
      "Смена на эту рабочую дату уже создана.");
    const shift = create(state.shifts, p.id, {
      objectId: object.id, localWorkDate, timezone: object.timezone, openedAt: now, state: "open",
    });
    const suggestions = carryover(state, object.id);
    const continued = new Map();
    for (const row of list(p.resources)) {
      const resource = byId(suggestions.resources, row.resourceId, "Регулярный ресурс");
      continued.set(resource.id, enroll(state, resource, shift, row.id, now).id);
    }
    for (const id of list(p.tasks)) {
      const task = byId(suggestions.tasks, id, "Незавершённое задание");
      task.enrollmentId = continued.get(task.resourceId) ?? null;
      task.resourceId = task.enrollmentId ? task.resourceId : null;
      task.shiftId = shift.id;
      task.history.push({ on: now, shiftId: shift.id, status: task.status, enrollmentId: task.enrollmentId });
    }
    return { label: "Смена открыта", shiftId: shift.id };
  },
  closeShift(state, { p, shift, now }) {
    check(now >= shift.openedAt, "Время закрытия раньше открытия.");
    const unresolved = closeWarnings(state, shift.id);
    check(!Object.values(unresolved).some(Boolean) || p.keepOpen === true,
      "Подтвердите сохранение незавершённых работ и открытых интервалов.");
    Object.assign(shift, { closedAt: now, state: "closed", unresolved });
    return { label: "Смена закрыта" };
  },
  addResource(state, { p, object, shift, now }) {
    const category = byId(state.categories, p.categoryId, "Категория");
    check(!category.archived, "Категория архивирована.");
    const sequence = state.resources.filter(row => row.objectId === object.id && row.categoryId === category.id).length + 1;
    const resource = create(state.resources, p.resourceId, {
      objectId: object.id, categoryId: category.id, name: text(p.name, 120) || `${category.name} №${sequence}`,
      plate: text(p.plate, 24), regular: p.regular === true, values: {},
    });
    enroll(state, resource, shift, p.id, now);
    return { label: "Добавлен участник", entityId: resource.id };
  },
  enrollResource(state, { p, shift, now }) {
    const resource = byId(state.resources, p.resourceId, "Ресурс");
    enroll(state, resource, shift, p.id, now);
    return { label: "Добавлен участник из справочника", entityId: resource.id };
  },
  resourceDetails(state, { p, object, resource, entry }) {
    const location = p.locationId ? byId(state.locations, p.locationId, "Участок") : null;
    check(!location || location.objectId === object.id, "Участок относится к другому объекту.");
    const category = byId(state.categories, resource.categoryId, "Категория");
    for (const field of category.fields) {
      if (!Object.hasOwn(p.values, field.id)) continue;
      const value = p.values[field.id];
      if (value === "") delete resource.values[field.id];
      else if (field.type === "text") resource.values[field.id] = text(value, 250);
      else if (field.type === "flag") {
        check(typeof value === "boolean", "Некорректное значение флага.");
        resource.values[field.id] = value;
      } else {
        check(typeof value === "number" && Number.isFinite(value), "Ожидалось число.");
        resource.values[field.id] = value;
      }
    }
    resource.name = text(p.name, 120, true);
    resource.organization = text(p.organization, 120);
    resource.regular = p.regular === true;
    resource.plate = text(p.plate, 24);
    entry.locationId = location?.id ?? null;
    return { label: "Карточка обновлена", entityId: resource.id };
  },
  recordArrival(state, { entry, resource, now }) {
    check(!activePresence(entry), "Прибытие уже подтверждено.");
    entry.attendance = "present";
    entry.arrivedAt = now;
    updateStatus(state, entry, "available", now, "Подтверждение инженера", "");
    return { label: "Прибытие подтверждено", entityId: resource.id };
  },
  changeStatus(state, { p, entry, resource, now }) {
    const source = p.source === "reported" ? "Со слов участника" : "Наблюдение инженера";
    const reason = text(p.reason, 250);
    const detail = updateStatus(state, entry, p.status, now, source, reason);
    return { label: `Статус · ${statuses[p.status]}`, entityId: resource.id, detail: { ...detail, source, reason } };
  },
  recordChecks(state, { p, shift, now }) {
    const ids = list(p.ids);
    check(ids.length > 0, "Выберите участников для проверки.");
    for (const id of ids) {
      const entry = byId(state.enrollments, id, "Участие");
      check(entry.shiftId === shift.id && entry.attendance === "present", "Проверка доступна для прибывших участников этой смены.");
      check(now >= (entry.lastCheckAt ?? entry.arrivedAt), "Время проверки раньше последнего наблюдения.");
      entry.lastCheckAt = now;
    }
    return { label: `Подтверждена проверка · ${ids.length}`, detail: { ids, source: "Личный обход инженера" } };
  },
  assignContact,
  createTask(state, { p, shift, object, entry, resource, now }) {
    const task = create(state.tasks, p.id, {
      objectId: object.id, shiftId: shift.id, resourceId: resource?.id ?? null, enrollmentId: entry?.id ?? null,
      description: text(p.description, 1000, true), status: entry ? "assigned" : "planned",
      history: [{ on: now, shiftId: shift.id, enrollmentId: entry?.id ?? null }],
    });
    return { label: "Добавлено задание", entityId: task.id };
  },
  setTask(state, { p, shift, entry, resource, now }) {
    const task = byId(state.tasks, p.id, "Задание");
    check(task.shiftId === shift.id && !done(task), "Задание закрыто или находится в другой смене.");
    check(["planned", "assigned", "in_progress", "blocked", "verified_done", "cancelled"].includes(p.status),
      "Неизвестный статус задания.");
    if (p.reassign === true) {
      task.enrollmentId = entry?.id ?? null;
      task.resourceId = resource?.id ?? null;
    }
    task.status = p.status;
    task.history.push({ on: now, shiftId: shift.id, status: task.status, enrollmentId: task.enrollmentId });
    return { label: "Задание обновлено", entityId: task.id, detail: { status: task.status } };
  },
  recordTrip(state, { p, shift, object, entry, resource, now }) {
    check(!resource || byId(state.categories, resource.categoryId, "Категория").trips, "Для этой категории рейсы отключены.");
    check(!resource || !state.trips.some(row => row.resourceId === resource.id && !row.departedAt),
      "У этой машины уже открыт визит.");
    const trip = create(state.trips, p.id, {
      objectId: object.id, shiftId: shift.id, resourceId: resource?.id ?? null,
      enrollmentId: entry?.id ?? null, arrivedAt: now, cargo: text(p.cargo, 160), departedAt: null,
    });
    if (entry && !activePresence(entry)) {
      entry.attendance = "present";
      entry.arrivedAt = now;
      updateStatus(state, entry, "available", now, "Прибытие отмечено инженером", "");
    }
    return { label: "Зафиксирован приезд", entityId: trip.id };
  },
  departTrip(state, { p, shift, now }) {
    const trip = byId(state.trips, p.id, "Рейс");
    check(trip.shiftId === shift.id && !trip.departedAt && now >= trip.arrivedAt, "Выезд для этого визита уже сохранён или недоступен.");
    trip.departedAt = now;
    if (trip.enrollmentId) {
      const entry = byId(state.enrollments, trip.enrollmentId, "Участие");
      updateStatus(state, entry, "departed", now, "Выезд отмечен инженером", "");
    }
    return { label: "Зафиксирован выезд", entityId: trip.id };
  },
};

const needsObject = new Set(["objectPolicy", "addLocation", "openShift", "archiveObject"]);
const needsShift = new Set([
  "closeShift", "addResource", "enrollResource", "resourceDetails", "recordArrival", "changeStatus",
  "recordChecks", "createTask", "setTask", "recordTrip", "departTrip",
]);
const needsEntry = new Set(["resourceDetails", "recordArrival", "changeStatus"]);

function apply(state, operation) {
  const { type, payload: p, recordedAt: now, operationId } = operation;
  check(Object.hasOwn(handlers, type) && p && typeof p === "object" && !Array.isArray(p), "Неизвестная команда SiteControl.");
  const object = p.objectId ? byId(state.objects, p.objectId, "Объект") : null;
  check(!object?.archivedAt, "Объект находится в архиве.");
  const shift = p.shiftId ? byId(state.shifts, p.shiftId, "Смена") : null;
  const entry = p.enrollmentId ? byId(state.enrollments, p.enrollmentId, "Участие") : null;
  const resource = entry ? byId(state.resources, entry.resourceId, "Ресурс") : null;
  check((!needsObject.has(type) || object) && (!needsShift.has(type) || shift) && (!needsEntry.has(type) || entry) &&
    (!shift || (object && shift.objectId === object.id && shift.state === "open")) &&
    (!entry || (shift && entry.shiftId === shift.id && resource.objectId === object.id)),
  "Проверьте объект, открытую смену и выбранного участника.");
  check(!shift || now >= shift.openedAt, "Время операции раньше открытия смены.");
  const event = handlers[type](state, { p, now, object, shift, entry, resource });
  state.events.push({
    id: operationId, at: now, actor: state.settings.engineer || "Локальный инженер",
    type, objectId: object?.id ?? null, shiftId: shift?.id ?? null, ...event,
  });
}

export const sitecontrol = Object.freeze({ initial, apply });
