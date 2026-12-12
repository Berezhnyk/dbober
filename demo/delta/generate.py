"""Builds the sample Delta Lake under demo/delta/shop with the Python `deltalake` package.

    pip install deltalake==1.7.0 pyarrow
    python demo/delta/generate.py

Tables get a few commits each (appends, an update, a delete, a schema change), so DBober's
history view and time travel have something to show. Output is deterministic apart from
commit timestamps.
"""

import random
import shutil
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pyarrow as pa
from deltalake import DeltaTable, write_deltalake

root = Path(__file__).resolve().parent / "shop"
shutil.rmtree(root, ignore_errors=True)
root.mkdir(parents=True)
rng = random.Random(42)

countries = ["CZ", "DE", "AT", "PL", "SK", "FR", "NL"]
first = ["Anna", "Jan", "Petra", "Tomas", "Eva", "Lukas", "Marie", "Jakub", "Lena", "Felix", "Sofia", "Max"]
last = ["Novak", "Svoboda", "Muller", "Schmidt", "Kowalski", "Bauer", "Dvorak", "Weber", "Nowak", "Martin"]

# customers: created, then one more batch appended, then emails changed (update).
customers = pa.table({
    "customer_id": pa.array(range(1, 61), pa.int64()),
    "name": [f"{rng.choice(first)} {rng.choice(last)}" for _ in range(60)],
    "email": [f"customer{i}@example.com" for i in range(1, 61)],
    "country": [rng.choice(countries) for _ in range(60)],
    "signed_up": [date(2025, 1, 1) + timedelta(days=rng.randint(0, 500)) for _ in range(60)],
})
write_deltalake(str(root / "customers"), customers.slice(0, 40), description="Shop customers",
                configuration={"delta.appendOnly": "false"})
write_deltalake(str(root / "customers"), customers.slice(40), mode="append")
DeltaTable(str(root / "customers")).update(
    predicate="country = 'CZ'", updates={"email": "concat('cz.', email)"})

# products: one commit, then a column added (schema evolution).
categories = {"Coffee": ["Espresso beans", "Filter roast", "Decaf blend", "Cold brew pack"],
              "Equipment": ["Grinder", "Pour-over kettle", "French press", "Scale"],
              "Tea": ["Sencha", "Earl Grey", "Rooibos"]}
rows = [(c, n) for c, names in categories.items() for n in names]
products = pa.table({
    "product_id": pa.array(range(1, len(rows) + 1), pa.int64()),
    "name": [n for _, n in rows],
    "category": [c for c, _ in rows],
    "price": pa.array([round(rng.uniform(6, 180), 2) for _ in rows], pa.float64()),
})
write_deltalake(str(root / "products"), products, description="Product catalogue")
with_stock = products.append_column("in_stock", pa.array([rng.random() > 0.2 for _ in rows]))
write_deltalake(str(root / "products"), with_stock, mode="overwrite", schema_mode="overwrite")

# orders: partitioned by order_month; two appends, an update and a delete.
def orders_batch(start_id, n, start_day, days):
    ids = list(range(start_id, start_id + n))
    dates = [datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(days=start_day + rng.randint(0, days),
             minutes=rng.randint(0, 1439)) for _ in ids]
    prod = [rng.randint(1, len(rows)) for _ in ids]
    qty = [rng.randint(1, 4) for _ in ids]
    return pa.table({
        "order_id": pa.array(ids, pa.int64()),
        "customer_id": pa.array([rng.randint(1, 60) for _ in ids], pa.int64()),
        "product_id": pa.array(prod, pa.int64()),
        "quantity": pa.array(qty, pa.int32()),
        "amount": pa.array([round(products["price"][p - 1].as_py() * q, 2) for p, q in zip(prod, qty)], pa.float64()),
        "status": [rng.choice(["new", "paid", "paid", "shipped", "shipped", "cancelled"]) for _ in ids],
        "ordered_at": pa.array(dates, pa.timestamp("us", tz="UTC")),
        "order_month": [d.strftime("%Y-%m") for d in dates],
    })

orders = str(root / "orders")
write_deltalake(orders, orders_batch(1, 300, 0, 150), partition_by=["order_month"], description="Shop orders")
write_deltalake(orders, orders_batch(301, 200, 150, 120), partition_by=["order_month"], mode="append")
DeltaTable(orders).update(predicate="status = 'new' AND order_month < '2026-05'", updates={"status": "'paid'"})
DeltaTable(orders).delete("status = 'cancelled' AND order_month < '2026-03'")

for name in ("customers", "products", "orders"):
    t = DeltaTable(str(root / name))
    print(f"{name}: version {t.version()}, {t.to_pyarrow_table(engine="datafusion").num_rows} rows")
