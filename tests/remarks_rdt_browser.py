"""Exercise migration, the Exon prescription stream, RDT preview and the local mail request."""
import base64
import functools
import tempfile
import threading
from http.server import ThreadingHTTPServer

import fitz
from playwright.sync_api import expect, sync_playwright

from remarks_attachments_browser import bitmap, put_bytes
from remarks_browser import Handler, ROOT, add, choose, dump, read, row, snapshot, start, write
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
    dump(page, [126, 129])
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

    add(page, organization="Тестовый подрядчик")
    choose(page, row(page, 126), "подрядчик")
    card = page.locator("#respCards > details")
    card.locator(":scope > summary").click()
    own = card.locator(".rdt-settings")
    own.locator("summary").click()
    for name, value in {
        "recipientTitle": "Руководителю работ", "contract": "123-ТЕСТ", "signerName": "Подписант",
        "to": "one@example.com\ntwo@example.com", "cc": "three@example.com;four@example.com",
        "subject": "РДТ №{номер}", "body": "Материалы по №{номер}.",
    }.items():
        own.locator(f'[name="{name}"]').fill(value)
    own.get_by_role("button", name="Сохранить настройки").click()
    expect(own.get_by_role("status")).to_have_text("Сохранено.")
    mail = page.locator("#remark-rdt-mail-details")
    mail.locator("summary").click()
    for name, value in {
        "host": "smtp.example.com", "login": "sender@example.com", "password": "synthetic-secret",
        "token": "z" * 43, "defaultTo": "ops@example.com", "defaultCc": "audit@example.com;one@example.com",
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
        files:[{id:'prescription-777', name:'Предписание 777.pdf',numbers:[126], prescriptions:{126:{}}}]};
      window.exonFiles = {'prescription-777':{encoded,mime:'application/pdf'}};
    }""", [payload(page, [126, 129]), base64.b64encode(data).decode()])
    page.locator("#refreshRegistry").click()
    expect(page.locator("#registryStatus")).to_contain_text("Добавлено предписаний: 1.")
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
    expect(preview.locator('[name="subject"]')).to_have_value("РДТ №126")
    with page.expect_download() as generated:
        preview.get_by_role("button", name="Скачать РДТ с предписанием").click()
    with fitz.open(generated.value.path()) as pdf, fitz.open(stream=data) as original:
        assert pdf.page_count == 3
        text = pdf[0].get_text()
        for token in ("Руководителю работ", "123-ТЕСТ", "Объект из Экзона", "Подписант", "777", "01.12.2026",
                      "Тестовый надзор", "№ 126 (205)"):
            assert token in text, (token, text)
        for i in range(original.page_count):
            assert original[i].rect == pdf[i + 1].rect
            assert original[i].get_text() == pdf[i + 1].get_text()

    submitted = []
    def capture(route):
        request = route.request
        submitted.append((request.headers["x-miskhub-mail"], request.post_data_buffer))
        route.fulfill(json={"ok": True, "rejected": []})
    ctx.route("http://127.0.0.1:8765/send", capture)
    preview.get_by_role("button", name="Отправить письмо").click()
    expect(preview.get_by_role("status")).to_have_text("Письмо принято сервером SMTP.")
    assert len(submitted) == 1 and submitted[0][0] == "z" * 43
    assert b"%PDF-" in submitted[0][1] and b"synthetic-secret" in submitted[0][1]
    assert not errors and not requests, (errors, requests)

    page.goto(origin + "sborka-v2.16.html")
    expect(page.locator('tr[data-remark="129"] .remark-photo-tile')).to_have_count(1)
    expect(page.locator("#remark-rdt-mail")).to_have_count(0)
    ctx.close()
    print("PASS: photos kept on collision, Exon PDF persisted once, DOCX and RDT previews, default mail lists and local relay request")


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=ROOT)) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory() as profile, sync_playwright() as p:
            run(p.chromium, f"http://127.0.0.1:{server.server_port}/", profile)
        server.shutdown()
