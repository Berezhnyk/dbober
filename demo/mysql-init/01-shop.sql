-- A small shop schema for trying DBober. Loaded once by the mysql-demo service.
CREATE DATABASE IF NOT EXISTS shop CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE shop;

CREATE TABLE customers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  email VARCHAR(191) NOT NULL,
  full_name VARCHAR(120) NOT NULL,
  country CHAR(2) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY customers_email (email)
) COMMENT='People who placed at least one order';

CREATE TABLE categories (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(80) NOT NULL,
  parent_id INT UNSIGNED NULL,
  PRIMARY KEY (id),
  CONSTRAINT categories_parent FOREIGN KEY (parent_id) REFERENCES categories (id) ON DELETE SET NULL
);

CREATE TABLE products (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  sku VARCHAR(32) NOT NULL,
  name VARCHAR(160) NOT NULL,
  category_id INT UNSIGNED NOT NULL,
  price DECIMAL(10,2) NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  attributes JSON NULL,
  PRIMARY KEY (id),
  UNIQUE KEY products_sku (sku),
  KEY products_category (category_id),
  CONSTRAINT products_category FOREIGN KEY (category_id) REFERENCES categories (id)
);

CREATE TABLE orders (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id INT UNSIGNED NOT NULL,
  status ENUM('pending','paid','shipped','delivered','cancelled','refunded') NOT NULL DEFAULT 'pending',
  total DECIMAL(10,2) NOT NULL DEFAULT 0,
  placed_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY orders_customer (customer_id),
  KEY orders_status_placed (status, placed_at),
  CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES customers (id)
);

CREATE TABLE order_items (
  order_id INT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  unit_price DECIMAL(10,2) NOT NULL,
  PRIMARY KEY (order_id, product_id),
  CONSTRAINT order_items_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE,
  CONSTRAINT order_items_product FOREIGN KEY (product_id) REFERENCES products (id)
);

CREATE TABLE reviews (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  product_id INT UNSIGNED NOT NULL,
  customer_id INT UNSIGNED NOT NULL,
  rating TINYINT UNSIGNED NOT NULL,
  body TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  CONSTRAINT reviews_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT reviews_customer FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE
);

INSERT INTO categories (id, name, parent_id) VALUES
  (1, 'Outdoor', NULL), (2, 'Tents', 1), (3, 'Sleeping', 1), (4, 'Kitchen', NULL), (5, 'Stoves', 4);

INSERT INTO products (sku, name, category_id, price, stock, attributes) VALUES
  ('TN-2P', 'Ridgeline 2P tent', 2, 329.00, 14, '{"weight_g": 1850, "season": 3}'),
  ('TN-3P', 'Ridgeline 3P tent', 2, 419.00, 6, '{"weight_g": 2300, "season": 3}'),
  ('SB-20', 'Down sleeping bag -7C', 3, 279.00, 22, '{"fill": "800 down"}'),
  ('SP-01', 'Insulated sleeping pad', 3, 149.00, 40, NULL),
  ('ST-01', 'Compact gas stove', 5, 59.00, 75, '{"output_w": 2800}'),
  ('ST-02', 'Multi-fuel stove', 5, 139.00, 9, NULL),
  ('CK-01', 'Titanium pot set', 4, 89.00, 31, NULL);

-- 60 customers and about 400 orders, generated so the data has some shape.
INSERT INTO customers (email, full_name, country, created_at)
WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 60)
SELECT CONCAT('customer', n, '@example.com'),
       CONCAT(ELT(1 + n % 10, 'Ava', 'Liam', 'Mia', 'Noah', 'Zoe', 'Ivan', 'Olga', 'Jan', 'Eva', 'Tom'), ' ',
              ELT(1 + (n * 7) % 10, 'Novak', 'Cooper', 'Berg', 'Silva', 'Kowalski', 'Moreau', 'Rossi', 'Schmidt', 'Hughes', 'Petrenko')),
       ELT(1 + n % 6, 'US', 'DE', 'CZ', 'UA', 'GB', 'FR'),
       NOW() - INTERVAL (400 - n * 5) DAY
FROM seq;

INSERT INTO orders (customer_id, status, total, placed_at)
WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 400)
SELECT 1 + (n * 13) % 60,
       ELT(1 + (n * 3) % 9, 'delivered', 'delivered', 'delivered', 'shipped', 'paid', 'pending', 'cancelled', 'refunded', 'delivered'),
       0,
       NOW() - INTERVAL (n * 17) % 365 DAY - INTERVAL (n * 37) % 1440 MINUTE
FROM seq;

INSERT INTO order_items (order_id, product_id, quantity, unit_price)
SELECT o.id, p.id, 1 + (o.id + p.id) % 3, p.price
FROM orders o JOIN products p ON (o.id + p.id) % 4 = 0;

UPDATE orders o SET total = (SELECT COALESCE(SUM(quantity * unit_price), 0) FROM order_items i WHERE i.order_id = o.id);

INSERT INTO reviews (product_id, customer_id, rating, body)
SELECT p.id, c.id, 1 + (p.id * c.id) % 5, ELT(1 + (p.id + c.id) % 4, 'Great value.', 'Heavier than expected.', 'Works as described.', NULL)
FROM products p JOIN customers c ON (p.id * 3 + c.id) % 9 = 0;

CREATE VIEW product_sales AS
SELECT p.id, p.name, SUM(i.quantity) AS units, SUM(i.quantity * i.unit_price) AS revenue
FROM products p JOIN order_items i ON i.product_id = p.id JOIN orders o ON o.id = i.order_id
WHERE o.status NOT IN ('cancelled', 'refunded')
GROUP BY p.id, p.name;

-- A read-only user, handy for trying read-only connections.
CREATE USER IF NOT EXISTS 'reader'@'%' IDENTIFIED BY 'reader';
GRANT SELECT, SHOW VIEW ON shop.* TO 'reader'@'%';
