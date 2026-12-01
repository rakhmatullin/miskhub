const RemarkPhotos = (() => {
  // The original n_1.jpg and n_2.jpg stay at the head of each row.
  const filenames = /^(-?\d+)_(1|2)(?:_(\d+)(?:_([a-f0-9-]+))?)?\.(?:jpe?g|png|webp|bmp|tiff?|gif|avif)$/i;
  const imported = /^([a-f0-9]{32})-([1-9]\d*)-([1-9]\d*)$/;
  const lockName = "miskhub-remark-photos";
  const preview = $("remark-photo-preview");
  const previous = $("remark-photo-prev");
  const next = $("remark-photo-next");
  const picker = $("photoIn");
  let target, busy = false, syncing = 0, selection, previewUrl;
  const displays = new WeakMap();
  const galleries = new WeakMap();

  function index(files) {
    const result = new Map();
    for (const entry of files) {
      const parsed = filenames.exec(entry.name);
      if (!parsed) continue;
      const n = Number(parsed[1]), group = Number(parsed[2]), order = Number(parsed[3] || 0);
      if (!Number.isSafeInteger(n) || !Number.isSafeInteger(order)) continue;
      if (!result.has(n)) result.set(n, []);
      const remote = imported.exec(parsed[4] || "");
      const normalized = Boolean(remote || /^[a-f0-9-]{36}$/i.test(parsed[4] || "")) && /\.jpg$/i.test(entry.name);
      const exon = remote ? {id: remote[1], page: Number(remote[2]), total: Number(remote[3])} : null;
      result.get(n).push({...entry, group, order, normalized, exon});
    }
    for (const entries of result.values()) {
      entries.sort((a, b) => a.group - b.group || a.order - b.order || a.name.localeCompare(b.name));
    }
    return result;
  }

  async function entries(folder, roots) {
    const original = (roots || await listEntries(folder)).map(entry => ({...entry, parent: folder}));
    try {
      const photos = await folder.getDirectoryHandle("Фото");
      const nested = (await listEntries(photos)).map(entry => ({...entry, parent: photos}));
      return [...original, ...nested];
    } catch (error) {
      if (!["NotFoundError", "TypeMismatchError"].includes(error.name)) throw error;
      return original;
    }
  }

  async function migrate(folder) {
    return navigator.locks.request(lockName, async () => {
      const old = (await listEntries(folder)).filter(entry => filenames.test(entry.name));
      if (!old.length) return [];
      const problems = [];
      let photos;
      try {
        photos = await folder.getDirectoryHandle("Фото", {create: true});
      } catch (error) {
        return ["Не удалось создать папку «Фото». Исходные файлы сохранены. " + error.message];
      }
      for (const entry of old) {
        try {
          const source = await entry.handle.getFile();
          const hash = await fileDigest(source);
          let destination;
          try {
            destination = await photos.getFileHandle(entry.name);
          } catch (error) {
            if (error.name !== "NotFoundError") throw error;
            destination = await photos.getFileHandle(entry.name, {create: true});
            try {
              const writer = await destination.createWritable();
              try {
                await writer.write(source);
                await writer.close();
              } catch (error) {
                await writer.abort().catch(() => {});
                throw error;
              }
            } catch (error) {
              if (!(await destination.getFile()).size) await photos.removeEntry(entry.name).catch(() => {});
              throw error;
            }
          }
          if (await fileDigest(await destination.getFile()) !== hash ||
              await fileDigest(await entry.handle.getFile()) !== hash) {
            throw new Error("Копия отличается от исходного файла.");
          }
          await folder.removeEntry(entry.name);
        } catch (error) {
          problems.push(entry.name + " · " + error.message);
        }
      }
      return problems;
    });
  }

  async function fileDigest(file) {
    const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    return new Uint8Array(hash).join(",");
  }

  async function* convert(file, onPage) {
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
      yield (await toJpeg(file)).bytes;
      return;
    }
    let renderer;
    try {
      renderer = await import("./pdf-pages-render.js?v=2.10");
    } catch {
      throw new Error("Для импорта PDF откройте «Замечания» через MISKHub или локальный HTTP-сервер.");
    }
    const source = await renderer.openPdf(file);
    const signal = new AbortController().signal;
    const size = {...renderer.rasterSizes.download, edge: 3000, pixels: 6_000_000};
    try {
      for (let page = 1; page <= source.doc.numPages; page++) {
        onPage(page, source.doc.numPages);
        yield await renderer.rasterPage({page}, source, size, signal);
      }
    } finally {
      await source.doc.destroy().catch(() => {});
    }
  }

  async function sourcePages(entries, id) {
    const candidates = (entries || []).filter(entry => entry.group === 1 && entry.exon?.id === id &&
      Number.isSafeInteger(entry.exon.total) && entry.exon.page <= entry.exon.total);
    const present = await Promise.all(candidates.map(async entry => {
      const file = await entry.handle.getFile().catch(() => null);
      return file?.size > 0;
    }));
    return candidates.filter((entry, i) => present[i]);
  }

  function completeSource(pages) {
    return pages.length > 0 && pages.every(entry => entry.exon.total === pages[0].exon.total) &&
      new Set(pages.map(entry => entry.exon.page)).size === pages[0].exon.total;
  }

  async function hasSource(entries, id) {
    return completeSource(await sourcePages(entries, id));
  }

  async function saveFiles({folder, n, group}, files, exonId = null) {
    return navigator.locks.request(lockName, async () => {
      if (folder !== dirHandle) throw new Error("Рабочая папка изменилась.");
      const current = index(await entries(folder)).get(n) || [];
      const photos = await folder.getDirectoryHandle("Фото", {create: true});
      const saved = exonId ? await sourcePages(current, exonId) : [];
      if (completeSource(saved)) return {count: 0, warnings: []};
      const savedPages = new Set(saved.map(entry => entry.exon.page));
      let order = current.reduce((max, entry) => entry.group === group ? Math.max(max, entry.order) : max, 0);
      const warnings = [];
      let count = 0;
      for (const file of files) {
        const created = [];
        try {
          let pageNumber = 0, totalPages = 1;
          const expectedPages = saved[0]?.exon.total;
          const start = saved.length ? Math.max(1, saved[0].order - saved[0].exon.page + 1) : order + 1;
          const images = convert(file, (page, total) => {
            totalPages = total;
            report(file.name + " · " + page + " / " + total);
          });
          for await (const image of images) {
            if (folder !== dirHandle) throw new Error("Рабочая папка изменилась.");
            pageNumber++;
            if (expectedPages != null && expectedPages !== totalPages) throw new Error("Число страниц вложения изменилось.");
            if (savedPages.has(pageNumber)) continue;
            const position = start + pageNumber - 1;
            order = Math.max(order, position);
            const suffix = exonId ? [exonId, pageNumber, totalPages].join("-") : crypto.randomUUID();
            const filename = [n, group, String(position).padStart(6, "0"), suffix].join("_") + ".jpg";
            const handle = await photos.getFileHandle(filename, {create: true});
            created.push(filename);
            const writer = await handle.createWritable();
            try {
              await writer.write(image);
              await writer.close();
            } catch (error) {
              await writer.abort().catch(() => {});
              throw error;
            }
          }
          count += created.length;
        } catch (error) {
          let retained = 0;
          for (const filename of created) {
            try { await photos.removeEntry(filename); }
            catch { retained++; }
          }
          warnings.push(attachmentWarning([n], file.name + " · " + error.message +
            (retained ? " Не удалось удалить временные файлы: " + retained + "." : "")));
          if (folder !== dirHandle) break;
        }
      }
      return {count, warnings};
    });
  }

  async function importExon(folder, n, file, id) {
    syncing++;
    try {
      return await saveFiles({folder, n, group: 1}, [file], id);
    } finally {
      syncing--;
    }
  }

  function report(message, error = false) {
    const status = $("remark-photo-status");
    status.textContent = message;
    status.hidden = !message;
    status.classList.toggle("bad", error);
  }

  function attachmentWarning(numbers, message) {
    const label = numbers.length === 1 ? "Акт " : "Акты ";
    return label + numbers.map(n => "№" + n).join(", ") + " · " + message;
  }

  async function refresh({folder, n}) {
    if (folder !== dirHandle) return;
    const files = index(await entries(folder)).get(n) || [];
    if (folder !== dirHandle) return;
    for (const placeholder of document.querySelectorAll('[data-photo-for="' + n + '"]')) {
      mount(placeholder, n, files, folder, placeholder.tagName === "TD");
    }
  }

  async function operate(context, task) {
    if (busy || context.folder !== dirHandle) return;
    busy = true;
    document.body.classList.add("remark-photo-busy");
    const pickWasDisabled = $("pick").disabled;
    $("pick").disabled = true;
    try {
      const result = await task();
      await refresh(context);
      report(result.message, result.error);
    } catch (error) {
      report(attachmentWarning([context.n], error.message), true);
    } finally {
      busy = false;
      document.body.classList.remove("remark-photo-busy");
      $("pick").disabled = pickWasDisabled;
    }
  }

  function pick(context) {
    if (busy || context.folder !== dirHandle) return;
    target = context;
    picker.value = "";
    picker.click();
  }

  function remove(context, entry) {
    if (busy || context.folder !== dirHandle || !confirm("Удалить это вложение из рабочей папки?")) return;
    if (preview.open) preview.close();
    operate(context, async () => {
      await navigator.locks.request(lockName, async () => {
        if (context.folder !== dirHandle) throw new Error("Рабочая папка изменилась.");
        const current = await entry.parent.getFileHandle(entry.name);
        if (!(await current.isSameEntry(entry.handle))) throw new Error("Файл изменился. Повторите открытие папки.");
        await entry.parent.removeEntry(entry.name);
      });
      return {message: "Вложение удалено."};
    });
  }

  function clearPreview() {
    selection = null;
    const image = $("remark-photo-image");
    image.hidden = true;
    image.removeAttribute("src");
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }

  async function show(context, entries, index) {
    const entry = entries[index];
    if (!entry || context.folder !== dirHandle) return;
    clearPreview();
    selection = {context: {...context, group: entry.group}, entry, entries, index};
    const current = selection;
    const image = $("remark-photo-image");
    const status = $("remark-photo-preview-status");
    previous.hidden = next.hidden = entries.length < 2;
    previous.disabled = index === 0;
    next.disabled = index === entries.length - 1;
    image.alt = "Вложение " + (index + 1) + " из " + entries.length + " к акту №" + context.n;
    status.textContent = "Загрузка…";
    if (!preview.open) preview.showModal();
    try {
      const file = await entry.handle.getFile();
      if (selection !== current || !preview.open) return;
      previewUrl = URL.createObjectURL(file);
      image.src = previewUrl;
      image.hidden = false;
      status.textContent = "";
    } catch {
      if (selection === current) status.textContent = "Не удалось открыть изображение.";
    }
  }

  function turnPage(delta) {
    if (!preview.open || !selection) return;
    const {context, entries, index} = selection;
    show(context, entries, index + delta);
  }

  const visible = new IntersectionObserver(items => {
    for (const {target: image, isIntersecting} of items) {
      if (!isIntersecting) continue;
      visible.unobserve(image);
      const display = displays.get(image);
      if (!display) continue;
      display.entry.handle.getFile().then(file => {
        if (!image.isConnected) return;
        display.url = URL.createObjectURL(file);
        image.src = display.url;
      }).catch(() => {});
    }
  }, {rootMargin: "140px"});

  function eraseGallery(gallery) {
    if (gallery.isConnected) return;
    for (const img of galleries.get(gallery) || []) {
      visible.unobserve(img);
      const url = displays.get(img)?.url;
      if (url) URL.revokeObjectURL(url);
      displays.delete(img);
    }
    galleries.delete(gallery);
  }

  new MutationObserver(records => {
    for (const {removedNodes} of records) {
      for (const node of removedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (galleries.has(node)) eraseGallery(node);
        node.querySelectorAll(".remark-photo-gallery").forEach(eraseGallery);
      }
    }
  }).observe(document.body, {childList: true, subtree: true});

  function button(label, className, action, aria) {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = label;
    element.className = className;
    element.setAttribute("aria-label", aria);
    element.title = aria;
    element.onclick = action;
    return element;
  }

  function mount(placeholder, n, entries, folder, compact = false) {
    const gallery = document.createElement("div");
    gallery.className = "remark-photo-gallery" + (compact ? " compact" : "");
    const images = [];
    for (const group of [1, 2]) {
      const context = {folder, n, group};
      const row = document.createElement("div");
      row.className = "remark-photo-row";
      const strip = document.createElement("div");
      strip.className = "remark-photo-strip";
      row.append(button("+", "remark-photo-add", () => pick(context), "Добавить фото или PDF, ряд " + group), strip);
      let position = 0;
      for (const [index, entry] of entries.entries()) {
        if (entry.group !== group) continue;
        const tile = document.createElement("div");
        tile.className = "remark-photo-tile";
        const view = button("", "remark-photo-view", () => show(context, entries, index), "Открыть фото " + (++position));
        const image = document.createElement("img");
        image.alt = "";
        image.decoding = "async";
        displays.set(image, {entry});
        image.addEventListener("error", () => { image.classList.add("remark-photo-unavailable"); });
        view.append(image);
        tile.append(view, button(compact ? "×" : "Удалить", "remark-photo-delete", () => remove(context, entry), "Удалить фото " + position));
        strip.append(tile);
        images.push(image);
      }
      gallery.append(row);
    }
    placeholder.replaceChildren(gallery);
    galleries.set(gallery, images);
    images.forEach(image => visible.observe(image));
  }

  picker.addEventListener("change", () => {
    const context = target, files = [...picker.files];
    target = null;
    picker.value = "";
    if (!context || !files.length) return;
    operate(context, async () => {
      report("Сохраняем вложения…");
      const {count, warnings} = await saveFiles(context, files);
      return {message: ["Добавлено изображений: " + count + ".", ...warnings].join(" "), error: !!warnings.length};
    });
  });
  $("remark-photo-image").addEventListener("error", () => {
    if (preview.open) $("remark-photo-preview-status").textContent = "Не удалось открыть изображение.";
  });
  preview.addEventListener("close", () => { if (!preview.open) clearPreview(); });
  previous.onclick = () => turnPage(-1);
  next.onclick = () => turnPage(1);
  document.addEventListener("keydown", event => {
    if (!preview.open || event.altKey || event.ctrlKey || event.metaKey ||
        (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    turnPage(event.key === "ArrowLeft" ? -1 : 1);
  });
  let pressedShade = false;
  const isShade = element => !element.closest("button, #remark-photo-image");
  preview.addEventListener("pointerdown", event => {
    pressedShade = event.button === 0 && isShade(event.target);
  });
  preview.addEventListener("click", event => {
    if (pressedShade && isShade(event.target)) preview.close();
    pressedShade = false;
  });
  $("remark-photo-close").onclick = () => preview.close();
  $("remark-photo-remove").onclick = () => {
    if (selection) remove(selection.context, selection.entry);
  };
  // A user may navigate after a successful import. Protect in-flight writes
  // while a PDF is still being converted.
  window.addEventListener("beforeunload", event => {
    if (busy || syncing) {
      event.preventDefault();
      event.returnValue = true;
    }
  });

  return {entries, migrate, index, mount, hasSource, importExon, attachmentWarning, busy: () => Boolean(busy || syncing)};
})();
