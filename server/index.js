const express = require("express"), { Pool } = require("pg"), bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken"), cookie = require("cookie-parser"), rate = require("express-rate-limit");
const crypto = require("crypto"), path = require("path");
const prod = process.env.NODE_ENV === "production";
const SECRET = process.env.JWT_SECRET || (console.warn("JWT_SECRET not set: using a temporary one"), crypto.randomBytes(32).toString("hex"));
const db = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : false });
const q = (t, p) => db.query(t, p);

async function init() {
  await q(`CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'employee', active BOOLEAN DEFAULT true, created_at TIMESTAMPTZ DEFAULT now());
  CREATE TABLE IF NOT EXISTS products(id SERIAL PRIMARY KEY, name TEXT NOT NULL, price NUMERIC(10,2) NOT NULL, category TEXT, image TEXT, stock INT NOT NULL DEFAULT 0, active BOOLEAN DEFAULT true, created_at TIMESTAMPTZ DEFAULT now());
  CREATE TABLE IF NOT EXISTS orders(id SERIAL PRIMARY KEY, name TEXT, email TEXT, phone TEXT, address TEXT, total NUMERIC(10,2), status TEXT DEFAULT 'pending', created_at TIMESTAMPTZ DEFAULT now());
  CREATE TABLE IF NOT EXISTS order_items(id SERIAL PRIMARY KEY, order_id INT REFERENCES orders(id) ON DELETE CASCADE, product_id INT, name TEXT, price NUMERIC(10,2), qty INT);
  CREATE TABLE IF NOT EXISTS messages(id SERIAL PRIMARY KEY, name TEXT, email TEXT, message TEXT, is_read BOOLEAN DEFAULT false, created_at TIMESTAMPTZ DEFAULT now());`);
  if (!(await q("SELECT 1 FROM products LIMIT 1")).rowCount)
    for (const p of require("./products-seed.json")) await q("INSERT INTO products(name,price,category,image,stock) VALUES($1,$2,$3,$4,$5)", [p.name, p.price, p.category, p.image, p.stock]);
  if (!(await q("SELECT 1 FROM users LIMIT 1")).rowCount) {
    const email = process.env.ADMIN_EMAIL || "admin@stratos.local";
    const pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(6).toString("hex");
    await q("INSERT INTO users(name,email,password_hash,role) VALUES('Admin',$1,$2,'admin')", [email, bcrypt.hashSync(pw, 10)]);
    if (!process.env.ADMIN_PASSWORD) console.log(`FIRST LOGIN -> ${email} / ${pw}  (change it by setting ADMIN_PASSWORD before first deploy)`);
  }
}

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "50kb" }), cookie());
app.use((req, res, next) => { res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY" }); next(); });
app.use(express.static(path.join(__dirname, "../public")));
app.get("/health", (_, res) => res.send("ok"));
const wrap = f => (req, res) => f(req, res).catch(e => { console.error(e); res.status(500).json({ error: "Server error" }); });
const limit = rate({ windowMs: 15 * 60e3, max: 30, standardHeaders: true });
const str = (v, n = 200) => String(v || "").trim().slice(0, n);

// ---------- public ----------
app.get("/api/products", wrap(async (_, res) => res.json((await q("SELECT id,name,price::float,category,image,stock FROM products WHERE active ORDER BY id DESC")).rows)));

app.post("/api/orders", limit, wrap(async (req, res) => {
  const { name, email, phone, address, items } = req.body;
  if (![name, email, phone, address].every(v => str(v)) || !Array.isArray(items) || !items.length || items.length > 50) return res.status(400).json({ error: "Please fill in all fields." });
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    let total = 0; const lines = [];
    for (const it of items) {
      const qty = Math.max(1, Math.min(20, parseInt(it.qty) || 1));
      const p = (await c.query("SELECT * FROM products WHERE id=$1 AND active FOR UPDATE", [parseInt(it.id)])).rows[0];
      if (!p) throw new Error("A product in your cart is no longer available.");
      if (p.stock < qty) throw new Error(`Not enough stock for ${p.name} (${p.stock} left).`);
      await c.query("UPDATE products SET stock=stock-$1 WHERE id=$2", [qty, p.id]);
      total += p.price * qty; lines.push([p.id, p.name, p.price, qty]);   // price always comes from the DB
    }
    const o = (await c.query("INSERT INTO orders(name,email,phone,address,total) VALUES($1,$2,$3,$4,$5) RETURNING id", [str(name), str(email), str(phone, 40), str(address, 500), total])).rows[0];
    for (const l of lines) await c.query("INSERT INTO order_items(order_id,product_id,name,price,qty) VALUES($1,$2,$3,$4,$5)", [o.id, ...l]);
    await c.query("COMMIT"); res.json({ id: o.id, total });
  } catch (e) { await c.query("ROLLBACK"); res.status(400).json({ error: e.message }); } finally { c.release(); }
}));

app.post("/api/messages", limit, wrap(async (req, res) => {
  const { name, email, message } = req.body;
  if (!str(name) || !str(email) || !str(message, 2000)) return res.status(400).json({ error: "Please fill in all fields." });
  await q("INSERT INTO messages(name,email,message) VALUES($1,$2,$3)", [str(name), str(email), str(message, 2000)]);
  res.json({ ok: true });
}));

// ---------- staff auth ----------
const cookieOpts = { httpOnly: true, sameSite: "lax", secure: prod, maxAge: 8 * 3600e3 };
app.post("/api/auth/login", limit, wrap(async (req, res) => {
  const u = (await q("SELECT * FROM users WHERE email=lower($1) AND active", [str(req.body.email)])).rows[0];
  if (!u || !bcrypt.compareSync(String(req.body.password || ""), u.password_hash)) return res.status(401).json({ error: "Wrong email or password." });
  res.cookie("t", jwt.sign({ id: u.id, role: u.role, name: u.name }, SECRET, { expiresIn: "8h" }), cookieOpts).json({ name: u.name, role: u.role });
}));
app.post("/api/auth/logout", (_, res) => res.clearCookie("t").json({ ok: true }));
const auth = (admin) => (req, res, next) => {
  try { req.user = jwt.verify(req.cookies.t, SECRET); } catch { return res.status(401).json({ error: "Please log in." }); }
  if (admin && req.user.role !== "admin") return res.status(403).json({ error: "Admins only." });
  next();
};
const staff = auth(false), adminOnly = auth(true);
app.get("/api/admin/me", staff, (req, res) => res.json(req.user));

// ---------- dashboard data ----------
app.get("/api/admin/stats", staff, wrap(async (_, res) => {
  const s = (await q(`SELECT
    (SELECT count(*) FROM orders WHERE created_at::date=now()::date)::int today,
    (SELECT coalesce(sum(total),0) FROM orders WHERE status<>'cancelled')::float revenue,
    (SELECT count(*) FROM orders WHERE status='pending')::int pending,
    (SELECT count(*) FROM products WHERE stock<=5 AND active)::int low_stock,
    (SELECT count(*) FROM messages WHERE NOT is_read)::int unread`)).rows[0];
  s.top = (await q("SELECT name, sum(qty)::int sold FROM order_items GROUP BY name ORDER BY sold DESC LIMIT 5")).rows;
  res.json(s);
}));
app.get("/api/admin/orders", staff, wrap(async (_, res) => res.json((await q(`SELECT o.id,o.name,o.email,o.phone,o.address,o.total::float,o.status,o.created_at,
  (SELECT json_agg(json_build_object('name',i.name,'qty',i.qty,'price',i.price::float)) FROM order_items i WHERE i.order_id=o.id) items
  FROM orders o ORDER BY o.id DESC LIMIT 200`)).rows)));
app.patch("/api/admin/orders/:id", staff, wrap(async (req, res) => {
  const st = req.body.status;
  if (!["pending", "processing", "shipped", "delivered", "cancelled"].includes(st)) return res.status(400).json({ error: "Bad status" });
  const old = (await q("SELECT status FROM orders WHERE id=$1", [req.params.id])).rows[0];
  if (!old) return res.sendStatus(404);
  await q("UPDATE orders SET status=$1 WHERE id=$2", [st, req.params.id]);
  if (st === "cancelled" && old.status !== "cancelled")   // put the stock back
    await q("UPDATE products p SET stock=stock+i.qty FROM order_items i WHERE i.order_id=$1 AND i.product_id=p.id", [req.params.id]);
  res.json({ ok: true });
}));
app.get("/api/admin/products", staff, wrap(async (_, res) => res.json((await q("SELECT id,name,price::float,category,image,stock,active FROM products ORDER BY id DESC")).rows)));
app.post("/api/admin/products", staff, wrap(async (req, res) => {
  const b = req.body; if (!str(b.name) || !(Number(b.price) >= 0)) return res.status(400).json({ error: "Name and price are required." });
  res.json((await q("INSERT INTO products(name,price,category,image,stock) VALUES($1,$2,$3,$4,$5) RETURNING id", [str(b.name), Number(b.price), str(b.category, 50), str(b.image, 300), parseInt(b.stock) || 0])).rows[0]);
}));
app.patch("/api/admin/products/:id", staff, wrap(async (req, res) => {
  const b = req.body;
  await q(`UPDATE products SET name=coalesce($1,name), price=coalesce($2,price), category=coalesce($3,category), image=coalesce($4,image), stock=coalesce($5,stock), active=coalesce($6,active) WHERE id=$7`,
    [b.name ?? null, b.price ?? null, b.category ?? null, b.image ?? null, b.stock ?? null, b.active ?? null, req.params.id]);
  res.json({ ok: true });
}));
app.get("/api/admin/messages", staff, wrap(async (_, res) => res.json((await q("SELECT * FROM messages ORDER BY id DESC LIMIT 200")).rows)));
app.patch("/api/admin/messages/:id", staff, wrap(async (req, res) => { await q("UPDATE messages SET is_read=true WHERE id=$1", [req.params.id]); res.json({ ok: true }); }));
app.get("/api/admin/users", adminOnly, wrap(async (_, res) => res.json((await q("SELECT id,name,email,role,active FROM users ORDER BY id")).rows)));
app.post("/api/admin/users", adminOnly, wrap(async (req, res) => {
  const { name, email, password, role } = req.body;
  if (!str(name) || !str(email) || String(password || "").length < 8) return res.status(400).json({ error: "Name, email and a password of 8+ characters are required." });
  try { await q("INSERT INTO users(name,email,password_hash,role) VALUES($1,lower($2),$3,$4)", [str(name), str(email), bcrypt.hashSync(password, 10), role === "admin" ? "admin" : "employee"]); }
  catch { return res.status(400).json({ error: "That email is already used." }); }
  res.json({ ok: true });
}));
app.patch("/api/admin/users/:id", adminOnly, wrap(async (req, res) => {
  if (+req.params.id === req.user.id) return res.status(400).json({ error: "You can't disable yourself." });
  await q("UPDATE users SET active=$1 WHERE id=$2", [!!req.body.active, req.params.id]); res.json({ ok: true });
}));

require("./customer")(app, { db, secret: SECRET, prod });\n\ninit().then(() => app.listen(process.env.PORT || 3000, () => console.log("Stratos running"); })).catch(e => { console.error(e); process.exit(1); });
