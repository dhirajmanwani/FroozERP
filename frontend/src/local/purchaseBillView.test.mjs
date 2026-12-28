import assert from "node:assert/strict";
import test from "node:test";
import { purchaseBillView, purchaseChargeLines, purchaseEntrySummary } from "./purchaseBillView.js";

test("charge lines leave out zeros but keep an unreadable figure as a dash", () => {
  const rows = purchaseChargeLines({
    mandiTaxAmount: 160,
    mandiTaxLabel: "Mandi tax (2%)",
    freight: "250",
    labour: 0,
    typedOther: "",
    lines: [{ id: 4, charge_name: "Crate", quantity: 10, amount: 200 }, { charge_name: "Hamali", quantity: 1, amount: 0 }],
  });
  assert.deepEqual(rows.map((row) => [row.label, row.amount]), [
    ["Mandi tax (2%)", 160],
    ["Freight", 250],
    ["Other charges", null],
    ["Crate × 10", 200],
  ]);
});

test("Purchase Entry's summary reads like a bill: charges added, rebate, net and what was paid", () => {
  const summary = {
    basicAmount: 8000, mandiTaxPercent: "Mixed", mandiTaxAmount: 160, freightCharges: 250, labourCharges: 0,
    typedOtherCharges: 0, otherCharges: 200, chargeLinesTotal: 200, grossAmount: 8610, rebatePercent: 3,
    rebateAmount: 258.3, rebateDecision: { status: "APPLIED" }, netPayable: 8351.7, paidAmount: 8351.7,
    balanceAmount: 0, paymentStatus: "Paid",
  };
  const paid = purchaseEntrySummary(summary, { chargeLines: [{ charge_name: "Crate", quantity: 10, amount: 200 }], purchaseType: "CASH" });
  assert.deepEqual(paid.charges.map((row) => row.label), ["Mandi tax (by origin)", "Freight", "Crate × 10"]);
  assert.equal(paid.rebate.label, "Rebate (3%)");
  assert.equal(paid.rebate.amount, 258.3);
  assert.equal(paid.net, 8351.7);
  assert.equal(paid.paid, 8351.7);
  assert.equal(paid.balance, 0);
  assert.equal(paid.mandiTaxBadge, "Mandi tax by origin");

  const credit = purchaseEntrySummary({ ...summary, rebateDecision: { status: "CREDIT" }, rebatePercent: 0, rebateAmount: 0 }, { purchaseType: "CREDIT" });
  assert.equal(credit.rebate.amount, null, "credit: no rebate figure, never 0");
  assert.equal(credit.rebate.note, "Worked out when paid");
  assert.equal(credit.paid, null, "nothing paid with a credit bill is drawn");

  const pending = purchaseEntrySummary({ basicAmount: 500, paymentStatus: "Bill Pending" });
  assert.equal(pending.pending, true);
  assert.equal(pending.itemsAmount, 500);
  assert.equal(pending.net, null);
});

test("a saved bill reads back as a bill", () => {
  const row = {
    id: 42, supplier_name: "Rig Mandi", bill_number: "RM-77", purchase_date: "2026-11-28T00:00:00.000Z", bill_date: "2026-11-29",
    created_by_name: "owner", purchase_status: "ACTIVE", purchase_bill_status: "BILL_COMPLETED",
    basic_amount: "8000.00", mandi_tax_percent: "2.000", mandi_tax_amount: "160.00", freight_charges: "250.00", labour_charges: "0.00",
    other_charges: "230.00", gross_amount: "8640.00", rebate_percent: "3.000", rebate_amount: "259.20", net_payable: "8380.80",
    paid_amount: "8380.80", purchase_type: "CASH", payment_mode: "BANK_TRANSFER", payment_date: "2026-11-29", payment_reference_number: "UTR1",
    purchase_charges: [{ id: 9, charge_name: "Crate", quantity: "10", rate: "20", amount: "200.00" }],
    remarks: "Good lot",
  };
  const view = purchaseBillView({
    ...row,
    items: [
      { ...row, purchase_item_id: 1, product_name: "Apple", quantity: "60", unit: "KG", purchase_rate: "80", lot_name: "A", lot_size: "Big" },
      { ...row, purchase_item_id: 2, product_name: "Kiwi", quantity: "40", unit: "KG", purchase_rate: "80" },
    ],
  });
  assert.equal(view.billNo, "42");
  assert.equal(view.supplierBillNo, "RM-77");
  assert.equal(view.purchaseDate, "2026-11-28");
  assert.equal(view.status.label, "Bill complete");
  assert.deepEqual(view.items.map((item) => [item.name, item.lot, item.amount]), [["Apple", "A / Big", 4800], ["Kiwi", "", 3200]]);
  // other_charges 230 = 200 crate line + 30 typed.
  assert.deepEqual(view.charges.map((row) => [row.label, row.amount]), [["Mandi tax (2%)", 160], ["Freight", 250], ["Other charges", 30], ["Crate × 10", 200]]);
  assert.equal(view.rebate.label, "Rebate (3%)");
  assert.equal(view.net, 8380.8);
  assert.deepEqual([view.payment.label, view.payment.amount, view.payment.mode, view.payment.date, view.payment.reference], ["Paid with the bill", 8380.8, "Bank transfer", "2026-11-29", "UTR1"]);
  assert.equal(view.notes, "Good lot");

  const credit = purchaseBillView({ ...row, purchase_type: "CREDIT", paid_amount: "0", gross_amount: null, items: [row] });
  assert.equal(credit.payment.label, "Credit");
  assert.equal(credit.payment.amount, null);
  assert.equal(credit.gross, null, "an unreadable gross is a dash, not ₹0");
  assert.equal(purchaseBillView({ ...row, purchase_status: "CANCELLED" }).status.label, "Cancelled");
});

