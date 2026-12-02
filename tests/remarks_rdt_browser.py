"""Exercise migration, the Exon prescription stream, contractor document preview and the local mail request."""
import base64
import functools
import json
import re
import tempfile
import threading
from http.server import ThreadingHTTPServer
from email import policy
from email.parser import BytesParser

import fitz
from playwright.sync_api import expect, sync_playwright

from remarks_attachments_browser import bitmap, put_bytes
from remarks_browser import Handler, ROOT, add, dump, read, seed_assignment, snapshot, start, write
from remarks_exon_browser import BRIDGE, payload


def source_pdf():
    with fitz.open() as pdf:
        font = ROOT / "data/ttr/LiberationSerif-Regular.ttf"
        for index in range(2):
            page = pdf.new_page(width=440 + index * 20, height=650)
            page.insert_font(fontname="RDTFont", fontfile=str(font))
            if index == 0:
                for line, value in enumerate(["(Тестовый надзор)", "П Р Е Д П И С А Н И Е", "№ 777", "01.12.2026"]):
                    page.insert_text((50, 60 + 25 * line), value, fontname="RDTFont", fontsize=16)
            else:
                page.insert_text((50, 60), "ИСХОДНАЯ СТРАНИЦА 2", fontname="RDTFont", fontsize=16)
        return pdf.tobytes()


