const scripts = new Map();
const textTypes = new Set(["txt", "md", "csv", "tsv", "json", "xml", "html", "htm", "svg", "log", "ini", "yaml", "yml"]);
const images = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "avif"]);
const office = {
  docx: /^word\/(?:header\d+|document|footer\d+)\.xml$/,
  pptx: /^ppt\/slides\/slide\d+\.xml$/,
  odt: /^content\.xml$/,
  odp: /^content\.xml$/
};
const textLimit = 1024 * 1024;

function loadScript(path) {
  if (!scripts.has(path)) {
    const loaded = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = new URL(path, import.meta.url);
      script.onload = resolve;
      script.onerror = () => {
        script.remove();
        scripts.delete(path);
        reject(new Error("Не загрузился модуль предпросмотра."));
      };
      document.head.append(script);
    });
    scripts.set(path, loaded);
  }
  return scripts.get(path);
}

export async function editableText(file, ext) {
  if (!textTypes.has(ext) || file.size > textLimit) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (value.includes("\0")) return null;
    const newline = value.includes("\r\n") ? "\r\n" : value.includes("\r") ? "\r" : "\n";
    return { value, bom, newline };
  } catch {
    return null;
  }
}

function textPreview(text) {
  const pre = document.createElement("pre");
  pre.textContent = text || "В файле нет текста для предпросмотра.";
  return pre;
}

function picture(blob, signal) {
  const url = URL.createObjectURL(blob);
  signal.addEventListener("abort", () => URL.revokeObjectURL(url), { once: true });
  const image = new Image();
  image.src = url;
  image.alt = "Предпросмотр документа";
  return image;
}

async function pdfPreview(file, signal, reportError) {
  const { openPdf, rasterPage, rasterSizes } = await import("./pdf-pages-render.js");
  signal.throwIfAborted();
  const source = await openPdf(file);
  const destroy = () => source.doc.destroy().catch(() => {});
  if (signal.aborted) {
    destroy();
    signal.throwIfAborted();
  }
  signal.addEventListener("abort", destroy, { once: true });
  const container = document.createElement("div");
  const controls = document.createElement("div");
  controls.className = "actions";
  const prev = document.createElement("button"), next = document.createElement("button");
  const count = document.createElement("span");
  prev.textContent = "Предыдущая страница";
  next.textContent = "Следующая страница";
  controls.append(prev, count, next);
  const frame = document.createElement("div");
  container.append(controls, frame);
  let page = 1, imageUrl;
  signal.addEventListener("abort", () => { if (imageUrl) URL.revokeObjectURL(imageUrl); }, { once: true });
  async function renderPage() {
    prev.disabled = next.disabled = true;
    try {
      const blob = await rasterPage({ page }, source, rasterSizes.viewer, signal);
      signal.throwIfAborted();
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      imageUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.src = imageUrl;
      img.alt = "Страница " + page;
      frame.replaceChildren(img);
      count.textContent = page + " из " + source.doc.numPages;
    } finally {
      prev.disabled = page <= 1;
      next.disabled = page >= source.doc.numPages;
    }
  }
  const go = offset => {
    const previous = page;
    page += offset;
    renderPage().catch(error => {
      page = previous;
      prev.disabled = page <= 1;
      next.disabled = page >= source.doc.numPages;
      if (!signal.aborted) reportError(error);
    });
  };
  prev.onclick = () => go(-1);
  next.onclick = () => go(1);
  try {
    await renderPage();
  } catch (error) {
    signal.removeEventListener("abort", destroy);
    destroy();
    throw error;
  }
  return container;
}

