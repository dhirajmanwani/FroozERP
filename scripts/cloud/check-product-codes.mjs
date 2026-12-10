/**
 * Where the product counter codes stand on the cloud. Reads, and changes nothing.
 *
 * Written the morning the owner said "bhai product me se saare codes hi chale gaye", because three
 * different things produce exactly that screen and guessing between them had already cost him two
 * builds:
 *
 *   1. migration 035 never reached the cloud -- the runner applies the list in the checkout it is
 *      run from, so a stale clone applies everything up to 034 and still prints "committed";
 *   2. it ran, but a product's `company_id` is NULL, which 035's backfill deliberately skips --
 *      and `GET /products` is NOT company-scoped, so those rows are on the owner's screen even
 *      though no company owns them;
 *   3. it ran and the codes are there, but this device has not pulled them yet.
 *
 * The counts below tell 1 and 2 apart, and `node scripts/run-cloud-migrations.js` (the dry run)
 * tells you about 1 on its own. For 3, sign out and in on the device.
 *
 * Usage, from the repo root, with DATABASE_URL (or DATABASE_PUBLIC_URL) set in the shell:
 *
 *   node scripts/cloud/check-product-codes.mjs
 *
 * Never pass a connection string on the command line -- it would land in the shell history.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Client } = require("../../backend/node_modules/pg");

const connectionString = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_PUBLIC_URL or DATABASE_URL is required");
  process.exit(1);
}

const client = new Client({ connectionString });

try {
  await client.connect();

  const column = await client.query(
    `SELECT COUNT(*)::int AS declared
     FROM information_schema.columns
     WHERE table_name = 'products' AND column_name = 'product_code'`
  );
  if (column.rows[0].declared === 0) {
    console.log("products.product_code does not exist on this database.");
    console.log("Migration 035 has not been applied here. Pull the branch, then run:");
    console.log("  node scripts/run-cloud-migrations.js            (dry run, changes nothing)");
    console.log("  node scripts/run-cloud-migrations.js --apply    (applies it)");
    process.exit(0);
  }

  const counts = await client.query(
    `SELECT COUNT(*)::int                                          AS products_total,
            COUNT(product_code)::int                               AS have_a_code,
            COUNT(*) FILTER (WHERE product_code IS NULL)::int      AS no_code,
            COUNT(*) FILTER (WHERE company_id IS NULL)::int        AS no_company,
            COUNT(*) FILTER (WHERE company_id IS NULL
                               AND product_code IS NULL)::int      AS no_company_and_no_code,
            MIN(product_code)::int                                 AS lowest_code,
            MAX(product_code)::int                                 AS highest_code
       FROM products`
  );
  const row = counts.rows[0];
  console.log("products.product_code exists.\n");
  for (const [key, value] of Object.entries(row)) {
    console.log(`  ${key.padEnd(24, " ")} ${value === null ? "-" : value}`);
  }

  console.log("");
  if (row.products_total === 0) console.log("There are no products on this database at all.");
  else if (row.no_code === 0) console.log("Every product has a code. If a device shows none, it has not pulled them yet: sign out and in there.");
  else if (row.no_company_and_no_code === row.no_code) console.log(`${row.no_code} product(s) have no code, and every one of them has no company. 035's backfill skips those on purpose. They need a migration that numbers them.`);
  else console.log(`${row.no_code} product(s) have no code; ${row.no_company_and_no_code} of those also have no company.`);
} catch (error) {
  console.error("ERROR:", error.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
