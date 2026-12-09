import { WorkspaceSession, assertStorage, checksum, newManifest, validateManifest } from "./workspace.js";

const metadata = ".miskhub";
const manifestName = "workspace.json";
const markerPattern = /^\d{12}\.json$/;
const entryPattern = /^[0-9a-f-]{36}\.json$/;
const shaPattern = /^[0-9a-f]{64}$/;
const lockOptions = { mode: "exclusive" };

async function fileText(dir, name, optional = false) {
  try {
    return (await (await dir.getFileHandle(name)).getFile()).text();
  } catch (error) {
    if (optional && error.name === "NotFoundError") return null;
    throw error;
  }
}

function parse(raw) {
  try { return JSON.parse(raw); }
  catch { assertStorage(false, "JOURNAL", "Не удалось прочитать файл журнала. Проверьте резервную копию."); }
}

async function writeVerified(dir, name, text) {
  assertStorage(await fileText(dir, name, true) === null, "EXISTS", "Файл рабочего пространства уже существует.");
  const handle = await dir.getFileHandle(name, { create: true });
  const writer = await handle.createWritable();
  try {
    await writer.write(text);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
  assertStorage(await fileText(dir, name) === text, "VERIFY", "Записанный файл не прошёл контрольное чтение.");
}

async function appendVerified(journalDir, commitsDir, sequence, entry) {
  const file = `${crypto.randomUUID()}.json`;
  const body = JSON.stringify(entry);
  const hash = await checksum(body);
  await writeVerified(journalDir, file, body);
  const markerName = `${String(sequence).padStart(12, "0")}.json`;
  await writeVerified(commitsDir, markerName, JSON.stringify({ sequence, file, hash }));
  return hash;
}

export async function inspectBackup(backup, tools) {
  const manifest = validateManifest(backup?.manifest);
  assertStorage(backup.kind === "miskhub-workspace" && Array.isArray(backup.journal),
    "FORMAT", "Выберите JSON-журнал MISKHub.");
  let previous = null;
  for (const row of backup.journal) {
    const { hash, ...entry } = row ?? {};
    assertStorage(shaPattern.test(hash) && entry.previous === previous &&
      await checksum(JSON.stringify(entry)) === hash,
    "JOURNAL", "Контрольные суммы резервного журнала не совпадают.");
    previous = hash;
  }
  const source = new WorkspaceSession({
    lock: (_manifest, action) => action(),
    read: async () => backup.journal,
  }, manifest, tools);
  // Replay validates scope, command schemas, sequences and domain references before any write.
  await source.exportWorkspace();
  return { workspaceId: manifest.id, operations: backup.journal.length };
}

export async function restoreWorkspace(folder, backup, tools, locks = globalThis.navigator?.locks) {
  assertStorage(locks, "LOCKS", "Для восстановления требуется браузер с Web Locks.");
  const source = structuredClone(backup);
  await inspectBackup(source, tools);
  await locks.request("miskhub:workspace-open", lockOptions, async () => {
    for await (const _ of folder.keys()) {
      assertStorage(false, "EXISTS", "Для восстановления нужна новая пустая папка.");
    }
    const manifest = { ...source.manifest, generation: crypto.randomUUID() };
    const dir = await folder.getDirectoryHandle(metadata, { create: true });
    const journalDir = await dir.getDirectoryHandle("journal", { create: true });
    const commitsDir = await dir.getDirectoryHandle("commits", { create: true });
    let previous = null;
    for (const [index, row] of source.journal.entries()) {
      const entry = { previous, operation: { ...row.operation, generation: manifest.generation } };
      previous = await appendVerified(journalDir, commitsDir, index + 1, entry);
    }
    // A folder without a manifest cannot be opened, including after interrupted restoration.
    await writeVerified(dir, manifestName, JSON.stringify(manifest));
  });
  return localProvider(folder, locks).openWorkspace(tools);
}

export function localProvider(folder, locks = globalThis.navigator?.locks) {
  assertStorage(locks, "LOCKS", "Для безопасной работы с папкой требуется браузер с Web Locks.");
  return {
    async openWorkspace(tools, { create = false } = {}) {
      return locks.request("miskhub:workspace-open", lockOptions, async () => {
        let dir;
        try {
          dir = await folder.getDirectoryHandle(metadata, { create });
        } catch (error) {
          if (error.name !== "NotFoundError") throw error;
          assertStorage(false, "MISSING", "В выбранной папке нет рабочего пространства MISKHub.");
        }
        let raw = await fileText(dir, manifestName, true);
        let journalDir, commitsDir;
        if (raw === null) {
          assertStorage(create, "MISSING", "В выбранной папке нет рабочего пространства MISKHub.");
          for await (const _ of dir.keys()) {
            assertStorage(false, "INCOMPLETE", "Папка .miskhub уже содержит данные. Выберите другую папку или восстановите копию.");
          }
          raw = JSON.stringify(newManifest());
          await writeVerified(dir, manifestName, raw);
          await dir.getDirectoryHandle("journal", { create: true });
          await dir.getDirectoryHandle("commits", { create: true });
        }
        const manifest = validateManifest(parse(raw));
        journalDir = await dir.getDirectoryHandle("journal");
        commitsDir = await dir.getDirectoryHandle("commits");
        let confirmedFiles = new Set();
        const backend = {
          capabilities: Object.freeze({ mode: "local", persistent: true, sync: false }),
          lock: (_manifest, action) => locks.request(`miskhub:${manifest.id}`, lockOptions, action),
          async read() {
            assertStorage(await fileText(dir, manifestName) === raw, "MANIFEST_CHANGED",
              "Паспорт рабочего пространства изменился. Откройте папку заново.");
            const names = [];
            for await (const name of commitsDir.keys()) {
              assertStorage(markerPattern.test(name), "JOURNAL", "В каталоге фиксации обнаружен неизвестный файл.");
              names.push(name);
            }
            names.sort();
            const journal = [];
            const verifiedFiles = new Set();
            for (const [index, name] of names.entries()) {
              assertStorage(Number(name.slice(0, -5)) === index + 1, "JOURNAL", "В журнале отсутствует подтверждённая операция.");
              const marker = parse(await fileText(commitsDir, name));
              assertStorage(marker?.sequence === index + 1 && entryPattern.test(marker.file) && shaPattern.test(marker.hash),
                "JOURNAL", "Повреждён маркер операции.");
              const body = await fileText(journalDir, marker.file);
              assertStorage(await checksum(body) === marker.hash, "JOURNAL", "Контрольная сумма операции не совпадает.");
              const entry = parse(body);
              assertStorage(entry?.previous === (journal.at(-1)?.hash ?? null), "JOURNAL", "Нарушена цепочка журнала.");
              journal.push({ ...entry, hash: marker.hash });
              verifiedFiles.add(marker.file);
            }
            confirmedFiles = verifiedFiles;
            return journal;
          },
          async incomplete(seen) {
            let count = 0;
            for await (const name of journalDir.keys()) {
              if (confirmedFiles.has(name)) continue;
              try {
                const entry = parse(await fileText(journalDir, name));
                if (seen.has(entry.operation?.operationId)) continue;
              } catch { /* Partial entries remain available in the folder for diagnosis. */ }
              count += 1;
            }
            return count;
          },
          async append(_manifest, sequence, entry) {
            return appendVerified(journalDir, commitsDir, sequence, entry);
          },
        };
        return new WorkspaceSession(backend, manifest, tools);
      });
    },
  };
}
