import assert from "node:assert/strict";
import test from "node:test";
import {
  PURCHASE_FINDER_STATUSES,
  findPurchaseBills,
  mergePurchaseRows,
  purchaseBillFruits,
  purchaseBillMatches,
  purchaseBillPaymentNote,
  purchaseFinderNote,
  purchaseFinderStatus,
  wantsPurchaseSearch,
} from "./purchaseFinder.js";

// Rows as GET /purchases sends them: one per fruit, each carrying its bill's header.
const rows = [
  { id: 41, supplier_name: "CHOTU", firm_name: "KMT", purchase_date: "2026-12-02", purchase_status: "ACTIVE", purchase_bill_status: "BILL_COMPLETED", net_payable: "471.87", bill_number: "K-77", product_name: "Singoda", quantity: "10.5", unit: "KG", lot_name: "1", bill_open_amount: 171.87 },
  { id: 40, supplier_name: "Ramesh", purchase_date: "2026-12-01", purchase_status: "ACTIVE", purchase_bill_status: "BILL_PENDING", net_payable: "0", product_name: "Singhada", quantity: "10", unit: "KG", purchase_rate: "40", item_lot_name: "S1" },
  { id: 40, supplier_name: "Ramesh", purchase_date: "2026-12-01", purchase_status: "ACTIVE", purchase_bill_status: "BILL_PENDING", net_payable: "0", product_name: "Desi Kela", quantity: "12", unit: "KG", purchase_rate: "45", item_lot_size: "Big" },
  { id: 39, supplier_name: "CHOTU", purchase_date: "2026-11-30", purchase_status: "CANCELLED", purchase_bill_status: "BILL_COMPLETED", net_payable: "300", product_name: "Papaya", quantity: "6", unit: "KG", created_by_name: "Raju" },
  { id: "42", supplier_name: "Ramesh", purchase_date: "2026-12-02", purchase_status: "ACTIVE", purchase_bill_status: "BILL_PENDING", net_payable: "0", product_name: "Kiwi", quantity: "3", unit: "BOX" },
];

test("the chips are All, Bill pending, Bill received, Completed (paid), Cancelled", () => {
  assert.deepEqual(PURCHASE_FINDER_STATUSES.map((chip) => chip.label), ["All", "Bill pending", "Bill received", "Completed (paid)", "Cancelled"]);
});

test("a bill is Completed only when fully paid; received with money to pay, or not known, is Bill received", () => {
  const received = { purchase_bill_status: "BILL_COMPLETED", bill_open_amount: 171.87 };
  assert.equal(purchaseFinderStatus(received), "RECEIVED");
  assert.equal(purchaseBillPaymentNote(received), "₹171.87 to pay");
  assert.equal(purchaseFinderStatus({ purchase_bill_status: "BILL_COMPLETED", bill_open_amount: 0 }), "COMPLETED");
  assert.equal(purchaseFinderStatus({ purchase_bill_status: "BILL_COMPLETED", bill_open_amount: "0.00" }), "COMPLETED");
  // Offline, or the server could not tell: never "Completed".
  const unknown = { purchase_bill_status: "BILL_COMPLETED", bill_open_amount: null };
  assert.equal(purchaseFinderStatus(unknown), "RECEIVED");
  assert.equal(purchaseBillPaymentNote(unknown), "Payment not known (offline or not loaded)");
  assert.equal(purchaseFinderStatus({ purchase_bill_status: "BILL_COMPLETED" }), "RECEIVED");
  assert.equal(purchaseBillPaymentNote({ purchase_bill_status: "BILL_PENDING" }), "");
  const paid = findPurchaseBills([{ ...rows[0], bill_open_amount: 0 }], { status: "COMPLETED" });
  assert.deepEqual(paid.counts, { ALL: 1, PENDING: 0, RECEIVED: 0, COMPLETED: 1, CANCELLED: 0 });
  assert.equal(paid.bills[0].statusWords, "Completed (paid)");
});

test("one row per bill, newest day first, with every fruit and a status in words", () => {
  const { bills, counts } = findPurchaseBills(rows);
  assert.deepEqual(bills.map((bill) => bill.id), [41, "42", 40, 39]);
  assert.deepEqual(counts, { ALL: 4, PENDING: 2, RECEIVED: 1, COMPLETED: 0, CANCELLED: 1 });
  const arrival = bills.find((bill) => bill.id === 40);
  assert.equal(arrival.itemCount, 2);
  assert.equal(arrival.statusWords, "Bill pending");
  assert.equal(arrival.fruits, "Singhada 10.000 Kg, Desi Kela 12.000 Kg");
  assert.equal(arrival.value, 940, "an arrival is worth its fruits at the rates they came at");
  assert.equal(arrival.valueIsEstimate, true);
  const completed = bills.find((bill) => bill.id === 41);
  assert.equal(completed.value, 471.87);
  assert.equal(completed.valueIsEstimate, false);
});

