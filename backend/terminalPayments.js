"use strict";

/*
 * The UPI and card payments the app recorded on a day, for ticking off against the card machine's
 * own list.
 *
 * 22 Dec 2026: the shop's machine is a Mosambee SR600Mini under HDFC. It does not talk to
 * FroozERP, so the only way to know the two agree is to compare the day's lists. This read is
 * deliberately per PAYMENT, not per bill: a mixed bill is two payments and the machine saw only
 * one of them, so a bill-level figure could never be ticked off.
 *
 * A cancelled bill's payment is RETURNED, marked cancelled, not filtered away. The machine took
 * that money before the bill was cancelled, so it is on the machine's list and leaving it out
 * here would show it as money the shop never took.
 */

const TERMINAL_MODES = Object.freeze(["UPI", "CARD"]);

const terminalPaymentsSql = `
  SELECT sp.id,
         sp.sale_id,
         s.invoice_no,
         sp.payment_mode,
         sp.amount::float8 AS amount,
         sp.reference_number,
         to_char(COALESCE(sp.payment_time, s.bill_datetime, s.created_at), 'HH24:MI') AS paid_at,
         COALESCE(s.transaction_date, s.sale_date)::text AS bill_date,
         COALESCE(sp.status, 'POSTED') AS payment_status,
         COALESCE(s.sale_status, 'COMPLETED') AS sale_status,
         s.customer_name
  FROM sale_payments sp
  JOIN sales s ON s.id = sp.sale_id
  WHERE sp.payment_mode = ANY($1::text[])
    AND COALESCE(s.transaction_date, s.sale_date) BETWEEN $2::date AND $3::date
    AND ($4::int IS NULL OR s.branch_id = $4::int)
  ORDER BY COALESCE(sp.payment_time, s.bill_datetime, s.created_at), sp.id
`;

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** A database row as the screen reads it. The minute of the day is what the matcher compares. */
const shapePayment = (row) => {
  const paidAt = String(row.paid_at || "");
  const parts = paidAt.match(/^(\d{2}):(\d{2})$/);
  return {
    id: row.id,
    saleId: row.sale_id,
    billNo: row.invoice_no || "",
    mode: row.payment_mode,
    amount: round2(row.amount),
    reference: row.reference_number || "",
    paidAt,
    minute: parts ? Number(parts[1]) * 60 + Number(parts[2]) : null,
    billDate: row.bill_date || "",
    customerName: row.customer_name || "",
    cancelled: String(row.sale_status || "").toUpperCase() === "CANCELLED",
    saleStatus: row.sale_status || "",
    paymentStatus: row.payment_status || "",
  };
};

/** The day's UPI and card payments, plus what they come to. */
const readTerminalPayments = async (client, { dateFrom, dateTo, branchId = null } = {}) => {
  const result = await client.query(terminalPaymentsSql, [TERMINAL_MODES, dateFrom, dateTo, branchId]);
  const payments = result.rows.map(shapePayment);
  const sumOf = (rows) => round2(rows.reduce((total, row) => total + Number(row.amount || 0), 0));
  const live = payments.filter((payment) => !payment.cancelled);
  return {
    dateFrom,
    dateTo,
    payments,
    totals: {
      count: payments.length,
      amount: sumOf(live),
      cancelledCount: payments.length - live.length,
      cancelledAmount: sumOf(payments.filter((payment) => payment.cancelled)),
      upi: sumOf(live.filter((payment) => payment.mode === "UPI")),
      card: sumOf(live.filter((payment) => payment.mode === "CARD")),
    },
  };
};

module.exports = { TERMINAL_MODES, terminalPaymentsSql, shapePayment, readTerminalPayments };
