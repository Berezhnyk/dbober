/**
 * Fills an Azurite emulator with sample tables, blobs and queues for trying DBober.
 * Run by the `azurite-seed` service of the compose demo profile, or locally:
 *   node scripts/seed-azurite.ts            (Azurite on 127.0.0.1)
 *   AZURITE_HOST=azurite node scripts/seed-azurite.ts
 * It leaves an account that already has the sample table alone.
 */
import { TableClient, TableServiceClient } from "@azure/data-tables";
import { BlobServiceClient } from "@azure/storage-blob";
import { QueueServiceClient } from "@azure/storage-queue";
import { azuriteConnectionString } from "../src/azure.ts";

const cs = azuriteConnectionString(process.env.AZURITE_HOST || "127.0.0.1");
const options = { allowInsecureConnection: true };

async function waitForAzurite() {
  const tables = TableServiceClient.fromConnectionString(cs, options);
  for (let i = 0; i < 30; i++) {
    try {
      await tables.listTables().byPage({ maxPageSize: 1 }).next();
      return tables;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error("Azurite did not answer within 30 seconds.");
}

const tables = await waitForAzurite();
const existing: string[] = [];
for await (const t of tables.listTables()) if (t.name) existing.push(t.name);
if (existing.includes("Customers")) {
  console.log("Azurite already has the sample data.");
  process.exit(0);
}

// Tables ---------------------------------------------------------------------------------

await tables.createTable("Customers");
const customers = TableClient.fromConnectionString(cs, "Customers", options);
const people = [
  ["eu", "1001", "Olena Shevchenko", "olena@example.com", 34, true, "2024-03-12T09:15:00Z", 1520.5],
  ["eu", "1002", "Jan Novák", "jan@example.com", 41, true, "2023-11-02T14:00:00Z", 310],
  ["eu", "1003", "Marta Kowalska", "marta@example.com", 28, false, "2025-06-30T08:45:00Z", 0],
  ["us", "2001", "Sam Carter", "sam@example.com", 52, true, "2022-01-20T17:30:00Z", 9820.25],
  ["us", "2002", "Alex Kim", "alex@example.com", 23, true, "2026-02-14T11:05:00Z", 75.99],
  ["apac", "3001", "Mei Tanaka", "mei@example.com", 37, false, "2021-09-09T03:20:00Z", 2210],
] as const;
for (const [pk, rk, name, email, age, active, since, spent] of people) {
  await customers.createEntity({
    partitionKey: pk,
    rowKey: rk,
    Name: name,
    Email: email,
    Age: age,
    Active: active,
    CustomerSince: new Date(since),
    TotalSpent: { value: String(spent), type: "Double" },
    LoyaltyPoints: { value: String(BigInt(Math.round(spent * 1000)) * 1000n), type: "Int64" },
  });
}
// Entities in one table need not share properties.
await customers.createEntity({ partitionKey: "us", rowKey: "2003", Name: "Pat Lee", Email: "pat@example.com", Notes: '{"vip":true,"tags":["wholesale","net-30"]}' });

await tables.createTable("Devices");
const devices = TableClient.fromConnectionString(cs, "Devices", options);
for (let i = 1; i <= 40; i++) {
  await devices.createEntity({
    partitionKey: i % 3 === 0 ? "kyiv" : i % 3 === 1 ? "prague" : "warsaw",
    rowKey: `sensor-${String(i).padStart(3, "0")}`,
    DeviceId: { value: crypto.randomUUID(), type: "Guid" },
    Firmware: `2.${i % 4}.${i % 7}`,
    Temperature: { value: (18 + ((i * 37) % 90) / 10).toFixed(1), type: "Double" },
    Battery: (i * 13) % 100,
    LastSeen: new Date(Date.UTC(2026, 11, 9, i % 24, (i * 7) % 60)),
    Online: i % 5 !== 0,
  });
}

// Blobs ----------------------------------------------------------------------------------

const blobs = BlobServiceClient.fromConnectionString(cs);
const invoices = blobs.getContainerClient("invoices");
await invoices.createIfNotExists();
const put = (c: typeof invoices, name: string, body: string | Buffer, type: string) =>
  c.getBlockBlobClient(name).uploadData(typeof body === "string" ? Buffer.from(body) : body, { blobHTTPHeaders: { blobContentType: type }, metadata: { source: "dbober-demo" } });
for (const month of ["10", "11", "12"]) {
  for (let n = 1; n <= 3; n++) {
    const id = `INV-2026${month}-${String(n).padStart(3, "0")}`;
    await put(invoices, `2026/${month}/${id}.json`, JSON.stringify({ id, customer: people[n]![1], total: 100 * n + Number(month), currency: "EUR", lines: [{ sku: "SKU-1", qty: n }] }), "application/json");
  }
}
await put(invoices, "summary.csv", "month,invoices,total\n2026-10,3,630\n2026-11,3,633\n2026-12,3,636\n", "text/csv");
await put(invoices, "README.txt", "Sample invoices for trying DBober's blob browser.\n", "text/plain; charset=utf-8");

const assets = blobs.getContainerClient("assets");
await assets.createIfNotExists();
// A 1x1 indigo PNG.
await put(assets, "images/pixel.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPhfDwAEhQHnS1F4XAAAAABJRU5ErkJggg==", "base64"), "image/png");
await put(assets, "config/app.json", JSON.stringify({ featureFlags: { newCheckout: true, darkMode: false }, retry: { attempts: 3, backoffMs: 250 } }, null, 2), "application/json");

// Queues ---------------------------------------------------------------------------------

const queues = QueueServiceClient.fromConnectionString(cs);
const orders = queues.getQueueClient("orders-to-ship");
await orders.createIfNotExists();
for (let n = 1; n <= 5; n++) {
  // Base64 JSON, as Azure Functions queue triggers expect.
  await orders.sendMessage(Buffer.from(JSON.stringify({ orderId: 5000 + n, warehouse: n % 2 ? "kyiv" : "prague", items: n })).toString("base64"));
}
const emails = queues.getQueueClient("emails");
await emails.createIfNotExists();
await emails.sendMessage("welcome:olena@example.com");
await emails.sendMessage("password-reset:sam@example.com");
await queues.getQueueClient("dead-letters").createIfNotExists();

console.log("Seeded Azurite: tables Customers and Devices, containers invoices and assets, queues orders-to-ship, emails and dead-letters.");
