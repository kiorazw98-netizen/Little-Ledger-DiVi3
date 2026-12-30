const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const Database = require("better-sqlite3");

const SESSION_COOKIE = "little-ledger-session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PASSWORD_SALT = Buffer.from("little-ledger-owner-password-v1");
const PASSWORD_HASH_BYTES = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function numberFromInput(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim()) return Number(value);
  return Number.NaN;
}

function validateProduct(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw httpError(400, "Product details must be provided as an object.");
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const category = typeof input.category === "string" && input.category.trim()
    ? input.category.trim()
    : "General";
  const rawPrice = numberFromInput(input.price);
  const rawCost = numberFromInput(input.cost);
  const price = Math.round(rawPrice * 100) / 100;
  const cost = Math.round(rawCost * 100) / 100;
  const stock = numberFromInput(input.stock);
  const lowStockThreshold = input.lowStockThreshold === null || input.lowStockThreshold === undefined
    ? 5
    : numberFromInput(input.lowStockThreshold);

  if (!name || name.length > 100) throw httpError(400, "Product name must be 1–100 characters.");
  if (!Number.isFinite(rawPrice) || rawPrice < 0
    || !Number.isSafeInteger(Math.round(rawPrice * 100))
    || Math.abs(rawPrice * 100 - Math.round(rawPrice * 100)) > 1e-8) {
    throw httpError(400, "Enter a valid selling price with no more than two decimal places.");
  }
  if (!Number.isFinite(rawCost) || rawCost < 0
    || !Number.isSafeInteger(Math.round(rawCost * 100))
    || Math.abs(rawCost * 100 - Math.round(rawCost * 100)) > 1e-8) {
    throw httpError(400, "Enter a valid unit cost with no more than two decimal places.");
  }
  if (!Number.isSafeInteger(stock) || stock < 0) {
    throw httpError(400, "Stock must be a whole number of 0 or more.");
  }
  if (!Number.isSafeInteger(lowStockThreshold) || lowStockThreshold < 0) {
    throw httpError(400, "The low-stock alert level must be a whole number of 0 or more.");
  }

  return { name, category: category.slice(0, 60), price, cost, stock, lowStockThreshold };
}

