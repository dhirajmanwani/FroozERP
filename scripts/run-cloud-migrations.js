const fs = require("fs");
const path = require("path");
const { Client } = require("../backend/node_modules/pg");

/**
 * Files under `backend/migrations/cloud/` that this runner deliberately does not apply, each with
 * the reason. Anything not listed here and not in `migrationFiles` fails
 * `backend/cloudMigrationCoverage.test.js`.
 *
 * This list exists because 011 went missing from the runner and nobody noticed. 011 installs the
 * only mechanism that publishes an inventory-lot change to a device, so for as long as it was
 * absent no stock movement of any kind reached a counter. The list below is the only thing that
 * decides what runs, and a silent omission from it has no symptom until fruit goes missing.
 */
const deliberatelyNotRun = {
  "002_sync_engine_foundation.sql":
    "applied by the server's own startup bootstrap (CREATE TABLE IF NOT EXISTS sync_processed_operations, backend/server.js)",
  "003_pos_sync_sale_foundation.sql":
    "applied by the server's own startup bootstrap (CREATE UNIQUE INDEX IF NOT EXISTS sales_global_id_unique_idx, backend/server.js)",
  "004_auth_recovery_foundation.sql":
    "applied by the server's own startup bootstrap (ALTER TABLE users ADD COLUMN IF NOT EXISTS verified_email ..., backend/server.js)",
  "007_cloud_sync_entity_metadata.sql":
    "the file itself says 'Migration plan only. Do not apply automatically.' — it is a plan awaiting a module-by-module rollout review, not a pending change",
};

