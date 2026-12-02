const RemarkRdtDocument = (() => {
  const commonFields = [
    ["object", "Объект", "", true],
    ["contract", "Номер контракта"],
    ["contractDate", "Дата контракта", "ДД.ММ.ГГГГ"],
    ["issuer", "Кто выдал предписание"],
    ["signerTitle", "Должность подписанта", "", true],
    ["signerName", "ФИО подписанта"],
    ["executor", "Исполнитель"],
    ["executorPhone", "Телефон исполнителя"]
  ];
  const fields = [
    ["recipient", "Кому", "", true],
    ["greeting", "Обращение"],
    ["aosr", "Отказ подписания АОСР", "", "checkbox"],
    ["closing", "Дополнительный абзац", "", true]
  ];

  function recipient(person, settings) {
    if (Object.hasOwn(settings, "recipient")) return settings.recipient;
    return [settings.recipientTitle, settings.recipientOrg || person.organization,
      settings.recipientName || person.name].filter(Boolean).join("\n");
  }

  function fromFilename(filename = "") {
    const name = filename.replace(/\.pdf$/iu, "").replace(/_от_/giu, " от ");
    const rawDate = /(?:^|[^\d])(?:(\d{1,2})[.\-_](\d{1,2})[.\-_](\d{4})|(\d{4})[.\-_](\d{2})[.\-_](\d{2}))(?!\d)/u.exec(name);
    let date = "";
    if (rawDate) {
      const [day, month, year] = rawDate[1] ? rawDate.slice(1, 4) : rawDate.slice(4, 7).reverse();
      const parsed = new Date(Date.UTC(+year, +month - 1, +day));
      if (parsed.getUTCFullYear() === +year && parsed.getUTCMonth() === +month - 1 && parsed.getUTCDate() === +day) {
        date = day.padStart(2, "0") + "." + month.padStart(2, "0") + "." + year;
      }
    }
    const title = rawDate ? name.replace(rawDate[0], " ") : name;
    const number = /№\s*([\p{L}\d][\p{L}\d./_–-]*)/iu.exec(title)?.[1] ||
      /предписание(?:\s+подрядчику)?\s+(\d[\p{L}\d/_–-]*)(?=\s|$)/iu.exec(title)?.[1];
    return {number: number?.replace(/[._-]+$/u, ""), date};
  }

  function documentData(person, settings, common, remark, prescription) {
    const named = fromFilename(prescription.name);
    return {
      ...settings, recipient: recipient(person, settings),
      object: common.object || settings.object || settings.location || remark.project || remark.location,
      contract: common.contract || settings.contract,
      contractDate: common.contractDate || settings.contractDate,
      issuer: common.issuer || settings.issuer || prescription.issuer || remark.authorOrg,
      number: named.number || prescription.number,
      date: named.date || prescription.date,
      deadline: remark.due || remark.deadline,
      signerTitle: common.signerTitle ?? settings.signerTitle,
      signerName: common.signerName ?? settings.signerName,
      executor: common.executor ?? settings.executor,
      executorPhone: common.executorPhone ?? settings.executorPhone,
      aosr: (settings.aosr ?? common.aosr) !== "off"
    };
  }

  const present = (value, label) => value || "[" + label + "]";
  const numberValue = (value, label) => present(value?.trim().replace(/^№\s*/u, ""), label);

  async function create(n, draft, source) {
    const original = await PDFLib.PDFDocument.load(await source.arrayBuffer());
    const pdf = await PDFLib.PDFDocument.create();
    const title = "Предписание подрядчику №" + n;
    pdf.registerFontkit(fontkit);
    pdf.setTitle(title);
    pdf.setLanguage("ru-RU");
    async function asset(path) {
      const response = await fetch(path);
      if (!response.ok) throw new Error("Не удалось загрузить фирменный бланк.");
      return response.arrayBuffer();
    }
    const [regular, sans, bold, logoBytes] = await Promise.all([
      getCyrFont(), asset("./assets/pdf-pages-v2.2/standard_fonts/LiberationSans-Regular.ttf"),
      asset("./assets/remarks/LiberationSerif-Bold.ttf"), asset("./assets/remarks/letterhead-logo.png")
    ]);
    const [style, headerSans, headerBold] = await Promise.all([regular, sans, bold].map(async font =>
      remarkPdfText(pdf, await pdf.embedFont(font, {subset: true}))));
    const logo = await pdf.embedPng(logoBytes);
    const red = PDFLib.rgb(192 / 255, 0, 0), blue = PDFLib.rgb(0, 51 / 255, 153 / 255);
    const width = 595.28, height = 841.89, left = 63.8, right = 49.6, span = width - left - right;
    let page, y;
    function newPage() {
      page = pdf.addPage([width, height]);
      y = height - 42.55;
    }
    function write(value, {size = 13, center = false, gap = 6, color, face = style} = {}) {
      for (const line of pdfLines(value, face, size, span)) {
        if (y < 39) newPage();
        if (line) face.draw(page, line, {
          size, x: center ? left + (span - face.measure(line, size)) / 2 : left, y,
          ...(color ? {color} : {})
        });
        y -= size * 1.16;
      }
      y -= gap;
    }
    function columns(a, b, {sizes = [9, 13], widths = [237, 193], gap = 16} = {}) {
      const rows = [a, b].map((text, i) => text ? pdfLines(text, style, sizes[i], widths[i]) : []);
      const lineOffsets = [0, 0];
      for (;;) {
        const visible = rows.map((lines, i) => lines.slice(lineOffsets[i], lineOffsets[i] + Math.max(0,
          Math.floor((y - 36) / (sizes[i] * 1.15)))));
        if (visible.every(lines => !lines.length) && rows.some((lines, i) => lines.length > lineOffsets[i])) {
          newPage();
          continue;
        }
        visible.forEach((lines, i) => {
          lines.forEach((line, j) => {
            if (!line) return;
            const size = sizes[i];
            const x = i === 0 ? left : width - right - style.measure(line, size);
            style.draw(page, line, {size, x, y: y - j * size * 1.15});
          });
          lineOffsets[i] += lines.length;
        });
        y -= Math.max(...visible.map((lines, i) => lines.length * sizes[i] * 1.15));
        if (rows.every((lines, i) => lines.length === lineOffsets[i])) break;
        newPage();
      }
      y -= gap;
    }

    newPage();
    const logoHeight = 62.02, logoWidth = 61.5;
    page.drawImage(logo, {x: left + 219.75, y: y - logoHeight, width: logoWidth, height: logoHeight});
    y -= logoHeight + 20;
    write("АКЦИОНЕРНОЕ ОБЩЕСТВО", {size: 14, center: true, gap: 4, color: red, face: headerSans});
    write("МОСКОВСКАЯ ИНЖЕНЕРНО-СТРОИТЕЛЬНАЯ КОМПАНИЯ", {size: 12, center: true, gap: 10, color: red, face: headerBold});
    write("Адрес местонахождения: 117630, Москва, ул. Обручева, д. 23, этаж 8, кабинет 7\n" +
      "ИНН 7709857542, ОГРН 1107746567378, КПП 772801001\n" +
      "тел./факс (495) 280-75-57, www.mis-k.ru", {size: 10, center: true, gap: 23, color: blue});

    const object = present(draft.object, "объект");
    columns("Объект:\n" + object, present(draft.recipient, "адресат"));
    if (draft.greeting) write(draft.greeting, {center: true, gap: 11});
    const contract = "от " + present(draft.contractDate, "дата контракта") + " №" + numberValue(draft.contract, "номер контракта");
    const prescriptionNumberAndDate = numberValue(draft.number, "номер") + " от " + present(draft.date, "дата");
    const prescription = "№ " + prescriptionNumberAndDate;
    write("АО «МИСК» в соответствии с Государственным контрактом " + contract +
      " является Генеральным подрядчиком на выполнение подрядных работ по строительству Объекта: " + object +
      " (далее – Объект).", {size: 12});
    write("В адрес АО «МИСК» поступило Предписание от " + present(draft.issuer, "кем выдано") +
      " " + prescription + " о выявленных нарушениях при производстве строительных работ.");
    write("Прошу Вас в срок до " + present(draft.deadline, "срок устранения") + " устранить нарушения, указанные в предписании " +
      "№" + prescriptionNumberAndDate + ", и предоставить информацию о проделанной работе с фотоотчетом.");
    if (draft.aosr) write("Также прошу обратить внимание, что неснятые в срок замечания являются причиной отказа " +
      "в подписании АОСР на выполненные объемы работ и поводом для выставления штрафных санкций со стороны генерального подрядчика.");
    if (draft.closing) write(draft.closing);
    if (y < 96) newPage();
    write("Приложение:\nПредписание " + prescription + " - " + original.getPageCount() + " л.", {gap: 19});
    columns(draft.signerTitle, draft.signerName, {sizes: [13, 13], gap: 13});
    const executor = draft.executor?.trim().replace(/^Исп\.\s*:\s*/iu, "");
    if (executor || draft.executorPhone) {
      write([executor && "Исп.: " + executor, draft.executorPhone].filter(Boolean).join("\n"), {size: 9});
    }

    await Promise.all([style.finish(), headerSans.finish(), headerBold.finish()]);
    for (const sheet of await pdf.copyPages(original, original.getPageIndices())) pdf.addPage(sheet);
    return {bytes: await pdf.save(), filename: title + ".pdf"};
  }

  async function renderAct(assembled, host, urls) {
    const zip = await JSZip.loadAsync(await assembled.blob.arrayBuffer());
    const parse = async name => new DOMParser().parseFromString(await zip.file(name).async("string"), "application/xml");
    const body = (await parse("word/document.xml")).getElementsByTagNameNS("*", "body")[0];
    const relationships = new Map([...((await parse("word/_rels/document.xml.rels")).documentElement.children)]
      .map(node => [node.getAttribute("Id"), node.getAttribute("Target")]));
    const displays = {
      p: "p", tbl: "table", tr: "tr", tc: "td", t: "span", br: "br",
      tab: "span", r: "span", hyperlink: "span", drawing: "span"
    };
    async function add(node, target) {
      if (node.localName === "drawing") {
        const blip = node.getElementsByTagNameNS("*", "blip")[0];
        const rel = blip?.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "embed");
        const path = relationships.get(rel) || "";
        if (!/^media\/[\w.-]+\.(?:jpe?g|png|gif)$/i.test(path) || !zip.file("word/" + path)) return;
        const src = URL.createObjectURL(new Blob([await zip.file("word/" + path).async("uint8array")],
          {type: /\.png$/i.test(path) ? "image/png" : /\.gif$/i.test(path) ? "image/gif" : "image/jpeg"}));
        urls.push(src);
        const img = document.createElement("img");
        img.src = src;
        img.alt = "Изображение из акта";
        target.append(img);
        return;
      }
      const tag = displays[node.localName];
      if (!tag) return;
      const child = document.createElement(tag);
      if (node.localName === "t") child.textContent = node.textContent;
      else if (node.localName === "tab") child.textContent = " ";
      else for (const item of node.children) await add(item, child);
      target.append(child);
    }
    for (const node of body.children) await add(node, host);
  }

  return {fields, commonFields, recipient, documentData, create, renderAct};
})();
