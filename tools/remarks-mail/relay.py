#!/usr/bin/env python3
"""Loopback SMTP transport for MISKHub. Run with Python 3.10 or later."""
import hmac
import json
import re
import secrets
import smtplib
import ssl
from email import policy
from email.headerregistry import Address
from email.message import EmailMessage
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ORIGIN = "https://rakhmatullin.github.io"
HOST = "127.0.0.1"
PORT = 8765
MAX_PDF = 35 * 1024 * 1024
HOSTNAME = re.compile(r"[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?")
ADDRESS = re.compile(r"[^\s<>,;:@]+@[^\s<>,;:@]+")


class RequestError(ValueError):
    pass


def field(data, name, limit=512, required=True, multiline=False):
    value = data.get(name, "")
    if (not isinstance(value, str) or (required and not value.strip()) or len(value) > limit
            or "\x00" in value or (not multiline and any(c in value for c in "\r\n"))):
        raise RequestError(f"Проверьте поле письма «{name}».")
    return value


def mail_address(value):
    if not isinstance(value, str) or not ADDRESS.fullmatch(value) or len(value) > 254:
        raise RequestError("Проверьте адреса электронной почты.")
    try:
        return Address(addr_spec=value)
    except ValueError:
        raise RequestError("Проверьте адреса электронной почты.") from None


def addresses(data, name):
    values = data.get(name)
    if not isinstance(values, list) or (name == "to" and not values):
        raise RequestError("Укажите хотя бы одного адресата.")
    return tuple(mail_address(value) for value in values)


def send_mail(data, pdf):
    if not isinstance(data, dict) or not pdf.startswith(b"%PDF-") or len(pdf) > MAX_PDF:
        raise RequestError("Нужен PDF размером до 35 МБ.")
    host = field(data, "host", 253)
    port = data.get("port")
    if not HOSTNAME.fullmatch(host) or port not in (465, 587):
        raise RequestError("Проверьте адрес SMTP и порт 465 или 587.")
    login = field(data, "login")
    password = field(data, "password", 4096)
    sender = mail_address(field(data, "from"))
    name = field(data, "fromName", required=False)
    to, cc = addresses(data, "to"), addresses(data, "cc")
    subject = field(data, "subject", 2048)
    body = field(data, "body", 200_000, required=False, multiline=True)
    filename = field(data, "filename", 255)
    if not filename.lower().endswith(".pdf") or "/" in filename or "\\" in filename:
        raise RequestError("Некорректное имя PDF.")

    message = EmailMessage()
    message["From"] = Address(display_name=name, username=sender.username, domain=sender.domain)
    message["To"] = to
    if cc:
        message["Cc"] = cc
    message["Subject"] = subject
    message.set_content(body)
    message.add_attachment(pdf, maintype="application", subtype="pdf", filename=filename)
    tls = ssl.create_default_context()
    connection = (smtplib.SMTP_SSL(host, port, timeout=25, context=tls) if port == 465
                  else smtplib.SMTP(host, port, timeout=25))
    try:
        if port == 587:
            connection.ehlo()
            connection.starttls(context=tls)
            connection.ehlo()
        else:
            connection.ehlo()
        connection.login(login, password)
        rejected = connection.send_message(message, from_addr=sender.addr_spec,
                                           to_addrs=[item.addr_spec for item in (*to, *cc)])
        return list(rejected)
    finally:
        connection.close()


class Handler(BaseHTTPRequestHandler):
    def allowed_origin(self):
        return (self.path in {"/send", "/session"} and self.headers.get("Host") == f"{HOST}:{PORT}"
                and self.headers.get("Origin") == ORIGIN)

    def cors(self):
        self.send_header("Access-Control-Allow-Origin", ORIGIN)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def reply(self, code, **data):
        body = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(code)
        if self.allowed_origin():
            self.cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/session" or not self.allowed_origin():
            self.reply(403, error="Доступ запрещён.")
            return
        self.reply(200, ok=True, token=self.server.token.decode("ascii"))

    def do_OPTIONS(self):
        method = "GET" if self.path == "/session" else "POST"
        if not self.allowed_origin() or self.headers.get("Access-Control-Request-Method") != method:
            self.reply(403, error="Доступ запрещён.")
            return
        self.send_response(204)
        self.cors()
        self.send_header("Access-Control-Allow-Methods", "GET, POST")
        self.send_header("Access-Control-Allow-Headers", "X-MiskHub-Mail")
        self.end_headers()

    def do_POST(self):
        key = self.headers.get("X-MiskHub-Mail", "")
        if self.path != "/send" or not self.allowed_origin() or not hmac.compare_digest(key.encode(), self.server.token):
            self.reply(403, error="Код подключения устарел. Скопируйте новый код из помощника.")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_PDF + 256 * 1024:
                raise RequestError("Проверьте размер письма и вложения.")
            content_type = self.headers.get("Content-Type", "")
            if not content_type.startswith("multipart/form-data;") or len(content_type) > 512:
                raise RequestError("Помощник не распознал письмо.")
            self.connection.settimeout(25)
            data = BytesParser(policy=policy.default).parsebytes(
                b"Content-Type: " + content_type.encode("ascii") + b"\r\n\r\n" + self.rfile.read(length))
            parts = {item.get_param("name", header="content-disposition"): item.get_payload(decode=True)
                     for item in data.iter_parts()}
            envelope, pdf = parts.get("envelope"), parts.get("pdf")
            if not envelope or not pdf or len(envelope) > 256 * 1024:
                raise RequestError("Помощник не получил письмо и PDF.")
            rejected = send_mail(json.loads(envelope), pdf)
        except RequestError as error:
            self.reply(400, error=str(error))
        except (ValueError, TypeError):
            self.reply(400, error="Помощник не распознал письмо.")
        except smtplib.SMTPAuthenticationError:
            self.reply(502, error="Сервер SMTP отклонил вход. Проверьте логин и пароль приложения.")
        except smtplib.SMTPRecipientsRefused:
            self.reply(502, error="Сервер SMTP отклонил всех адресатов.")
        except ssl.SSLError:
            self.reply(502, error="Не удалось проверить защищённое соединение с SMTP.")
        except (OSError, smtplib.SMTPException):
            self.reply(502, error="SMTP не подтвердил отправку. Перед повторной попыткой проверьте почту.")
        else:
            self.reply(200, ok=True, rejected=rejected)

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    with ThreadingHTTPServer((HOST, PORT), Handler) as server:
        server.token = secrets.token_urlsafe(32).encode()
        print("MISKHub · локальный помощник отправки почты", flush=True)
        print("Код подключения:", server.token.decode(), flush=True)
        print("Оставьте это окно открытым. Для выхода нажмите Ctrl+C.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
