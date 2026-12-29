/**
 * Table headings that stay in sight while the page scrolls.
 *
 * Every table sits in a `.table-wrap`, which scrolls sideways when the table is wider than its
 * card. A box that scrolls is where a sticky heading sticks, so `th { position: sticky; top: 0 }`
 * only held the heading at the top of the box: once the page itself scrolled the box up under the
 * top bar, the heading went with it, and on Stock Inventory (whose box has no height limit) it was
 * never held at all. Down a long list nobody could tell which column was which (4 Dec 2026, "uski
 * jo headings he, vo scroll upr nhi honi chahiye").
 *
 * CSS cannot have both a sideways-scrolling box and a heading that sticks to the page, so the page
 * part is done here: as the page scrolls, each table's heading row is moved down (a CSS variable,
 * `--head-shift`, read by `transform` in App.css) to sit just under whatever is pinned above it —
 * the top bar, and the bill tabs or a pinned filter bar where there is one — until the table's own
 * end comes up. Inside a scrolling dialog the dialog's top edge takes the top bar's place. Print and
 * PDF ignore the shift.
 */

/**
 * How far to move a heading row down, in px. `naturalTop` is where the row sits unmoved, `stickTop`
 * the line it should not go above, `boxBottom` the lowest the row may reach (the table's or its
 * box's visible end, whichever comes first). Never negative; whole pixels, so it does not shimmer.
 */
export const headShift = ({ naturalTop, headHeight, stickTop, boxBottom }) => {
  const values = [naturalTop, headHeight, stickTop, boxBottom].map(Number);
  if (!values.every(Number.isFinite)) return 0;
  const [top, height, line, bottom] = values;
  const wanted = line - top;
  const room = bottom - height - top;
  const shift = Math.min(wanted, room);
  return shift > 0.5 ? Math.round(shift) : 0;
};

/**
 * Whether a table body holds rows worth keeping the heading over. A body that is empty, or holds
 * only a one-cell message such as "Nothing came in on these dates", is not: its heading stays where
 * it is. (A heading moved over such a message also let bits of the message show beside each column
 * name, 5 Dec 2026.)
 */
export const bodyHasDataRows = (body) => {
  for (const row of Array.from(body?.rows ?? [])) {
    const cells = Array.from(row.cells ?? []);
    if (!(cells.length === 1 && Number(cells[0].colSpan) > 1)) return true;
  }
  return false;
};

/** Things pinned to the top of the page (or of a dialog) that a heading must sit under. */
export const PINNED_BARS = ".topbar, .pos-bill-tabs, .sticky-report-filters, .invoice-toolbar-bill, .lot-selector-toolbar, .lot-selector-controls";

/**
 * Whether this table is drawn inside another table's row -- Stock Inventory's lots under a product,
 * a sales drilldown. Such a heading does not travel: the table it sits in has a travelling heading
 * of its own pinned to the same line, so a second one there would land on top of it, and a sub-table
 * of a few rows is short enough to read without one. (Before 29 Dec 2026 it travelled by accident:
 * `--head-shift` is inherited, so the sub-table took the outer table's shift and put its column
 * names over a lot row, with an empty band where they belong. App.css now resets the property per
 * table; this keeps the heading still even once the reset is in place.)
 */
export const isNestedTable = (wrap) => Boolean(wrap?.parentElement?.closest?.("table"));

const SCROLLS = /(auto|scroll|overlay)/;

/** The nearest ancestor that scrolls up and down, or null for the page itself. */
const scrollerOf = (element, view) => {
  for (let node = element.parentElement; node && node !== element.ownerDocument.body && node !== element.ownerDocument.documentElement; node = node.parentElement) {
    const style = view.getComputedStyle(node);
    if (SCROLLS.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) return node;
  }
  return null;
};

/** The line headings in `wrap` should sit under, in viewport px. */
const stickLineFor = (wrap, doc, view) => {
  const scroller = scrollerOf(wrap, view);
  let line = scroller ? scroller.getBoundingClientRect().top : 0;
  for (const bar of doc.querySelectorAll(PINNED_BARS)) {
    if (bar.contains(wrap)) continue;
    // Only bars in the same scrolling area that come before the table.
    if (scroller ? !scroller.contains(bar) : scrollerOf(bar, view) !== null) continue;
    if (!(bar.compareDocumentPosition(wrap) & 4)) continue; // DOCUMENT_POSITION_FOLLOWING
    const rect = bar.getBoundingClientRect();
    if (rect.height <= 0) continue;
    line = Math.max(line, rect.bottom);
  }
  return line;
};

const updateWrap = (wrap, doc, view) => {
  const head = wrap.querySelector(":scope > table > thead");
  // Measured on the heading cells, which carry the move (the <thead> box itself does not).
  const cells = head ? head.querySelectorAll("th") : [];
  if (!cells.length) return;
  const current = Number.parseFloat(wrap.style.getPropertyValue("--head-shift")) || 0;
  const first = cells[0].getBoundingClientRect();
  const last = cells[cells.length - 1].getBoundingClientRect();
  const headRect = { top: first.top, height: Math.max(first.bottom, last.bottom) - first.top };
  if (headRect.height <= 0) return;
  const wrapRect = wrap.getBoundingClientRect();
  const tableRect = head.parentElement.getBoundingClientRect();
  const follows = bodyHasDataRows(wrap.querySelector(":scope > table > tbody")) && !isNestedTable(wrap);
  const shift = !follows ? 0 : headShift({
    naturalTop: headRect.top - current,
    headHeight: headRect.height,
    stickTop: stickLineFor(wrap, doc, view),
    boxBottom: Math.min(wrapRect.bottom, tableRect.bottom),
  });
  if (shift === current) return;
  if (shift) wrap.style.setProperty("--head-shift", `${shift}px`);
  else wrap.style.removeProperty("--head-shift");
  wrap.classList.toggle("table-head-shifted", shift > 0);
};

/**
 * Start keeping every `.table-wrap` heading in sight. One listener for the whole app (scroll is
 * caught on the way down, so a scrolling dialog counts too); returns a function that stops it.
 */
export const installStickyTableHeads = (doc = globalThis.document, view = globalThis.window) => {
  if (!doc || !view) return () => {};
  let frame = 0;
  const run = () => {
    frame = 0;
    for (const wrap of doc.querySelectorAll(".table-wrap")) updateWrap(wrap, doc, view);
  };
  const schedule = () => {
    if (!frame) frame = view.requestAnimationFrame(run);
  };
  doc.addEventListener("scroll", schedule, { capture: true, passive: true });
  view.addEventListener("resize", schedule, { passive: true });
  // A table that grows or shrinks (rows loading, a filter) under an already moved heading.
  const Observer = view.ResizeObserver;
  const observer = Observer ? new Observer(schedule) : null;
  observer?.observe(doc.body);
  schedule();
  return () => {
    doc.removeEventListener("scroll", schedule, { capture: true });
    view.removeEventListener("resize", schedule);
    observer?.disconnect();
    if (frame) view.cancelAnimationFrame(frame);
  };
};
