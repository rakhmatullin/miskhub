"""Run with python -B tests/sitecontrol_browser.py. Needs Chromium and Playwright.

Optional independent QR decoding needs Pillow and zxing-cpp.
"""
import base64
import functools
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import shutil
import threading

from playwright.sync_api import expect, sync_playwright

try:
    from PIL import Image
    import zxingcpp
except ImportError:
    zxingcpp = None

ROOT = Path(__file__).resolve().parents[1]


class Handler(SimpleHTTPRequestHandler):
    def translate_path(self, path):
        if path.startswith("/miskhub/"):
            path = path[len("/miskhub"):]
        return super().translate_path(path)

    def log_message(self, *_):
        pass


def check_qr(page, expected=None):
    data = page.locator("dialog img").get_attribute("src")
    assert data.startswith("data:image/gif;base64,")
    if zxingcpp:
        payload = base64.b64decode(data.split(",", 1)[1])
        decoded = zxingcpp.read_barcode(Image.open(io.BytesIO(payload)).convert("RGB"))
        assert decoded is not None
        if expected:
            assert decoded.text == expected, decoded.text
        else:
            assert decoded.text.startswith("BEGIN:VCARD") and "TEL;TYPE=VOICE:+12025550123" in decoded.text


def mobile(browser, origin):
    context = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
    context.add_init_script("""
      window.showDirectoryPicker = undefined;
      Object.defineProperty(navigator, "clipboard", {value: {
        readText() { return Promise.reject(new DOMException("Denied", "NotAllowedError")); }
      }});
    """)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(origin + "/miskhub/sitecontrol/")
    page.get_by_role("button", name="Открыть демо").click()
    expect(page.get_by_role("heading", name="Демо · Строительная площадка")).to_be_visible()
    expect(page.get_by_role("heading", name="Требуют внимания")).to_be_visible()
    page.get_by_role("button", name="QR для звонка").click()
    check_qr(page, "tel:+12025550123")
    page.get_by_role("button", name="Визитка").click()
    check_qr(page)
    page.get_by_role("button", name="Закрыть", exact=True).click()
    page.get_by_role("searchbox", name="Поиск участников").fill("5550142")
    expect(page.get_by_role("button", name="Бригада разнорабочих", exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="Погрузчик №1", exact=True)).to_have_count(0)
    page.get_by_role("button", name="Бригада разнорабочих", exact=True).click()
    page.get_by_role("button", name="QR", exact=True).click()
    page.get_by_role("button", name="Вставить номер участника").click()
    page.get_by_role("button", name="Вставить из буфера").click()
    expect(page.get_by_text("Автоматическая вставка недоступна", exact=False)).to_be_visible()
    page.get_by_label("Номер телефона", exact=True).fill("+1 202 555 0143")
    page.get_by_label("Имя или роль").fill("<b>Второй контакт</b>")
    page.get_by_role("button", name="Сохранить номер").click()
    expect(page.get_by_role("link", name="<b>Второй контакт</b>")).to_be_visible()
    assert page.get_by_role("link", name="<b>Второй контакт</b>").get_attribute("href") == "tel:+12025550143"
    page.get_by_role("button", name="Проверен", exact=True).click()
    expect(page.get_by_text("Личный обход в", exact=False)).to_be_visible()
    page.get_by_role("button", name="Ещё", exact=True).click()
    page.get_by_role("button", name="Сводка смены").click()
    with page.expect_download() as downloaded:
        page.get_by_role("button", name="Скачать текст").click()
    report = Path(downloaded.value.path()).read_text()
    assert "Уборка площадки" in report and "+12025550143" not in report
    assert page.evaluate("document.documentElement.scrollWidth === window.innerWidth")
    page.set_viewport_size({"width": 320, "height": 650})
    assert page.evaluate("document.documentElement.scrollWidth === window.innerWidth")
    page.evaluate("navigator.serviceWorker.ready")
    page.wait_for_function("navigator.serviceWorker.controller !== null")
    context.set_offline(True)
    page.reload()
    expect(page.get_by_role("button", name="Открыть демо")).to_be_visible()
    page.get_by_role("button", name="Открыть демо").click()
    expect(page.get_by_role("heading", name="Демо · Строительная площадка")).to_be_visible()
    assert not errors, errors
    context.close()


