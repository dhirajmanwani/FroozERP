/**
 * One way of matching what is typed into a search box, shared by every search in the app.
 *
 * Owner, 26 Dec 2026: "jab letters type krte he toh suggestion dikhata he usko improve kr.
 * strawberry to strawberry, fir aur kuch nhi aana chahiye. agr 45 toh jo b word 45 ho, chahe second
 * word hi q na ho -- jese '45 dana desi kinnow' aur 'kiwi 45 pc' dono dikhne chahiye."
 *
 * Two things were wrong with a plain `includes`:
 *
 * - Every field was equal, so typing `45` answered with the fruit whose rate was 45, whose balance
 *   was 45, whose lot was dated the 45th week -- the two products actually called "45" sat among
 *   them.
 * - Nothing was ranked, so an exact hit arrived in the same list as the accidents.
 *
 * So a match now carries a rank, and a list keeps only its best rank:
 *
 *   0  a name is exactly what was typed            "strawberry" -> Strawberry
 *   1  every word typed is a whole word of a name  "45"         -> 45 Dana Desi Kinnow, Kiwi 45 Pc
 *   2  every word typed starts a word of a name    "straw"      -> Strawberry
 *   3  what was typed is inside a name             "berry"      -> Strawberry, Blueberry
 *   4  it only matches away from the name          "45"         -> the fruit whose rate is 45
 *
 * Nothing is lost: a rank only loses to a better one that is actually on screen. With no product
 * called 45, typing 45 still answers with everything priced at 45 -- rank 4 is then the best there
 * is. This is the whole point of ranking rather than dropping the weaker fields.
 *
 * `primary` is what a thing is called -- name, code, lot name, bill number. `secondary` is
 * everything else a row happens to carry: rates, quantities, dates, remarks.
 */

/** Lower case, commas out of numbers (so "1,150" answers "1150"), spaces collapsed. */
export const normalizeSearchText = (value) => String(value ?? "")
  .toLowerCase()
  .replace(/(\d),(?=\d)/g, "$1")
  .replace(/\s+/g, " ")
  .trim();

const WORD_SPLIT = /[^a-z0-9.]+/;

/** The words of a text, with stray dots trimmed, so "₹115.00/kg" is ["115.00", "kg"]. */
export const searchWords = (value) => normalizeSearchText(value)
  .split(WORD_SPLIT)
  .map((word) => word.replace(/^\.+|\.+$/g, ""))
  .filter(Boolean);

/** What was typed, as words. An empty query has no words, and matches everything. */
export const searchTokens = (query) => searchWords(query);

const RANK_EXACT = 0;
const RANK_WHOLE_WORD = 1;
const RANK_WORD_START = 2;
const RANK_INSIDE = 3;
const RANK_ELSEWHERE = 4;
export const SEARCH_RANK_NO_MATCH = null;

/** The best rank one token reaches against one field, or null. */
const tokenRank = (fieldText, fieldWords, token) => {
  if (!token) return null;
  if (fieldText === token) return RANK_EXACT;
  if (fieldWords.includes(token)) return RANK_WHOLE_WORD;
  if (fieldWords.some((word) => word.startsWith(token))) return RANK_WORD_START;
  if (fieldText.includes(token)) return RANK_INSIDE;
  return null;
};

const prepare = (values) => (Array.isArray(values) ? values : [values])
  .filter((value) => value !== null && value !== undefined && value !== "")
  .map((value) => {
    const text = normalizeSearchText(value);
    return { text, words: searchWords(text) };
  })
  .filter((field) => field.text !== "");

/**
 * How well a row answers the query: a number (0 is best) or null when it does not answer at all.
 *
 * Every word typed has to be found somewhere -- typing "desi kinnow" must not answer with every
 * kinnow -- and the row's rank is the worst of its words, so one lucky word cannot carry a row to
 * the top.
 */
export const searchRank = ({ primary = [], secondary = [] } = {}, query = "") => {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return RANK_EXACT;
  const primaryFields = prepare(primary);
  const secondaryFields = prepare(secondary);
  if (primaryFields.length === 0 && secondaryFields.length === 0) return SEARCH_RANK_NO_MATCH;

  // The whole query against a whole name, before the query is broken into words: "desi kinnow"
  // typed over a product called exactly that is an exact answer, not two word matches.
  const whole = normalizeSearchText(query);
  if (primaryFields.some((field) => field.text === whole)) return RANK_EXACT;

  let worst = RANK_EXACT;
  for (const token of tokens) {
    let best = null;
    for (const field of primaryFields) {
      const rank = tokenRank(field.text, field.words, token);
      if (rank !== null && (best === null || rank < best)) best = rank;
    }
    // A name answered it; nothing a rate or a date says can make that word better.
    if (best === null || best > RANK_INSIDE) {
      const elsewhere = secondaryFields.some((field) => tokenRank(field.text, field.words, token) !== null);
      if (elsewhere) best = best === null ? RANK_ELSEWHERE : Math.min(best, RANK_ELSEWHERE);
    }
    if (best === null) return SEARCH_RANK_NO_MATCH;
    // An exact field is only exact for the whole query, which was answered above.
    if (best === RANK_EXACT) best = RANK_WHOLE_WORD;
    if (best > worst) worst = best;
  }
  return worst;
};

/** Does this row answer the query at all, whatever the rank? For a filter with no list to rank. */
export const matchesSearch = (fields, query) => searchRank(
  Array.isArray(fields) || !fields || typeof fields !== "object" ? { primary: fields || [] } : fields,
  query,
) !== SEARCH_RANK_NO_MATCH;

/**
 * The rows that answer the query, keeping only the best rank present and the list's own order.
 *
 * `fieldsOf(row)` returns `{ primary, secondary }` (or a plain array, all of it primary).
 */
export const filterBySearch = (rows, query, fieldsOf) => {
  const list = Array.isArray(rows) ? rows : [];
  if (searchTokens(query).length === 0) return list;
  const ranked = [];
  let best = null;
  for (const row of list) {
    const fields = typeof fieldsOf === "function" ? fieldsOf(row) : fieldsOf;
    const rank = searchRank(Array.isArray(fields) ? { primary: fields } : (fields || {}), query);
    if (rank === SEARCH_RANK_NO_MATCH) continue;
    ranked.push({ row, rank });
    if (best === null || rank < best) best = rank;
  }
  return ranked.filter((entry) => entry.rank === best).map((entry) => entry.row);
};
