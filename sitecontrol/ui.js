export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "className" || key === "value") node[key] = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child instanceof Node) node.append(child);
    else if (child !== null && child !== undefined && child !== false) node.append(document.createTextNode(String(child)));
  }
  return node;
}

export const button = (label, action, className = "", attrs = {}) =>
  el("button", { type: "button", className, onclick: action, ...attrs }, label);
export const link = (label, href, className = "") => el("a", { className: "button " + className, href }, label);
export const row = (...children) => el("div", { className: "row" }, children);
export function field(label, control) {
  control.setAttribute("aria-label", label);
  return el("label", { className: "field" }, label, control);
}
export const input = (name, value = "", attrs = {}) => el("input", { name, value, ...attrs });
export function select(name, options, value) {
  const node = el("select", { name }, options.map(([key, title]) => el("option", { value: key }, title)));
  if (value !== undefined) node.value = value;
  return node;
}
export const checkbox = (name, label, checked = false, value = "on") =>
  el("label", { className: "check" }, input(name, value, { type: "checkbox", checked }), label);
export const muted = message => el("p", { className: "muted small" }, message);
export const stack = (...children) => el("div", { className: "stack" }, children);
export const panel = (...children) => el("section", { className: "panel stack" }, children);

export function download(name, text, type = "text/plain;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const anchor = el("a", { href: url, download: name });
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
