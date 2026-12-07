import {
  changeLibrary, documentPath, extension, openLibrary, readDocument, readLibrary, rememberedFolder
} from "./templates-store.js";
import { editableText, makePreview } from "./templates-preview.js";

const el = id => document.getElementById(id);
const dialog = el("document-dialog"), form = el("document-form"), list = el("template-list");
const pick = el("pick-folder"), reopen = el("reopen-folder"), add = el("add-files");
const uploads = el("uploads"), replacement = el("replacement");
const permission = { mode: "readwrite" };
const supported = typeof showDirectoryPicker === "function" && Boolean(navigator.locks);
const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("miskhub-templates-v1") : null;
const documentActions = { view: "Просмотреть", download: "Скачать", edit: "Редактировать",
  rename: "Переименовать", delete: "Удалить", up: "Переместить выше", down: "Переместить ниже" };
let folder, remembered, entries = [], busy = false, current, focusBack;

function status(target, message = "", error = false) {
  target.hidden = !message;
  target.textContent = message;
  target.toggleAttribute("data-error", error);
}

function controls() {
  pick.disabled = !supported || busy;
  reopen.hidden = !remembered || Boolean(folder);
  reopen.disabled = !supported || busy;
  add.disabled = !folder || busy;
  el("save-edit").disabled = busy || (current?.action === "replace" && !replacement.files.length);
}

function render() {
  const count = el("folder-count");
  count.hidden = !folder;
  count.textContent = "Шаблонов: " + entries.length;
  el("folder-name").textContent = folder ? folder.name : "Папка не выбрана";
  el("library-empty").hidden = entries.length > 0;
  el("empty-heading").textContent = folder ? "Здесь пока нет шаблонов" : "Откройте рабочую папку";
  if (folder) el("empty-description").textContent = "Нажмите «Добавить файлы» и выберите документы с компьютера.";
  const rows = new DocumentFragment();
  entries.forEach((entry, index) => {
    const row = el("template-row").content.firstElementChild.cloneNode(true);
    row.dataset.id = entry.id;
    row.querySelector(".file-extension").textContent = extension(entry.name).toUpperCase() || "ФАЙЛ";
    row.querySelector(".file-name").textContent = entry.name;
    row.querySelector(".file-title").textContent = entry.title;
    for (const button of row.querySelectorAll("button")) {
      button.setAttribute("aria-label", documentActions[button.dataset.action] + " «" + entry.title + "»");
    }
    row.querySelector('[data-action="up"]').disabled = index === 0;
    row.querySelector('[data-action="down"]').disabled = index === entries.length - 1;
    rows.append(row);
  });
  list.replaceChildren(rows);
  controls();
}

async function run(action, target = el("library-status")) {
  if (busy) return;
  busy = true;
  controls();
  status(target);
  try {
    await action();
  } catch (error) {
    if (error.name !== "AbortError") status(target, error.message || "Не удалось выполнить операцию.", true);
  } finally {
    busy = false;
    controls();
  }
}

async function useFolder(next) {
  const saved = await openLibrary(next);
  folder = remembered = next;
  entries = saved;
  render();
  try {
    await rememberedFolder(next);
  } catch {
    status(el("library-status"), "После перезагрузки браузера выберите эту папку снова.");
  }
}

function syncFolder() {
  if (!folder || busy) return;
  run(async () => {
    const latest = await readLibrary(folder);
    if (JSON.stringify(latest) !== JSON.stringify(entries)) {
      entries = latest;
      render();
    }
  });
}

