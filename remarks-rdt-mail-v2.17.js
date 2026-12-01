const RemarkRdtMail = (() => {
  const url = "http://127.0.0.1:8765/send";
  const fields = [
    ["host", "Сервер SMTP"], ["port", "Порт SMTP", "465"], ["login", "Логин SMTP"],
    ["from", "Адрес отправителя"], ["fromName", "Имя отправителя"],
    ["defaultTo", "Адресаты по умолчанию", "", true], ["defaultCc", "Копия по умолчанию", "", true]
  ];
  const personFields = [
    ["to", "Кому", "", true], ["cc", "Копия", "", true],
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

  function message(n, person, own, defaults) {
    const substitute = input => input.replace(/\{номер\}/gu, String(n));
    const to = addresses(defaults.defaultTo, own.to || person.email);
    const cc = addresses(defaults.defaultCc, own.cc).filter(value => !to.some(address => address.toLowerCase() === value.toLowerCase()));
    return {
      to: to.join("\n"), cc: cc.join("\n"),
      subject: substitute(own.subject || "Об устранении замечания №{номер}"),
      body: substitute(own.body || "Добрый день!\n\nНаправляем документы по устранению замечания №{номер}.")
    };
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

  function saveCredentials(value, host, login) {
    return navigator.locks.request("miskhub-remarks-smtp", async () => {
      const key = await crypto.subtle.generateKey({name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const old = await credentials();
      const secret = {host, login, password: "", token: old.token || ""};
      if (old.host === host && old.login === login) secret.password = old.password;
      for (const field of ["password", "token"]) {
        if (Object.hasOwn(value, field)) secret[field] = value[field];
      }
      const raw = new TextEncoder().encode(JSON.stringify(secret));
      const ciphertext = await crypto.subtle.encrypt({name: "AES-GCM", iv}, key, raw);
      await vault("readwrite", store => store.put({key, iv, ciphertext}, "smtp"));
    });
  }

  const clearCredentials = () => navigator.locks.request("miskhub-remarks-smtp",
    () => vault("readwrite", store => store.delete("smtp")));

  async function send(config, mail, attachment) {
    const secret = await credentials();
    if (!config.host || !config.login || !secret.token || !secret.password ||
        secret.host !== config.host || secret.login !== config.login) {
      throw new Error("Сохраните сервер, логин, пароль и код подключения в разделе «Почта для РДТ».");
    }
    const to = addresses(mail.to), cc = addresses(mail.cc)
      .filter(value => !to.some(address => address.toLowerCase() === value.toLowerCase()));
    if (!to.length) throw new Error("Укажите хотя бы одного адресата.");
    if (attachment.bytes.byteLength > 35 * 1024 * 1024) throw new Error("Вложение превышает 35 МБ.");
    const envelope = {
      host: config.host, port: Number(config.port || 465), login: config.login,
      password: secret.password, from: config.from || config.login, fromName: config.fromName || "",
      to, cc, subject: mail.subject, body: mail.body, filename: attachment.filename
    };
    const form = new FormData();
    form.append("envelope", new Blob([JSON.stringify(envelope)], {type: "application/json"}));
    form.append("pdf", new Blob([attachment.bytes], {type: "application/pdf"}), "rdt.pdf");
    let response;
    try {
      response = await fetch(url, {
        method: "POST", headers: {"X-MiskHub-Mail": secret.token}, body: form,
        redirect: "error", credentials: "omit", signal: AbortSignal.timeout(90000)
      });
    } catch (error) {
      throw new Error(error.name === "TimeoutError" ? "Нет подтверждения SMTP. Перед повторной отправкой проверьте почту." :
        "Локальный помощник недоступен. Проверьте запуск и разрешение браузера на доступ к локальной сети.");
    }
    const reply = await response.json();
    if (!response.ok || !reply.ok) throw new Error(reply.error || "SMTP не подтвердил отправку.");
    return reply.rejected || [];
  }

  return {fields, personFields, message, credentials, saveCredentials, clearCredentials, send};
})();