test("an online sign-in keeps the crate and other charge list, and the screens draw the bill", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const start = app.indexOf("const fetchOnlineReferenceSnapshot = async");
  const body = app.slice(start, app.indexOf("const hydrateOnlineSession", start));
  // Without it applySettingsBundle emptied the list on every online sign-in, and Purchase Entry
  // showed no crate charge until Settings had been opened.
  assert.match(body, /offlineChargeTypes: /);
  assert.match(app, /emptyNote="No crate or other listed charges are set up\./, "Purchase Entry says where the list is kept");
  assert.match(app, /<PurchaseSummary chargeLines=\{purchaseChargesPriced\.lines\}/);
  const bills = app.slice(app.indexOf("function PurchaseFinder("), app.indexOf("function PendingBillsModule("));
  // A pending arrival is viewable too (11 Dec 2026): the goods are in the shop, so there is a bill
  // to look at. It simply has no rates yet, and the sheet says so rather than drawing zeros.
  assert.match(bills, /<button className="table-action" onClick=\{\(\) => setViewingBill\(bill\)\} type="button">View bill</, "every bill has View bill");
  assert.doesNotMatch(bills, /\{!pending && <button[^>]*setViewingBill/, "and it is no longer hidden while rates are pending");
  assert.match(bills, /<PurchaseBillDialog bill=\{viewingBill\}/);
});

test("the bill and its charges fit a narrow or zoomed window", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");
  // Under 820px every table gets min-width 760px to scroll inside its wrapper. The bill's table has
  // no wrapper, so it pushed the figures off the window (30 Nov 2026, the owner's laptop).
  assert.match(css, /\.purchase-bill-items \{[^}]*min-width: 0;/);
  assert.match(css, /\.purchase-bill-sheet > \* \{\s*min-width: 0;/);
  // The Large and Extra Large text sizes force every other table to 920px; the bill's dialog is 760px.
  // Declared after that floor and as specific as it, so it wins.
  const floor = css.indexOf(':root[data-app-font-size="extra-large"] table:not(.bill-table)');
  const lift = css.search(/:root\[data-app-font-size\] table\.purchase-bill-items \{\s*min-width: 0;/);
  assert.ok(floor > 0 && lift > floor);
  // The two columns follow the card's width, not the window's.
  assert.match(css, /\.bill-details-wrap \{\s*container-type: inline-size;/);
  assert.match(css, /@container \(max-width: 820px\) \{\s*\.bill-details-layout \{\s*grid-template-columns: minmax\(0, 1fr\);/);
  // A charge's boxes wrap under its name instead of squeezing the name to one letter a line.
  assert.match(css, /\.bill-listed-charges \.other-charge-fields \{\s*flex-wrap: wrap;/);
  assert.match(css, /\.bill-listed-charges \.other-charge-name \{\s*flex: 1 1 100%;/);
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /<div className="bill-details-wrap">/);
});

test("the purchase summary's rows never style the customer bill's item rows", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  // PR #77 named these rows `.bill-line` with `display: flex`; the customer bill's item rows are
  // `<tbody className="bill-line">`, so every receipt printed its items in a broken column
  // (1 Dec 2026). The summary rows are `.money-line`, and no bare `.bill-line` rule exists.
  assert.doesNotMatch(css, /^\.bill-line(\.[\w-]+)* \{/m);
  assert.match(css, /^\.money-line \{\s*display: flex;/m);
  assert.match(app, /className=\{`money-line \$\{className\}`\.trim\(\)\}/);
  // The thermal receipt reads name + amount, then how it was priced; A4 keeps five columns.
  assert.match(app, /stacked=\{billVariant !== "a4"\}/);
});

test("a rebate a slab formula decided is labelled by its formula, not its effective percent", () => {
  const base = {
    basicAmount: 10000, mandiTaxPercent: 7, mandiTaxAmount: 700, freightCharges: 0, labourCharges: 0, typedOtherCharges: 0,
    otherCharges: 0, grossAmount: 10700, rebatePercent: 1.869, rebateAmount: 200, netPayable: 10500, paidAmount: 10500,
    balanceAmount: 0, paymentStatus: "Paid",
  };
  const entry = purchaseEntrySummary({ ...base, rebateDecision: { status: "APPLIED", formula: "amount × 105 / 107" } }, { purchaseType: "CASH" });
  assert.equal(entry.rebate.label, "Rebate (× 105 / 107)");
  assert.equal(entry.rebate.amount, 200);
  const byPercent = purchaseEntrySummary({ ...base, rebateDecision: { status: "APPLIED", formula: "" } }, { purchaseType: "CASH" });
  assert.equal(byPercent.rebate.label, "Rebate (1.869%)");
  const broken = purchaseEntrySummary({ ...base, rebateAmount: 0, rebateDecision: { status: "BAD_FORMULA" } }, { purchaseType: "CASH" });
  assert.equal(broken.rebate.amount, null, "a formula that cannot be worked out is a dash, never ₹0");

  const saved = { id: 7, rebate_percent: "1.869", rebate_amount: "200.00", rebate_formula: "amount × 105 / 107", purchase_type: "CASH" };
  assert.equal(purchaseBillView(saved).rebate.label, "Rebate (× 105 / 107)");
  assert.equal(purchaseBillView({ ...saved, rebate_formula: null }).rebate.label, "Rebate (1.869%)", "a bill saved by percent, or a device that has no formula column");
  assert.equal(purchaseBillView({ ...saved, rebate_formula: "amount - 2% × amount" }).rebate.label, "Rebate (amount - 2% × amount)");
});

test("a bill paid in full reads Paid even when the screen's sum carries a fraction of a paisa", async () => {
  const { purchaseEntryPaymentStatus } = await import("./purchaseBillView.js");
  assert.equal(purchaseEntryPaymentStatus(10500.004, 10500), "Paid");
  assert.equal(purchaseEntryPaymentStatus(10500.01, 10500), "Partial");
  assert.equal(purchaseEntryPaymentStatus(10500, 0), "Pending");
  assert.equal(purchaseEntryPaymentStatus(0, 0), "Pending");
  assert.equal(purchaseEntryPaymentStatus(0, 50), "Partial");
});

test("a pending arrival is a bill to look at, and says its rates are not in yet", async () => {
  const { purchaseBillView } = await import("./purchaseBillView.js");
  // The owner: "bill view b hona chahiye ek sheet pr a4 size jesa. chahe pending ho."
  const pending = purchaseBillView({
    id: 7,
    purchase_bill_status: "BILL_PENDING",
    supplier_name: "Mandi Traders",
    purchase_date: "2026-12-11",
    items: [{ product_name: "Apple", quantity: 10, unit: "KG" }],
  });
  assert.equal(pending.pending, true);
  assert.equal(pending.status.label, "Bill pending");
  assert.match(pending.pendingNote, /Rates have not been entered/);
  assert.match(pending.pendingNote, /blank rather than zero/, "a page of dashes must not read as a failure");
  assert.match(pending.pendingNote, /Bill received/, "and it names where the rates go in");
  // The figures stay blank rather than becoming zero -- CLAUDE.md: an unknown is never a 0.
  assert.equal(pending.items[0].rate, null);
  assert.equal(pending.items[0].amount, null);
  // Quantities carry three decimals in this app (CLAUDE.md), and what IS known is still shown.
  assert.equal(pending.items[0].quantity, "10.000 Kg");

  const complete = purchaseBillView({ id: 8, purchase_bill_status: "BILL_COMPLETED", supplier_name: "Mandi Traders" });
  assert.equal(complete.pending, false);
  assert.equal(complete.pendingNote, "", "a completed bill explains nothing it does not need to");
});

test("App.jsx: the bill sheet is one A4 page and can be printed", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");

  // A4 on screen, in millimetres, and a bill with many fruits runs onto a second page rather than
  // squashing its rows to stay one sheet.
  assert.match(css, /\.purchase-bill-sheet \{[^}]*width: min\(210mm, 100%\)/);
  assert.match(css, /\.purchase-bill-sheet \{[^}]*min-height: 297mm/);
  // And the same page the A4 invoice prints, by selector rather than by borrowing its classes.
  assert.match(css, /\.purchase-bill-sheet \{\s*\n\s*page: a4-portrait;/);
  assert.match(css, /body:has\(\.invoice-paper, \.purchase-bill-sheet\)/, "the invoice's print path, shared");

  // Printed through the A4 route, which on the desktop leaves the app as a PDF: the window itself
  // prints with no dialog, straight to the thermal roll (local/silentPrinting.js).
  assert.match(app, /printRoute\(\{ mode: "A4", askForPrinter: true, desktop: isDesktopShell\(\) \}\) !== "PDF_VIEWER"/);
  assert.match(app, /stage_pdf_for_printing", \{ fileName: made\.fileName, bytes \}/);
  assert.match(app, /Print \(A4\)/);
  // A failed print says nothing about the bill having changed, because it has not.
  assert.match(app, /Nothing about the bill has changed/);
});

test("a bill that carries no mandi tax says so, rather than quoting a 0% rate", () => {
  // "Mandi tax 0%" reads as a rate that was worked out and came to nothing. On a cash purchase, or
  // one the tick exempts, no rate was applied at all -- a different statement (27 Dec 2026).
  const exempt = purchaseEntrySummary({ mandiTaxPercent: 0, grossAmount: 1000 }, { mandiTaxExempt: true });
  assert.equal(exempt.mandiTaxBadge, "No mandi tax");

  const charged = purchaseEntrySummary({ mandiTaxPercent: 2, grossAmount: 1020 }, {});
  assert.equal(charged.mandiTaxBadge, "Mandi tax 2%");

  // A rate the shop has genuinely set to zero still reads as a rate, because that is what it is.
  const zeroRate = purchaseEntrySummary({ mandiTaxPercent: 0, grossAmount: 1000 }, {});
  assert.equal(zeroRate.mandiTaxBadge, "Mandi tax 0%");

  // Several origins at different rates outrank both.
  const mixed = purchaseEntrySummary({ mandiTaxPercent: "Mixed", grossAmount: 1000 }, { mandiTaxExempt: false });
  assert.equal(mixed.mandiTaxBadge, "Mandi tax by origin");
});

test("App.jsx: the summary is told whether the bill is exempt, and the screen styles its refusals", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");

  // Without this the badge cannot tell "no tax was charged" from "the rate came to 0%".
  assert.match(app, /<PurchaseSummary[^>]*mandiTaxExempt=\{purchaseTaxOff\}/);

  // A line that is stopping a save has to look like one. `.is-error` on a `.form-note` had no rule
  // at all, so the over-payment warning rendered in the muted help-text grey (27 Dec 2026).
  assert.match(css, /\.form-note\.is-error \{[^}]*color: var\(--danger-ink\)/);
  assert.match(app, /className="form-note is-error" role="alert"/, "a refusal is announced, not filed as status");
});

test("paying more than the bill is named, not shown as a settled zero balance", () => {
  const over = purchaseEntrySummary(
    { basicAmount: 14820, grossAmount: 15570, netPayable: 15570, paidAmount: 20000, balanceAmount: 0, paymentStatus: "Paid" },
    { purchaseType: "CASH" },
  );
  // "Balance ₹0.00" with a "Paid" badge would say the bill is settled, beside an amount the save
  // will refuse. An error must never render as zero (CLAUDE.md).
  assert.equal(over.balanceLabel, "Paid over the bill");
  assert.equal(over.overpaidBy, 4430);
  assert.equal(over.status, "Paid over the bill");

  const settled = purchaseEntrySummary(
    { basicAmount: 14820, grossAmount: 15570, netPayable: 15570, paidAmount: 15570, balanceAmount: 0, paymentStatus: "Paid" },
    { purchaseType: "CASH" },
  );
  assert.equal(settled.overpaidBy, null);
  assert.equal(settled.balanceLabel, "Balance");
  assert.equal(settled.status, "Paid");

  // Half a paisa of rounding is not an over-payment.
  const drift = purchaseEntrySummary(
    { grossAmount: 400.06, netPayable: 400.06, paidAmount: 400.063, balanceAmount: 0, paymentStatus: "Paid" },
    { purchaseType: "CASH" },
  );
  assert.equal(drift.overpaidBy, null);

  // A credit bill has no paid figure at all, so nothing to be over.
  const credit = purchaseEntrySummary({ grossAmount: 15570, netPayable: 15570, paidAmount: 20000 }, { purchaseType: "CREDIT" });
  assert.equal(credit.overpaidBy, null);
});
