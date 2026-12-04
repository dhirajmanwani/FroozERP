/**
 * POS bill tabs (4 Dec 2026). The owner: "kabhi kabhi koi customer fruits lekr aata he, aur fir use
 * yaad aata he ki use aur b lena he, tb tak piche dusra customer wait kr rha hota he, toh uska bill
 * ban jaye phle, exactly vese jese google me upr hota he, multiple tab wala."
 *
 * Each tab is one bill on the counter. The bill being worked on lives in POS's own state, as it
 * always has; the others wait here as a draft (cart, customer, payment, charges, bill discount and
 * date). Switching tabs puts the open bill's draft away and brings the chosen one out, so nothing
 * else in POS needs to know tabs exist.
 *
 * Rules:
 *   - a new tab starts empty and becomes the open one; at most POS_TAB_LIMIT tabs;
 *   - a bill saved at checkout closes its tab and the counter goes back to the bill that was waiting
 *     (the customer who stepped aside); the last tab is never closed, it is emptied;
 *   - closing a tab with fruit on it is asked first by the screen (`posTabCloseQuestion`);
 *   - a waiting bill holds no stock: the fruit stays on the shelf until its bill is saved, and the
 *     usual stock checks run at its checkout.
 *
 * Tabs live while POS is open. Leaving POS asks first, as before, and clears them.
 */

export const POS_TAB_LIMIT = 6;

/** The parts of POS state that make one bill. Anything else (search, scale, dialogs) is the counter's. */
export const emptyPosBillDraft = () => ({
  cart: [],
  customer: { account_id: "", name: "", mobile: "", notes: "", system_account: false },
  creditInfo: { due_date: "", remarks: "" },
  paymentMode: "CASH",
  mixedPayments: { CASH: "", UPI: "", CARD: "", BANK_TRANSFER: "" },
  chargeSelections: [],
  seedChargeNote: null,
  billDiscountInput: null,
  billDateTime: null,
  billDateEdited: false,
  customPacking: {},
});

let tabSeq = 0;
const newTabId = () => {
  tabSeq += 1;
  return `bill-tab-${Date.now().toString(36)}-${tabSeq}`;
};

/** One tab, open, with nothing on it. `draft` is null for the open tab: its bill is in POS state. */
export const createPosTabs = () => {
  const id = newTabId();
  return { tabs: [{ id, draft: null }], activeId: id };
};

const lineCount = (draft) => (Array.isArray(draft?.cart) ? draft.cart.length : 0);

/** How many bill lines there are across every tab, the open one counted from `openCart`. */
export const posTabsLineCount = (state, openCart = []) => (state?.tabs || []).reduce(
  (sum, tab) => sum + (tab.id === state.activeId ? (Array.isArray(openCart) ? openCart.length : 0) : lineCount(tab.draft)),
  0,
);

/** True when another tab can be opened. */
export const canOpenPosTab = (state) => (state?.tabs?.length || 0) < POS_TAB_LIMIT;

/**
 * Open a new, empty tab. `openDraft` is the open bill as it stands, put away in its tab.
 * Returns `{ state, load }`: `load` is the draft POS shows next (empty), or null when refused.
 */
export const openPosTab = (state, openDraft) => {
  if (!canOpenPosTab(state)) return { state, load: null };
  const id = newTabId();
  const tabs = state.tabs.map((tab) => (tab.id === state.activeId ? { ...tab, draft: openDraft } : tab));
  return { state: { tabs: [...tabs, { id, draft: null }], activeId: id }, load: emptyPosBillDraft() };
};

/** Show tab `id`. The open bill is put away; the chosen tab's draft comes back (`load`). */
export const switchPosTab = (state, id, openDraft) => {
  if (!state?.tabs?.some((tab) => tab.id === id) || id === state.activeId) return { state, load: null };
  const target = state.tabs.find((tab) => tab.id === id);
  const tabs = state.tabs.map((tab) => {
    if (tab.id === state.activeId) return { ...tab, draft: openDraft };
    if (tab.id === id) return { ...tab, draft: null };
    return tab;
  });
  return { state: { tabs, activeId: id }, load: target.draft || emptyPosBillDraft() };
};

/**
 * Close tab `id`. Closing the open tab brings out its neighbour (the one before it, else after it);
 * closing the only tab empties it instead. `load` is null when the open bill stays as it is.
 */
export const closePosTab = (state, id) => {
  const index = state?.tabs?.findIndex((tab) => tab.id === id) ?? -1;
  if (index < 0) return { state, load: null };
  if (state.tabs.length === 1) {
    return { state, load: id === state.activeId ? emptyPosBillDraft() : null };
  }
  if (id !== state.activeId) {
    return { state: { ...state, tabs: state.tabs.filter((tab) => tab.id !== id) }, load: null };
  }
  const next = state.tabs[index - 1] || state.tabs[index + 1];
  const tabs = state.tabs
    .filter((tab) => tab.id !== id)
    .map((tab) => (tab.id === next.id ? { ...tab, draft: null } : tab));
  return { state: { tabs, activeId: next.id }, load: next.draft || emptyPosBillDraft() };
};

/**
 * The open tab's bill was saved. Its tab closes and the counter goes back to a waiting bill, the
 * one before it if there is one; with no other tab the open tab simply stays, empty.
 */
export const finishPosTab = (state) => {
  if (!state?.tabs || state.tabs.length <= 1) return { state, load: null };
  return closePosTab(state, state.activeId);
};

/**
 * What a tab says: "Bill 2", the customer's name when one is typed, and the number of items.
 * `number` is the tab's place, from 1. `draft` is the tab's bill (the open one's from POS state).
 */
export const posTabLabel = (draft, number) => {
  const name = String(draft?.customer?.name || "").trim();
  const walkIn = name === "" || /^walk[\s-]*in(\s+customer)?$/i.test(name);
  const items = lineCount(draft);
  return {
    title: walkIn ? `Bill ${number}` : name,
    count: items,
    countText: items === 0 ? "empty" : `${items} item${items === 1 ? "" : "s"}`,
  };
};

/** The question before closing a tab that has fruit on it, or null when it can just close. */
export const posTabCloseQuestion = (draft, number) => {
  const items = lineCount(draft);
  if (items === 0) return null;
  const { title } = posTabLabel(draft, number);
  return {
    title: `Close ${title}?`,
    message: `${items} item${items === 1 ? "" : "s"} on this bill will be cleared. Nothing is saved.`,
    confirmLabel: "Close bill",
    cancelLabel: "Keep it",
  };
};
