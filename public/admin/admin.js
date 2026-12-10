const $ = s => document.querySelector(s);
const el = (t, p = {}, ...k) => { const e = Object.assign(document.createElement(t), p); e.append(...k); return e; };
const peso = n => "₱" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2 });
async function api(url, method = "GET", body) {
  const r = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) { showLogin(); throw new Error("login"); }
  if (!r.ok) { alert(d.error || "Error"); throw new Error(d.error); }
  return d;
}
const STATUS = ["pending", "processing", "shipped", "delivered", "cancelled"];
let me, tab = "Overview";
const tabs = { Overview, Orders, Products, Messages, Staff };

function showLogin() { $("#app").hidden = true; $("#tabs").hidden = true; $("#login").hidden = false; }
async function start() {
  try { me = await fetch("/api/admin/me").then(r => r.ok ? r.json() : Promise.reject()); } catch { return showLogin(); }
  $("#login").hidden = true; $("#app").hidden = false; $("#tabs").hidden = false; $("#who").textContent = `Signed in as ${me.name} (${me.role})`;
  const logout = el("a", { href: "#", textContent: "Log out" });
  logout.onclick = async e => { e.preventDefault(); await fetch("/api/auth/logout", { method: "POST" }); showLogin(); };
  $("#tabs").replaceChildren(...Object.keys(tabs).filter(t => t !== "Staff" || me.role === "admin").map(t => {
    const b = el("a", { href: "#", textContent: t, className: t === tab ? "on" : "" }); b.onclick = e => { e.preventDefault(); tab = t; start(); }; return b;
  }), logout);
  $("#view").replaceChildren(el("h2", { textContent: tab })); tabs[tab]().catch(() => {});
}
$("#login-form").onsubmit = async e => {
  e.preventDefault(); const f = e.target;
  const r = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: f.email.value, password: f.password.value }) });
  if (r.ok) { f.reset(); $("#login-msg").textContent = ""; start(); } else $("#login-msg").textContent = (await r.json()).error;
};

const table = (heads, rows) => el("table", {}, el("tr", {}, ...heads.map(h => el("th", { textContent: h }))), ...rows.map(r => el("tr", {}, ...r.map(c => el("td", {}, c)))));

async function Overview() {
  const s = await api("/api/admin/stats");
  const c = (l, v, cls = "") => el("div", { className: "card " + cls }, el("b", { textContent: v }), l);
  $("#view").append(el("div", { className: "cards" }, c("Orders today", s.today), c("Pending orders", s.pending), c("Revenue (excl. cancelled)", peso(s.revenue)), c("Low stock (≤5)", s.low_stock, s.low_stock ? "low" : ""), c("Unread messages", s.unread)),
    el("h3", { textContent: "Top sellers" }), table(["Product", "Sold"], s.top.map(t => [t.name, t.sold])));
}
async function Orders() {
  const list = await api("/api/admin/orders");
  $("#view").append(table(["#", "Customer", "Items", "Total", "Date", "Status"], list.map(o => {
    const sel = el("select", {}, ...STATUS.map(s => el("option", { value: s, textContent: s, selected: s === o.status })));
    sel.onchange = () => api("/api/admin/orders/" + o.id, "PATCH", { status: sel.value });
    return [o.id, el("span", { textContent: `${o.name} · ${o.phone}\n${o.email}\n${o.address}`, style: "white-space:pre-line" }),
      el("span", { textContent: (o.items || []).map(i => `${i.qty}× ${i.name}`).join("\n"), style: "white-space:pre-line" }), peso(o.total), new Date(o.created_at).toLocaleString(), sel];
  })));
}
async function Products() {
  const list = await api("/api/admin/products");
  const f = el("form", { className: "row" }, ...["name", "price", "category", "image", "stock"].map(n => el("input", { name: n, placeholder: n, required: n === "name" || n === "price", type: n === "price" || n === "stock" ? "number" : "text", step: "0.01" })), el("button", { textContent: "Add product" }));
  f.onsubmit = async e => { e.preventDefault(); await api("/api/admin/products", "POST", Object.fromEntries(new FormData(f))); start(); };
  const search = el("input", { placeholder: "Search..." });
  const body = el("div");
  const draw = () => body.replaceChildren(table(["Product", "Price", "Stock", "Active"], list.filter(p => p.name.toLowerCase().includes(search.value.toLowerCase())).map(p => {
    const num = (k, step) => { const i = el("input", { type: "number", value: p[k], step, style: "width:90px" }); i.onchange = () => api("/api/admin/products/" + p.id, "PATCH", { [k]: Number(i.value) }); return i; };
    const on = el("input", { type: "checkbox", checked: p.active }); on.onchange = () => api("/api/admin/products/" + p.id, "PATCH", { active: on.checked });
    return [p.name, num("price", "0.01"), num("stock", "1"), on];
  })));
  search.oninput = draw; draw(); $("#view").append(f, el("p", { className: "muted", textContent: "Images: use a path like images/p41.jpg or a full URL. Unticking Active hides a product from the shop." }), search, body);
}
async function Messages() {
  const list = await api("/api/admin/messages");
  $("#view").append(table(["From", "Message", "Date", ""], list.map(m => {
    const b = el("button", { className: "ghost", textContent: m.is_read ? "Read" : "Mark read", disabled: m.is_read }); b.onclick = async () => { await api("/api/admin/messages/" + m.id, "PATCH"); b.textContent = "Read"; b.disabled = true; };
    return [`${m.name} <${m.email}>`, m.message, new Date(m.created_at).toLocaleString(), b];
  })));
}
async function Staff() {
  const list = await api("/api/admin/users");
  const f = el("form", { className: "row" }, el("input", { name: "name", placeholder: "Name", required: true }), el("input", { name: "email", type: "email", placeholder: "Email", required: true }), el("input", { name: "password", type: "password", placeholder: "Password (8+ chars)", required: true }),
    el("select", { name: "role" }, el("option", { value: "employee", textContent: "Employee" }), el("option", { value: "admin", textContent: "Admin" })), el("button", { textContent: "Add staff" }));
  f.onsubmit = async e => { e.preventDefault(); await api("/api/admin/users", "POST", Object.fromEntries(new FormData(f))); start(); };
  $("#view").append(f, table(["Name", "Email", "Role", "Active"], list.map(u => {
    const on = el("input", { type: "checkbox", checked: u.active, disabled: u.id === me.id }); on.onchange = () => api("/api/admin/users/" + u.id, "PATCH", { active: on.checked });
    return [u.name, u.email, u.role, on];
  })));
}
start();