function configureDatabase(databasePath) {
  const resolvedPath = path.resolve(databasePath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  const db = new Database(resolvedPath);

  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'General',
      price REAL NOT NULL CHECK (price >= 0),
      cost REAL NOT NULL CHECK (cost >= 0),
      stock INTEGER NOT NULL CHECK (stock >= 0),
      low_stock_threshold INTEGER NOT NULL DEFAULT 5 CHECK (low_stock_threshold >= 0),
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sold_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER NOT NULL REFERENCES sales(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price REAL NOT NULL CHECK (unit_price >= 0),
      unit_cost REAL NOT NULL CHECK (unit_cost >= 0)
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_login_attempts (
      address_hash TEXT PRIMARY KEY,
      failures INTEGER NOT NULL,
      locked_until INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sales_sold_at_idx ON sales(sold_at);
    CREATE INDEX IF NOT EXISTS sale_items_sale_id_idx ON sale_items(sale_id);
    CREATE INDEX IF NOT EXISTS auth_sessions_expires_at_idx ON auth_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS auth_login_attempts_updated_at_idx ON auth_login_attempts(updated_at);
  `);
  db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(Date.now());
  db.prepare("DELETE FROM auth_login_attempts WHERE updated_at <= ?").run(Date.now() - 24 * 60 * 60 * 1000);
  return db;
}

function cookieValue(req, name) {
  const cookieHeader = req.get("cookie");
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    return part.slice(separator + 1).trim();
  }
  return null;
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function setSessionCookie(res, token, secure, ttlMs = SESSION_TTL_MS) {
  const attributes = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.floor(ttlMs / 1000)}`
  ];
  if (secure) attributes.push("Secure");
  res.setHeader("Set-Cookie", attributes.join("; "));
}

function clearSessionCookie(res, secure) {
  const attributes = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0"];
  if (secure) attributes.push("Secure");
  res.setHeader("Set-Cookie", attributes.join("; "));
}

function isSameOrigin(req) {
  const origin = req.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === `${req.protocol}://${req.get("host")}`;
  } catch {
    return false;
  }
}

function createApp({
  databasePath = path.join(__dirname, "shop.db"),
  ownerPassword,
  cookieSecure = false,
  sessionTtlMs = SESSION_TTL_MS
} = {}) {
  if (typeof ownerPassword !== "string" || ownerPassword.length < 12) {
    throw new Error("Set OWNER_PASSWORD to a value at least 12 characters long.");
  }
  if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 1) {
    throw new Error("Session lifetime must be a positive whole number of milliseconds.");
  }

  const ownerPasswordHash = crypto.scryptSync(ownerPassword, PASSWORD_SALT, PASSWORD_HASH_BYTES, SCRYPT_OPTIONS);
  const db = configureDatabase(databasePath);
  const app = express();
  const verifyPassword = crypto.scryptSync;
  const publicDirectory = path.join(__dirname, "public");

  app.disable("x-powered-by");
  app.set("trust proxy", cookieSecure ? 1 : false);
  app.locals.db = db;
app.locals.close = () => db.close();

app.get("/health", (_req, res) => {
  res.status(200).type("text/plain").send("ok");
});

app.use((req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    });
    if (cookieSecure && !req.secure) return res.status(400).send("HTTPS is required.");
    next();
  });
  app.use(express.json({ limit: "32kb" }));

  function currentSession(req) {
    const token = cookieValue(req, SESSION_COOKIE);
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    const tokenHash = hashToken(token);
    const session = db.prepare("SELECT expires_at FROM auth_sessions WHERE token_hash = ?").get(tokenHash);
    if (!session || session.expires_at <= Date.now()) {
      if (session) db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
      return null;
    }
    return { tokenHash, expiresAt: session.expires_at };
  }

  function requireSameOrigin(req, res, next) {
    if (!isSameOrigin(req)) return res.status(403).json({ error: "Cross-origin requests are not allowed." });
    next();
  }

  app.get("/api/auth/status", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ authenticated: Boolean(currentSession(req)) });
  });

  app.post("/api/auth/login", requireSameOrigin, (req, res, next) => {
    try {
      const addressHash = hashToken(req.ip);
      const now = Date.now();
      const attempt = db.prepare("SELECT failures, locked_until AS lockedUntil FROM auth_login_attempts WHERE address_hash = ?").get(addressHash);
      if (attempt && attempt.lockedUntil > now) {
        return res.status(429).json({ error: "Too many sign-in attempts. Try again later." });
      }

      const suppliedPassword = req.body && typeof req.body.password === "string" ? req.body.password : "";
      if (suppliedPassword.length > 1024) {
        return res.status(401).json({ error: "The password is incorrect." });
      }
      const suppliedHash = verifyPassword(suppliedPassword, PASSWORD_SALT, PASSWORD_HASH_BYTES, SCRYPT_OPTIONS);
      if (!crypto.timingSafeEqual(ownerPasswordHash, suppliedHash)) {
        const failures = attempt && attempt.lockedUntil > 0 && attempt.lockedUntil <= now
          ? 0
          : (attempt?.failures || 0);
        const nextFailures = failures + 1;
        db.prepare(`
          INSERT INTO auth_login_attempts (address_hash, failures, locked_until, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(address_hash) DO UPDATE SET
            failures = excluded.failures,
            locked_until = excluded.locked_until,
            updated_at = excluded.updated_at
        `).run(addressHash, nextFailures, nextFailures >= 10 ? now + 15 * 60 * 1000 : 0, now);
        return res.status(401).json({ error: "The password is incorrect." });
      }

      db.prepare("DELETE FROM auth_login_attempts WHERE address_hash = ?").run(addressHash);
      const token = crypto.randomBytes(32).toString("hex");
      const expiresAt = Date.now() + sessionTtlMs;
      db.prepare("INSERT INTO auth_sessions (token_hash, expires_at) VALUES (?, ?)").run(hashToken(token), expiresAt);
      res.set("Cache-Control", "no-store");
      setSessionCookie(res, token, cookieSecure, sessionTtlMs);
      return res.json({ authenticated: true });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/auth/logout", requireSameOrigin, (req, res) => {
    const session = currentSession(req);
    if (session) db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(session.tokenHash);
    clearSessionCookie(res, cookieSecure);
    res.status(204).end();
  });

  app.get("/login", (req, res) => {
    if (currentSession(req)) return res.redirect("/");
    res.set("Cache-Control", "no-store");
    return res.sendFile(path.join(publicDirectory, "login.html"));
  });
  app.get("/login.css", (req, res) => res.sendFile(path.join(publicDirectory, "login.css")));
  app.get("/login.js", (req, res) => res.sendFile(path.join(publicDirectory, "login.js")));

  app.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const session = currentSession(req);
    if (!session) {
      if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Sign in to access this resource." });
      return res.redirect("/login");
    }
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !isSameOrigin(req)) {
      return res.status(403).json({ error: "Cross-origin requests are not allowed." });
    }
    req.ownerSession = session;
    next();
  });

  app.use(express.static(publicDirectory, { index: "index.html", cacheControl: false }));

  app.get("/api/dashboard", (req, res) => {
    const products = db.prepare(`
      SELECT id, name, category, price, cost, stock, low_stock_threshold AS lowStockThreshold
      FROM products WHERE active = 1 ORDER BY name COLLATE NOCASE
    `).all();
    const lowStock = db.prepare(`
      SELECT id, name, stock, low_stock_threshold AS lowStockThreshold
      FROM products
      WHERE active = 1 AND stock <= low_stock_threshold
      ORDER BY stock ASC, name COLLATE NOCASE
    `).all();
    const today = db.prepare(`
      SELECT COUNT(DISTINCT s.id) AS salesCount,
        COALESCE(SUM(si.quantity * si.unit_price), 0) AS revenue,
        COALESCE(SUM(si.quantity * si.unit_cost), 0) AS cost,
        COALESCE(SUM(si.quantity), 0) AS units
      FROM sales s LEFT JOIN sale_items si ON si.sale_id = s.id
      WHERE date(s.sold_at, 'localtime') = date('now', 'localtime')
    `).get();
    const recentSales = db.prepare(`
      SELECT s.id, s.sold_at AS soldAt,
        COALESCE(SUM(si.quantity * si.unit_price), 0) AS total,
        COALESCE(SUM(si.quantity), 0) AS units,
        COALESCE(GROUP_CONCAT(si.quantity || ' x ' || si.product_name, ', '), '') AS products
      FROM sales s LEFT JOIN sale_items si ON si.sale_id = s.id
      GROUP BY s.id ORDER BY s.sold_at DESC, s.id DESC LIMIT 8
    `).all();
    const salesTrend = db.prepare(`
      WITH RECURSIVE dates(day, offset) AS (
        SELECT date('now', 'localtime', '-6 days'), 0
        UNION ALL
        SELECT date(day, '+1 day'), offset + 1 FROM dates WHERE offset < 6
      ),
      daily AS (
        SELECT date(s.sold_at, 'localtime') AS day,
          COALESCE(SUM(si.quantity * si.unit_price), 0) AS revenue,
          COALESCE(SUM(si.quantity * si.unit_cost), 0) AS cost,
          COUNT(DISTINCT s.id) AS salesCount
        FROM sales s LEFT JOIN sale_items si ON si.sale_id = s.id
        WHERE date(s.sold_at, 'localtime') >= date('now', 'localtime', '-6 days')
        GROUP BY date(s.sold_at, 'localtime')
      )
      SELECT dates.day AS date,
        COALESCE(daily.revenue, 0) AS revenue,
        COALESCE(daily.revenue, 0) - COALESCE(daily.cost, 0) AS profit,
        COALESCE(daily.salesCount, 0) AS salesCount
      FROM dates LEFT JOIN daily ON daily.day = dates.day ORDER BY dates.day
    `).all();
    const weeklyRevenue = salesTrend.reduce((sum, day) => sum + day.revenue, 0);
    const salesMix = db.prepare(`
      SELECT si.product_name AS productName,
        ROUND(SUM(si.quantity * si.unit_price), 2) AS revenue
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      WHERE date(s.sold_at, 'localtime') >= date('now', 'localtime', '-29 days')
      GROUP BY si.product_name
      ORDER BY revenue DESC, si.product_name COLLATE NOCASE
    `).all();
    const stockStatus = db.prepare(`
      SELECT CASE
          WHEN stock = 0 THEN 'Out of stock'
          WHEN stock <= low_stock_threshold THEN 'Running low'
          ELSE 'In stock'
        END AS status,
        COUNT(*) AS productCount
      FROM products
      WHERE active = 1
      GROUP BY status
    `).all();

    res.set("Cache-Control", "no-store");
    res.json({
      products,
      lowStock,
      today: { ...today, profit: today.revenue - today.cost },
      recentSales,
      salesTrend,
      weeklyRevenue,
      salesMix,
      stockStatus
    });
  });

  app.post("/api/products", (req, res) => {
    const product = validateProduct(req.body);
    const result = db.prepare(`
      INSERT INTO products (name, category, price, cost, stock, low_stock_threshold)
      VALUES (@name, @category, @price, @cost, @stock, @lowStockThreshold)
    `).run(product);
    res.status(201).json({ id: Number(result.lastInsertRowid), ...product });
  });

  app.put("/api/products/:id", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw httpError(400, "Invalid product.");
    const product = validateProduct(req.body);
    const result = db.prepare(`
      UPDATE products
      SET name = @name, category = @category, price = @price, cost = @cost,
        stock = @stock, low_stock_threshold = @lowStockThreshold
      WHERE id = @id AND active = 1
    `).run({ ...product, id });
    if (!result.changes) throw httpError(404, "Product not found.");
    res.json({ id, ...product });
  });

  app.delete("/api/products/:id", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw httpError(400, "Invalid product.");
    const result = db.prepare("UPDATE products SET active = 0 WHERE id = ? AND active = 1").run(id);
    if (!result.changes) throw httpError(404, "Product not found.");
    res.status(204).end();
  });

  app.post("/api/sales", (req, res) => {
    const items = req.body && typeof req.body === "object" ? req.body.items : null;
    if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
      throw httpError(400, "Add at least one product to the sale.");
    }
    const quantities = new Map();
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw httpError(400, "Each sale item must include a product and quantity.");
      }
      const id = numberFromInput(item.productId);
      const quantity = numberFromInput(item.quantity);
      if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(quantity) || quantity < 1) {
        throw httpError(400, "Each sale needs a valid product and a whole-number quantity.");
      }
      const totalQuantity = (quantities.get(id) || 0) + quantity;
      if (!Number.isSafeInteger(totalQuantity)) throw httpError(400, "A product quantity is too large.");
      quantities.set(id, totalQuantity);
    }

    const recordSale = db.transaction(() => {
      const selected = [];
      for (const [id, quantity] of quantities) {
        const product = db.prepare(`
          SELECT id, name, price, cost, stock FROM products WHERE id = ? AND active = 1
        `).get(id);
        if (!product) throw httpError(404, "One of the selected products is no longer available.");
        if (product.stock < quantity) throw httpError(409, `Not enough stock for ${product.name}. Only ${product.stock} left.`);
        selected.push({ ...product, quantity });
      }

      const saleId = Number(db.prepare("INSERT INTO sales DEFAULT VALUES").run().lastInsertRowid);
      const insertItem = db.prepare(`
        INSERT INTO sale_items (sale_id, product_id, product_name, quantity, unit_price, unit_cost)
        VALUES (@saleId, @id, @name, @quantity, @price, @cost)
      `);
      const reduceStock = db.prepare("UPDATE products SET stock = stock - ? WHERE id = ?");
      for (const item of selected) {
        insertItem.run({ ...item, saleId });
        reduceStock.run(item.quantity, item.id);
      }

      return {
        id: saleId,
        total: Math.round(selected.reduce((sum, item) => sum + item.price * item.quantity, 0) * 100) / 100,
        units: selected.reduce((sum, item) => sum + item.quantity, 0)
      };
    });

    res.status(201).json(recordSale());
  });

  app.get("/api/reports", (req, res) => {
    const from = req.query.from;
    const to = req.query.to;
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    const isValidDate = (value) => typeof value === "string" && datePattern.test(value)
      && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
      && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
    if ((from !== undefined && !isValidDate(from)) || (to !== undefined && !isValidDate(to))) {
      throw httpError(400, "Report dates must be valid dates in YYYY-MM-DD format.");
    }
    if (from && to && from > to) throw httpError(400, "The start date must be before the end date.");
    const where = [];
    const params = {};
    if (from) {
      where.push("date(s.sold_at, 'localtime') >= @from");
      params.from = from;
    }
    if (to) {
      where.push("date(s.sold_at, 'localtime') <= @to");
      params.to = to;
    }
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const summary = db.prepare(`
      SELECT COUNT(DISTINCT s.id) AS salesCount,
        COALESCE(SUM(si.quantity * si.unit_price), 0) AS revenue,
        COALESCE(SUM(si.quantity * si.unit_cost), 0) AS cost,
        COALESCE(SUM(si.quantity), 0) AS units
      FROM sales s LEFT JOIN sale_items si ON si.sale_id = s.id ${filter}
    `).get(params);
    const sales = db.prepare(`
      SELECT s.id, s.sold_at AS soldAt,
        COALESCE(SUM(si.quantity * si.unit_price), 0) AS revenue,
        COALESCE(SUM(si.quantity * si.unit_cost), 0) AS cost,
        COALESCE(SUM(si.quantity), 0) AS units,
        COALESCE(GROUP_CONCAT(si.quantity || ' x ' || si.product_name, ', '), '') AS products
      FROM sales s LEFT JOIN sale_items si ON si.sale_id = s.id
      ${filter} GROUP BY s.id ORDER BY s.sold_at DESC, s.id DESC
    `).all(params).map((sale) => ({ ...sale, profit: sale.revenue - sale.cost }));

    res.set("Cache-Control", "no-store");
    res.json({ ...summary, profit: summary.revenue - summary.cost, sales });
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof SyntaxError && "body" in error) {
      return res.status(400).json({ error: "Request body must be valid JSON." });
    }
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error(error);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  });

  return app;
}

