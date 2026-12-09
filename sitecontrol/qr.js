import qrcode from "./vendor/qrcode.mjs";

const escapeVCard = value => value.replace(/\\/g, "\\\\").replace(/[\r\n]+/g, "\\n").replace(/([;,])/g, "\\$1");

export function contactCard(name, phone) {
  const label = escapeVCard(name || "Инженер");
  return ["BEGIN:VCARD", "VERSION:3.0", "N:" + label + ";;;;", "FN:" + label,
    "TEL;TYPE=VOICE:" + phone.dial, "END:VCARD", ""].join("\r\n");
}

export function qrImage(payload) {
  const bytes = new TextEncoder().encode(payload);
  const qr = qrcode(0, "M");
  // The vendored byte encoder uses code units. Pass a string of UTF-8 bytes.
  qr.addData(String.fromCharCode(...bytes), "Byte");
  qr.make();
  return qr.createDataURL(8, 32);
}
