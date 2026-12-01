"""Exercise migration, the Exon prescription stream, contractor document preview and the local mail request."""
import base64
import functools
import tempfile
import threading
from http.server import ThreadingHTTPServer

import fitz
from playwright.sync_api import expect, sync_playwright

from remarks_attachments_browser import bitmap, put_bytes
from remarks_browser import Handler, ROOT, add, choose, dump, read, row, snapshot, start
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

    person_id = add(page, organization="Тестовый подрядчик", email="person@example.com")
    choose(page, row(page, 126), "подрядчик")
    choose(page, row(page, 129), "подрядчик")
    expect(page.locator("#remark-open-count")).to_have_text("Незакрытые акты · 3")
    page.locator("#respFilter").select_option(person_id)
    expect(page.locator("#remark-open-count")).to_have_text("Незакрытые акты · 2")
    card = page.locator("#respCards > details")
    card.locator(":scope > summary").click()
    own = card.locator(".rdt-settings")
    own.locator("summary").click()
    for name, value in {
        "recipient": "Руководителю работ\nТестовый подрядчик\nИ. И. Примерову", "signerName": "Подписант",
        "to": "one@example.com\ntwo@example.com", "cc": "three@example.com;four@example.com",
        "subject": "Предписание №{номер}", "body": "Материалы по №{номер}.",
    }.items():
        own.locator(f'[name="{name}"]').fill(value)
    own.get_by_role("button", name="Сохранить настройки").click()
    expect(own.get_by_role("status")).to_have_text("Сохранено.")
    common = page.locator("#remark-rdt-common-details")
    common.locator("summary").click()
    expect(common.locator('[name="aosr"]')).to_be_checked()
    for name, value in {"object": "Общий объект", "contract": "123-ТЕСТ",
                        "contractDate": "01.01.2026", "issuer": "Общий надзор"}.items():
        common.locator(f'[name="{name}"]').fill(value)
    common.get_by_role("button", name="Сохранить настройки").click()
    expect(common.get_by_role("status")).to_have_text("Сохранено.")

    mail = page.locator("#remark-rdt-mail-details")
    mail.locator("summary").click()
    for name, value in {
        "email": "sender@mail.ru", "password": "synthetic-secret",
        "defaultTo": "ops@example.com", "defaultCc": "audit@example.com;one@example.com",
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
    expect(card.locator("dl")).not_to_contain_text("129")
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
    expect(preview.locator('[name="to"]')).to_have_value("ops@example.com\nperson@example.com\none@example.com\ntwo@example.com")
    expect(preview.locator('[name="cc"]')).to_have_value("audit@example.com\nthree@example.com\nfour@example.com")
    expect(preview.locator('[name="subject"]')).to_have_value("Предписание №126")

    def read_document(aosr):
        with page.expect_download() as generated:
            preview.get_by_role("button", name="Скачать предписание подрядчику").click()
        assert generated.value.suggested_filename == "Предписание подрядчику №126.pdf"
        with fitz.open(generated.value.path()) as pdf, fitz.open(stream=data) as original:
            assert pdf.page_count == 3
            text = pdf[0].get_text()
            for token in ("Руководителю работ", "И. И. Примерову", "123-ТЕСТ", "Общий объект",
                          "Подписант", "888", "02.12.2026", "28.11.2026", "Общий надзор",
                          "МОСКОВСКАЯ ИНЖЕНЕРНО-СТРОИТЕЛЬНАЯ КОМПАНИЯ"):
                assert token in text, (token, text)
            assert ("АОСР" in text) == aosr
            colors = {span["color"] for block in pdf[0].get_text("dict")["blocks"]
                      for line in block.get("lines", []) for span in line["spans"]}
            assert {0xC00000, 0x003399}.issubset(colors)
            assert len(pdf[0].get_image_info()) == 1
            for i in range(original.page_count):
                assert original[i].rect == pdf[i + 1].rect
                assert original[i].get_text() == pdf[i + 1].get_text()

    close_preview = preview.get_by_role("button", name="Закрыть", exact=True)
    read_document(True)
    close_preview.click()
    details.get_by_role("button", name="Закрыть", exact=True).click()
    common.locator("summary").click()
    common.locator('[name="aosr"]').uncheck()
    common.get_by_role("button", name="Сохранить настройки").click()
    expect(common.get_by_role("status")).to_have_text("Сохранено.")

    unassigned = page.locator('tr[data-remark="130"] [data-remark-menu]')
    unassigned.click()
    expect(page.locator("#remark-row-send")).to_be_hidden()
    page.keyboard.press("Escape")
    trigger = page.locator('tr[data-remark="126"] [data-remark-menu]')
    trigger.click()
    page.locator("#remark-row-send").click()
    read_document(False)

    submitted = []
    def capture(route):
        request = route.request
        submitted.append((request.headers["x-miskhub-mail"], request.post_data_buffer))
        route.fulfill(json={"ok": True, "rejected": []})
    ctx.route("http://127.0.0.1:8765/session", lambda route: route.fulfill(json={"ok": True, "token": "z" * 43}))
    ctx.route("http://127.0.0.1:8765/send", capture)
    preview.get_by_role("button", name="Отправить письмо").click()
    expect(preview.get_by_role("status")).to_have_text("Письмо принято сервером SMTP.")
    assert len(submitted) == 1 and submitted[0][0] == "z" * 43
    assert b"%PDF-" in submitted[0][1] and b"synthetic-secret" in submitted[0][1] and b"smtp.mail.ru" in submitted[0][1]
    history = read(page, "история-отправок.json")
    assert "synthetic-secret" not in history and "person@example.com" in history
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

    page.goto(origin + "sborka-v2.17.html")
    expect(page.locator('tr[data-remark="126"] .remark-photo-tile')).to_have_count(2)
    expect(page.locator("#remark-rdt-mail")).to_be_visible()
    expect(page.locator("#remark-rdt-common")).to_have_count(0)
    assert not errors, errors
    ctx.close()
    print("PASS: photo migration, filtered counts, original prescription pages, letterhead and АОСР, local sending and persisted history")


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=ROOT)) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory() as profile, sync_playwright() as p:
            run(p.chromium, f"http://127.0.0.1:{server.server_port}/", profile)
        server.shutdown()