// rtf.js skips page headers and footers. Render those groups inline in the
// preview so letterheads are visible, keeping escape sequences and images intact.
function inlineRtfHeaders(buffer) {
  const bytes = new Uint8Array(buffer);
  const input = new TextDecoder("windows-1252").decode(bytes);
  const tokens = /\\bin(\d+) ?|\\(?:[a-z]+-?\d* ?|[^a-z])|\{(\\(?:header|footer)[flr]?)(?![a-z])/g;
  const fragments = [];
  const reset = new TextEncoder().encode("\\pard");
  let start = 0;
  for (let match; (match = tokens.exec(input));) {
    if (match[1]) tokens.lastIndex += Number(match[1]);
    if (match[2]) {
      fragments.push(bytes.subarray(start, match.index + 1), reset);
      start = tokens.lastIndex;
    }
  }
  if (!fragments.length) return buffer;
  return new Blob([...fragments, bytes.subarray(start)]).arrayBuffer();
}

async function rtfPreview(file) {
  await Promise.all(["EMFJS", "WMFJS"].map(name => loadScript("./assets/templates/" + name + ".bundle.min.js")));
  await loadScript("./assets/templates/RTFJS.bundle.min.js");
  for (const lib of [RTFJS, WMFJS, EMFJS]) lib.loggingEnabled(false);
  const doc = new RTFJS.Document(await inlineRtfHeaders(await file.arrayBuffer()), {
    onHyperlink() {
      const element = document.createElement("span");
      return { element, content: element };
    }
  });
  const markup = (await doc.render()).map(node => node.outerHTML).join("");
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "");
  frame.title = "Предпросмотр RTF";
  frame.srcdoc = '<meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" ' +
    'content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\'">' +
    '<style>body{margin:clamp(12px,4vw,36px);color:#182237;overflow-wrap:anywhere}img,svg{max-width:100%;height:auto}</style>' +
    markup;
  return frame;
}

async function officeText(file, ext) {
  await loadScript("./assets/remarks/jszip.min.js");
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const paths = Object.keys(zip.files).filter(path => office[ext].test(path))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (ext === "docx") paths.sort((a, b) => rank(a) - rank(b));
  function rank(path) { return path.includes("/header") ? 0 : path.includes("/footer") ? 2 : 1; }
  const parser = new DOMParser();
  let plain = "";
  for (const path of paths) {
    const markup = await zip.file(path).async("string");
    const xml = parser.parseFromString(markup, "application/xml");
    if (xml.querySelector("parsererror")) throw new Error("Повреждён документ.");
    for (const paragraph of xml.getElementsByTagNameNS("*", "p")) {
      if (ext.startsWith("od")) plain += paragraph.textContent;
      else plain += Array.from(paragraph.getElementsByTagNameNS("*", "t"), span => span.textContent).join("");
      plain += "\n";
      if (plain.length > textLimit) return plain.slice(0, textLimit) + "\n[Конец предпросмотра]";
    }
  }
  return plain;
}

async function spreadsheetText(file) {
  await loadScript("./assets/remarks/xlsx.full.min.js");
  const book = XLSX.read(await file.arrayBuffer(), { type: "array", sheetRows: 100, dense: true });
  return book.SheetNames.map(name => {
    const sheet = book.Sheets[name];
    const csv = XLSX.utils.sheet_to_csv(sheet, { FS: "\t", blankrows: false });
    return name + "\n" + csv + (sheet["!fullref"] ? "\n[Первые 100 строк]" : "");
  }).join("\n\n");
}

export async function makePreview(file, ext, signal, reportError) {
  signal.throwIfAborted();
  if (ext === "pdf") return pdfPreview(file, signal, reportError);
  if (images.has(ext)) return picture(file, signal);
  if (file.size > 20 * textLimit) return textPreview("Файл слишком большой для предпросмотра. Скачайте его, чтобы открыть.");
  if (ext === "rtf") return rtfPreview(file);
  if (Object.hasOwn(office, ext)) return textPreview(await officeText(file, ext));
  if (["xls", "xlsx", "ods"].includes(ext)) return textPreview(await spreadsheetText(file));
  if (textTypes.has(ext)) {
    const content = await file.slice(0, textLimit).text();
    return textPreview(content + (file.size > textLimit ? "\n[Конец предпросмотра]" : ""));
  }
  return textPreview("Для этого формата предпросмотр недоступен. Скачайте файл, чтобы открыть его в приложении.");
}