def local(browser, origin):
    context = browser.new_context()
    context.add_init_script("""
      window.testFolder = async (name = "Fixture") =>
        (await navigator.storage.getDirectory()).getDirectoryHandle(name, {create: true});
      window.showDirectoryPicker = () => window.testFolder(window.fixtureName);
    """)
    page = context.new_page()
    page.goto(origin + "/miskhub/sitecontrol/")
    page.get_by_role("button", name="Создать в папке").click()
    page.get_by_role("button", name="Настроить объект").click()
    page.get_by_label("Название", exact=True).fill("Объект А")
    page.get_by_role("button", name="Создать объект").click()
    page.get_by_role("button", name="Открыть смену").click()
    page.get_by_role("dialog").get_by_role("button", name="Открыть смену").click()
    page.get_by_role("button", name="Добавить участника", exact=True).click()
    page.get_by_role("button", name="Самосвал", exact=True).click()
    expect(page.get_by_role("heading", name="Самосвал №1")).to_be_visible()
    page.get_by_role("button", name="Прибыл · новый визит").click()
    page.get_by_role("dialog").get_by_role("button", name="Прибыл", exact=True).click()
    page.get_by_role("button", name="Выехал", exact=True).click()
    expect(page.get_by_text("Выехал в", exact=False)).to_be_visible()
    page.reload()
    expect(page.get_by_role("heading", name="Объект А")).to_be_visible()
    page.get_by_text("Завершили или убыли", exact=False).click()
    expect(page.get_by_role("button", name="Самосвал №1", exact=True)).to_be_visible()
    page.get_by_role("button", name="Ещё", exact=True).click()
    with page.expect_download() as downloaded:
        page.get_by_role("button", name="Выгрузить журнал JSON").click()
    backup = json.loads(Path(downloaded.value.path()).read_text())
    assert backup["journal"][-1]["operation"]["type"] == "departTrip"

    result = page.evaluate("""
      async () => {
        const {localProvider} = await import('../storage/local-provider.js');
        const {newOperation} = await import('../storage/workspace.js');
        const {sitecontrol} = await import('./domain.js');
        const folder = await testFolder();
        const original = await folder.getDirectoryHandle('.miskhub');
        const copy = await (await testFolder("Restored")).getDirectoryHandle('.miskhub', {create: true});
        async function cloneTree(source, target) {
          for await (const [name, handle] of source.entries()) {
            if (handle.kind === 'directory') {
              await cloneTree(handle, await target.getDirectoryHandle(name, {create: true}));
            } else {
              const writer = await (await target.getFileHandle(name, {create: true})).createWritable();
              await writer.write(await handle.getFile());
              await writer.close();
            }
          }
        }
        await cloneTree(original, copy);
        const tools = {sitecontrol};
        const restored = await localProvider(await testFolder("Restored")).openWorkspace(tools);
        const {state} = await restored.query({toolId: 'sitecontrol'});
        const a = await localProvider(folder).openWorkspace(tools);
        const b = await localProvider(folder).openWorkspace(tools);
        await a.query({toolId: 'sitecontrol'});
        await b.query({toolId: 'sitecontrol'});
        const config = {toolId: 'sitecontrol', type: 'objectPolicy', payload: {objectId: state.objects[0].id, checkMinutes: 45}};
        const op1 = newOperation(a, config);
        const op2 = newOperation(b, config);
        const commits = await Promise.allSettled([a.commit(op1), b.commit(op2)]);
        const retry = await a.commit(op1);
        const oldJournal = await original.getDirectoryHandle('journal');
        const staged = await (await oldJournal.getFileHandle('uncommitted.json', {create: true})).createWritable();
        await staged.write('incomplete');
        await staged.close();
        const afterStage = await a.query({toolId: 'sitecontrol'});
        const markers = await original.getDirectoryHandle('commits');
        await markers.removeEntry('000000000002.json');
        let corruption;
        try { await a.query({toolId:'sitecontrol'}); } catch (error) { corruption = error.code; }
        return { restored: state.trips[0].departedAt !== null, commit: commits[0].status,
          conflict: commits[1].reason?.code, replay: retry.duplicate, stage: afterStage.revision, incomplete: afterStage.incomplete, corruption };
      }
    """)
    assert result == {"restored": True, "commit": "fulfilled", "conflict": "CONFLICT",
                      "replay": True, "stage": len(backup["journal"]) + 1, "incomplete": 1, "corruption": "JOURNAL"}, result
    page.get_by_role("button", name="Закрыть пространство").click()
    page.get_by_role("dialog").get_by_role("button", name="Закрыть пространство").click()
    page.get_by_role("button", name="Восстановить из JSON").click()
    bad = json.loads(json.dumps(backup))
    bad["journal"][0]["operation"]["payload"]["name"] = "Изменённый журнал"
    upload = page.get_by_label("Резервный журнал MISKHub")
    upload.set_input_files({"name": "bad.json", "mimeType": "application/json", "buffer": json.dumps(bad).encode()})
    expect(page.get_by_text("Контрольные суммы", exact=False)).to_be_visible()
    upload.set_input_files({"name": "restore.json", "mimeType": "application/json", "buffer": json.dumps(backup).encode()})
    expect(page.get_by_text("Журнал проверен", exact=False)).to_be_visible()
    page.get_by_role("button", name="Выбрать папку и восстановить").click()
    expect(page.get_by_text("нужна новая пустая папка", exact=False)).to_be_visible()
    page.evaluate("window.fixtureName = 'Restored JSON'")
    page.get_by_role("button", name="Выбрать папку и восстановить").click()
    expect(page.get_by_role("heading", name="Объект А")).to_be_visible()
    page.get_by_role("button", name="Ещё", exact=True).click()
    with page.expect_download() as downloaded:
        page.get_by_role("button", name="Выгрузить журнал JSON").click()
    restored_backup = json.loads(Path(downloaded.value.path()).read_text())
    assert restored_backup["manifest"]["id"] == backup["manifest"]["id"]
    assert restored_backup["manifest"]["generation"] != backup["manifest"]["generation"]
    assert len(restored_backup["journal"]) == len(backup["journal"])

    page.get_by_role("button", name="Настройки", exact=True).click()
    page.get_by_label("Объекты", exact=True).select_option("multiple")
    page.get_by_role("button", name="Сохранить настройки").click()
    page.get_by_role("button", name="Добавить объект", exact=True).click()
    page.get_by_label("Название", exact=True).fill("Объект Б")
    page.get_by_role("button", name="Создать объект").click()
    expect(page.get_by_role("heading", name="Объект Б")).to_be_visible()
    page.reload()
    expect(page.get_by_role("heading", name="Объекты", exact=True)).to_be_visible()
    expect(page.get_by_role("heading", name="Объект Б")).to_be_visible()
    expect(page.get_by_role("heading", name="Объект А")).to_be_visible()
    page.locator("section").filter(has=page.get_by_role("heading", name="Объект Б")).get_by_role("button", name="Открыть объект").click()
    page.get_by_role("button", name="Ещё", exact=True).click()
    page.get_by_role("button", name="Архивировать этот объект").click()
    page.get_by_role("button", name="Архивировать", exact=True).click()
    expect(page.get_by_role("heading", name="Объект А")).to_be_visible()
    page.get_by_role("button", name="Ещё", exact=True).click()
    page.get_by_role("button", name="Восстановить объект").click()
    expect(page.get_by_role("button", name="Восстановить объект")).to_have_count(0)
    context.close()


