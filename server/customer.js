const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const rate = require("express-rate-limit");

module.exports = function installCustomerRoutes(app, { db, secret, prod }) {
  const q = (sql, params) => db.query(sql, params);
  const limit = rate({ windowMs: 15 * 60e3, max: 20, standardHeaders: true });
  const cookieOpts = { httpOnly: true, sameSite: "lax", secure: prod, maxAge: 8 * 3600e3 };
  const clean = (v, max = 200) => String(v || "").trim().slice(0, max);
  // Restrict customer sign-ups to established email providers. This validates the domain, not mailbox ownership.
  const emailDomains = new Set(["gmail.com","googlemail.com","yahoo.com","yahoo.com.ph","yahoo.co.uk","outlook.com","hotmail.com","live.com","icloud.com","me.com","aol.com","proton.me","protonmail.com","gmx.com","zoho.com"]);
  const validCustomerEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && emailDomains.has(value.split("@").pop());
  const wrap = fn => (req, res) => fn(req, res).catch(err => {
    console.error(err); res.status(500).json({ error: "Something went wrong. Please try again." });
  });
  const customerAuth = (req, res, next) => {
    try {
      const token = req.cookies.t;
      const user = jwt.verify(token, secret);
      if (user.role !== "customer") return res.status(403).json({ error: "Customer account required." });
      req.customer = user; next();
    } catch { return res.status(401).json({ error: "Please log in to your customer account." }); }
  };

  // Safe, additive migration: existing staff accounts and orders are preserved.
  const ready = q("ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_id INT REFERENCES users(id), ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'cod'");

  app.post("/api/customer/register", limit, wrap(async (req, res) => {
    await ready;
    const name = clean(req.body.name), email = clean(req.body.email, 254).toLowerCase();
    const password = String(req.body.password || "");
    if (name.length < 2 || !validCustomerEmail(email) || password.length < 8)
      return res.status(400).json({ error: "Use a supported email address (Gmail, Yahoo, Outlook, iCloud, Proton Mail, AOL, GMX or Zoho). Password must be at least 8 characters." });
    try {
      const user = (await q("INSERT INTO users(name,email,password_hash,role) VALUES($1,$2,$3,'customer') RETURNING id,name,email", [name, email, bcrypt.hashSync(password, 12)])).rows[0];
      res.cookie("t", jwt.sign({ id: user.id, role: "customer", name: user.name }, secret, { expiresIn: "8h" }), cookieOpts).status(201).json(user);
    } catch (e) {
      if (e.code === "23505") return res.status(409).json({ error: "An account with that email already exists." });
      throw e;
    }
  }));

  app.post("/api/customer/login", limit, wrap(async (req, res) => {
    const email = clean(req.body.email, 254).toLowerCase();
    const user = (await q("SELECT id,name,email,password_hash,role,active FROM users WHERE email=$1", [email])).rows[0];
    if (!user || user.role !== "customer" || !user.active || !bcrypt.compareSync(String(req.body.password || ""), user.password_hash))
      return res.status(401).json({ error: "Incorrect email or password." });
    res.cookie("t", jwt.sign({ id: user.id, role: "customer", name: user.name }, secret, { expiresIn: "8h" }), cookieOpts).json({ id: user.id, name: user.name, email: user.email });
  }));

  app.post("/api/customer/logout", (req, res) => res.clearCookie("t", { httpOnly: true, sameSite: "lax", secure: prod }).json({ ok: true }));
  app.get("/api/customer/me", customerAuth, wrap(async (req, res) => {
    const user = (await q("SELECT id,name,email,created_at FROM users WHERE id=$1 AND active=true", [req.customer.id])).rows[0];
    if (!user) return res.sendStatus(401);
    res.json(user);
  }));

  app.get("/api/customer/orders", customerAuth, wrap(async (req, res) => {
    await ready;
    const orders = (await q(`SELECT o.id,o.total::float,o.status,o.payment_method,o.created_at,
      (SELECT json_agg(json_build_object('name',i.name,'qty',i.qty,'price',i.price::float)) FROM order_items i WHERE i.order_id=o.id) items
      FROM orders o WHERE o.user_id=$1 ORDER BY o.created_at DESC LIMIT 100`, [req.customer.id])).rows;
    res.json(orders);
  }));

  app.post("/api/customer/orders", customerAuth, limit, wrap(async (req, res) => {
    await ready;
    const { name, email, phone, address, items } = req.body;
    const payment = req.body.payment_method;
    const account = (await q("SELECT email FROM users WHERE id=$1 AND active=true AND role='customer'", [req.customer.id])).rows[0];
    if (!account) return res.status(401).json({ error: "Please log in to your customer account." });
    if (![name,phone,address].every(v => clean(v)) || !Array.isArray(items) || !items.length || items.length > 50)
      return res.status(400).json({ error: "Please complete all checkout fields and add items." });
    if (!["cod","gcash"].includes(payment)) return res.status(400).json({ error: "Choose a valid payment method." });
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      let total = 0; const lines = [];
      for (const item of items) {
        const qty = Math.max(1, Math.min(20, parseInt(item.qty) || 1));
        const p = (await c.query("SELECT * FROM products WHERE id=$1 AND active FOR UPDATE", [parseInt(item.id)])).rows[0];
        if (!p) throw new Error("A product in your cart is no longer available.");
        if (p.stock < qty) throw new Error(`Not enough stock for ${p.name} (${p.stock} left).`);
        await c.query("UPDATE products SET stock=stock-$1 WHERE id=$2", [qty,p.id]);
        total += Number(p.price) * qty; lines.push([p.id,p.name,p.price,qty]);
      }
      const order = (await c.query("INSERT INTO orders(user_id,name,email,phone,address,total,payment_method) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,total,status,payment_method,created_at",
        [req.customer.id,clean(name),account.email,clean(phone,40),clean(address,500),total,payment])).rows[0];
      for (const line of lines) await c.query("INSERT INTO order_items(order_id,product_id,name,price,qty) VALUES($1,$2,$3,$4,$5)", [order.id,...line]);
      await c.query("COMMIT"); res.status(201).json(order);
    } catch (err) {
      await c.query("ROLLBACK"); res.status(400).json({ error: err.message });
    } finally { c.release(); }
  }));

  app.patch("/api/customer/orders/:id/cancel", customerAuth, wrap(async (req, res) => {
    await ready;
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      const order = (await c.query("SELECT id,status FROM orders WHERE id=$1 AND user_id=$2 FOR UPDATE", [req.params.id,req.customer.id])).rows[0];
      if (!order) { await c.query("ROLLBACK"); return res.sendStatus(404); }
      if (order.status !== "pending") { await c.query("ROLLBACK"); return res.status(409).json({ error: "Only pending orders can be cancelled. Please contact support if you need help." }); }
      await c.query("UPDATE orders SET status='cancelled' WHERE id=$1", [order.id]);
      await c.query("UPDATE products p SET stock=p.stock+i.qty FROM order_items i WHERE i.order_id=$1 AND i.product_id=p.id", [order.id]);
      await c.query("COMMIT"); res.json({ ok: true });
    } catch (err) { await c.query("ROLLBACK"); throw err; }
    finally { c.release(); }
  }));
};