test("an arrival with a fruit of unknown rate has no value, never a 0", () => {
  const kiwi = findPurchaseBills(rows).bills.find((bill) => bill.id === "42");
  assert.equal(kiwi.value, null);
});

test("search finds a bill by any of its words, every word typed must match", () => {
  const find = (search) => findPurchaseBills(rows, { search }).bills.map((bill) => bill.id);
  assert.deepEqual(find("kela"), [40], "a fruit");
  assert.deepEqual(find("kmt"), [41], "the supplier's firm");
  assert.deepEqual(find("CHOTU"), [41, 39], "the supplier, cancelled bill included");
  assert.deepEqual(find("big"), [40], "a grade");
  assert.deepEqual(find("s1"), [40], "a lot");
  assert.deepEqual(find("k-77"), [41], "the supplier's bill number");
  assert.deepEqual(find("#39"), [39], "the bill's own number");
  assert.deepEqual(find("raju"), [39], "who entered it");
  assert.deepEqual(find("ramesh kela"), [40]);
  assert.deepEqual(find("chotu kela"), []);
});

test("the chip narrows the list, the counts follow the search but not the chip", () => {
  const { bills, counts } = findPurchaseBills(rows, { search: "chotu", status: "CANCELLED" });
  assert.deepEqual(bills.map((bill) => bill.id), [39]);
  assert.deepEqual(counts, { ALL: 2, PENDING: 0, RECEIVED: 1, COMPLETED: 0, CANCELLED: 1 });
});

test("dates are the purchase day, both ends included, read with the screen's day key", () => {
  const find = (range) => findPurchaseBills(rows, range).bills.map((bill) => bill.id);
  assert.deepEqual(find({ from: "2026-12-01", to: "2026-12-01" }), [40]);
  assert.deepEqual(find({ from: "2026-12-02" }), [41, "42"]);
  assert.deepEqual(find({ to: "2026-11-30" }), [39]);
  const shifted = findPurchaseBills([{ ...rows[0], purchase_date: "2026-12-01T18:30:00.000Z" }], { from: "2026-12-02", dateOf: () => "2026-12-02" });
  assert.equal(shifted.bills.length, 1);
});

test("status of a bill", () => {
  assert.equal(purchaseFinderStatus({ purchase_status: "CANCELLED", purchase_bill_status: "BILL_PENDING" }), "CANCELLED");
  assert.equal(purchaseFinderStatus({ purchase_bill_status: "bill_pending" }), "PENDING");
  assert.equal(purchaseFinderStatus({ purchase_status: "EDITED" }), "RECEIVED", "payment not known");
  assert.equal(purchaseFinderStatus({ purchase_status: "EDITED", bill_open_amount: 0 }), "COMPLETED");
  assert.equal(purchaseBillMatches({ items: [] }, "  "), true);
  assert.equal(purchaseBillFruits({ items: [{ product_name: "Apple" }] }), "Apple");
});

test("a server search replaces the screen's copy of each bill it found, keeps the rest", () => {
  const found = [
    { id: 40, product_name: "Singhada", quantity: "10" },
    { id: 40, product_name: "Desi Kela", quantity: "12" },
    { id: 7, product_name: "Old Apple" },
  ];
  const merged = mergePurchaseRows(rows, found);
  assert.equal(merged.filter((row) => row.id === 40).length, 2, "never counted twice");
  assert.ok(merged.some((row) => row.id === 7), "an older bill only the server had");
  assert.equal(merged.length, rows.length - 2 + found.length);
  assert.deepEqual(mergePurchaseRows(null, null), []);
});

test("a search reaches the server from two letters, or any date", () => {
  assert.equal(wantsPurchaseSearch({ search: "k" }), false);
  assert.equal(wantsPurchaseSearch({ search: "ke" }), true);
  assert.equal(wantsPurchaseSearch({ from: "2026-12-01" }), true);
  assert.equal(wantsPurchaseSearch({}), false);
});

test("the note under the search box always says what the list is", () => {
  assert.match(purchaseFinderNote({}).text, /^Showing the latest purchases/);
  assert.equal(purchaseFinderNote({ searching: true, serverSearch: { status: "searching" } }).text, "Searching every purchase…");
  const failed = purchaseFinderNote({ searching: true, serverSearch: { status: "failed", message: "Network Error" } });
  assert.equal(failed.tone, "error");
  assert.match(failed.text, /could not be searched \(Network Error\)\. Only the latest/);
  assert.match(purchaseFinderNote({ searching: true, serverSearch: { status: "offline" } }).text, /^Offline/);
  assert.match(purchaseFinderNote({ searching: true, serverSearch: { status: "ready", billCount: 200 } }).text, /newest 200 matching bills/);
  assert.equal(purchaseFinderNote({ searching: true, serverSearch: { status: "ready", billCount: 3 } }).text, "Searched every purchase.");
});
