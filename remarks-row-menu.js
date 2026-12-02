(() => {
  const menu = $("remark-row-menu");
  const checkbox = $("remark-row-skp");
  const download = $("remark-row-download");
  const status = $("remark-row-status");
  const send = $("remark-row-send");
  const history = $("remark-row-mail-history");
  let active;

  function sync() {
    checkbox.disabled = download.disabled = !active || active.busy;
    if (send) {
      send.hidden = !active?.canSend;
      send.disabled = history.disabled = checkbox.disabled;
    }
  }

  function position() {
    if (!active || !menu.matches(":popover-open")) return;
    if (!active.trigger.isConnected || active.folder !== dirHandle) {
      menu.hidePopover();
      return;
    }
    const anchor = active.trigger.getBoundingClientRect();
    const viewport = document.documentElement;
    const left = Math.max(8, Math.min(anchor.right - menu.offsetWidth, viewport.clientWidth - menu.offsetWidth - 8));
    const availableBottom = viewport.clientHeight - menu.offsetHeight - 8;
    const preferredTop = anchor.bottom + 4 <= availableBottom ? anchor.bottom + 4 : anchor.top - menu.offsetHeight - 4;
    const top = Math.max(8, Math.min(preferredTop, availableBottom));
    menu.style.left = left + "px";
    menu.style.top = top + "px";
  }

  function message(text, error = false) {
    status.textContent = text;
    status.hidden = !text;
    status.classList.toggle("bad", error);
    position();
  }

  $("open").addEventListener("click", event => {
    const trigger = event.target.closest("[data-remark-menu]");
    if (!trigger || !dirHandle) return;
    event.preventDefault();
    if (active?.trigger === trigger && menu.matches(":popover-open")) {
      menu.hidePopover();
      return;
    }
    active?.trigger.setAttribute("aria-expanded", "false");
    const number = Number(trigger.dataset.remarkMenu);
    active = {trigger, number, folder: dirHandle, busy: false};
    checkbox.checked = comments[number]?.skp === true;
    download.setAttribute("aria-label", "Скачать акт Word №" + number);
    trigger.setAttribute("aria-expanded", "true");
    message("");
    sync();
    if (!menu.matches(":popover-open")) menu.showPopover({source: trigger});
    position();
    download.focus({preventScroll: true});
    if (send) {
      const opened = active;
      RemarkRdtUI.canSend(opened.folder, RemarksStore.forNumber(number)).then(eligible => {
        if (active !== opened || !menu.matches(":popover-open")) return;
        opened.canSend = eligible;
        sync();
        position();
      });
    }
  });
  menu.addEventListener("toggle", () => {
    if (menu.matches(":popover-open") || !active) return;
    const trigger = active.trigger;
    trigger.setAttribute("aria-expanded", "false");
    if (menu.contains(document.activeElement) && trigger.isConnected) trigger.focus({preventScroll: true});
    active = null;
  });
  window.addEventListener("resize", position);
  window.addEventListener("scroll", position, true);
  new MutationObserver(position).observe($("open"), {childList: true});

  async function run(action) {
    const current = active;
    if (!current || current.busy || current.folder !== dirHandle) return;
    current.busy = true;
    sync();
    try {
      const note = await action(current);
      if (active === current) message(note);
    } catch (error) {
      if (active === current) {
        checkbox.checked = comments[current.number]?.skp === true;
        message(error.message, true);
      }
    } finally {
      if (active === current) {
        current.busy = false;
        sync();
      }
    }
  }

  $("remark-row-act-preview")?.addEventListener("click", () => {
    if (!active || active.busy) return;
    const {number, folder} = active;
    menu.hidePopover();
    RemarkRdtUI.preview("act", number, folder);
  });
  $("remark-row-prescriptions")?.addEventListener("click", () => {
    if (!active || active.busy) return;
    const view = active.trigger.closest("tr")?.querySelector(".remark-number");
    menu.hidePopover();
    view?.click();
  });

  send?.addEventListener("click", () => {
    if (!active?.canSend || active.busy) return;
    const {number, folder} = active;
    menu.hidePopover();
    RemarkRdtUI.choosePrescription(folder, number);
  });
  history?.addEventListener("click", () => {
    if (!active || active.busy) return;
    const {number, folder} = active;
    menu.hidePopover();
    RemarkRdtUI.showHistory(folder, {n: number});
  });

  checkbox.addEventListener("change", () => {
    const enabled = checkbox.checked;
    run(async ({number, folder}) => {
      message("Сохраняем…");
      await saveSkp(number, enabled, folder);
      return "Сохранено.";
    });
  });
  download.addEventListener("click", () => run(async ({number, folder}) => {
    if (RemarkPhotos.busy()) throw new Error("Дождитесь окончания записи вложений.");
    message("Готовим акт…");
    const {blob, name} = await makeAct(number, folder);
    if (folder !== dirHandle) throw new Error("Рабочая папка изменилась.");
    downloadFile(blob, name);
    return "Акт скачивается.";
  }));
})();
