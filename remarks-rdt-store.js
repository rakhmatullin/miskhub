const RemarkRdtStore = (() => {
  const settingsFile = "настройки-рдт.json";
  const registryFile = "данные-экзон.json";
  const historyFile = "история-отправок.json";
  const prescriptionDir = "Предписания";
  const record = value => value && typeof value === "object" && !Array.isArray(value);
  const numericKey = key => Number.isSafeInteger(Number(key)) && String(Number(key)) === key;
  const fileKey = /^[a-f0-9]{32}$/;
  const stringFields = value => record(value) && Object.values(value).every(item => typeof item === "string");
  const historyStates = ["pending", "sent", "partial", "failed"];
  const specs = {
    [historyFile]: {
      empty: () => ({schemaVersion: 1, entries: []}),
      valid: data => Array.isArray(data.entries) && data.entries.every(entry =>
        stringFields(entry) && /^[a-f0-9-]{36}$/.test(entry.id) && numericKey(entry.number) &&
        historyStates.includes(entry.state) && Number.isFinite(Date.parse(entry.createdAt)))
    },
    [settingsFile]: {
      empty: () => ({schemaVersion: 1, people: {}, mail: {}}),
      valid: data => record(data.people) && Object.entries(data.people).every(([key, value]) =>
        /^[a-f0-9-]{36}$/.test(key) && stringFields(value)) && stringFields(data.mail) && (data.common === undefined || stringFields(data.common))
    },
    [registryFile]: {
      empty: () => ({schemaVersion: 1, remarks: {}}),
      valid: data => record(data.remarks) && Object.entries(data.remarks).every(([n, value]) =>
        numericKey(n) && record(value) && stringFields(value.fields) && record(value.files) &&
        Object.entries(value.files).every(([key, file]) => fileKey.test(key) && stringFields(file) && file.name?.length))
    }
  };

  async function read(folder, name) {
    let handle;
    try {
      handle = await folder.getFileHandle(name);
    } catch (error) {
      if (error.name === "NotFoundError") return specs[name].empty();
      throw error;
    }
    try {
      const data = JSON.parse(await (await handle.getFile()).text());
      if (data?.schemaVersion !== 1) throw new Error("неизвестная версия схемы");
      if (!specs[name].valid(data)) throw new Error("повреждена структура данных");
      return data;
    } catch (error) {
      throw new Error(name + " · " + (error instanceof SyntaxError ? "повреждён JSON" : error.message) +
        ". Восстановите файл из копии и откройте папку заново.");
    }
  }

  async function write(folder, name, content) {
    const handle = await folder.getFileHandle(name, {create: true});
    const writer = await handle.createWritable();
    try {
      await writer.write(content);
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => {});
      throw error;
    }
  }

  function edit(folder, name, change) {
    return navigator.locks.request("miskhub-" + name, async () => {
      if (!folder || folder !== dirHandle) throw new Error("Рабочая папка изменилась.");
      const data = await read(folder, name);
      const result = await change(data);
      if (folder !== dirHandle) throw new Error("Рабочая папка изменилась.");
      if (!specs[name].valid(data)) throw new Error("Некорректные данные для записи в «" + name + "».");
      await write(folder, name, JSON.stringify(data, null, 2) + "\n");
      return result;
    });
  }

  function withCommonSettings(data) {
    const fields = ["signerTitle", "signerName", "executor", "executorPhone"];
    if (!data.common) fields.push("object", "contract", "contractDate", "issuer");
    data.common ??= {};
    const people = Object.values(data.people);
    // Preserve any individual legacy values when they are different.
    for (const key of fields) {
      if (Object.hasOwn(data.common, key)) continue;
      const values = new Set(people.map(person => person[key] || (key === "object" ? person.location : "")).filter(Boolean));
      if (values.size === 1) data.common[key] = values.values().next().value;
    }
    return data;
  }
  const settings = async folder => withCommonSettings(await read(folder, settingsFile));
  const registry = folder => read(folder, registryFile);
  const saveSettings = (folder, change) => edit(folder, settingsFile, data => change(withCommonSettings(data)));
  const history = async folder => (await read(folder, historyFile)).entries;

  async function beginDispatch(folder, details) {
    return edit(folder, historyFile, data => {
      const id = crypto.randomUUID();
      data.entries.push({...details, id, state: "pending", createdAt: new Date().toISOString()});
      return id;
    });
  }

  function finishDispatch(folder, id, state, details) {
    return edit(folder, historyFile, data => {
      const entry = data.entries.find(item => item.id === id);
      if (!entry) throw new Error("Запись об отправке отсутствует в журнале.");
      Object.assign(entry, {state, details, updatedAt: new Date().toISOString()});
    });
  }

  function remark(data, n) {
    if (!numericKey(String(n))) throw new Error("Некорректный номер замечания.");
    return data.remarks[n] ||= {fields: {}, files: {}};
  }

  function saveRegistry(folder, rows, metadata = {}) {
    return edit(folder, registryFile, data => {
      for (const row of rows) {
        const n = row.act_no;
        const included = ["pred_date", "deadline", "description", "integration", "status"];
        const exported = Object.fromEntries(included.filter(key => row[key]).map(key => [key, row[key]]));
        const details = metadata[n];
        const allowed = ["project", "location", "authorOrg", "authorName", "created", "due"];
        const fromPage = Object.fromEntries(allowed.filter(key => typeof details?.[key] === "string" && details[key])
          .map(key => [key, details[key].slice(0, 10000)]));
        Object.assign(remark(data, n).fields, exported, fromPage);
      }
    });
  }

  async function key(input) {
    const hash = await crypto.subtle.digest("SHA-256", input);
    return [...new Uint8Array(hash, 0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }

  function filename(n, id) {
    if (!numericKey(String(n)) || !fileKey.test(id)) throw new Error("Некорректный идентификатор предписания.");
    return n + "_" + id + ".pdf";
  }

  async function prescription(folder, n, id) {
    const dir = await folder.getDirectoryHandle(prescriptionDir);
    return (await dir.getFileHandle(filename(n, id))).getFile();
  }

  async function present(folder, snapshot, n, id) {
    if (!snapshot.remarks[n]?.files[id]) return false;
    try {
      const file = await prescription(folder, n, id);
      return file.size > 0;
    } catch (error) {
      if (error.name === "NotFoundError") return false;
      throw error;
    }
  }

  async function pdfDetails(file) {
    let parsed;
    try {
      const renderer = await import("./pdf-pages-render.js?v=2.10");
      parsed = await renderer.openPdf(file);
      const first = await parsed.doc.getPage(1);
      const raw = (await first.getTextContent()).items.map(item => (item.str || "") + (item.hasEOL ? "\n" : " ")).join("");
      const header = raw.split(/П\s*Р\s*Е\s*Д\s*П\s*И\s*С\s*А\s*Н\s*И\s*Е/iu);
      if (header.length < 2) return {};
      const match = /№\s*([\p{L}\d][\p{L}\d./–-]*)\s*(?:от\s*)?(\d\d[.]\d\d[.]\d{4})/iu.exec(header[1]);
      const issuer = [...header[0].matchAll(/\(\s*([^()\n]{3,140})\s*\)/gu)].at(-1)?.[1]?.trim();
      return {...(match ? {number: match[1], date: match[2]} : {}), ...(issuer ? {issuer} : {})};
    } catch {
      // A valid scan may have no usable text. Fields can be completed in the directory.
      return {};
    } finally {
      await parsed?.doc.destroy().catch(() => {});
    }
  }

  async function savePrescription(folder, n, file, id, details = {}) {
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength > 32 * 1024 * 1024) throw new Error("Предписание больше 32 МБ.");
    const hash = await key(bytes);
    const source = id || hash;
    let document;
    try {
      document = await PDFLib.PDFDocument.load(bytes);
    } catch {
      throw new Error("Файл предписания должен быть читаемым PDF.");
    }
    if (!document.getPageCount()) throw new Error("В предписании нет страниц.");
    const pdfFields = await pdfDetails(file);
    return edit(folder, registryFile, async data => {
      const row = remark(data, n);
      const dir = await folder.getDirectoryHandle(prescriptionDir, {create: true});
      const name = filename(n, source);
      let existing;
      try {
        existing = await (await dir.getFileHandle(name)).getFile();
      } catch (error) {
        if (error.name !== "NotFoundError") throw error;
      }
      if (existing?.size && await key(await existing.arrayBuffer()) !== hash) {
        throw new Error("В папке уже есть другое предписание с таким идентификатором.");
      }
      if (!existing?.size) await write(dir, name, bytes);
      row.files[source] = {
        ...row.files[source], ...details, ...pdfFields, name: file.name,
        pages: String(document.getPageCount()), hash
      };
      return !existing?.size;
    });
  }

  return {settings, registry, saveSettings, saveRegistry, prescription, present, savePrescription, key,
    history, beginDispatch, finishDispatch};
})();