def run(chromium, origin, profile):
    errors, requests = [], []
    ctx, page = start(chromium, profile, origin, errors, requests)
    dump(page, [126, 129, 130])
    put_bytes(page, "126_1.jpg", bitmap((110, 40, 200), "JPEG"))
    put_bytes(page, "129_2.jpg", bitmap((12, 25, 40), "JPEG"))
    put_bytes(page, "реклама.png", bitmap((220, 230, 240)))
    page.evaluate("""async () => {
        const root = await testDir(), nested = await root.getDirectoryHandle('Фото', {create:true});
        const writer = await (await nested.getFileHandle('126_1.jpg', {create:true})).createWritable();
        await writer.write(await (await root.getFileHandle('129_2.jpg')).getFile());
        await writer.close();
    }""")
    before = snapshot(page)
    page.locator("#pick").click()
    page.locator("#continueMigration").click()
    expect(page.locator("#folderStatus")).to_contain_text("126_1.jpg")
    moved = snapshot(page)
    assert moved["126_1.jpg"] == before["126_1.jpg"]
    assert moved["Фото/126_1.jpg"] == before["Фото/126_1.jpg"]
    assert moved["Фото/129_2.jpg"] == before["129_2.jpg"]
    assert "129_2.jpg" not in moved and moved["реклама.png"] == before["реклама.png"]

    person_id = add(page, organization="Тестовый подрядчик", name="Контактный инженер",
                    phone="+7 900 111-22-33", email="person@example.com")
    another = add(page, organization="Другая организация")
    seed_assignment(page, person_id, [126, 129])
    seed_assignment(page, another, [130])
    write(page, "настройки-рдт.json", json.dumps({
        "schemaVersion": 1, "mail": {}, "common": {"aosr": "on"},
        "people": {
            person_id: {"signerName": "Прежний подписант", "signerTitle": "Руководитель", "executor": "Исполнитель работ"},
            another: {"signerName": "Другой прежний подписант", "cc": "copy-only@example.com"},
        },
    }, ensure_ascii=False))
    trigger = page.locator('tr[data-remark="126"] [data-remark-menu]')
    other_trigger = page.locator('tr[data-remark="130"] [data-remark-menu]')
    send_menu = page.locator("#remark-row-send")
    for menu_trigger in (trigger, other_trigger):
        menu_trigger.click()
        expect(page.locator("#remark-row-menu")).to_be_visible()
        expect(send_menu).to_be_hidden()
        page.keyboard.press("Escape")
        expect(page.locator("#remark-row-menu")).to_be_hidden()

    expect(page.locator("#remark-open-count")).to_have_text("Незакрытые акты · 3")
    page.locator("#respFilter").select_option(person_id)
    expect(page.locator("#remark-open-count")).to_have_text("Незакрытые акты · 2")
    card = page.locator(f'#respCards > details[data-person="{person_id}"]')
    other_card = page.locator(f'#respCards > details[data-person="{another}"]')
    card.locator(":scope > summary").click()
    contact = card.locator(".remark-contact")
    expect(contact.get_by_role("heading", name="Контактное лицо")).to_be_visible()
    for value in ("Контактный инженер", "+7 900 111-22-33", "person@example.com"):
        expect(contact).to_contain_text(value)
    card.get_by_role("button", name="Редактировать").click()
    editor = page.locator("#respEditor")
    contact_fields = editor.get_by_role("group", name="Контактное лицо")
    expect(contact_fields.locator('[name="email"]')).to_have_value("person@example.com")
    editor.locator("[data-close]").click()
    own = card.locator(".rdt-settings")
    own.locator("summary").click()
    expect(own.locator('[name="aosr"]')).to_be_checked()
    expect(own.locator('[name="signerName"]')).to_have_count(0)
    for name, value in {
        "recipient": "Руководителю работ\nТестовый подрядчик\nИ. И. Примерову",
        "to": "one@example.com\ntwo@example.com", "cc": "three@example.com;four@example.com",
        "subject": "Предписание №{номер}", "body": "Материалы по №{номер}.",
    }.items():
        own.locator(f'[name="{name}"]').fill(value)
    own.get_by_role("button", name="Сохранить настройки").click()
    expect(own.get_by_role("status")).to_have_text("Сохранено.")
    trigger.click()
    expect(send_menu).to_be_visible()
    page.keyboard.press("Escape")
    common = page.locator("#remark-rdt-common-details")
    common.locator("summary").click()
    expect(common.locator('[name="aosr"]')).to_have_count(0)
    expect(common.locator('[name="signerTitle"]')).to_have_value("Руководитель")
    expect(common.locator('[name="signerName"]')).to_have_value("")
    assert page.evaluate("""() => {
        const common = document.getElementById('remark-rdt-common');
        return common.getAttribute('aria-label') === 'Общие настройки писем' &&
            common.previousElementSibling.id === 'respDirectory' &&
            common.nextElementSibling.id === 'remark-rdt-mail';
    }""")
    for name, value in {"object": "Общий объект", "contract": "№ 123-ТЕСТ",
                        "contractDate": "01.01.2026", "issuer": "Общий надзор",
                        "signerName": "Общий подписант", "executorPhone": "+7 900 000-00-00"}.items():
        common.locator(f'[name="{name}"]').fill(value)
    common.get_by_role("button", name="Сохранить настройки").click()
    expect(common.get_by_role("status")).to_have_text("Сохранено.")

    mail = page.locator("#remark-rdt-mail-details")
    mail.locator("summary").click()
    footer = "С уважением,\nСлужба производственного контроля"
    for name, value in {
        "email": "sender@mail.ru", "password": "synthetic-secret",
        "defaultTo": "ops@example.com", "defaultCc": "audit@example.com;one@example.com", "footer": footer,
    }.items():
        mail.locator(f'[name="{name}"]').fill(value)
    mail.get_by_role("button", name="Сохранить настройки").click()
    expect(mail.get_by_role("status")).to_have_text("Сохранено.")
    settings = read(page, "настройки-рдт.json")
    assert "synthetic-secret" not in settings and "z" * 43 not in settings

    page.evaluate(BRIDGE)
    data = source_pdf()
    page.evaluate("""([workbook, encoded]) => {
      window.exonResponse = {type:'workbook', workbook};
      window.exonCatalog = {type:'catalog', project:'test-project', integration:{126:'205'},
        remarkIds:{126:'r-126',129:'r-129'}, metadata:{126:{project:'Объект из Экзона',location:'Участок №4'}},
        files:[{id:'prescription-777', name:'Предписание № 888 от 02.12.2026.pdf',numbers:[126], prescriptions:{126:{}}}]};
      window.exonFiles = {'prescription-777':{encoded,mime:'application/pdf'}};
    }""", [payload(page, [126, 129, 130], closed=[129]), base64.b64encode(data).decode()])
    page.locator("#refreshRegistry").click()
    expect(page.locator("#registryStatus")).to_contain_text("Добавлено предписаний: 1.")
    expect(page.locator("#remark-open-count")).to_have_text("Незакрытые акты · 1")
    expect(card.locator(":scope > summary")).to_contain_text("Незакрытых актов: 1")
    expect(card.locator(":scope > dl")).not_to_contain_text("129")
    storage = snapshot(page)
    keys = [name for name in storage if name.startswith("Предписания/126_")]
    assert len(keys) == 1 and base64.b64decode(storage[keys[0]]) == data
    assert all(not name.startswith("Фото/126_1_") for name in storage)
    page.locator("#refreshRegistry").click()
    expect(page.locator("#registryStatus")).to_contain_text("Добавлено предписаний: 0.")
    assert page.evaluate("attachmentRequests.at(-1)") == []

    page.reload()
    page.locator('tr[data-remark="126"] [data-remark-menu]').click()
    page.locator("#remark-row-prescriptions").click()
    details = page.locator("#remark-details")
    prescription = details.locator(".rdt-prescription")
    prescription.locator("summary").click()
    prescription.get_by_role("button", name="Предпросмотр акта", exact=True).click()
    preview = page.locator("#remark-rdt-preview")
    expect(preview.locator("article")).to_contain_text("126")
    expect(preview.locator("article img").first).to_be_visible()
    preview.get_by_role("button", name="Закрыть", exact=True).click()

    prescription.get_by_role("button", name="Предпросмотр письма и файла").click()
    expect(preview.locator('[name="to"]')).to_have_value("ops@example.com\none@example.com\ntwo@example.com")
    expect(preview.locator('[name="cc"]')).to_have_value("audit@example.com\nthree@example.com\nfour@example.com")
    expect(preview.locator('[name="subject"]')).to_have_value("Предписание №126")

    def read_document(aosr):
        with page.expect_download() as generated:
            preview.get_by_role("button", name="Скачать предписание подрядчику").click()
        assert generated.value.suggested_filename == "Предписание подрядчику №126.pdf"
        with fitz.open(generated.value.path()) as pdf, fitz.open(stream=data) as original:
            assert pdf.page_count == 3
            text = pdf[0].get_text()
            for token in ("Руководителю работ", "И. И. Примерову", "№123-ТЕСТ", "Общий объект",
                          "Общий подписант", "Исп.: Исполнитель работ", "+7 900 000-00-00",
                          "888", "02.12.2026", "28.11.2026", "Общий надзор",
                          "МОСКОВСКАЯ ИНЖЕНЕРНО-СТРОИТЕЛЬНАЯ КОМПАНИЯ"):
                assert token in text, (token, text)
            assert re.search(r"указанные в предписании\s+№888\s+от", text), text
            assert ("АОСР" in text) == aosr
            lines = [line for block in pdf[0].get_text("dict")["blocks"] for line in block.get("lines", [])]
            colors = {span["color"] for line in lines for span in line["spans"]}
            right_edges = {"".join(span["text"] for span in line["spans"]).strip(): line["bbox"][2] for line in lines}
            for label in ("Руководителю работ", "Тестовый подрядчик", "И. И. Примерову", "Общий подписант"):
                assert abs(right_edges[label] - (pdf[0].rect.width - 49.6)) < 1, (label, right_edges[label])
            assert {0xC00000, 0x003399}.issubset(colors)
            assert len(pdf[0].get_image_info()) == 1
            for i in range(original.page_count):
                assert original[i].rect == pdf[i + 1].rect
                assert original[i].get_text() == pdf[i + 1].get_text()

    close_preview = preview.get_by_role("button", name="Закрыть", exact=True)
    read_document(True)
    close_preview.click()
    details.get_by_role("button", name="Закрыть", exact=True).click()
    card.locator(":scope > summary").click()
    own.locator("summary").click()
    own.locator('[name="aosr"]').uncheck()
    own.get_by_role("button", name="Сохранить настройки").click()
    expect(own.get_by_role("status")).to_have_text("Сохранено.")
    other_card.locator(":scope > summary").click()
    other_card.locator(".rdt-settings summary").click()
    expect(other_card.locator('[name="aosr"]')).to_be_checked()

    other_trigger.click()
    expect(send_menu).to_be_visible()
    page.keyboard.press("Escape")
    other_actions = other_card.locator(".rdt-person-menu")
    other_actions.locator("summary").click()
    expect(other_actions.get_by_role("button", name="Отправить", exact=True)).to_be_visible()
    other_actions.locator("summary").click()
    trigger.click()
    send_menu.click()
    read_document(False)

    submitted = []
    def capture(route):
        request = route.request
        raw = request.post_data_buffer
        multipart = BytesParser(policy=policy.default).parsebytes(
            b"Content-Type: " + request.headers["content-type"].encode() + b"\r\n\r\n" + raw
        )
        envelope = next(part for part in multipart.iter_parts() if part.get_param("name", header="content-disposition") == "envelope")
        submitted.append((request.headers["x-miskhub-mail"], raw, json.loads(envelope.get_payload(decode=True))))
        route.fulfill(json={"ok": True, "rejected": []})
    ctx.route("http://127.0.0.1:8765/session", lambda route: route.fulfill(json={"ok": True, "token": "z" * 43}))
    ctx.route("http://127.0.0.1:8765/send", capture)
    footer_preview = preview.get_by_label("Постоянный текст в конце письма")
    expect(footer_preview).to_have_value(footer)
    expect(footer_preview).not_to_be_editable()
    preview.locator('[name="body"]').fill("Уточнённый текст письма.")
    to = preview.locator('[name="to"]')
    original_recipients = to.input_value()
    to.fill("")
    expect(preview.get_by_role("button", name="Отправить письмо")).to_be_hidden()
    to.fill(original_recipients)
    preview.get_by_role("button", name="Отправить письмо").click()
    expect(preview.get_by_role("status")).to_have_text("Письмо принято сервером SMTP.")
    assert len(submitted) == 1 and submitted[0][0] == "z" * 43
    assert b"%PDF-" in submitted[0][1] and b"synthetic-secret" in submitted[0][1] and b"smtp.mail.ru" in submitted[0][1]
    assert submitted[0][2]["body"] == "Уточнённый текст письма.\n\n" + footer
    assert submitted[0][2]["to"] == ["ops@example.com", "one@example.com", "two@example.com"]
    history = read(page, "история-отправок.json")
    assert "synthetic-secret" not in history and "person@example.com" not in history and "one@example.com" in history
    close_preview.click()

    page.reload()
    trigger.click()
    page.locator("#remark-row-mail-history").click()
    expect(preview.locator("li")).to_contain_text("Принято SMTP")
    close_preview.click()
    card.locator(":scope > summary").click()
    card.locator(".rdt-person-menu summary").click()
    card.get_by_role("button", name="История отправок").click()
    expect(preview.locator("li")).to_contain_text("Предписание №126")
    assert not errors and not requests, (errors, requests)

    page.goto(origin + "sborka-v2.19.html")
    expect(page.locator('tr[data-remark="126"] .remark-photo-tile')).to_have_count(2)
    expect(page.locator("#remark-rdt-mail")).to_be_visible()
    expect(page.locator("#remark-rdt-common")).to_have_attribute("aria-label", "Общие настройки писем")
    expect(page.locator("#respContactFields")).to_have_count(0)
    trigger.click()
    expect(send_menu).to_be_visible()
    assert not errors, errors
    ctx.close()
    print("PASS: photo migration, filtered counts, original prescription pages, letter alignment, joined numbers, mail footer and persisted history")


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=ROOT)) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory() as profile, sync_playwright() as p:
            run(p.chromium, f"http://127.0.0.1:{server.server_port}/", profile)
        server.shutdown()
