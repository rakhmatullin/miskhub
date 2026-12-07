const indexName = "шаблоны-miskhub.json";
const filesName = "Документы MISKHub";
const lockName = "miskhub-templates-v1";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const storedName = /^[0-9a-f-]{36} .+$/u;
const disallowed = /[<>:"/\\|?*\u0000-\u001f]/u;

export function extension(name) {
  return /\.([a-z0-9]{1,12})$/i.exec(name)?.[1].toLowerCase() || "";
}

async function readIndex(folder, initialize = false) {
  let index;
  try {
    index = await folder.getFileHandle(indexName);
  } catch (error) {
    if (initialize && error.name === "NotFoundError") {
      const empty = { schemaVersion: 1, templates: [] };
      await write(folder, indexName, JSON.stringify(empty));
      return empty;
    }
    throw error;
  }
  try {
    const data = JSON.parse(await (await index.getFile()).text());
    if (data?.schemaVersion !== 1 || !Array.isArray(data.templates)) throw new Error();
    const ids = new Set(), names = new Set();
    for (const entry of data.templates) {
      if (!entry || !uuid.test(entry.id) || ids.has(entry.id) ||
          typeof entry.title !== "string" || !entry.title.trim() || entry.title.length > 160 ||
          typeof entry.name !== "string" || !entry.name || disallowed.test(entry.name) ||
          typeof entry.storedName !== "string" || !storedName.test(entry.storedName) ||
          disallowed.test(entry.storedName) || names.has(entry.storedName)) throw new Error();
      ids.add(entry.id);
      names.add(entry.storedName);
    }
    return data;
  } catch {
    throw new Error("Не удалось прочитать список. Проверьте файл «" + indexName + "» в выбранной папке.");
  }
}

async function write(folder, name, content) {
  const handle = await folder.getFileHandle(name, { create: true });
  const writer = await handle.createWritable();
  try {
    await writer.write(content);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}

function safeName(name) {
  const ext = extension(name);
  const suffix = ext ? name.slice(-ext.length - 1) : "";
  const stem = [...name.slice(0, name.length - suffix.length)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "_").trim()]
    .slice(0, 45).join("").replace(/[ .]+$/u, "") || "Документ";
  return stem + suffix;
}

function erase(files, name) {
  return files.removeEntry(name).catch(error => {
    if (error.name !== "NotFoundError") throw error;
  });
}

export function openLibrary(folder) {
  return navigator.locks.request(lockName, async () => {
    await folder.getDirectoryHandle(filesName, { create: true });
    return (await readIndex(folder, true)).templates;
  });
}

export function readLibrary(folder) {
  return navigator.locks.request(lockName, async () => (await readIndex(folder)).templates);
}

export async function readDocument(folder, entry) {
  try {
    const files = await folder.getDirectoryHandle(filesName);
    return await (await files.getFileHandle(entry.storedName)).getFile();
  } catch (error) {
    if (error.name === "NotFoundError") {
      throw new Error("Файл отсутствует в рабочей папке. Восстановите его или замените обновлённой копией.");
    }
    throw error;
  }
}

export function documentPath(folder, entry) {
  return [folder.name, filesName, entry.storedName].join(" / ");
}

export function changeLibrary(folder, change) {
  return navigator.locks.request(lockName, async () => {
    const data = await readIndex(folder);
    const list = data.templates;
    const files = await folder.getDirectoryHandle(filesName);
    const pending = [], obsolete = [];
    async function stage(file, name) {
      const nextName = crypto.randomUUID() + " " + safeName(name);
      pending.push(nextName);
      await write(files, nextName, file);
      return nextName;
    }
    try {
      if (change.type === "add") {
        for (const file of change.files) {
          const name = safeName(file.name);
          const ext = extension(name);
          const title = ext ? name.slice(0, -ext.length - 1) : name;
          const nextName = await stage(file, name);
          list.push({ id: crypto.randomUUID(), title, name, storedName: nextName });
        }
      } else {
        const index = list.findIndex(entry => entry.id === change.entry.id);
        const entry = list[index];
        if (!entry) throw new Error("Шаблон уже удалён в другой вкладке.");
        if (change.type === "move") {
          const next = index + change.offset;
          if (!list[next]) return { list, cleanupFailed: false };
          [list[index], list[next]] = [list[next], entry];
        } else if (change.type === "rename") {
          entry.title = change.title;
        } else if (change.type === "delete") {
          list.splice(index, 1);
          obsolete.push(entry.storedName);
        } else if (change.type === "replace") {
          if (entry.storedName !== change.entry.storedName) {
            throw new Error("Файл уже изменился. Откройте редактирование заново.");
          }
          if (change.original) {
            const current = await readDocument(folder, entry);
            if (current.lastModified !== change.original.lastModified || current.size !== change.original.size) {
              throw new Error("Файл изменился в рабочей папке. Откройте редактирование заново.");
            }
          }
          const nextName = await stage(change.file, entry.name);
          obsolete.push(entry.storedName);
          entry.storedName = nextName;
        }
      }
      await write(folder, indexName, JSON.stringify(data, null, 2) + "\n");
    } catch (error) {
      await Promise.allSettled(pending.map(name => erase(files, name)));
      throw error;
    }
    const cleanup = await Promise.allSettled(obsolete.map(name => erase(files, name)));
    return {
      list,
      cleanupFailed: cleanup.some(result => result.status === "rejected")
    };
  });
}

// IndexedDB stores the directory handle. The index and documents are ordinary files.
export async function rememberedFolder(folder) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("miskhub-templates", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("settings");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("settings", folder ? "readwrite" : "readonly");
      const store = tx.objectStore("settings");
      const request = folder ? store.put(folder, "folder") : store.get("folder");
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