function download(file, name) {
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function focusEntry(id, action) {
  const row = list.querySelector('[data-id="' + id + '"]');
  const button = row?.querySelector('[data-action="' + action + '"]');
  (button && !button.disabled ? button : row?.querySelector(".file-title") || add).focus();
}

async function save(change, success) {
  const result = await changeLibrary(folder, change);
  entries = result.list;
  render();
  channel?.postMessage("changed");
  status(el("library-status"), result.cleanupFailed
    ? success + " Старую копию не удалось удалить из папки «Документы MISKHub»."
    : success, result.cleanupFailed);
}

function showDialog(action, entry) {
  current = { action, entry, controller: new AbortController() };
  el("document-title").textContent = documentActions[action] + " · " + entry.title;
  el("new-title").value = "";
  el("document-text").value = "";
  replacement.value = "";
  form.hidden = action === "view";
  el("preview").hidden = action !== "view";
  for (const field of ["rename", "text", "replace", "delete"]) el(field + "-field").hidden = true;
  const submit = el("save-edit");
  submit.textContent = action === "delete" ? "Удалить" : "Сохранить";
  submit.classList.toggle("danger", action === "delete");
  status(el("dialog-status"));
  dialog.showModal();
  controls();
  return current;
}

function view(entry) {
  const { controller: { signal } } = showDialog("view", entry);
  const preview = el("preview"), message = el("dialog-status");
  status(message, "Загружаем предпросмотр…");
  (async () => {
    const file = await readDocument(folder, entry);
    const content = await makePreview(file, extension(entry.name), signal, error => status(message, error.message, true));
    signal.throwIfAborted();
    preview.replaceChildren(content);
    status(message);
  })().catch(error => {
    if (!signal.aborted) status(message, error.message || "Не удалось открыть предпросмотр.", true);
  });
}

function edit(entry) {
  const editing = showDialog("edit", entry);
  const signal = editing.controller.signal;
  const ext = extension(entry.name);
  form.hidden = true;
  status(el("dialog-status"), "Открываем файл…");
  (async () => {
    const file = await readDocument(folder, entry);
    const text = await editableText(file, ext);
    signal.throwIfAborted();
    if (text) {
      editing.action = "text";
      editing.text = text;
      el("document-text").value = text.value;
      el("text-field").hidden = false;
    }
    return file;
  })().then(file => finish(file), error => {
    if (!signal.aborted) finish(null, error.message);
  });
  function finish(file, message = "") {
    if (signal.aborted) return;
    editing.original = file;
    if (editing.action === "edit") {
      editing.action = "replace";
      el("edit-instructions").textContent = "Откройте копию в редакторе и выберите обновлённый файл. " +
        "Файл также можно открыть в редакторе по пути «" + documentPath(folder, entry) + "».";
      el("replace-field").hidden = false;
      replacement.accept = ext ? "." + ext : "";
      el("download-edit").disabled = !file;
      el("download-edit").onclick = () => { if (file) download(file, entry.name); };
    }
    form.hidden = false;
    status(el("dialog-status"), message, Boolean(message));
    controls();
    el(editing.action === "text" ? "document-text" : "replacement").focus();
  }
}

pick.onclick = () => run(async () => {
  await useFolder(await showDirectoryPicker({ ...permission, id: "miskhub-templates" }));
});
reopen.onclick = () => run(async () => {
  if (await remembered.requestPermission(permission) !== "granted") throw new Error("Разрешите запись в выбранную папку.");
  await useFolder(remembered);
});
add.onclick = () => uploads.click();
uploads.onchange = () => {
  const files = Array.from(uploads.files);
  uploads.value = "";
  if (files.length) run(() => save({ type: "add", files }, "Добавлено файлов: " + files.length + "."));
};
replacement.onchange = controls;

list.onclick = event => {
  const button = event.target.closest("button[data-action]");
  if (!button || !folder || busy) return;
  const entry = entries.find(item => item.id === button.closest(".template-row").dataset.id);
  if (!entry) return;
  const { action } = button.dataset;
  focusBack = { id: entry.id, action };
  if (action === "view") view(entry);
  else if (action === "edit") edit(entry);
  else if (action === "rename") {
    showDialog(action, entry);
    const input = el("new-title");
    input.value = entry.title;
    el("rename-field").hidden = false;
    input.focus();
    input.select();
  } else if (action === "delete") {
    showDialog(action, entry);
    el("delete-field").hidden = false;
    el("cancel-edit").focus();
  } else if (action === "download") {
    run(async () => download(await readDocument(folder, entry), entry.name));
  } else {
    run(async () => {
      await save({ type: "move", entry, offset: action === "up" ? -1 : 1 }, "Порядок сохранён.");
      focusEntry(entry.id, action);
    });
  }
};

el("close-dialog").onclick = el("cancel-edit").onclick = () => { if (!busy) dialog.close(); };
dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
dialog.addEventListener("close", () => {
  current?.controller.abort();
  current = null;
  el("preview").replaceChildren();
  el("download-edit").onclick = null;
  el("document-text").value = "";
  replacement.value = "";
  if (focusBack) focusEntry(focusBack.id, focusBack.action);
});

form.onsubmit = event => {
  event.preventDefault();
  if (!current) return;
  const { action, entry, text, original } = current;
  run(async () => {
    if (action === "rename") {
      const title = el("new-title").value.trim();
      if (!title) throw new Error("Введите название шаблона.");
      await save({ type: "rename", entry, title }, "Название сохранено.");
    } else if (action === "delete") {
      await save({ type: "delete", entry }, "Шаблон удалён.");
    } else if (action === "text") {
      const content = el("document-text").value.replace(/\n/g, text.newline);
      const file = new Blob([text.bom ? "\ufeff" : "", content]);
      await save({ type: "replace", entry, file, original }, "Изменения сохранены.");
    } else if (action === "replace") {
      const file = replacement.files[0];
      if (!file || extension(file.name) !== extension(entry.name)) {
        throw new Error("Выберите обновлённый файл того же формата.");
      }
      await save({ type: "replace", entry, file, original }, "Файл обновлён.");
    } else {
      return;
    }
    dialog.close();
  }, el("dialog-status"));
};

channel?.addEventListener("message", syncFolder);
window.addEventListener("focus", syncFolder);
controls();
if (supported) {
  run(async () => {
    remembered = await rememberedFolder();
    if (remembered && await remembered.queryPermission(permission) === "granted") await useFolder(remembered);
  });
} else {
  status(el("library-status"), "Для доступа к папке откройте MISKHub по HTTPS в актуальном Chrome или Edge.", true);
}
