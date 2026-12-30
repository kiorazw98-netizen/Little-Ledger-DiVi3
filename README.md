# Little Ledger

A small-business inventory and sales tracker built with HTML, CSS, JavaScript, Express, and SQLite.

## Run locally

1. Install Node.js 22 or newer.
2. In this folder, run `npm install`.
3. Set an owner password of at least 12 characters in the current shell, then run `npm start`:
   - PowerShell: `$env:OWNER_PASSWORD = "use-a-unique-password"; npm start`
   - macOS/Linux: `OWNER_PASSWORD="use-a-unique-password" npm start`
4. Open [http://127.0.0.1:3000](http://127.0.0.1:3000).

The app listens on localhost by default and requires the owner password to view the dashboard or use its APIs. Sessions are stored in SQLite, expire after 12 hours, and are protected by HTTP-only, same-site cookies. Ten failed sign-in attempts from an address trigger a 15-minute lockout. Do not commit or share the owner password.

SQLite data is stored in `shop.db` beside the application by default, preserving existing installations. Set `DATABASE_PATH` to a different persistent file path if desired. Keep the database out of version control. SQLite uses WAL mode; stop the app before a file-copy backup and include any remaining `-wal` file, or use SQLite's backup API for a live backup.

To bind beyond localhost, configure `HOST` and terminate HTTPS at a trusted reverse proxy on the same machine, set `COOKIE_SECURE=true`, and ensure the application is not reachable over plain HTTP. The server rejects requests that do not arrive over HTTPS through that proxy. `PORT` defaults to `3000`.

Run the automated backend tests with `npm test`.

## What it does

- Add, edit, search, and remove products from active inventory.
- Set each product's selling price, unit cost, quantity, and restock-alert level.
- Record sales with multiple products; stock is checked and reduced as one database transaction.
- Show daily revenue, estimated profit, recent sales with product names and quantities, low-stock reminders, a seven-day revenue trend, a 30-day sales-mix donut, and an inventory-health pie chart.
- Filter a sales report by date range. It defaults to the latest 30 days, shows products and quantities on each sale, and uses South African rand. Invalid calendar dates are rejected. Profit is calculated from the unit costs saved when each sale was made.
- Validate product prices and costs to two decimal places and quantities as safe whole numbers.
- Add a typed owner signature to printed sales reports; the signature is saved in the current browser.
- Preserve old sales and their product names when a product is removed from active inventory.