const migrationFiles = [
  "backend/migrations/cloud/005_multibranch_identity_foundation.sql",
  "backend/migrations/cloud/006_cloud_device_runtime_foundation.sql",
  "backend/migrations/cloud/008_canonical_utc_timestamps.sql",
  "backend/migrations/cloud/009_operational_location_foundation.sql",
  "backend/migrations/cloud/010_operational_protocol_v3.sql",
  // 011 installs froozerp_publish_inventory_lot_sync, the only mechanism that publishes an
  // inventory-lot change to a device. Without it no stock movement of any kind reaches a counter
  // except through a full reference bootstrap. It was missing from this list, and the list is the
  // only thing that decides what runs.
  "backend/migrations/cloud/011_inventory_incremental_publication.sql",
  "backend/migrations/cloud/012_scope_management.sql",
  "backend/migrations/cloud/013_transfer_request_without_lot.sql",
  // 014 carries the two A-5 columns onto the hosted database. They are declared in
  // `initializeDatabase()`, which is switched off on a hosted deployment, so on the cloud they
  // had never existed -- and `/login` selects one of them, which made every cloud sign-in a 500.
  "backend/migrations/cloud/014_login_lockout_columns.sql",
  // 015 is the whole measured difference between the code and the hosted database, found by
  // `scripts/cloud/check-schema-drift.mjs`: five tables and one column, all from Other Charges
  // and Customer Orders. `charge_types` missing is why the reference bootstrap answered 500,
  // and therefore why a rebuilt device could not be filled from the cloud at all.
  "backend/migrations/cloud/015_charges_and_customer_orders.sql",
  // 016 is the rest of what 015 should have carried. A table in `initializeDatabase()` is not
  // only its CREATE TABLE: `customer_orders` is followed by an added column, a backfill, two
  // ALTER COLUMNs and a third index, and 015 copied the CREATE and stopped. The two ALTER COLUMNs
  // matter most -- without them `branch_id` stays NOT NULL DEFAULT 1, which puts an unassigned
  // order onto branch 1 and onto the sync road, the exact confusion the routing split removed.
  "backend/migrations/cloud/016_customer_orders_routing_split.sql",
  // 017 is the record behind in-app device activation: the table every issued `.lic` is written
  // to, and the single global sequence its serial comes from. The table is also declared in
  // `initializeDatabase()`, which never runs on a hosted deployment -- so on the cloud this file
  // is the only way it can exist, and `verifyDeclaredSchema` will refuse to start the server
  // until it does.
  "backend/migrations/cloud/017_activation_licences.sql",
  // 018 carries the five unattended-update columns onto the hosted database. They are
  // declared in `initializeDatabase()`, which never runs on a hosted deployment, so without
  // this file they do not exist there -- and since `verifyDeclaredSchema` now refuses to
  // start on declared-but-absent columns, their absence stopped the cloud booting at all
  // rather than waiting to 500 on the first route that read one.
  "backend/migrations/cloud/018_auto_update_device_settings.sql",
  // 019 carries `ai_conversations.session_id`, the key that groups a run of FROST questions into
  // one chat and the only thing the two new conversation-list routes read. It is declared in
  // `initializeDatabase()`, which never runs on a hosted deployment, so without this file the
  // column does not exist there -- and `verifyDeclaredSchema` refuses to start on a
  // declared-but-absent column, so its absence stops the cloud booting rather than waiting to 500
  // on the first owner who opens the chat sidebar.
  "backend/migrations/cloud/019_ai_conversation_sessions.sql",
  // 020 creates `product_photos`, one photo per product, kept off the `products` row so the bytes
  // are never copied into sync_change_log, product_audit_trail or the reference bootstrap. It is
  // declared in `initializeDatabase()`, which never runs on a hosted deployment, so without this
  // file the table does not exist there and `verifyDeclaredSchema` refuses to start the backend.
  "backend/migrations/cloud/020_product_photos.sql",
  // 021 creates `sale_change_approvals` and adds `sale_audit_trail.approved_by`: the Owner/Admin
  // approval a cashier needs before cancelling or editing a bill. Both are declared in
  // `initializeDatabase()`, which never runs on a hosted deployment, so without this file neither
  // exists there -- `verifyDeclaredSchema` refuses to start, and every cashier's cancel or edit
  // would 500 on the missing table once it did.
  "backend/migrations/cloud/021_sale_change_approvals.sql",
  // 022 adds `authorized_devices.machine_fp` and its index: the stable machine fingerprint that
  // lets the Owner's device list show one box per computer however many installation ids it has
  // registered under. Declared in `initializeDatabase()`, which never runs on a hosted deployment,
  // so without this file the column does not exist there -- `verifyDeclaredSchema` refuses to
  // start, and every device registration would 500 on it once it did.
  "backend/migrations/cloud/022_device_machine_fingerprint.sql",
  // 023 adds `products.pos_section`: the owner's chosen POS shelf ('retail' | 'bar' | 'moments'),
  // NULL meaning the shelf is still derived from category and name. Declared in
  // `initializeDatabase()`, which never runs on a hosted deployment, so without this file the column
  // does not exist there -- `verifyDeclaredSchema` refuses to start, and every product create or
  // edit would 500 on it once it did.
  "backend/migrations/cloud/023_product_pos_section.sql",
  // 024 creates `combos` and `combo_items` (the Combos & Offers master) and adds the eight combo
  // columns to `sale_items`. All of it is declared in `initializeDatabase()`, which never runs on a
  // hosted deployment, so without this file none of it exists there -- `verifyDeclaredSchema`
  // refuses to start, and once it did every desktop bill carrying a combo would fail to sync and
  // the reference bootstrap would answer 500 on the missing table.
  "backend/migrations/cloud/024_combos.sql",
  // 025 (22 Oct 2026) creates the Frooz Pack tables: packing_types, packing_designs,
  // packing_sizes, packing_stock, packing_purchases, packing_purchase_lines, packing_movements,
  // combo_packing and sale_packing_usage. All are declared in `initializeDatabase()`, which never
  // runs on a hosted deployment, so without this file none of them exist there --
  // `verifyDeclaredSchema` refuses to start, and once it did every combo read (which now carries
  // the combo's packing) and the reference bootstrap would answer 500 on the missing tables.
  // Must run after 024: combo_packing references combos.
  "backend/migrations/cloud/025_frooz_pack.sql",
  // 026 (24 Oct 2026) adds `packing_purchases.client_ref` and its partial unique index, so a
  // retried packing purchase is answered with the first save instead of booking a second expense
  // and raising the count twice; converts 024/025's plain TIMESTAMP created_at/updated_at to
  // TIMESTAMPTZ once (008 did it silently on the next replay, and only on the cloud); and indexes
  // sale_items.combo_id and sale_packing_usage's size/combo columns for the "in use" checks. All
  // of it is mirrored in `initializeDatabase()`. Must run after 025.
  "backend/migrations/cloud/026_packing_purchase_client_ref.sql",
  // 027 (22 Nov 2026) adds `customer_orders.deliveries` (JSONB: each order's delivery attempts and
  // their status events, carried inside the order's own sync record) and creates
  // `delivery_settings` (one row per company and branch: pickup, areas, WhatsApp templates). Both
  // are declared in `initializeDatabase()`, which never runs on a hosted deployment, so without this
  // file `verifyDeclaredSchema` refuses to start the backend, and once it did every customer order
  // push would 500 on the missing column. Must run after 015 (customer_orders).
  "backend/migrations/cloud/027_deliveries.sql",
  // 028 (30 Nov 2026) adds `supplier_payments.purchase_id` (a payment against one completed bill)
  // with `rebate_days`, `rebate_percent` and `rebate_rule_name` (the rebate the server decided when
  // that payment cleared the bill), and creates `purchase_charges` (crate and other typed charges on
  // a purchase bill, a mirror of sale_charges). All of it is declared in `initializeDatabase()`,
  // which never runs on a hosted deployment, so without this file `verifyDeclaredSchema` refuses to
  // start the backend, and once it did every payment list and purchase list would 500. Must run
  // after 015 (charge_types).
  "backend/migrations/cloud/028_purchase_rebate_and_charges.sql",
  // 029 (2 Dec 2026) adds `rebate_rules.formula` (a slab's formula for what is paid, such as
  // 'amount × 105 / 107'; NULL keeps its percent) and `purchases.rebate_formula` /
  // `supplier_payments.rebate_formula` (the formula that decided a rebate). It also declares
  // `rebate_rules` itself, matching `initializeDatabase()`, since no earlier migration did. All of
  // it is declared in `initializeDatabase()`, which never runs on a hosted deployment, so without
  // this file `verifyDeclaredSchema` refuses to start the backend, and once it did every rebate
  // slab save, purchase save and supplier payment would 500. Must run after 028.
  "backend/migrations/cloud/029_rebate_rule_formula.sql",
  // 030 (2 Dec 2026) creates `party_links` (the owner links one customer and one supplier as the
  // same firm; unlinking stamps unlinked_at, never deletes) and adds `party_link_id` and
  // `set_off_ref` to customer_payments and supplier_payments (a set-off is one receipt and one
  // payment, both mode SET_OFF, sharing the reference). All of it is declared in
  // `initializeDatabase()`, which never runs on a hosted deployment, so without this file
  // `verifyDeclaredSchema` refuses to start the backend, and once it did the Accounts list would
  // 500 on the missing table. Needs only baseline tables.
  "backend/migrations/cloud/030_party_links.sql",
  // 031 (3 Dec 2026) adds `purchases.rebate_manual` and `supplier_payments.rebate_manual` (a rebate
  // the Owner or an Admin typed instead of the automatic one) and `supplier_payments.payment_group_id`
  // (one payment over several bills: one row per bill sharing the id). All of it is declared in
  // `initializeDatabase()`, which never runs on a hosted deployment, so without this file
  // `verifyDeclaredSchema` refuses to start the backend, and once it did every purchase save and
  // supplier payment would 500 on the missing column. Must run after 028.
  "backend/migrations/cloud/031_day_payment_and_manual_rebate.sql",
  // 032 (3 Dec 2026) creates `product_discount_slabs` (money off a fruit by quantity on the bill
  // line, per product) and adds `sale_items.product_slab_id/type/value/min_qty` (the slab a line
  // was priced by, as verified when billed; no foreign key, the bill keeps its own copy). All of it
  // is declared in `initializeDatabase()`, which never runs on a hosted deployment, so without this
  // file `verifyDeclaredSchema` refuses to start the backend, and once it did every bill would 500
  // on the missing columns. Needs only baseline tables.
  "backend/migrations/cloud/032_product_discount_slabs.sql",
  // 033 (5 Dec 2026) adds `payment_settings.sales_mandi_tax_excluded_category_ids` (categories the
  // owner unticked for sales Mandi Tax; empty = every category, as before) and
  // `waste_entries.lot_allocations` (which lots a waste took its stock from; NULL on older rows).
  // Both are declared in `initializeDatabase()`, which never runs on a hosted deployment, so
  // without this file `verifyDeclaredSchema` refuses to start the backend. Additive only.
  "backend/migrations/cloud/033_mandi_tax_categories_and_waste_lots.sql",
  // 034 (10 Dec 2026) adds `purchases.mandi_tax_exempt` and `sales.mandi_tax_exempt` -- the
  // owner's "no mandi tax on this one" tick. Stored, not just obeyed once: an edit and the evening
  // rate entry both run the tax rules again, and without the flag they would add the tax back to a
  // bill that was billed without it. Declared in `initializeDatabase()`, which never runs on a
  // hosted deployment. Additive, FALSE for every existing row.
  "backend/migrations/cloud/034_mandi_tax_exempt.sql",
  // 035 (10 Dec 2026) adds `products.product_code` -- the number the owner types at the counter --
  // with `UNIQUE (company_id, product_code)` and a backfill that numbers every existing product per
  // company from 1 in id order. The code is a real field because the previous attempt showed the
  // product's id, and on the desktop that id is the snapshot's opaque `global_id` rather than a
  // number, so nothing the owner typed ever matched. Declared in `initializeDatabase()`, which never
  // runs on a hosted deployment, so without this file `verifyDeclaredSchema` refuses to start the
  // backend and every product create would 500 on the missing column. Must run after 009
  // (products.company_id), which the index is built on.
  "backend/migrations/cloud/035_product_code.sql",
  // 036 (11 Dec 2026) adds `waste_entries.waste_status` and its cancel columns. A waste entry took
  // stock out of a lot the moment it was saved and could never be corrected, so one mistyped
  // quantity made the shop's stock permanently wrong. Declared in `initializeDatabase()`, which
  // never runs on a hosted deployment. Additive, ACTIVE for every existing row.
  "backend/migrations/cloud/036_waste_entry_cancel.sql",
  // 037 (16 Dec 2026) adds the branch+date indexes every money report needs. `sales` and
  // `purchases` had no index on a date column or on the branch at all, so each P&L, balance sheet,
  // cash book and day-to-day report scanned the whole table. Indexes only: no table, no column, no
  // data and no figure changes. Must run after 009, which is where these tables get their
  // operational-location columns, though the indexes themselves use branch_id alone.
  "backend/migrations/cloud/037_financial_report_indexes.sql",
  // 038 (16 Dec 2026) lets a wrongly entered sale return be cancelled: a status, who cancelled it,
  // when and why, plus the lot trail on each return line so the cancellation takes exactly the
  // stock it put back out of exactly the lots it put it into. Existing returns all become ACTIVE,
  // the state they have always been in; no figure changes.
  "backend/migrations/cloud/038_sale_return_cancel.sql",
  // 039 (16 Dec 2026) adds capital_entries: the owner's money in and out, loans and deposits --
  // the documents the books had no place for, and the reason the balance sheet's owner capital was
  // a remainder rather than a figure. A new table only; nothing in any report changes until an
  // entry exists. Must run after 006, which creates branches and users.
  "backend/migrations/cloud/039_capital_entries.sql",
  // 040 (16 Dec 2026) builds the accounting foundation: the chart of accounts, journal entries and
  // lines in integer paise, accounting periods, settings and the financial audit log, plus the
  // deferred trigger that refuses an unbalanced entry at COMMIT. Nothing posts into it yet --
  // accounting_settings.posting_enabled is FALSE and no write path calls the posting engine, so no
  // figure on any screen changes. Must run after 006, which creates companies, branches and users.
  "backend/migrations/cloud/040_accounting_foundation.sql",
  // 041 adds one system account, Stock in Transit, so a shop-to-shop transfer has somewhere to
  // put the value between dispatch and receipt. 040 is applied, so it is not edited.
  "backend/migrations/cloud/041_stock_in_transit_account.sql",
  // 042 is what lets the ledger state history: a record of each replay run of the documents the
  // shop already has, a mark on every entry a run produced so an unsatisfactory run can be removed
  // without touching anything else, and the date the books begin on.
  "backend/migrations/cloud/042_ledger_backfill.sql",
  // 043 is the cash day: one row per shop per business day holding what the drawer opened with,
  // what was counted at the end and the difference, plus the two accounts a difference lands in.
  "backend/migrations/cloud/043_cash_sessions.sql",
  // 044 is how UPI and card money leaves the "not yet settled" accounts: one row per settlement,
  // with what the gateway kept, so those accounts empty as the money actually reaches the bank.
  "backend/migrations/cloud/044_payment_settlements.sql",
  // 045 is ticking the bank statement against the books: one row per statement date, and a mark
  // beside each journal line that has appeared. Neither table touches the ledger itself.
  "backend/migrations/cloud/045_bank_reconciliation.sql",
  "backend/migrations/cloud/046_period_lock_and_corrections.sql",
  "backend/migrations/cloud/047_fixed_assets.sql",
  "backend/migrations/cloud/048_gst.sql",
  // 049 lets a lot that a sale has all but emptied close itself: the two columns that say which
  // bill wrote a weighing-difference waste entry and which lot it closed, so a bill edit, cancel
  // or return can undo it exactly.
  "backend/migrations/cloud/049_lot_auto_close.sql",
  // 051 is a lot's quality grade: one nullable column, GOOD/FAIR/LIGHT or nothing at all. No
  // default, because a lot nobody graded must keep saying so rather than claiming to be average.
  "backend/migrations/cloud/051_lot_quality_grade.sql",
  // 052 is "alag bechna hai": one boolean marking a lot that is kept out of the mixed pile and sold
  // at its own rate. NOT NULL DEFAULT FALSE, because every crate already in the cloud has been sold
  // as part of the pile -- the default records what is true rather than guessing.
  "backend/migrations/cloud/052_lot_sell_separately.sql",
  // 053 is how the maal was bought: the mandi's credit bill, or cash on the spot. One column,
  // NOT NULL DEFAULT 'CREDIT', because every bill already in the cloud is a mandi purchase. Not the
  // same question as `purchase_type` beside it, which is about whether the supplier has been paid.
  "backend/migrations/cloud/053_purchase_mode.sql",
  // 054 is the supplier account cash purchases are filed under: one nullable column on the
  // `payment_settings` singleton, no default, because until the owner names his cash account there
  // is nothing to fill in and the screen must keep asking. No foreign key to `suppliers`, like the
  // columns beside it -- an account he deactivates must not make the settings screen refuse to save.
  "backend/migrations/cloud/054_cash_purchase_supplier.sql",
];

module.exports = { migrationFiles, deliberatelyNotRun };

async function main() {
  const apply = process.argv.includes("--apply");
  const connectionString = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_PUBLIC_URL or DATABASE_URL is required");

  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    for (const relativeFile of migrationFiles) {
      const sql = fs.readFileSync(path.resolve(relativeFile), "utf8");
      await client.query(sql);
      console.log(`validated ${relativeFile}`);
    }
    await client.query(apply ? "COMMIT" : "ROLLBACK");
    console.log(apply ? "cloud migrations committed" : "cloud migration dry run rolled back");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

// Only when run as a command. Requiring this file -- which the coverage test does -- must not
// open a database connection.
if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