function readConfiguration(env = process.env) {
  const port = env.PORT === undefined ? 3000 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a whole number between 1 and 65535.");
  }
  const host = env.HOST || "127.0.0.1";
  const cookieSecure = env.COOKIE_SECURE === "true";
  if (!["127.0.0.1", "localhost", "::1"].includes(host) && !cookieSecure) {
    throw new Error("Set COOKIE_SECURE=true when binding to a non-local host behind HTTPS.");
  }
  if (typeof env.OWNER_PASSWORD !== "string" || env.OWNER_PASSWORD.length < 12) {
    throw new Error("Set OWNER_PASSWORD to a value at least 12 characters long.");
  }
  return {
    port,
    host,
    cookieSecure,
    ownerPassword: env.OWNER_PASSWORD,
    databasePath: env.DATABASE_PATH || path.join(__dirname, "shop.db")
  };
}

if (require.main === module) {
  try {
    const config = readConfiguration();
    const app = createApp(config);
    const server = app.listen(config.port, config.host, () => {
      const message = config.cookieSecure
        ? `Stock & Sales is listening on ${config.host}:${config.port}; HTTPS is required.`
        : `Stock & Sales is ready at http://${config.host}:${config.port}`;
      console.log(message);
    });
    const shutdown = () => server.close(() => {
      app.locals.close();
      process.exit(0);
    });
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { createApp, readConfiguration };
