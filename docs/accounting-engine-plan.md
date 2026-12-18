# Accounting & Financial Management Engine — Phase 1: audit, plan, migration strategy

Status: **Phase 1 complete** (audit + plan, PR #110). **Phase 2a complete** (one definition of
profit, PR #111). **Defects 2 and 3 complete** (sale-return cancel, PR #112; capital, drawings,
loans and deposits, PR #113). **Phase 2b complete** (accounting foundation: the tables, the chart,
the period model and the posting engine — nothing posts yet, PR #114). **Phase 3 complete**: every
money document posts, behind the switch — sales and returns (PR #115), purchases, waste and capital
(PR #116), expenses, contra and every payment (PR #117). **Phase 4 complete** (inventory
accounting, PR #118): shop-to-shop transfers, physical-count adjustments, opening stock, lots taken
out of and put back into use, packing material, and the inventory reconciliation. **Phase 5 part 1
complete** (PR #119): the statements read out of the ledger — trial balance, account ledger,
ledger-sourced P&L, balance sheet and cash flow, and a comparison route that prints each ledger
figure beside the one the shop already sees. **Phase 5 part 2 complete** (PR #120): the screens —
a new Report Center group, "Double-Entry Books (new)", with all seven (merged as PR #121 after
GitHub closed #120 as merged although its commit had not reached main). **Phase 6 part 1
complete** (PR #122): the shop's existing documents replay into the ledger, with a dry run that
posts everything, prints the comparison and throws it away. **Phase 6 part 2 complete**: the switch
itself, in Settings > Double-Entry Books. Two defects the owner's first real dry run found are
fixed: the command's own lookups named columns that do not exist (PR #124), and every date the
replay read was moved back a day outside UTC (PR #125, below). Next: Phase 7.
Date: 17 December 2026.
Scope of this document: the whole-codebase audit required before anything is built, the gap
list it produced, the design the engine should take, the phase order, and the migration and
rollback strategy. It is the source of truth for this track; update it in the same change as
any code it describes.

Every claim below was read out of the tree at commit `8fe3af9` and carries a `file:line`
citation. Where a thing could not be determined from source, it says so rather than guessing.

---

## 0. The one-paragraph finding

**FroozERP has no ledger.** Every financial figure in the product — P&L, balance sheet, cash
book, day book, every ledger, every dashboard tile — is computed live, at query time, by
`SUM`-ing operational tables (`sales`, `purchases`, `supplier_payments`, `customer_payments`,
`expenses`, `waste_entries`, `contra_entries`, `inventory_batches`). There is no journal entry,
no chart of accounts, no voucher record, no posting status, no accounting period and no
financial year anywhere in the repo. Voucher numbers exist only as strings invented inside
`SELECT` lists (`backend/server.js:23236-23342`). `accounts` is a table of **parties**
(customers, suppliers, transport vendors, agents, staff — `backend/server.js:3044`,
`ACCOUNT_TYPES` at `backend/server.js:1307`), not a chart of accounts.

That architecture is not worthless — the money arithmetic that exists is mostly careful, uses
`NUMERIC` columns throughout, keeps history with status flags instead of deletes, and has real
per-lot FIFO costing. But it cannot answer the questions a ledger answers, and it has a small
number of defects that a ledger would have made impossible. Those are listed in §3.

---

## 1. What exists today

### 1.1 Documents the system records

| Event | Route / function | Tables written |
|---|---|---|
| POS sale | `createSaleHandler` `backend/server.js:29470` | `sales`, `sale_items`, `sale_batch_allocations`, `sale_payments`, `sale_charges`, `stock_transactions`, `customer_ledger`, `inventory_batches` (decrement) |
| Sale edit | `updateSaleHandler` `backend/server.js:31438` | deletes and rewrites the lines, writes `sale_audit_trail` |
| Sale cancel | `cancelSaleHandler` `backend/server.js:31793` | `sales.sale_status='CANCELLED'`, `sale_payments.status='REVERSED'`, stock restored |
| Sale return | `createSaleReturnHandler` `backend/server.js:30749` | `sale_returns`, `sale_return_items`, stock restored |
| Purchase (multi-fruit) | `createPurchaseBillHandler` `backend/server.js:26638` | `purchases`, `purchase_items`, `inventory_batches`, `purchase_charges`, `stock_transactions`, `purchase_audit_trail` |
| Purchase bill received | `completePurchaseBillHandler` `backend/server.js:28426` | re-prices the lots **and restates already-saved bills** via `recalculateSalesForBatch` `backend/server.js:26179` |
| Supplier payment | `recordSupplierPayment` `backend/server.js:19979` | `supplier_payments` only |
| Customer receipt | `POST /customer-payments` `backend/server.js:22373` | `customer_payments` only |
| Expense | `POST /expenses` `backend/server.js:24796` | `expenses` only |
| Waste | `createWasteEntryHandler` `backend/server.js:31048` | `waste_entries` + lot decrement |
| Cash ↔ bank | `POST /contra-entries` `backend/server.js:22893` | `contra_entries` (one row with a direction string) |
| Stock transfer | `operationalV3.js:1378` onward | `inventory_transfers`, `inventory_transfer_items`, `stock_reservations` |
| Party set-off | `POST /accounts/party-links/:id/settle` `backend/server.js:21290` | one `customer_payments` + one `supplier_payments` sharing a `set_off_ref` |

The last one is the only paired, two-sided posting in the codebase.

### 1.2 How the statements are produced

- **P&L** — `profitAndLossFromTotals` `backend/server.js:5163`, fed by nine correlated
  sub-selects at `backend/server.js:5214-5228` (as-at) and a duplicated copy at
  `backend/server.js:24512-24543` (ranged).
  `netProfit = (sales.total_amount − sale_returns) − (sales.total_cost − returns cost −
  supplier_payments.rebate_amount) − expenses − waste_entries.cost_amount`.
  The field named `purchase_cost` is in fact `SUM(sales.total_cost)`, i.e. real perpetual COGS
  from lot allocations — the name is misleading but the arithmetic is right, and **waste is not
  double-counted with COGS** (wasted stock is decremented out of the lot at entry
  `backend/server.js:31128`, so it can never also be sold).
- **Balance sheet** — `getBalanceSheetSnapshot` `backend/server.js:5191`. Assets = closing cash
  + closing bank + inventory value + customer receivable; liabilities = supplier payable + net
  profit + owner capital — where **`ownerCapital` is a plug**: `roundCurrency(totalAssets −
  supplierPayable − netProfit)` (`backend/server.js:5243`) and `totalLiabilities` is then
  defined as `supplierPayable + netProfit + ownerCapital` (`backend/server.js:5255`). The sheet
  therefore balances by construction and can never reveal an imbalance.
- **Cash book** — `getCashBookReport` `backend/server.js:5285`: a UNION of nine arms over the
  operational tables, classified CASH / BANK / dropped by `cashBookModeGroup`
  (`backend/server.js:5267`), with opening and closing summed in JavaScript
  (`backend/server.js:5571-5632`). It is the single definition of cash and bank — headline and
  drill-down read the same function (`backend/server.js:5201`, `:22968`).
- **Ledgers** — party sub-ledgers assembled per request by UNION, with a synthesised "B/F" row
  (`getSupplierLedgerOpeningBalances` `backend/server.js:23541`).
- **Day book** — `backend/server.js:23202`, eight UNION arms whose debit and credit columns are
  **one-sided literals** (`0::NUMERIC AS debit, sp.amount AS credit`), so it does not balance by
  construction. It has dead `canonicalVoucher` branches for "Owner Capital" and "Drawings"
  (`backend/server.js:23227-23228`) that no arm can ever produce.

### 1.3 Costing

Per-line FIFO against stored landed unit cost — lots picked
`ORDER BY purchase_date, created_at, id ... FOR UPDATE` (`backend/server.js:7697-7721`), cost
written to `sale_items.cost_amount` and `sale_batch_allocations`. Landed cost is
`buildPurchaseFinancials` `backend/server.js:25840`: `gross = basic + mandi tax + freight +
labour + other`, `net = gross − bill rebate`, `effective_cost_per_unit = net / qty` at 4 dp.
Multi-line bills share freight/labour/other by basic-amount value, last line absorbing the
rounding (`backend/server.js:25940-25951`). Crate charges are priced into `other_charges`
before this (`backend/server.js:25764-25790`) — there is no crate column.

So the engine is already **perpetual, lot-level, weighted by landed cost**. The spec's
"Moving Weighted Average initially, FIFO configurable later" is in practice already FIFO on
landed cost, which is strictly better traceability. Changing it is not recommended; §4 keeps it.

### 1.4 Schema facts that constrain the design

- Every money column in Postgres is `NUMERIC(14,2)`, every quantity `NUMERIC(14,3)`, unit costs
  `NUMERIC(14,4)`. **No floating-point money column exists in the cloud schema** (verified by
  grep for `double precision|float|real|decimal` across `backend/server.js`,
  `backend/migrations/cloud/**`, `backend/cloudSchemaBaseline.js`).
- **Local SQLite money is `REAL` — IEEE-754 double.** `local_pos_invoices.net_total`,
  `local_pos_invoice_items.amount`, `local_payment_postings.amount`,
  `local_inventory_lots.cost_rate` and every other local money column
  (`src-tauri/migrations/sqlite/003_local_first_pos.sql:13-17`, `:41-43`, `:77`;
  `001_local_foundation.sql:112`). The one exception is `deliveries`, which stores integer
  paise (`032_deliveries.sql:58-59`). `round_money` (`src-tauri/src/local_db.rs:4199`) and
  `stock_thousandths` (`:2506`) exist to paper over the float noise.
- `accounts` has **neither `company_id` nor `branch_id`**; `suppliers` has `company_id` but no
  `branch_id` (verified by grep). Those two gaps already block per-shop scoping of party data.
- **`sales` has no index on any date column and none on `branch_id`/`company_id`** — its only
  indexes are three uniques (`sales_global_id_unique_idx` `backend/server.js:3627`,
  `sales_offline_invoice_ref_unique_idx` `:3630`, `sales_invoice_no_unique_idx` `:4258`).
  `purchases` has only `purchases_supplier_id_idx` (`:4537`). Every date-range report is
  an unindexed scan today; a ledger makes that worse, not better.
- Highest cloud migration: `backend/migrations/cloud/036_waste_entry_cancel.sql` → **the next
  cloud migration is 037**. Highest SQLite migration: `035_product_code.sql` → **the next local
  migration is 036** (and `CURRENT_SCHEMA_VERSION` at `src-tauri/src/local_db.rs:12`).

### 1.5 Offline / sync constraints

- POS billing, sale edit, sale cancel, purchase intents, customer orders, deliveries and the
  packing tables can be written offline and are queued in `sync_outbox`.
- **Sale returns, expenses, waste entries and account payments cannot be written offline at
  all** — no local table exists for any of them (grep over all 35 SQLite migrations finds only
  `waste_qty` on a lot).
- The device is authoritative for the facts it originates; the cloud is authoritative for
  everything it computes (expenses, waste, returns, outstanding, P&L, balance sheet, cash book
  — `frontend/src/local/reportCenterOffline.js:17-24`, `dashboardSnapshot.js:58-69`).
- A pulled entity type the device does not know is recorded in `local_unapplied_changes` and
  shown to nobody (`src-tauri/migrations/sqlite/022_customer_order_sync.sql:61-74`). **So a
  ledger built server-side is invisible offline unless a local mirror is built for it.**
- `local_customer_ledger_entries` (`004_offline_sale_edit_cancel.sql:23-45`) is a real
  double-entry-shaped table with `debit_amount`, `credit_amount`, `balance_delta` — written by
  exactly one path (`src-tauri/src/local_db.rs:6403-6410`, the sale-*edit* path only) and read
  by nothing in the repo. It is inert.

---

## 2. What the spec asks for that does not exist at all

Chart of accounts · account groups · journal entries · journal entry lines · general ledger ·
trial balance · accounting periods · period locking · posting status · voucher register ·
reversal/adjustment entries · financial year · opening-balance carry-forward · cash flow
statement · bank reconciliation · UPI/card clearing accounts and settlement · petty cash ·
multiple cash drawers · cash drawer session / counted cash / shortage · owner capital ·
owner drawings · loans · fixed assets · depreciation · GST / tax codes / input credit /
output liability · expense approval workflow · recurring expenses · supplier debit notes ·
customer advances as a tracked liability · stock ageing · drill-down from a statement line to
its journal · financial audit log.

Nothing in that list is partly built. The day book's "Owner Capital" and "Drawings" labels are
dead code.

---

## 3. Defects the audit found (these are the reason for the work, not a side quest)

Ordered by what they cost the shop. Each is a source claim with a citation.

**A. Figures that disagree with each other**

1. **Four different net-profit definitions.** Per-bill `sales.profit`
   (`backend/server.js:29957`) excludes `other_charges_amount`; dashboard net profit
   (`:6169`) = gross profit − expenses − waste with **no return netting and no rebate**;
   `/reports/summary` `dayToDayReport.net_profit` (`:24228`) nets the return *margin*; the P&L
   (`:5180`) nets return revenue and return cost separately and subtracts the period's supplier
   rebate. The dashboard and the P&L cannot agree on any day with other charges, returns or a
   rebate.
2. **`other_charges_amount` is inside `sales.total_amount` but outside `sales.profit`**
   (`backend/server.js:29954` vs `:29957`). P&L gross profit therefore exceeds dashboard gross
   profit by the period's POS other-charges total, with no cost against it.
3. **Supplier payment rebate is subtracted from COGS wholesale** for the period
   (`backend/server.js:5226`, `:24528`) regardless of whether the related goods were sold, so a
   rebate on unsold stock inflates that period's gross profit. The code admits the asymmetry
   (`:5158`).
4. **Two "purchases per day" figures in one payload disagree**: the cash book, purchase report,
   supplier summary and supplier ledger all require `purchase_bill_status = 'BILL_COMPLETED'`
   (`:5399`, `:23787`, `:4740`, `:23466`), but `/reports/summary`'s `purchases_by_day`
   (`:24148-24152`) does not and includes pending bills.
5. **`/accounts/outstanding` total payable includes `accounts.opening_balance` rows**
   (`:19871-19878`) that `getBalanceSheetSnapshot.supplierPayable` never sees. Accounts and
   the balance sheet disagree whenever a non-customer/supplier party carries an opening balance.
6. **FROST does not exclude cancelled waste** in three queries
   (`backend/aiBusinessAssistantService.js:1043-1050`, `:1419-1428`, `:1525-1530`) while every
   reporting route does; and `:1534` filters `purchase_status IN ('BILL_PENDING','PENDING')`,
   values that live in `purchase_bill_status`, so that CTE matches nothing.
7. **`sale_status` predicate style is split** — bare `sale_status <> 'CANCELLED'` (NULL-unsafe,
   excludes a NULL row) at `:5217`, `:5356`, `:5890`, `:24514` and elsewhere, versus
   `COALESCE(sale_status,'COMPLETED') <> 'CANCELLED'` (includes it) at `:5805`, `:15959`.
   The backfill that removes NULLs lives in the startup bootstrap, which is hard-off on hosted.
   Whether any NULL rows exist on the cloud could not be determined from source.

**B. Things the books cannot represent**

8. **A sale return has no money leg.** `createSaleReturnHandler` writes `sale_returns`,
   `sale_return_items` and the stock restoration, and nothing else — no customer-ledger row, no
   payment reversal, no cash-out record (verified by enumerating every
   `insertCustomerLedgerEntry` call site: `13329`, `13642`, `13650`, `13659`, `13739`, `30148`,
   `31738`, `31746`, `31755`, `31868` — none is in the return path). The refund exists only as
   an amount on the return header, and the cash book picks it up by reading `sale_returns`
   directly (`:5455`).
9. **`sale_returns` has no status column at all** (DDL `backend/server.js:3139-3154`) and is
   never filtered anywhere. A return recorded in error cannot be cancelled; only editing data
   fixes it, which CLAUDE.md forbids.
10. **No capital, drawings, loans, deposits or petty cash exist.** Money the owner puts in or
    takes out is invisible, which is exactly why `ownerCapital` has to be a plug.
11. **UPI and card collections are treated as cash/bank at collection time.**
    `cashBookModeGroup` (`:5267`) maps the bank payment modes straight to BANK; there is no
    clearing account, no settlement event, no gateway charge. Collected and settled cannot be
    shown separately, as §9 of the spec requires.
12. **The balance sheet's inventory is not as-at.** It multiplies **live** `remaining_qty` by
    cost while filtering lots on `created_at::date <= $1` (`:5204`, drill-down `:23011`), so an
    as-at-last-month sheet values last month's lots at today's quantities beside a correctly
    period-bounded P&L.

**C. Integrity and control**

13. **No accounting period, no period lock, and past figures are restatable.**
    `recalculateSalesForBatch` (`:26179`) rewrites `sales.total_cost`, `sales.profit` and
    `profit_status` on already-saved bills when a pending purchase bill is completed; purchase
    edits re-run `buildPurchaseFinancials` (`:27645`, `:28626`) and rewrite
    `effective_cost_per_unit` on lots already sold from. Yesterday's profit can change today
    with nothing recording that it did.
14. **No idempotency on money routes that are not v3.** `beginV3BusinessOperation` returns
    `null` when there is no v3 operational context (`:14983`), so these have **no duplicate
    protection of any kind**: `POST /purchase` (`:26416`), `POST /expenses` (`:24796`) + edit +
    cancel, `POST /customer-payments` (`:22373`), `POST /supplier-payments` (`:25005`) + edit +
    cancel, `POST /accounts/payments` (`:21593`) + edit + cancel, `POST /contra-entries`
    (`:22893`), party set-off (`:21290`), opening-balance writes (`:20624`, `:20754`), and the
    packing adjustment and transfer routes (`:12090`, `:12094`). `packing_movements` has no
    `client_ref` at all (`:2630-2662`).
15. **Several money writes run with no transaction**: a general supplier payment
    (`:19996`, one bare `pool.query`), a customer receipt (`:22393`), an expense create
    (`:24818`), `POST /api/v3/supplier-bills` (`operationalV3.js:1286`) and
    `POST /api/v3/payment-allocations` (`:1321-1352`, read-then-insert on two statements).
16. **No audit row on create** for supplier payments, customer receipts, expenses, contra
    entries, party set-offs, legacy `POST /purchase`, sale returns, or opening-balance edits.
    Audit rows appear only on edit and cancel. Opening-balance edits leave no trace whatsoever.
17. **`getSupplierOpenBills` reads partly outside its caller's transaction** — it calls
    `getSupplierSummaryRows` with no `db`, which defaults to `pool` (`:4696`, `:19948`), so the
    "general payments already covering this bill" figure that gates a supplier payment is read
    on a different connection, outside the `FOR UPDATE` locks.
18. **Packing bookkeeping is allowed to drift from bills by design.** `contained()`
    (`backend/froozPack.js:1720-1745`) swallows every error and rolls back only to its
    savepoint, so a bill still commits when its packing consumption fails.
    `packing_stock` has no `>= 0` check and `recordPackingAdjustment` applies a signed delta
    with no lock and no floor (`:1493`).
19. **Sale edit and cancel destroy relational history.** Edit deletes and rewrites
    `sale_items`, `sale_batch_allocations`, `sale_payments`, `sale_charges`
    (`backend/server.js:31644-31648`); cancel deletes `sale_batch_allocations` outright
    (`:31845`). The prior state survives only as JSON in `sale_audit_trail.old_value`.
20. **Money arithmetic happens in JavaScript doubles before every insert.** `roundCurrency`
    (`:725`) is `Math.round((v + Number.EPSILON) * 100) / 100`; totals, shares, cost-per-unit
    divisions and the paid-vs-total comparison (with a one-paisa float tolerance, `:29970`) are
    all double math on the way to a `NUMERIC` column. `frostAccounts.js` is the only module
    using integer paise, i.e. a different rounding regime from every report.
21. **`sync_change_log` has no retention or pruning** anywhere in `backend/server.js`; it grows
    one JSONB row per published change.

None of these require the accounting engine to fix. Several are small, and fixing them first
makes the ledger's reconciliation meaningful — see Phase 2a below.

---

## 4. The design

### 4.1 Principle: post, don't replace

The operational modules stay exactly as they are. POS, purchases, payments, expenses, waste,
returns and transfers keep writing the same rows in the same order inside the same
transactions. The engine adds a **posting step inside each of those existing transactions**
that writes a balanced journal entry referencing the document. Nothing is recomputed from the
ledger until the ledger has been proven to tie (§6).

This is the only approach compatible with the hard boundaries: it never rewrites historical
business data, it cannot half-apply (the posting shares the document's transaction), and if it
is switched off the product behaves exactly as it does today.

### 4.2 Tables (cloud, Postgres)

Names are chosen to avoid the existing `accounts` table, which is parties.

| Table | Purpose | Notes |
|---|---|---|
| `ledger_account_groups` | Assets / Liabilities / Equity / Income / Direct Costs / Operating Expenses / Inventory Losses, with parent for hierarchy | seeded, `system_locked` flag |
| `ledger_accounts` | the chart of accounts: code, name, group, normal side, `system_key`, `active`, `company_id` | `system_key` is how code finds "Cash in Hand" without hardcoding an id; a system account cannot be deleted or reclassified once posted against |
| `journal_entries` | voucher header: `voucher_no`, `voucher_type`, `transaction_date`, `posting_date`, `accounting_period_id`, `source_module`, `source_ref`, `status`, `reversal_of_entry_id`, `company_id`, `branch_id`, `operational_location_id`, `created_by`, `idempotency_key` | `UNIQUE (source_module, source_ref, source_event)` is the duplicate-posting guard |
| `journal_entry_lines` | `entry_id`, `line_no`, `ledger_account_id`, `debit_paise BIGINT`, `credit_paise BIGINT`, `party_type`, `party_id`, `product_id`, `inventory_batch_id`, `narration` | exactly one of debit/credit non-zero per line |
| `accounting_periods` | financial year + period, `status` OPEN / CLOSED / LOCKED, `closed_by`, `closed_at` | a posting into a non-OPEN period is refused |
| `accounting_settings` | one row per company: costing method, waste presentation policy, which clearing accounts are in use, whether GST is on | every policy the spec calls configurable lives here, never in code |
| `financial_audit_log` | who posted, reversed, reopened, or changed a system account | |

Later phases add `tax_codes`, `tax_transactions`, `fixed_assets`, `depreciation_entries`,
`cash_drawers`, `cash_sessions`, `cash_reconciliations`, `bank_accounts`,
`bank_reconciliations`, `expense_categories`.

**Money in the ledger is stored as `BIGINT` paise, not `NUMERIC`.** Reason: the defect in §3.20
is JavaScript double arithmetic, not column type. Integer paise in the column forces the
posting code to be integer too, makes `SUM(debit) = SUM(credit)` an exact test rather than a
tolerance, and is already the precedent in this repo (`deliveries.quoted_paise`,
`frostAccounts.js`). Display converts at the boundary.

**Balance is enforced in the database, not only in tests**: a deferred constraint trigger on
`journal_entries` that refuses a COMMIT where `SUM(debit_paise) <> SUM(credit_paise)` for the
entry. A `DROP TRIGGER IF EXISTS` precedes it so the migration replays
(`backend/cloudMigrationCoverage.test.js:95-127` requires that).

### 4.3 Indexes the ledger needs — and the ones the shop needs anyway

New: `journal_entry_lines (ledger_account_id, entry_id)`; `journal_entries (company_id,
branch_id, transaction_date, id)`; `journal_entries (source_module, source_ref)`;
`journal_entry_lines (party_type, party_id)` partial.

Also, because §1.4 found `sales` and `purchases` have no date or location index at all, and a
dual-run doubles the reporting load: `sales (branch_id, sale_date, id)`,
`purchases (branch_id, purchase_date, id)`, `expenses (branch_id, expense_date, id)`,
`sale_payments (branch_id, payment_time)`. These are a one-line win independent of this track
and should ship in Phase 2a.

### 4.4 Posting map (one row per event — the full version with amounts belongs in Phase 3)

| Event | Dr | Cr |
|---|---|---|
| Credit purchase | Inventory (landed) | Supplier Payable |
| Cash/bank purchase | Inventory (landed) | Cash / Bank |
| Supplier payment | Supplier Payable | Cash / Bank; rebate → Purchase Rebate Received |
| Purchase return | Supplier Payable | Inventory |
| Cash sale | Cash | Sales (by income account per POS section) |
| UPI / card sale | UPI Clearing / Card Clearing | Sales |
| Credit sale | Customer Receivable | Sales |
| Sale, cost leg | Cost of Goods Sold | Inventory |
| POS other charges | the payment account | Other Operating Income |
| Customer receipt | Cash / Bank | Customer Receivable |
| Sale return | Sales Returns | Customer Receivable / Cash; plus Inventory Dr / COGS Cr for stock restored |
| Expense (paid) | the expense account | Cash / Bank |
| Expense (unpaid) | the expense account | Outstanding Expenses |
| Waste | Wastage by reason | Inventory |
| Cash → bank | Bank | Cash |
| UPI settlement | Bank + Gateway Charges | UPI Clearing |
| Capital introduced | Cash / Bank | Owner's Capital |
| Drawings | Owner's Drawings | Cash / Bank |
| Loan received / repaid | Bank / Loan Liability + Interest Expense | Loan Liability / Bank |
| Location transfer | Inventory (destination) | Inventory (source) — same account, different location dimension, so no company-level revenue |
| Opening balances | per the opening journal, one entry per party and account | |

Costing stays **per-lot FIFO on landed cost** (§1.3). `accounting_settings.costing_method`
records it so a change is a configuration with a date, not a code edit.

Waste presentation: the P&L already shows waste as its own line below gross profit and does not
double count it (§1.2). Keep that, and record it in `accounting_settings.waste_presentation` so
the choice is explicit.

### 4.5 Offline

**The ledger is cloud-only. Devices never post journals.** POS, purchase intents and sale
edit/cancel keep working offline exactly as they do now; when their operations reach the cloud
through `/api/sync/push`, the cloud posts the journal at the moment it accepts the document.
The sync `operation_id` is carried into the journal entry's `idempotency_key`, so a replayed
push posts once — which is the same guarantee the shop already relies on for the sale itself.

No SQLite migration is needed for Phases 2–5. `local_customer_ledger_entries` stays inert; it
is not part of this design, and §3's note about it is recorded so a future session does not
mistake it for a foundation.

Accounting reports stay in the server-only set (`frontend/src/local/reportCenterOffline.js:26`)
and show the existing "Not available offline" note rather than zeros. A local mirror of the
ledger is explicitly **out of scope** and would be its own phase.

### 4.6 UI

Nothing changes for a cashier. No journal, debit, credit or voucher word appears on any counter
screen. The accounting screens go behind a new permission key `accounting` (default: Owner and
Admin only), following `frontend/src/local/rolePermissions.js:99-122`. Figures follow the
error-vs-zero pattern of `resolveInventoryPresentation`
(`frontend/src/local/stockInventory.js:267-374`) — "Unavailable", never `0`. Reports render as
standard `content-card` + `SummaryMetric` + `<table>` with `data-report-line` on statement rows,
which gets Excel, PDF and print for free from `reportPdf.js` / `reportXlsx.js`. Text sizes
Large and Extra Large are swept before any UI PR.

---

## 5. Phases

Each phase is one or more PRs, each with its own gate run on the integrated tree, and each
leaving the product shippable if the next phase never happens.

- **Phase 1 — Audit.** This document. **Done.**
- **Phase 2a — Fix the figures first (no new tables).** The disagreements in §3.A and the
  missing idempotency, transactions and audit rows in §3.C. One shared helper for the P&L
  totals so the two copies cannot drift; one predicate style for `sale_status`; the four
  missing indexes. No cloud migration except the indexes. This phase is worth shipping on its
  own merit and makes the Phase 6 reconciliation honest.
- **Phase 2b — Accounting foundation.** The seven tables, the balance trigger, the seeded chart
  of accounts, the period model, the posting function, and a posting-engine test suite. Nothing
  posts yet. Cloud migration **040** (037 went to the Phase 2a indexes, 038 to the sale-return
  cancel and 039 to the capital entries). The ledger table is `ledger_accounts`, not `accounts`:
  `accounts` is a table of parties and always has been.
- **Phase 3 — Transaction integration.** Post from each existing write path, behind a
  per-company switch in `accounting_settings`, inside the document's own transaction. Sale,
  purchase, payment, receipt, expense, waste, return, contra, transfer, set-off. Plus the
  missing documents the ledger needs to exist at all: capital, drawings, loans, deposits.
- **Phase 4 — Inventory accounting.** Reconcile the inventory control account against
  `inventory_batches` valuation; landed cost into the ledger; transfers as a location dimension,
  not a sale. **Done, PR #118.** What it settled, because each of these was a choice:
  - **A transfer is two vouchers, not one.** `journal_entry_lines` carries a lot, a product and a
    party, but no branch or location: only `journal_entries` does. So "out of shop A, into shop B"
    cannot be one entry's two sides. The dispatch posts at the source branch and the receipt at the
    destination, and between them the value sits in a new system account, **STOCK_IN_TRANSIT**
    (1350, cloud migration **041** — 040 is applied, so it is not edited). A receipt can come in
    parts, so each one's voucher is keyed by the transfer event row's id.
  - **Both legs use one cost**: `original_cost_rate`, the landed cost frozen when the crates were
    chosen, with the lot's own landed cost and then its goods-only rate behind it. If the two legs
    ever used different figures, Stock in Transit would hold a balance for ever.
  - **Packing material is expensed when bought**, through the same door the Expenses screen uses.
    `packing_stock` holds a quantity and no value, and `packing_sizes.unit_cost` is overwritten on
    every purchase, so carrying boxes as an asset would be a figure the data cannot support. The
    chart's PACKING_INVENTORY stays unused until packing stock has a cost of its own. Consumption,
    adjustment and transfer of packing therefore post nothing: the cost is already in the P&L.
  - **Opening stock goes to OPENING_BALANCE_SUSPENSE**, never to owner capital.
  - **Deactivating a lot posts a stock adjustment.** It leaves `remaining_qty` where it was and
    every valuation query skips a cancelled lot, so without an entry the value walked off the
    balance sheet with nothing to show for it.
  - **An arrival still posts nothing**, here as in Phase 3 — including the v3 goods-receipt route,
    which creates a lot. That is a real and intended difference between the shelf and the ledger,
    and the reconciliation names it rather than letting it read as an error.
  - **The reconciliation is as at today and says so** (`GET /reports/inventory-reconciliation`,
    `backend/inventoryReconciliation.js`). `inventory_batches` keeps running totals and no history,
    so no older date has an honest lot-side figure. The ledger side *is* a real as-at, because
    every inventory posting carries the lot on its line. The balance sheet's `created_at <= date`
    against a live `remaining_qty` is not repeated here: repeating it in the report that is meant
    to be the check on it would be worse than having no report. The screen for it comes with the
    other ledger-sourced statements in Phase 5.
- **Phase 5 — Statements from the ledger.** Trial balance, GL, and a ledger-sourced P&L,
  balance sheet and cash flow statement **shown beside** the existing reports, not replacing
  them, until they tie. **Part 1 done, PR #119** (`backend/ledgerStatements.js`, six routes).
  **Part 2 done, PR #120**: a Report Center group of its own, `Double-Entry Books (new)`, with
  Ledger vs Reports, Trial Balance, both statements, Cash Flow, Account Ledger and Stock Check.
  Row-building lives in `frontend/src/local/ledgerStatementViews.js`, not in App.jsx.
  - **A failed load, a switched-off ledger and an empty ledger are three different banners**, and
    none of them is an empty statement — an empty statement reads as "the shop did no business".
  - **Each screen prints how much history the journal holds**, so a figure covering three days
    beside a year of reports reads as a shorter history rather than a discrepancy.
  - The account picker copies the chart (it has to be drawn before anything loads), and
    `backend/ledgerStatements.test.js` holds the copy to `ledgerChart.js`.
  - **The ledger balance sheet shows an imbalance instead of plugging it.** The old one could not:
    owner's capital was *defined* as whatever made it balance. `difference` is a real figure here,
    and `balanced` is the check.
  - **`profitToDate` is its own line inside equity**, because nothing closes the year's income into
    retained earnings yet — period closing is Phase 7.
  - **Every entry counts, reversed ones included.** A correction marks the original `REVERSED`
    *and* posts an opposite entry, so the pair already nets to nothing. Also filtering on
    `status = 'POSTED'` takes the original out and leaves its reversal standing, subtracting the
    same money twice. The first version of these queries did exactly that, and so did
    `ledgerInventoryByLotSql` as merged in PR #118; both are fixed in #119. `status` is a label
    for a person reading one entry, never a filter on a total.
  - **Two column names were wrong and a string assertion could not tell.** `journal_entry_lines`
    joins on `entry_id`, not `journal_entry_id`, and the voucher column is `voucher_no`, not
    `voucher_number`. `backend/ledgerStatements.test.js` now runs every statement query against
    the real migration in PGlite, which is the only kind of test that catches this.
  - **Each route reports how much history the ledger actually has** (`postingEnabled`,
    `firstEntryDate`, `entryCount`), so a figure covering three days is never mistaken for a
    figure covering the year.
- **Phase 6 — Backfill and cutover.** §6. Part 1 (the replay) is built; part 2 is the switch.
  - `backend/ledgerBackfill.js` holds one definition per document type: the SELECT with the live
    filter each operational report already applies, and the mapping to the same posting-map
    builder the live path uses. A new document type is a new entry in that list, never a new
    branch in the loop.
  - **A replay posts each document as it stands now, as one CREATE entry.** It does not rebuild
    the edit history: the operational tables keep only the current state of a document, every
    existing report reads that current state, and the audit trail does not carry enough to rebuild
    the money legs of a version that no longer exists. The ledger a replay produces therefore
    agrees with today's reports, which is exactly what the owner is about to check it against.
  - **It does not go through `ledgerDocumentPosting.js`.** That module's job is to read the switch
    and refuse to post while it is off, which is right for a document being written and wrong for
    history being replayed -- a replay is what you do *before* the switch goes on. The switch is
    still read in exactly one place, and the replay is not it.
  - **Opening balances: no owner capital, by the owner's own account of it.** He started from
    nothing and his suppliers gave him goods on credit, so a customer's or supplier's opening
    balance posts against `OPENING_BALANCE_SUSPENSE`, the same account an opening stock lot
    credits. Whatever is left in that account afterwards is a real figure -- the part of the
    opening position the books cannot yet explain -- and the ledger balance sheet shows it under
    that name instead of plugging it.
  - **What a replay cannot recover is counted and named, not guessed.** A shop-to-shop transfer
    accumulates `received_quantity` rather than keeping each receipt's own delta, and its voucher
    date was the wall clock at the moment of the write; a lot taken out of use, put back, or
    topped up has its date only in an audit timestamp and its cost only in an audit JSON snapshot,
    because a purchase edit may have repriced the lot since. `UNRECOVERABLE_DOCUMENTS` counts each
    of them and says why. A one-shop company has none of the first kind, and a run reports a
    number either way: "we found none" and "we ignored some" must never look the same.
  - `scripts/accounting/replay-ledger.mjs` is **dry-run by default, and the dry run is a real run
    that is rolled back** -- it posts everything, reads the statements back, prints the trial
    balance and a month-by-month ledger-vs-reports comparison, then throws it away. It refuses
    `--apply` if any document could not be placed or the trial balance does not balance, reads
    `DATABASE_URL` only, needs `--confirm <database>` checked against `current_database()`, writes
    no operational row of any kind, and does not turn the posting switch on.
  - Cloud migration **042**: `ledger_backfill_batches`, `journal_entries.backfill_batch_id`, and
    `accounting_settings.posting_enabled_at` / `posting_enabled_by`. Removing a batch is the only
    deletion of a posted journal row this track permits: rows that batch created, nothing else,
    refused outright once any of them has been corrected by a reversal, and the batch row itself
    stays marked REMOVED so a shop can see that a replay was run and discarded.
  - **The switch, part 2.** `GET /accounting/settings` and `POST /accounting/posting`, and a
    Settings card the Owner reads before touching it. No migration: 042 already added
    `posting_enabled_at` / `posting_enabled_by`.
    - **Owner alone may change it**, a reason is required, and every change writes a
      `financial_audit_log` row with who, what it was and what it became. "When did the books
      start" is the first question anybody reading them asks, and the answer has to be in the
      shop's own records rather than in somebody's memory.
    - **The card shows how many bills are still outside the books.** That is the figure that stops
      the switch being mistaken for a backfill: turning it on decides what happens to the NEXT
      document and brings no history in at all. `BOOKS_STATE.PARTIAL` -- on, but with history still
      outside -- is a state of its own, with its own sentence, because it is the state in which a
      statement is most likely to be misread.
    - **Switching off is the rollback and is allowed.** Entries already posted stay exactly where
      they are: a posted entry is never deleted, and the gap is the honest record of a period when
      posting was off.
    - **The switch is not offered on top of a status that could not be read.** A switch pressed
      over an unknown state would write an audit row saying something that may not be true.
    - `ledgerStatements.test.js` counted `denyWithoutReportsPermission` and `res.status(500)` in
      that stretch of `server.js` at exactly 7 each. It is 8 and 9 now: the settings read is held
      to both rules, and the switch is held to the loud failure but is Owner-gated rather than
      reports-gated -- reading the state of the books and changing it are not one permission.
  - **A new column on `journal_entries` means every ledger test rig reads the new migration too.**
    `ledgerPosting.test.js`, `ledgerStatements.test.js` and `ledgerDocumentPosting.test.js` build
    their schema from the migration files; 15 of their tests failed the moment `postJournalEntry`
    wrote a column their rigs had not been given. That failure is the rule working.
- **Phase 7 — Advanced.** Clearing accounts and settlement, cash drawer sessions and counted
  cash, bank reconciliation, GST, fixed assets and depreciation, period closing, the
  correction/reversal workflow of spec §31. **Part 1 (the cash day) is built — see §8b.**
- **Phase 8 — Multi-location and production readiness.** Location-wise and consolidated
  statements, the permission matrix, the acceptance tests of spec §28, performance under a
  year of data.

GST is Phase 7 and stays configurable: rates, exemptions and eligibility live in `tax_codes`
and `accounting_settings`, versioned so historical transactions keep their original treatment.
**No GST rate or exemption is hardcoded and nothing in this track claims a tax position; the
configuration must be validated by a qualified Indian tax professional before it is switched
on.**

---

## 6. Migration, backfill and rollback

### 6.1 Schema migration

Two edits per table or column, per CLAUDE.md and
`backend/cloudSchemaCoverage.test.js`: the declaration in `initializeDatabase()`
(`backend/server.js:2015`) **and** a migration under `backend/migrations/cloud/` registered in
the ordered `migrationFiles` array in `scripts/run-cloud-migrations.js:26-188`. The migration
must carry the identical `CREATE TABLE`, every index name the bootstrap creates on that table,
and every `ALTER ... ADD COLUMN` the bootstrap performs. `backend/cloudSchemaBaseline.js` is
**not** touched — its counts are pinned at 82 tables and 255 columns and adding to it fails the
suite. Next number: **037**.

Every file is replayed inside one `BEGIN` on every run, so each must be re-runnable:
`CREATE ... IF NOT EXISTS`, and a `DROP ... IF EXISTS` before any trigger or constraint.

Applying is the maintainer's step, never the merge's:
`node scripts/run-cloud-migrations.js` is a dry run that executes everything and rolls back;
`--apply` commits. Take the connection string from Render → froozerp-cloud → Environment, with
`DATABASE_PUBLIC_URL` preferred, and run `npm --prefix backend install` first.

### 6.2 Backfill

The ledger must be able to state history, and history cannot be invented. The plan:

1. `scripts/accounting/replay-ledger.mjs`, dry-run by default, reads every non-cancelled
   document in date order and posts the journal entries the posting map would have produced,
   into a **separate batch** marked `source_module` + `backfill_batch_id`.
2. It produces a reconciliation report: ledger trial balance vs today's P&L, balance sheet,
   cash book, customer outstanding and supplier outstanding, for every month in range, with
   every difference itemised down to the document.
3. Known differences that the backfill **cannot** close, and must report rather than paper over:
   - the `ownerCapital` plug has no document behind it, so opening equity must be entered by
     the owner as an opening journal — the backfill records the gap, it does not invent capital;
   - sale returns with no money leg (§3.8) cannot be allocated between cash refund and customer
     credit from the data alone;
   - restated bills (§3.13) mean a historical month's COGS may already differ from what that
     month's report once showed.
4. **No historical operational row is modified, ever.** The backfill only inserts journal rows.
5. The cutover from computed reports to ledger reports happens per statement, only after its
   reconciliation is clean for the whole period, and only with the owner's go-ahead.

### 6.3 Rollback

- Cloud migrations are forward-only and have no down scripts; the whole list runs in one
  transaction so there is no half-applied state. Recovery from a committed-but-wrong migration
  is **restore from the backup taken beforehand**, so a Neon branch of production plus
  `node scripts/cloud/backup-cloud.mjs` is a precondition of every `--apply` in this track.
- Posting is switchable: `accounting_settings.posting_enabled = false` stops new journals, and
  the product falls back to exactly today's behaviour because nothing reads the ledger until
  Phase 5 and nothing depends on it until the owner's cutover.
- A wrong journal is corrected by a **reversal entry** referencing the original, never by an
  edit or a delete. Posted entries are immutable; `financial_audit_log` records who reversed
  what and why. There is no hard delete of a posted row.
- The backfill batch is identified by `backfill_batch_id`, so an unsatisfactory backfill is
  removed by deleting that batch and nothing else — the only deletion this track permits, and
  only of rows it created itself, before any cutover.

---

## 7. Decisions that are the owner's, not ours

1. **Phase order.** Phase 2a (fix the disagreeing figures, ~1 PR, visible benefit immediately)
   before Phase 2b (the ledger foundation, no visible benefit until Phase 5), or straight to
   the foundation.
2. **Opening equity.** The balance sheet's "owner capital" is a plug today. To state a real
   balance sheet, the owner has to enter what he actually put into the business as an opening
   journal. Nobody else can supply that figure.
3. **GST.** Whether to switch the tax module on at all, and the professional who validates the
   configuration before it is.
4. **Cash drawer counting.** Whether staff will actually count and enter closing cash daily —
   without it, cash shortage and surplus cannot be reported however good the ledger is.

---

## 8. Risks

- **Scale of the ask.** The spec is eight phases of work on a 32.5k-line server file and a
  37.7k-line component. Nothing here should be read as a promise to land it in one pass.
- **Performance.** Journal lines are the highest-fan-out table the schema will have. With
  `sales` currently carrying no date index, Phase 2a's indexes are a precondition, not a nicety.
- **Reconciliation may expose that historical figures were wrong.** That is the point, and it
  will still be uncomfortable; §6.2.3 says which differences to expect so they are not a
  surprise.
- **PR CI runs only Windows `cargo check` and the Android APK.** Every other gate number in this
  track is run locally by the lead and reported as ours.

---

## 8a. What the owner's first dry run found

The replay was first run against the live database on 17 December 2026. Two defects came out of
it that no test had caught, both worth recording because both are a class, not an incident.

1. **A query nothing executes is a query that does not work.** `COMPANY_LOOKUP_SQL`,
   `BRANCH_LOOKUP_SQL` and `EARLIEST_DOCUMENT_SQL` lived in the command script, where no test
   reached them, and two named `companies.name` / `branches.name` — the real columns are
   `company_name` and `branch_name`. The command died on its third line. The rigs had invented the
   same wrong column, so they agreed with the bug. Fixed in PR #124: the three queries moved into
   `backend/ledgerBackfill.js`, the rigs now build the real column list, and a test executes them.

2. **A DATE column read in a non-UTC timezone is a day earlier than it looks.** `pg` returns a
   DATE as a JS `Date` at **local** midnight; `dateKey` read UTC parts off it, so on the owner's
   IST laptop every document dated the 1st of a month was replayed into the previous month. The
   year total and the trial balance were both right — the error cancels within a year — so the
   only place it showed was the month-by-month comparison: November +₹6,710.27 and December
   −₹6,710.27, equal and opposite. Fixed in PR #125: every date in every replay SELECT is cast
   with `::text`, so Postgres renders the day and no `Date` is ever constructed. A test executes
   all eleven definitions and fails if any date arrives as a `Date`.

   The general rule for this track: **never let a date cross the driver boundary as a `Date`.**
   Cast it in SQL.

---

## 8b. Phase 7 part 1 — the cash day (18 December 2026)

The books could always say what cash the shop ought to hold. Nothing recorded that a person opened
the drawer, counted it and found something else, so a shortage could repeat every week and appear
nowhere. Migration **043** adds `cash_sessions` — one row per shop per business day — and the two
accounts a count can land in: **6700 Cash Short on Counting** (an operating expense) and **4400
Cash Over on Counting** (income). `backend/cashSessions.js` holds the decisions, the screen is
**Cash Drawer** (Alt+G), and its logic is `frontend/src/local/cashDrawerView.js`.

Four decisions behind it:

1. **Expected cash is the ledger's `CASH_IN_HAND` balance as at the business date, and nothing
   else.** Not a second sum over the operational tables: two definitions that agree until the day
   they don't is the defect PR #111 existed to end. `je.status` is never filtered, so a reversal
   pair nets to nothing and a reopened day's expected figure returns to what it was.
2. **A day, not a shift.** A journal entry carries a DATE, not a clock time, so the ledger cannot
   say which half of a day a cash movement belongs to. An expected figure for four hours would be
   a number the books cannot support.
3. **The close posts the difference**, through the same one door every other document uses, inside
   the close's own transaction. After a close the ledger's cash balance equals what was counted —
   without that the books would go on carrying a figure the shop has already proved wrong. A day
   that counted exactly right posts nothing at all.
4. **Counting needs the books on.** With posting off, today's bills are not in the ledger, so the
   expected figure would be short by the whole day's takings and the count would record a shortage
   that did not happen. The close is refused with `CASH_SESSION_BOOKS_OFF` and the screen says so.

Opening a day is not a decision anybody makes: the first look at a date creates the row from the
books' own opening figure. Asking a counter to type the opening cash would be asking them to
restate the books from memory. Reopening a counted day is Owner/Admin only, needs a reason, and
reverses the posted difference rather than deleting it; the second count posts under its own event
name (`CLOSE:2`), because `(source_module, source_ref, source_event)` is unique and the first entry
survives its reversal.

**`Number(null)` is 0, and that caught this feature three times** — in the posting map, in the
module and in the screen. "Nobody has counted yet" must be NULL in the column, `UNKNOWN` in the
view and a refusal in the map; saved as 0 it books the whole drawer as short. Absence is now
checked before every conversion, and a counted zero is still a real count, because a drawer can
genuinely be empty.

---

## 8c. Phase 7 part 2 — UPI and card money reaching the bank (18 December 2026)

A UPI or card bill does not put money in the bank that day: the gateway holds it, keeps its charge
and pays the rest in a day or two. The books have said so since migration 040 — a UPI bill debits
**1120 UPI Receivable (not yet settled)**, a card bill **1125** — but nothing ever took money OUT of
those accounts, so they could only grow. Six months on, the balance sheet would have shown lakhs
"not yet settled" for money that reached the bank long ago.

Migration **044** adds `payment_settlements`: one row per settlement, with what the gateway
deposited, what it kept and which clearing account it empties. The posting is three legs — bank up
by the net, the charge to **6500 Payment Gateway Charges**, the clearing account down by the
**gross**. Posting only the deposit would leave the charge invisible (it would look as if the shop
simply sold less) and leave the clearing account holding money that has already arrived.

- **What is still to come is the clearing account's own balance**, read from the ledger. A second
  sum over `sale_payments` would drift from it the first time a bill was edited.
- **The net is never taken from the request.** The deposit and the charge are the two facts a person
  has; `net = gross − charges` is arithmetic, and arithmetic that arrives in a request body is
  arithmetic nobody checked.
- **Settling more than the account is holding warns, and is not refused.** The gateway can settle a
  bill that was entered late, and the books can be a day behind the bank. What it must not do is
  pass silently: too much pushes a clearing account negative, which on the balance sheet reads as
  the shop owing the gateway money. The same check runs on the server and in the screen.
- A cancelled settlement is reversed, never deleted, and the money goes back to "not yet settled".

Both halves live on one screen, **Cash & Bank** (Alt+G): a person asking "is the money where the
books say it is" does not care whether it is in the drawer or still with the gateway.

## 8d. Phase 7 part 2b — matching the bank statement (18 December 2026)

Parts 1 and 2 answer where the shop's money is: in the drawer, or still with the gateway. The third
place it sits is the bank itself, and the books can say what that balance ought to be without ever
being able to say what it *is*. Only the statement says that.

Migration **045** adds two tables. `bank_statement_marks` is a tick beside one journal LINE — one
row per `journal_entry_lines.id`, because a voucher can touch the bank once and the cash drawer
twice, and only the bank leg appears on a statement. `bank_reconciliations` stores what a statement
said on a date, together with the four figures as they stood when it was checked, and whether it was
agreed.

The arithmetic the module exists to get right:

```
books balance  -  what has not cleared   =  what the bank should be showing
that figure    -  the statement balance  =  the difference that needs explaining
```

- **Nothing here posts a journal entry.** A bank charge found on the statement is entered as an
  expense, by the person, on the screen that already does that. Ticking a line changes no figure in
  any statement; it is a mark beside the line, and nothing more.
- **A statement balance nobody has typed is NULL, never zero.** "Not told yet" and "agrees to the
  paisa" are different answers, and a screen that let one read as the other would report a check
  that was never performed. The card shows four states: could not be read, loading, no statement
  balance yet, and checked.
- **A difference is never rounded away or softened.** It is the whole reason the screen exists, and
  it is named with its figure and its direction.
- **Agreeing a statement is offered only when the difference is actually nothing.** An agreed date
  with a difference standing would be a record of a check that failed.
- `je.status` is not filtered on the line list, for the PR #119 reason: a reversal pair nets to
  nothing, and leaving the reversed original out would leave its reversal standing alone and take
  the money off twice. A correction shows on the statement screen as the two lines it is.
- Reading is on the reports permission; ticking and agreeing are Owner/Admin on the existing
  `contra_entries` key, like every other bank movement.

The card is the third on **Cash & Bank**: drawer, gateway, bank.

---

## 8e. Phase 7 part 3 — closing a month, and correcting what is inside one (18 December 2026)

The engine has refused to post into a month that is not OPEN since migration 040. What never
existed is any way to close one. Migration **046** adds the trail (who closed, who locked, who
reopened and why, and how many times) and `journal_corrections`, which is the workflow of spec
section 31.

Three states, as 040 defines them: **OPEN** accepts postings, **CLOSED** is the month the owner has
signed off, **LOCKED** is CLOSED that no route moves back.

### Closing

- **A month is closed only when its books hold together.** The month's own debits and credits are
  read first and an out-of-balance month is refused, saying by how much. Closing a month whose
  entries do not balance would record a sign-off on figures nobody checked.
- **Months close oldest first.** Closing November while October is still open signs off a figure
  that can still move underneath it. The refusal names the month in the way.
- **Reopening needs a reason, and is counted.** `reopen_count` exists because a month reopened
  three times is a month whose figures an owner should distrust, and nothing else on the screen
  would say so.
- **Locking is a second step, never part of closing.** Closing is the monthly habit; locking is the
  decision that a year is finished. A habit that quietly made things permanent would be a trap, so
  the screen says in plain words that nobody reopens a locked month.
- Every one of these writes a `financial_audit_log` row.

### Correcting (spec section 31)

A posted entry is never edited and never deleted, so correcting one means posting its opposite —
which `reverseJournalEntry` has always been able to do. What was missing is the asking.

- **A request changes no figure.** Anyone who may read the books may ask; only the Owner decides.
  That is why the request route carries the `reports` key and the decision route `getOwnerUser`.
- **Approval posts the reversal through the engine's one door**, dated today, so the original is
  marked REVERSED, the pair is linked both ways, and the correction lands in a month that is open.
  The closed month it came from is never restated. A test asserts the original's lines are byte for
  byte what they were.
- **One open request per entry**, enforced by a partial unique index. Two people each getting their
  own reversal of the same bill would take the money off twice.
- **A refusal is kept**, with its reason: an owner saying no is as much a part of the record as
  allowing it.

Screen: **Month Closing** (Alt+M), logic in `frontend/src/local/periodCloseView.js`.

A note on what the test rig can and cannot prove: the balance trigger is on `journal_entries`, not
on its lines, so an unbalanced month cannot be created by posting — only by editing a line on its
own, which is what a half-written row from an older release looks like, and which is what the test
does. The guard is therefore belt-and-braces, and is kept for exactly that reason.

---

## 8f. Phase 7 part 4 — the shop's own equipment (18 December 2026)

A juicer, a chiller, a weighing scale and the shop fittings are not stock and not an expense. Before
this the books had no honest place to put one: entered as an expense, buying a chiller wipes out a
month's profit for a thing the shop still owns; entered nowhere, the balance sheet is smaller than
the shop.

Migration **047** adds five accounts and two tables:

```
1600 FIXED_ASSETS                what the equipment cost
1650 ACCUMULATED_DEPRECIATION    what has been written off it (a negative asset)
6800 DEPRECIATION_EXPENSE        this month's share
4500 ASSET_SALE_GAIN / 6900 ASSET_SALE_LOSS
```

`fixed_assets` is one row per thing owned; `depreciation_charges` is one row per asset per month.

- **Depreciation never touches FIXED_ASSETS itself.** The cost stays on the balance sheet beside
  what has been written off it, so years later both the price paid and what is left of it are still
  readable. That is the whole reason ACCUMULATED_DEPRECIATION exists as its own account.
- **Nothing is written off below what the owner said it will still be worth**, and the LAST
  scheduled month takes whatever is left. 9,000 over 7 months is 1,285.714…, which rounds to
  1,285.71 and leaves 3 paise after seven charges; charging the even figure every month would need
  an eighth month for those 3 paise, and a "₹0.03" line on a P&L is a line somebody has to come and
  ask about.
- **A month already charged is never charged twice.** The unique index on
  `(asset_id, period_code)` is what makes that true; the module only reports it politely, as a
  replay rather than a failure, which is the right answer to a run pressed twice.
- **What has been written off ONE asset is read from `depreciation_charges`, never from the control
  account.** `journal_entry_lines` carries no asset column and never has, so the account holds every
  asset's together. The two must agree to the paisa, and a test computes both and compares them.
- **Selling names the gain or the loss.** Four legs: the written-off half off, the money in, the
  cost off, and whatever is left over is a gain or a loss against the asset's BOOK value — not
  against what it cost. Posting only the money received would leave the cost and its written-off
  half on the balance sheet for a thing that has gone.
- **Scrapping for nothing is a real answer; saying nothing is not.** A blank disposal amount is
  refused with "enter 0 if it was scrapped", never read as zero.
- **A cancel is refused once anything has been written off**, because those months have been read
  on a P&L and may be signed off. The way back is a correction (§31), not a cancellation.
- **The preview names what it will skip and why** — bought after this month, already charged, fully
  written off, sold, cancelled — because a person looking for their chiller needs to be told why it
  is not on the list.

Screen: **Equipment** (Alt+K), logic in `frontend/src/local/fixedAssetView.js`.

One trap worth recording again: `RETURNING *` on a table with a DATE column hands the posting engine
a JS `Date`, which it refuses. Every read here goes through a column list that casts the dates to
text — the PR #125 rule, met a second time.

---

## 8g. Phase 7 part 5 — GST, configurable, shipped switched OFF (18 December 2026)

> The owner's specification says, in its own words: **"Validate applicable GST rules with a
> qualified Indian tax professional before production deployment."** Nothing in this part is a
> substitute for that, and the code enforces it literally rather than mentioning it: GST cannot be
> switched on until the owner has recorded that a professional has checked the rates.

Migration **048** adds six accounts — 2500/2510/2520 CGST/SGST/IGST **payable** on sales, and
1700/1710/1720 CGST/SGST/IGST **paid on purchases**, which the shop can set against what it owes —
plus `gst_rates` (one row per HSN code and effective date), `products.hsn_code`, and four settings
columns. `accounting_settings.gst_enabled` has been FALSE since 040 and stays FALSE: **while it is
FALSE not one figure in this shop's books changes.**

### The two assumptions a CA has to confirm

Written down rather than buried, because they are the thing most likely to be wrong for a
particular shop:

1. **Prices are GST-INCLUSIVE.** A fruit shop's board says ₹80 a kilo and the customer pays ₹80, so
   the tax is worked BACK out: `taxable = total / (1 + rate/100)`, and **the bill's total never
   changes**. That is what makes this safe to switch on over a shop's existing prices.
   `gst_prices_include_tax` is a setting, so a CA can say otherwise.
2. **Intra-state unless the bill says otherwise** — CGST and SGST at half the rate each. IGST is
   carried and used only when a sale is marked inter-state.

### The rules it holds

- **A missing rate stays missing.** A product whose HSN code nobody has set has NO rate, which is
  not 0%. Most fresh fruit genuinely IS 0%, and the two are identical in a total and entirely
  different on a return. An unset product is named, counted and listed as a blocker, never quietly
  taxed at nothing. The screen prints "0%" and "Not set" differently for the same reason.
- **Taxable value and tax always add back to exactly the total the customer paid.** The taxable
  value is what is rounded and the tax is the remainder; rounding the tax instead would leave a
  paisa belonging to nobody, and an entry whose legs do not add to its total is one the balance
  trigger refuses. An odd paisa between CGST and SGST goes to CGST — which half takes it is
  arbitrary, that it is never dropped is not.
- **The tax legs are NOT a change to `saleEntryLines`.** The money legs of a bill are tested and
  shipped (Phase 3); `saleTaxLines` moves a slice of the SALES credit into the tax accounts and
  touches nothing else, so with inclusive prices a bill's total, payment legs and cost legs are
  exactly what they were.
- **The summary is read from the ledger accounts**, never summed a second time over bills, and
  `je.status` is not filtered (PR #119): a sale and its reversal cancel exactly.
- **`netPayable` is named as an indication, not a return.** A real return sets each kind off in an
  order the law prescribes, which is among the things a CA has to confirm.
- **A failed read never renders as ₹0.00.** This matters more here than anywhere else in the track:
  a fruit shop's true answer is very often nothing to pay, so a failure showing nothing to pay would
  be invisible.
- **A retired rate is never deleted** — a return already filed was read off it.

Screen: Settings → **GST** (Owner only), logic in `frontend/src/local/gstView.js`.

Two traps, both already in this document and both hit again: a bare `ALTER TABLE products` kills
every rig that builds only the accounting schema (wrapped in the `DO $do$ ... to_regclass ...` guard
migration 040 uses), and `appNavigation.test.mjs` rebuilds the Settings page from
`<ModuleCard eyebrow="…" title="…">` with those two props adjacent, so no prop may come between them.

---

---

## 9. Gate status for this PR

Documentation only — no source file, schema, migration or test changed, so lint, build,
`backend:check`, both test suites and `cargo check` are unaffected by it and were not re-run
for a markdown addition. Every code gate will be run and reported on the integrated tree for
each PR from Phase 2a onward.
