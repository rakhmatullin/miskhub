const RemarkRdtMail = (() => {
  const relay = "http://127.0.0.1:8765";
  const footerField = ["footer", "Постоянный текст в конце письма", "", true];
  const fields = [
    ["email", "Почта отправителя"], ["password", "Пароль"],
    ["defaultTo", "Адресаты по умолчанию", "", true], ["defaultCc", "Копия по умолчанию", "", true],
    footerField
  ];
  const personFields = [
    ["to", "Адресаты письма", "", true], ["cc", "Копия", "", true],
    ["subject", "Тема письма"], ["body", "Текст письма", "", true]
  ];

  function unique(values) {
    const seen = new Set();
    return values.filter(value => {
      const key = value.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function addresses(...values) {
    return unique(values.flatMap(value => String(value || "").split(/[;,\s]+/u).filter(Boolean)));
  }

  function primaryRecipients(own, defaults) {
    return addresses(defaults.defaultTo, own.to);
  }

  function message(n, own, defaults) {
    const substitute = input => input.replace(/\{номер\}/gu, String(n));
    const to = primaryRecipients(own, defaults);
    const cc = addresses(defaults.defaultCc, own.cc).filter(value => !to.some(address => address.toLowerCase() === value.toLowerCase()));
    return {
      to: to.join("\n"), cc: cc.join("\n"),
      subject: substitute(own.subject || "Об устранении замечания №{номер}"),
      body: substitute(own.body || "Добрый день!\n\nНаправляем документы по устранению замечания №{номер}.")
    };
  }

  function connection(config) {
    const login = (config.email ?? config.login ?? "").trim();
    const domain = login.slice(login.lastIndexOf("@") + 1).toLowerCase();
    const providers = {
      "gmail.com": "smtp.gmail.com", "googlemail.com": "smtp.gmail.com",
      "yandex.ru": "smtp.yandex.ru", "yandex.com": "smtp.yandex.ru", "ya.ru": "smtp.yandex.ru",
      "outlook.com": "smtp-mail.outlook.com", "hotmail.com": "smtp-mail.outlook.com",
      "live.com": "smtp-mail.outlook.com"
    };
    const legacy = config.login === login && config.host;
    const host = legacy || Object.getOwnPropertyDescriptor(providers, domain)?.value || "smtp.mail.ru";
    return {
      host, login, port: legacy ? Number(config.port || 465) : host === "smtp-mail.outlook.com" ? 587 : 465,
      from: legacy && config.from || login, fromName: legacy && config.fromName || ""
    };
  }

  function recipients(mail) {
    const to = addresses(mail.to);
    return {to, cc: addresses(mail.cc).filter(value => !to.some(address => address.toLowerCase() === value.toLowerCase()))};
  }

  async function vault(mode, action) {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("miskhub-remarks-mail", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("vault");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("vault", mode);
        const request = action(tx.objectStore("vault"));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  const retrieve = () => vault("readonly", store => store.get("smtp"));
  async function credentials() {
    const entry = await retrieve();
    if (!entry) return {};
    const bytes = await crypto.subtle.decrypt({name: "AES-GCM", iv: entry.iv}, entry.key, entry.ciphertext);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  function saveCredentials(password, {host, login}) {
    return navigator.locks.request("miskhub-remarks-smtp", async () => {
      const key = await crypto.subtle.generateKey({name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const old = await credentials();
      const secret = {host, login, password: "", token: old.token || ""};
      if (old.host === host && old.login === login) secret.password = old.password;
      if (password) secret.password = password;
      const raw = new TextEncoder().encode(JSON.stringify(secret));
      const ciphertext = await crypto.subtle.encrypt({name: "AES-GCM", iv}, key, raw);
      await vault("readwrite", store => store.put({key, iv, ciphertext}, "smtp"));
    });
  }

  const clearCredentials = () => navigator.locks.request("miskhub-remarks-smtp",
    () => vault("readwrite", store => store.delete("smtp")));

  async function request(path, options = {}) {
    try {
      const response = await fetch(relay + path, {
        ...options, cache: "no-store", redirect: "error", credentials: "omit",
        signal: AbortSignal.timeout(path === "/send" ? 90000 : 8000)
      });
      const reply = await response.json();
      if (!response.ok || !reply.ok) throw new Error(reply.error || "Помощник не подтвердил запрос.");
      return reply;
    } catch (error) {
      if (!["TypeError", "SyntaxError", "TimeoutError"].includes(error.name)) throw error;
      if (path === "/send") {
        const unknown = new Error("Нет подтверждения SMTP. Перед повторной отправкой проверьте почту.");
        unknown.deliveryUnknown = true;
        throw unknown;
      }
      throw new Error("Не удалось подключиться к локальному помощнику. Проверьте его версию, запуск и разрешение браузера на доступ к локальной сети.");
    }
  }

  async function send(config, mail, attachment) {
    const smtp = connection(config);
    const secret = await credentials();
    if (!smtp.login || !secret.password || secret.host !== smtp.host || secret.login !== smtp.login) {
      throw new Error("Сохраните почту и пароль в разделе «Почта».");
    }
    const {to, cc} = recipients(mail);
    if (!to.length) throw new Error("Укажите хотя бы одного адресата.");
    if (attachment.bytes.byteLength > 35 * 1024 * 1024) throw new Error("Вложение превышает 35 МБ.");
    const footer = config.footer?.trim() ? config.footer : "";
    const body = footer ? [mail.body.trimEnd(), footer].filter(Boolean).join("\n\n") : mail.body;
    const envelope = {...smtp, password: secret.password,
      to, cc, subject: mail.subject, body, filename: attachment.filename};
    const form = new FormData();
    form.append("envelope", new Blob([JSON.stringify(envelope)], {type: "application/json"}));
    form.append("pdf", new Blob([attachment.bytes], {type: "application/pdf"}), "prescription.pdf");
    const session = await request("/session");
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(session.token)) throw new Error("Обновите локальный помощник.");
    const reply = await request("/send", {method: "POST", headers: {"X-MiskHub-Mail": session.token}, body: form});
    return reply.rejected || [];
  }

  return {fields, footerField, personFields, message, primaryRecipients, recipients, connection, credentials, saveCredentials, clearCredentials, send};
})();
