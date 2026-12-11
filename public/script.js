// Cart lives in localStorage as { productId: { name, price, qty } } (prices are re-checked by the server at checkout)
const getCart = () => { try { return JSON.parse(localStorage.getItem("cart") || "{}"); } catch { return {}; } };
const saveCart = c => { localStorage.setItem("cart", JSON.stringify(c)); showCount(); };
const peso = n => "₱" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2 });
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const NOIMG = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="#111827"/><text x="200" y="205" fill="#9aa3b8" font-family="sans-serif" font-size="22" text-anchor="middle">Photo coming soon</text></svg>');
const post = (url, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || "Something went wrong"); return d; });

function showCount() {
  const n = Object.values(getCart()).reduce((s, i) => s + i.qty, 0);
  const b = document.getElementById("cart-count"); if (b) b.textContent = n ? `(${n})` : "";
}
function toast(msg) {
  const t = el("div", { className: "toast", textContent: msg }); document.body.append(t);
  setTimeout(() => t.remove(), 2200);
}
showCount();

// ----- Products page -----
const grid = document.getElementById("grid");
if (grid) {
  let all = [];
  const search = document.getElementById("search"), cat = document.getElementById("category"), sort = document.getElementById("sort");
  const draw = () => {
    const t = search.value.toLowerCase();
    let list = all.filter(p => p.name.toLowerCase().includes(t) && (!cat.value || p.category === cat.value));
    if (sort.value) list.sort((a, b) => sort.value === "asc" ? a.price - b.price : b.price - a.price);
    grid.replaceChildren(...(list.length ? list.map(card) : [el("p", { textContent: "No products found." })]));
  };
  const card = p => {
    const img = el("img", { alt: p.name, width: 400, height: 400, loading: "lazy" });
    // Try the stored path and common extensions before showing the fallback.
    const imageCandidates = (() => {
      const raw = String(p.image || "").trim().replace(/\\/g, "/");
      if (!raw) return [];
      if (/^(https?:|data:|blob:)/i.test(raw)) return [raw];
      let file = raw.replace(/^\/+/, "").replace(/^public\//i, "");
      if (!file.includes("/")) file = "images/" + file;
      const candidates = ["/" + file];
      const match = file.match(/^(.*)\.(jpg|jpeg|png|webp)$/i);
      if (match) {
        for (const ext of ["jpg", "jpeg", "png", "webp"]) {
          const candidate = "/" + match[1] + "." + ext;
          if (!candidates.includes(candidate)) candidates.push(candidate);
        }
      }
      return candidates;
    })();
    let imageIndex = 0;
    img.onerror = () => {
      imageIndex += 1;
      if (imageIndex < imageCandidates.length) img.src = imageCandidates[imageIndex];
      else { img.onerror = null; img.src = NOIMG; }
    };
    img.src = imageCandidates[0] || NOIMG;
    const btn = el("button", { type: "button", className: "add", textContent: p.stock > 0 ? "Add to Cart" : "Sold out", disabled: p.stock < 1 });
    btn.onclick = () => {
      const c = getCart(), have = c[p.id]?.qty || 0;
      if (have >= p.stock) return toast("No more stock available");
      c[p.id] = { name: p.name, price: p.price, qty: have + 1 }; saveCart(c); toast(p.name + " added to cart");
    };
    return el("div", { className: "product-card" }, img, el("h3", { textContent: p.name }), el("p", { textContent: peso(p.price) }), btn);
  };
  fetch("/api/products").then(r => r.json()).then(d => {
    all = d;
    [...new Set(d.map(p => p.category).filter(Boolean))].sort().forEach(c => cat.append(el("option", { value: c, textContent: c })));
    draw();
  }).catch(() => grid.replaceChildren(el("p", { textContent: "Couldn't load products. Please refresh." })));
  [search, cat, sort].forEach(e => e.oninput = draw);
}

// ----- Cart page -----
const table = document.querySelector(".cart-table");
if (table) {
  const render = () => {
    const cart = getCart(); let total = 0;
    table.querySelectorAll("tr:not(:first-child)").forEach(r => r.remove());
    if (table.rows[0].cells.length < 5) table.rows[0].append(el("th"));
    for (const [id, it] of Object.entries(cart)) {
      total += it.price * it.qty;
      const mk = (txt, d) => { const b = el("button", { type: "button", textContent: txt }); b.onclick = () => { const c = getCart(); c[id].qty += d; if (c[id].qty < 1) delete c[id]; saveCart(c); render(); }; return b; };
      const rm = el("button", { type: "button", textContent: "Remove" }); rm.onclick = () => { const c = getCart(); delete c[id]; saveCart(c); render(); };
      const row = table.insertRow();
      row.insertCell().textContent = it.name; row.insertCell().textContent = peso(it.price);
      row.insertCell().append(mk("−", -1), " " + it.qty + " ", mk("+", 1)); row.insertCell().textContent = peso(it.price * it.qty); row.insertCell().append(rm);
    }
    document.getElementById("grand-total").textContent = Object.keys(cart).length ? "Total: " + peso(total) : "Your cart is empty.";
    document.getElementById("checkout").style.display = Object.keys(cart).length ? "" : "none";
  };
  render();
  const checkoutForm = document.getElementById("checkout");
  const loginNotice = document.getElementById("login-required");
  fetch("/api/customer/me", { credentials: "same-origin" }).then(async r => {
    if (!r.ok) throw new Error("login-required");
    const me = await r.json();
    checkoutForm.elements.namedItem("name").value = me.name;
    checkoutForm.elements.namedItem("email").value = me.email;
    checkoutForm.hidden = false;
  }).catch(() => {
    checkoutForm.hidden = true;
    loginNotice.hidden = false;
  });
  document.getElementById("clear").onclick = () => { saveCart({}); render(); };
  document.getElementById("checkout").onsubmit = async e => {
    e.preventDefault(); const f=e.target, msg=document.getElementById("order-msg");
    const items=Object.entries(getCart()).map(([id,i])=>({id:+id,qty:i.qty}));
    const field=n=>f.elements.namedItem(n).value;
    const total=Object.values(getCart()).reduce((s,i)=>s+i.price*i.qty,0);
    if(!confirm("Are you sure you want to place this order?\n\nPayment: "+(field("payment_method")==="gcash"?"GCash (manual)":"Cash on Delivery")+"\nTotal: "+peso(total))) return;
    try {
      const r=await post("/api/customer/orders",{name:field("name"),email:field("email"),phone:field("phone"),address:field("address"),payment_method:field("payment_method"),items});
      saveCart({}); render(); f.reset(); document.getElementById("grand-total").textContent="Thank you! Order #"+r.id+" placed ("+peso(r.total)+"). Track it in My Account.";
    } catch(err) { msg.textContent=err.message+(err.message.toLowerCase().includes("log in")?" Visit My Account to log in or create an account.":""); }
  };
}

// ----- Contact page -----
const cf = document.getElementById("contact-form");
if (cf) cf.onsubmit = async e => {
  e.preventDefault(); const m = document.getElementById("contact-msg");
  try { await post("/api/messages", { name: cf.name.value, email: cf.email.value, message: cf.message.value }); cf.reset(); m.textContent = "Message sent. We'll get back to you soon!"; }
  catch (err) { m.textContent = err.message; }
};
