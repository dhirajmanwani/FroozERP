import assert from "node:assert/strict";
import test from "node:test";
import {
  PURCHASE_ENTRY_KINDS,
  PURCHASE_PAYMENT_CHOICES,
  purchaseEntryDestination,
  unsentLocalPurchases,
  unsentPurchaseKind,
} from "./purchaseEntryChoices.js";

test("both choices carry the stored value, a short title and one line of help", () => {
  assert.deepEqual(PURCHASE_ENTRY_KINDS.map((kind) => kind.value), ["BILL_COMPLETED", "BILL_PENDING"]);
  assert.deepEqual(PURCHASE_PAYMENT_CHOICES.map((choice) => choice.value), ["CREDIT", "CASH"]);
  for (const choice of [...PURCHASE_ENTRY_KINDS, ...PURCHASE_PAYMENT_CHOICES]) {
    assert.ok(choice.title.length > 0 && choice.title.length <= 26, choice.title);
    assert.ok(choice.help.endsWith("."), choice.help);
  }
});

const base = { supplierId: "7", supplierName: "SRT", purchaseDate: "2026-12-02", dateLabel: "02 Dec 2026" };

test("a credit entry with an open bill that day says which bill it goes on", () => {
  const line = purchaseEntryDestination({ ...base, purchaseType: "CREDIT", joinPreview: { id: 41 } });
  assert.equal(line.kind, "JOIN");
  assert.equal(line.title, "Goes on bill #41");
  assert.match(line.text, /unpaid bill from SRT already open for 02 Dec 2026/);
});

test("a paid-now entry says it starts its own bill, never that it joins", () => {
  const line = purchaseEntryDestination({ ...base, purchaseType: "CASH" });
  assert.equal(line.kind, "NEW_PAID");
  assert.equal(line.title, "Starts its own bill");
  assert.match(line.text, /new bill from SRT for 02 Dec 2026/);
});

test("the first credit entry of the day starts a new bill that later entries join", () => {
  const line = purchaseEntryDestination({ ...base, purchaseType: "CREDIT" });
  assert.equal(line.kind, "NEW");
  assert.match(line.text, /Later "Pay later" entries from SRT that day join it/);
});

test("an arrival without a bill joins the open arrival, or starts one", () => {
  const joined = purchaseEntryDestination({ ...base, billStatus: "BILL_PENDING", purchaseType: "CASH", joinPreview: { id: "9" } });
  assert.equal(joined.title, "Goes on bill #9");
  assert.match(joined.text, /arrival from SRT/);
  const fresh = purchaseEntryDestination({ ...base, billStatus: "BILL_PENDING", purchaseType: "CASH" });
  assert.equal(fresh.kind, "NEW");
});

test("nothing is said before a supplier and a date, or while correcting a saved purchase", () => {
  assert.equal(purchaseEntryDestination({ ...base, supplierId: "" }), null);
  assert.equal(purchaseEntryDestination({ ...base, purchaseDate: "" }), null);
  assert.equal(purchaseEntryDestination({ ...base, editing: true }), null);
  assert.match(purchaseEntryDestination({ ...base, supplierName: "", dateLabel: "" }).text, /^New bill for 2026-12-02\./);
});

const intentRows = [
  { operation_id: "op-1", offline_purchase_ref: "OFF-PUR-op-1", purchase_date: "2026-12-02", supplier_id: "supplier-7", purchase_bill_status: "BILL_COMPLETED", purchase_type: "CREDIT", sync_status: "failed", last_error: "Supplier not found", product_name: "Singhada" },
  { operation_id: "op-1", offline_purchase_ref: "OFF-PUR-op-1", purchase_date: "2026-12-02", supplier_id: "supplier-7", purchase_bill_status: "BILL_COMPLETED", purchase_type: "CREDIT", sync_status: "failed", last_error: "Supplier not found", product_name: "Desi Kela" },
  { operation_id: "op-2", purchase_date: "2026-12-01", supplier_id: "supplier-3", purchase_bill_status: "BILL_COMPLETED", purchase_type: "CASH", sync_status: "completed", product_name: "Papaya" },
  { operation_id: "op-3", purchase_date: "2026-12-03", supplier_id: "supplier-3", purchase_bill_status: "BILL_PENDING", purchase_type: "CREDIT", sync_status: "pending", product_name: "Apple" },
  { operation_id: "", sync_status: "pending", product_name: "No id" },
];

test("one row per unsent entry, with every fruit on it, and sent ones left out", () => {
  const entries = unsentLocalPurchases(intentRows);
  assert.deepEqual(entries.map((entry) => entry.operation_id), ["op-1", "op-3"]);
  assert.deepEqual(entries[0].fruits, ["Singhada", "Desi Kela"]);
  assert.equal(entries[0].reference, "OFF-PUR-op-1");
  assert.equal(entries[0].problem, true);
  assert.equal(entries[0].state_words, "Not sent, can be retried");
  assert.equal(entries[0].last_error, "Supplier not found");
  assert.equal(entries[1].problem, false);
  assert.equal(entries[1].state_words, "Waiting to send");
  assert.equal(entries[1].reference, "op-3");
});

test("an unsent entry is named by what was chosen for it", () => {
  const [failed, arrival] = unsentLocalPurchases(intentRows);
  assert.equal(unsentPurchaseKind(failed), "Bill received, pay later");
  assert.equal(unsentPurchaseKind(arrival), "Goods arrived, bill later");
  assert.equal(unsentPurchaseKind({ bill_status: "BILL_COMPLETED", purchase_type: "CASH" }), "Bill received, paid now");
  assert.deepEqual(unsentLocalPurchases(null), []);
});

test("offline, the entry line does not promise a new bill it cannot promise", async () => {
  const { purchaseEntryDestination } = await import("./purchaseEntryChoices.js");
  const base = {
    supplierId: "40",
    supplierName: "Mandi Traders",
    purchaseDate: "2026-12-11",
    dateLabel: "11 Dec 2026",
  };

  // Online, with nothing open: it really does start a new bill.
  assert.equal(purchaseEntryDestination({ ...base }).kind, "NEW");
  assert.match(purchaseEntryDestination({ ...base }).title, /Starts a new bill/);

  // Offline the purchases on screen are this device's own queue, which carries neither
  // `paid_amount` nor the payment count the preview needs -- so nobody knows, and the entry is
  // joined cloud-side on replay. "Starts a new bill" was the opposite of what then happened.
  const offline = purchaseEntryDestination({ ...base, offline: true });
  assert.equal(offline.kind, "NEW_UNKNOWN");
  assert.match(offline.title, /Saved here for now/);
  assert.match(offline.text, /joins the bill/, "it may join");
  assert.match(offline.text, /starts a new one if not/, "or it may not");
  assert.match(offline.text, /saved bill will say which/, "and the saved bill is where the answer comes from");
  assert.doesNotMatch(offline.text, /Later "Pay later" entries/, "no promise about what later entries do either");

  // A bill paid now never joins, whatever the connection: that answer is known offline too.
  const paidOffline = purchaseEntryDestination({ ...base, purchaseType: "CASH", offline: true });
  assert.equal(paidOffline.kind, "NEW_PAID");
  // And a known join is still a known join.
  assert.equal(purchaseEntryDestination({ ...base, offline: true, joinPreview: { id: 41 } }).kind, "JOIN");
});
