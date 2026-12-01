const RemarkRdtDocument = (() => {
  const fields = [
    ["letterhead", "Организация отправителя", "АО «Московская инженерно-строительная компания»"],
    ["companyDetails", "Реквизиты и контакты на бланке", "", true],
    ["object", "Объект строительства"],
    ["location", "Место работ"],
    ["recipientTitle", "Должность адресата в документе"],
    ["recipientOrg", "Организация адресата в документе"],
    ["recipientName", "ФИО адресата в документе"],
    ["greeting", "Обращение"],
    ["contract", "Номер контракта"],
    ["contractDate", "Дата контракта"],
    ["issuer", "Кто выдал предписание"],
    ["prescriptionNumber", "Номер предписания"],
    ["prescriptionDate", "Дата предписания"],
    ["deadline", "Срок устранения"],
    ["outgoing", "Исходящий номер письма"],
    ["closing", "Дополнительный абзац", "", true],
    ["signerTitle", "Должность подписанта"],
    ["signerName", "ФИО подписанта"],
    ["executor", "Исполнитель"],
    ["executorPhone", "Телефон исполнителя"]
  ];
  const letterhead = fields[0][2];
  const present = (value, label) => value || "[" + label + "]";

  function documentData(person, settings, remark, prescription) {
    const draft = {...settings};
    draft.letterhead ||= letterhead;
    draft.object = remark.project || draft.object;
    draft.location = remark.location || draft.location;
    draft.recipientOrg ||= person.organization;
    draft.recipientName ||= person.name;
    draft.issuer = prescription.issuer || draft.issuer || remark.authorOrg;
    draft.prescriptionNumber = prescription.number || draft.prescriptionNumber;
    draft.prescriptionDate = prescription.date || draft.prescriptionDate || remark.pred_date;
    draft.deadline = remark.due || remark.deadline || draft.deadline;
    return draft;
  }

  async function create(n, draft, remark, source) {
    const original = await PDFLib.PDFDocument.load(await source.arrayBuffer());
    const pdf = await PDFLib.PDFDocument.create();
    pdf.registerFontkit(fontkit);
    pdf.setTitle("РДТ об устранении замечаний №" + n);
    pdf.setLanguage("ru-RU");
    const style = remarkPdfText(pdf, await pdf.embedFont(await getCyrFont(), {subset: true}));
    const width = 595.28, height = 841.89, left = 55, span = width - left * 2;
    let page, y;
    function newPage() {
      page = pdf.addPage([width, height]);
      y = height - 57;
    }
    function write(value, {size = 12, center = false, indent = 0, gap = 8} = {}) {
      for (const line of pdfLines(value, style, size, span - indent)) {
        if (y < 52) newPage();
        if (line) style.draw(page, line, {size, x: center ? (width - style.measure(line, size)) / 2 : left + indent, y});
        y -= size * 1.32;
      }
      y -= gap;
    }
    function columns(a, b, gap = 24) {
      const column = (span - gap) / 2;
      const size = 11;
      const columns = [a, b].map(text => text ? pdfLines(text, style, size, column) : []);
      for (let i = 0; i < Math.max(...columns.map(lines => lines.length)); i++) {
        if (y < 52) newPage();
        columns.forEach((lines, j) => {
          if (lines[i]) style.draw(page, lines[i], {size, x: left + j * (column + gap), y});
        });
        y -= 15;
      }
      y -= 14;
    }

    newPage();
    write(draft.letterhead === letterhead
      ? "АКЦИОНЕРНОЕ ОБЩЕСТВО\nМОСКОВСКАЯ ИНЖЕНЕРНО-СТРОИТЕЛЬНАЯ КОМПАНИЯ"
      : draft.letterhead, {size: 14, center: true, gap: 6});
    if (draft.companyDetails) write(draft.companyDetails, {size: 9, center: true, gap: 10});
    page.drawLine({start: {x: left, y}, end: {x: width - left, y}, thickness: 0.6});
    y -= 22;
    if (draft.outgoing) write("Исх. № " + draft.outgoing + " от " + todayStr(), {size: 10});
    columns([present(draft.object, "Объект строительства"), draft.location].filter(Boolean).join("\n"),
      [draft.recipientTitle, draft.recipientOrg, draft.recipientName].filter(Boolean).join("\n") || "[Адресат]");
    write("Об устранении замечаний", {size: 13, gap: 13});
    if (draft.greeting) write(draft.greeting, {center: true});
    const contract = [draft.contract && "№ " + draft.contract, draft.contractDate && "от " + draft.contractDate].filter(Boolean).join(" ");
    const prescription = "№ " + present(draft.prescriptionNumber, "номер") + " от " + present(draft.prescriptionDate, "дата");
    if (contract) write("В рамках выполнения работ по контракту " + contract + " " +
      "на объекте «" + present(draft.object, "объект строительства") + "» получено предписание " +
      prescription + " (" + present(draft.issuer, "организация, выдавшая предписание") + ").");
    else write("Получено предписание " + prescription + " (" + present(draft.issuer, "организация, выдавшая предписание") + ").");
    if (remark.description) write("Замечание № " + n + (remark.integration ? " (" + remark.integration + ")" : "") +
      " — " + remark.description);
    write("Просим устранить замечание до " + present(draft.deadline, "срок устранения") +
      " и направить информацию об устранении с приложением подтверждающих фотографий.");
    if (draft.closing) write(draft.closing);
    write("Приложение\nПредписание " + prescription + " — " + original.getPageCount() + " стр.", {gap: 15});
    if (y < 100) newPage();
    columns(draft.signerTitle, draft.signerName);
    if (draft.executor || draft.executorPhone) write([draft.executor, draft.executorPhone].filter(Boolean).join("\n"), {size: 9});

    await style.finish();
    for (const sheet of await pdf.copyPages(original, original.getPageIndices())) pdf.addPage(sheet);
    const filename = "РДТ об устранении замечаний №" + n + ".pdf";
    return {bytes: await pdf.save(), filename};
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

  return {fields, documentData, create, renderAct};
})();
