const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createApp, readConfiguration } = require("../server");

const ownerPassword = "a-strong-test-owner-password";

async function createTestServer(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "little-ledger-test-"));
  const databasePath = path.join(directory, "nested", "shop.db");
  const app = createApp({ databasePath, ownerPassword, ...options });
  const server = await new Promise((resolve, reject) => {
    const listeningServer = app.listen(0, "127.0.0.1", () => resolve(listeningServer));
    listeningServer.once("error", reject);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (app.locals.db.open) app.locals.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  return { app, baseUrl, databasePath };
}

async function signIn(baseUrl, password = ownerPassword) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password })
  });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  return { response, cookie };
}

test("owner authentication gates dashboard and protects stock and sales workflows", async (t) => {
  const { app, baseUrl } = await createTestServer(t);

  const redirect = await fetch(`${baseUrl}/`, { redirect: "manual" });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), "/login");
  assert.equal((await fetch(`${baseUrl}/api/dashboard`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/login`)).status, 200);

  const csrfAttempt = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://attacker.example" },
    body: JSON.stringify({ password: ownerPassword })
  });
  assert.equal(csrfAttempt.status, 403);
  assert.equal((await signIn(baseUrl, "wrong-password-value")).response.status, 401);

  const { response: login, cookie } = await signIn(baseUrl);
  assert.equal(login.status, 200);
  assert.match(login.headers.get("set-cookie"), /HttpOnly/);
  assert.match(login.headers.get("set-cookie"), /SameSite=Strict/);
  assert.ok(cookie);
  const headers = { Cookie: cookie, "Content-Type": "application/json" };

  const rejectedProduct = await fetch(`${baseUrl}/api/products`, {
    method: "POST",
    headers: { ...headers, Origin: "http://attacker.example" },
    body: JSON.stringify({ name: "Blocked", price: 1, cost: 0, stock: 2 })
  });
  assert.equal(rejectedProduct.status, 403);

  const productResponse = await fetch(`${baseUrl}/api/products`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Oat soap",
      category: "Bath",
      price: 10,
      cost: 4,
      stock: 5,
      lowStockThreshold: 2
    })
  });
  assert.equal(productResponse.status, 201);
  const product = await productResponse.json();

  const oversold = await fetch(`${baseUrl}/api/sales`, {
    method: "POST",
    headers,
    body: JSON.stringify({ items: [{ productId: product.id, quantity: 4 }, { productId: product.id, quantity: 2 }] })
  });
  assert.equal(oversold.status, 409);
  assert.equal(app.locals.db.prepare("SELECT COUNT(*) AS count FROM sales").get().count, 0);
  assert.equal(app.locals.db.prepare("SELECT stock FROM products WHERE id = ?").get(product.id).stock, 5);

  const saleResponse = await fetch(`${baseUrl}/api/sales`, {
    method: "POST",
    headers,
    body: JSON.stringify({ items: [{ productId: product.id, quantity: 2 }] })
  });
  assert.equal(saleResponse.status, 201);
  assert.deepEqual(await saleResponse.json(), { id: 1, total: 20, units: 2 });

  const reportResponse = await fetch(`${baseUrl}/api/reports?from=2026-01-01&to=2027-01-01`, { headers });
  assert.equal(reportResponse.status, 200);
  const report = await reportResponse.json();
  assert.equal(report.salesCount, 1);
  assert.equal(report.units, 2);
  assert.equal(report.revenue, 20);
  assert.equal(report.cost, 8);
  assert.equal(report.profit, 12);
  assert.match(report.sales[0].products, /2 x Oat soap/);
  assert.equal((await fetch(`${baseUrl}/api/reports?from=2026-02-30`, { headers })).status, 400);

  const dashboardResponse = await fetch(`${baseUrl}/api/dashboard`, { headers });
  assert.equal(dashboardResponse.status, 200);
  const dashboard = await dashboardResponse.json();
  assert.equal(dashboard.salesTrend.length, 7);
  assert.equal(dashboard.weeklyRevenue, 20);
  assert.equal(dashboard.salesTrend.reduce((sum, day) => sum + day.revenue, 0), 20);
  assert.deepEqual(dashboard.salesMix, [{ productName: "Oat soap", revenue: 20 }]);
  assert.deepEqual(dashboard.stockStatus, [{ status: "In stock", productCount: 1 }]);

  const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", headers: { Cookie: cookie } });
  assert.equal(logout.status, 204);
  assert.equal((await fetch(`${baseUrl}/api/dashboard`, { headers: { Cookie: cookie } })).status, 401);
});

test("login attempts are throttled and the lockout survives app restart", async (t) => {
  const { app, baseUrl, databasePath } = await createTestServer(t);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal((await signIn(baseUrl, "incorrect-owner-password")).response.status, 401);
  }
  assert.equal((await signIn(baseUrl)).response.status, 429);
  assert.equal(app.locals.db.prepare("SELECT COUNT(*) AS count FROM auth_login_attempts").get().count, 1);

  const { createApp: makeApp } = require("../server");
  const restartedApp = makeApp({ databasePath, ownerPassword });
  assert.equal(restartedApp.locals.db.prepare("SELECT COUNT(*) AS count FROM auth_login_attempts").get().count, 1);
  restartedApp.locals.close();
});

test("database files persist at a configured path and invalid configuration is rejected", async (t) => {
  const { app, databasePath } = await createTestServer(t);
  app.locals.db.prepare(`
    INSERT INTO products (name, category, price, cost, stock) VALUES ('Persistent item', 'General', 2, 1, 3)
  `).run();
  app.locals.close();

  const reopenedApp = createApp({ databasePath, ownerPassword });
  assert.equal(reopenedApp.locals.db.prepare("SELECT name FROM products").get().name, "Persistent item");
  reopenedApp.locals.close();

  assert.throws(() => createApp({ databasePath: path.join(os.tmpdir(), "unused-ledger.db") }), /OWNER_PASSWORD/);
  assert.throws(() => readConfiguration({ PORT: "70000", OWNER_PASSWORD: ownerPassword }), /PORT/);
  assert.throws(() => readConfiguration({ HOST: "0.0.0.0", OWNER_PASSWORD: ownerPassword }), /COOKIE_SECURE/);
  assert.equal(readConfiguration({
    HOST: "0.0.0.0",
    COOKIE_SECURE: "true",
    OWNER_PASSWORD: ownerPassword,
    DATABASE_PATH: "D:\\ledger\\shop.db"
  }).databasePath, "D:\\ledger\\shop.db");
});

test("sessions expire and secure-cookie mode rejects plain HTTP", async (t) => {
  const { app, baseUrl } = await createTestServer(t, { sessionTtlMs: 1 });
  const { response, cookie } = await signIn(baseUrl);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await fetch(`${baseUrl}/api/dashboard`, { headers: { Cookie: cookie } })).status, 401);
  const statusResponse = await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: cookie } });
  assert.equal(statusResponse.status, 200);
  assert.deepEqual(await statusResponse.json(), { authenticated: false });

  const secureDatabasePath = path.join(os.tmpdir(), `little-ledger-secure-${process.pid}.db`);
  const secureApp = createApp({
    databasePath: secureDatabasePath,
    ownerPassword,
    cookieSecure: true
  });
  const server = await new Promise((resolve) => {
    const listeningServer = secureApp.listen(0, "127.0.0.1", () => resolve(listeningServer));
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/login`);
    assert.equal(response.status, 400);
    assert.match(await response.text(), /HTTPS is required/);
    const proxiedLogin = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
      body: JSON.stringify({ password: ownerPassword })
    });
    assert.equal(proxiedLogin.status, 200);
    assert.match(proxiedLogin.headers.get("set-cookie"), /; Secure/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    secureApp.locals.close();
    fs.rmSync(secureDatabasePath, { force: true });
    fs.rmSync(`${secureDatabasePath}-wal`, { force: true });
    fs.rmSync(`${secureDatabasePath}-shm`, { force: true });
  }
});