def hub(browser, origin):
    page = browser.new_page(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
    page.add_init_script("""
      window.graphLabels = [];
      const draw = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (text, ...params) {
        window.graphLabels.push(text);
        return draw.call(this, text, ...params);
      };
    """)
    page.goto(origin + "/miskhub/")
    expect(page.locator("canvas")).to_be_visible()
    page.wait_for_function("graphLabels.includes('SiteControl') && graphLabels.includes('Замечания')")
    version = page.get_by_role("navigation", name="Версия графа MISKHub")
    expect(version.locator("[aria-current]")).to_have_text("v1.11")
    version.get_by_role("link", name="v1.10").click()
    expect(version.locator("[aria-current]")).to_have_text("v1.10")
    page.wait_for_function("graphLabels.includes('Замечания')")
    assert "SiteControl" not in page.evaluate("graphLabels")
    version.get_by_role("link", name="v1.11").click()
    link = page.get_by_role("link", name="SiteControl", exact=True)
    expect(link).to_be_in_viewport(ratio=1)
    assert link.get_attribute("href") == "./sitecontrol/"
    assert link.evaluate("""a => {
      const r = a.getBoundingClientRect();
      return r.height >= 44 && a.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }""")
    link.click()
    expect(page).to_have_url(origin + "/miskhub/sitecontrol/")
    expect(page.get_by_role("button", name="Открыть демо")).to_be_visible()
    page.goto(origin + "/miskhub/sborka.html")
    expect(page.locator(".version-switch [aria-current]")).to_have_text("v2.22")
    expect(page.locator(".version-switch").get_by_role("link", name="v2.21")).to_be_visible()
    page.goto(origin + "/miskhub/ttr.html")
    expect(page.locator("body")).to_contain_text("ТТР")
    page.close()


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=ROOT)) as web, sync_playwright() as p:
        threading.Thread(target=web.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{web.server_port}"
        browser = p.chromium.launch(executable_path=shutil.which("chromium"), headless=True,
                                    args=["--enable-unsafe-swiftshader"])
        mobile(browser, origin)
        local(browser, origin)
        hub(browser, origin)
        browser.close()
        web.shutdown()
    print("SiteControl browser scenarios passed" + (" with independent QR decoding" if zxingcpp else " (QR images only)"))
