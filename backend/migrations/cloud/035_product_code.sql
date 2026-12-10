-- 035: `products.product_code` -- the number the owner types at the counter.
--
-- ## Why a column and not the id
--
-- The first attempt showed `String(product.id)` as the code. The frontend's product list is filled
-- from two places: the cloud over HTTP, where `id` is an integer like 7, and the device's own SQLite
-- snapshot, where a product's `id` is its `global_id` -- a long opaque string. On the desktop the
-- snapshot usually wins, so the "code" was not a number at all and nothing the owner typed into POS
-- ever matched. Entity ids are opaque strings in this repository and must never be read as numbers,
-- so the counter code has to be its own field.
--
-- ## The rules this file installs
--
-- * Unique per company, not globally: two shops may each have a product 7.
-- * Stable and never reused. Nothing here ever renumbers a row, and a product is only ever
--   soft-deleted (`active = FALSE, deleted_at`), so a deactivated product keeps its code for ever
--   and the next code is always above it. `products` is KEEP in the go-live reset, so no row -- and
--   therefore no code -- is ever removed from the pool.
-- * Assigned by the cloud. A device creating a product offline has no code until the cloud answers,
--   exactly as it has no id, and a `product_code` in a request body is ignored.
-- * Starts at 1 per company and counts up.
--
-- It is not the product's identity: `products.id` and `products.global_id` stay the identity, and
-- nothing joins, groups or looks a product up by its code.
--
-- ## Why this file exists at all
--
-- The column is declared in `initializeDatabase()` and `ensureProductEntrySchema()`, and the startup
-- bootstrap is switched off on a hosted deployment. Without this file the column never reaches the
-- cloud, `verifyDeclaredSchema` refuses to start the backend, and once it did every product create
-- would 500 on the missing column -- the shape of gap 014 and 018-023 were each written to close.
--
-- Forward-only and safe to re-run: the runner replays this whole list every time. Never edit this
-- file once it has been applied anywhere.

-- Exactly the statement from both startup paths, so the three cannot drift.
ALTER TABLE products ADD COLUMN IF NOT EXISTS product_code INTEGER;

-- The uniqueness the contract names, per company. Created before the backfill on purpose: if the
-- numbering below ever produced a collision the migration aborts here rather than committing two
-- products that answer to the same number at the counter.
--
-- This index lives in this file and in no startup path, because `products.company_id` is added by
-- migration 009 and by neither `initializeDatabase()` nor `ensureProductEntrySchema()` -- an index on
-- a column the bootstrap does not declare would abort the whole bootstrap transaction on the fresh
-- database it exists to repair. `products` is a baseline table, so the index rule in
-- `cloudSchemaCoverage.test.js` does not ask for it on the other side.
--
-- NULL `product_code` rows do not collide: Postgres treats NULLs as distinct in a unique index, so
-- any number of products may still be waiting for a code.
CREATE UNIQUE INDEX IF NOT EXISTS products_company_product_code_unique_idx
  ON products (company_id, product_code);

-- Every existing product gets a code, per company, `ORDER BY id`, continuing above whatever that
-- company's highest code already is. Two properties matter:
--
--   * Stable. The same database always produces the same codes, because the order is the id order
--     and nothing else.
--   * Idempotent. Only rows with no code are touched, and the numbering starts from the company's
--     existing high-water mark, so a re-run renumbers nothing and overwrites nothing. On a first run
--     the high-water mark is 0 and the first product of each company is 1.
--
-- A product with no company is left with no code, deliberately. Numbering it in a pool of its own
-- would hand it a number that `scripts/cloud/backfill-company-scope.mjs` could later collide with
-- when it adopts those rows into their real company -- a unique violation that would stop the
-- repair the shop's oldest 25 products are waiting for. Because the numbering continues from the
-- high-water mark, re-running this file after that repair is exactly what gives them their codes.
WITH high_water AS (
  SELECT company_id, COALESCE(MAX(product_code), 0) AS max_code
  FROM products
  WHERE company_id IS NOT NULL
  GROUP BY company_id
),
numbered AS (
  SELECT p.id,
         h.max_code + ROW_NUMBER() OVER (PARTITION BY p.company_id ORDER BY p.id) AS product_code
  FROM products p
  JOIN high_water h ON h.company_id = p.company_id
  WHERE p.company_id IS NOT NULL
    AND p.product_code IS NULL
)
UPDATE products p
   SET product_code = numbered.product_code
  FROM numbered
 WHERE numbered.id = p.id;
