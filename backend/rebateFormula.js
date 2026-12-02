"use strict";

/**
 * A rebate slab's formula, typed by the owner in Settings: what is PAID for a bill of `amount`.
 *
 * The owner (2 Dec 2026): "log yaha agar 7% pr 2% rebate dete he toh vo kuch ese calculate krte he
 * amount x 105/107". So a slab may carry `amount × 105 / 107`, and on a ₹10,700 bill ₹10,500 is paid
 * and the rebate is ₹200 (amount - what is paid). A slab with no formula keeps its percent.
 *
 * This file and `frontend/src/local/rebateFormula.js` are the same code between the two MIRROR
 * markers, word for word, and `rebateFormula.test.mjs` fails if they are not. Both suites run the
 * shared vectors in `rebateFormula.vectors.json`, so the screen and the books cannot disagree.
 *
 * Never `eval` and never `new Function`: the text is read by a tokenizer and a small
 * recursive-descent parser that knows only
 *
 *   amount              the bill amount (any letter case)
 *   12  12.5  .5        numbers; `%` right after a number means /100 (2% is 0.02)
 *   + -                 add, subtract, and a leading minus
 *   * × x X             multiply (x only between two parts: `amount x 105`)
 *   / ÷                 divide
 *   ( )                 brackets
 *
 * and refuses everything else with a plain sentence.
 */

// ---- MIRROR START (identical in backend/rebateFormula.js and frontend/src/local/rebateFormula.js)

const FORMULA_MAX_LENGTH = 120;
const FORMULA_MAX_DEPTH = 20;
/** The bill the Settings preview is worked on. */
const REBATE_FORMULA_PREVIEW_AMOUNT = 10700;
/** Bills a formula is tried on before it is saved: it must give between ₹0 and the bill on each. */
const REBATE_FORMULA_CHECK_AMOUNTS = Object.freeze([10000, 1]);

const ALLOWED_WORDS = "Use only the word amount, numbers and + - × ÷ ( ).";

const roundFormulaMoney = (value) => {
  const number = Number(value);
  const sign = number < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(number) + Number.EPSILON) * 100)) / 100;
};

/** ₹10,700 or ₹1,869.16: Indian grouping, paise only when there are some. */
const formulaRupees = (value) => {
  const amount = roundFormulaMoney(value);
  const negative = amount < 0;
  const [whole, fraction] = Math.abs(amount).toFixed(2).split(".");
  const lastThree = whole.slice(-3);
  const rest = whole.slice(0, -3);
  const grouped = rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",")},${lastThree}` : lastThree;
  return `${negative ? "-" : ""}₹${grouped}${fraction === "00" ? "" : `.${fraction}`}`;
};

const formulaFailure = (error, extra = {}) => ({ ok: false, error, normalized: "", tree: null, ...extra });

const isDigit = (character) => character >= "0" && character <= "9";
const isLetter = (character) => (character >= "a" && character <= "z") || (character >= "A" && character <= "Z");

/** The text as tokens, or `{ error }`. Each token is `{ type, text }`. */
const tokenizeFormula = (source) => {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (isDigit(character) || (character === "." && isDigit(source[index + 1] || ""))) {
      let end = index;
      while (end < source.length && isDigit(source[end])) end += 1;
      if (source[end] === "." && isDigit(source[end + 1] || "")) {
        end += 1;
        while (end < source.length && isDigit(source[end])) end += 1;
      }
      tokens.push({ type: "NUMBER", text: source.slice(index, end) });
      index = end;
      continue;
    }
    if (isLetter(character)) {
      if (source.slice(index, index + 6).toLowerCase() === "amount") {
        tokens.push({ type: "AMOUNT", text: "amount" });
        index += 6;
        continue;
      }
      if (character === "x" || character === "X") {
        tokens.push({ type: "MUL", text: "×" });
        index += 1;
        continue;
      }
      let end = index;
      while (end < source.length && isLetter(source[end])) end += 1;
      return { error: `"${source.slice(index, end)}" is not allowed. ${ALLOWED_WORDS}` };
    }
    if (character === "+") tokens.push({ type: "PLUS", text: "+" });
    else if (character === "-" || character === "−") tokens.push({ type: "MINUS", text: "-" });
    else if (character === "*" || character === "×") tokens.push({ type: "MUL", text: "×" });
    else if (character === "/" || character === "÷") tokens.push({ type: "DIV", text: "/" });
    else if (character === "(") tokens.push({ type: "LPAREN", text: "(" });
    else if (character === ")") tokens.push({ type: "RPAREN", text: ")" });
    else if (character === "%") tokens.push({ type: "PERCENT", text: "%" });
    else if (character === ",") return { error: "Leave out commas: write 10700, not 10,700." };
    else return { error: `"${character}" is not allowed. ${ALLOWED_WORDS}` };
    index += 1;
  }
  return { tokens };
};

/**
 * The tokens as a tree, or `{ error }`.
 *
 *   expression := term (("+" | "-") term)*
 *   term       := unary (("×" | "/") unary)*
 *   unary      := ("+" | "-") unary | primary
 *   primary    := NUMBER ["%"] | "amount" | "(" expression ")"
 */
const parseFormulaTokens = (tokens) => {
  let position = 0;
  const peek = () => tokens[position];
  const fail = (message) => {
    const error = new Error(message);
    error.formulaRefusal = true;
    throw error;
  };
  const missingAfter = () => (position === 0
    ? "Start with amount or a number."
    : `Something is missing after "${tokens[position - 1].text}".`);

  const primary = (depth) => {
    const token = peek();
    if (!token) fail(`The formula ends too early. ${missingAfter()}`);
    if (token.type === "NUMBER") {
      position += 1;
      const value = Number(token.text);
      if (peek()?.type === "PERCENT") {
        position += 1;
        return { kind: "number", value: value / 100 };
      }
      return { kind: "number", value };
    }
    if (token.type === "AMOUNT") {
      position += 1;
      if (peek()?.type === "PERCENT") fail("Use % only right after a number, like 2%.");
      return { kind: "amount" };
    }
    if (token.type === "LPAREN") {
      if (depth >= FORMULA_MAX_DEPTH) fail("The formula has too many brackets.");
      position += 1;
      const inner = expression(depth + 1);
      if (peek()?.type !== "RPAREN") fail("A bracket ( is not closed.");
      position += 1;
      return inner;
    }
    if (token.type === "PERCENT") fail("Use % only right after a number, like 2%.");
    if (token.type === "RPAREN") fail(position === 0 ? "There is a ) without a matching (." : missingAfter());
    return fail(missingAfter());
  };

  const unary = (depth) => {
    const token = peek();
    if (token && (token.type === "PLUS" || token.type === "MINUS")) {
      if (depth >= FORMULA_MAX_DEPTH) fail("The formula has too many signs in a row.");
      position += 1;
      const operand = unary(depth + 1);
      return token.type === "MINUS" ? { kind: "negate", operand } : operand;
    }
    return primary(depth);
  };

  const term = (depth) => {
    let left = unary(depth);
    for (;;) {
      const token = peek();
      if (token && (token.type === "MUL" || token.type === "DIV")) {
        position += 1;
        left = { kind: token.type === "MUL" ? "multiply" : "divide", left, right: unary(depth) };
        continue;
      }
      if (token && (token.type === "NUMBER" || token.type === "AMOUNT" || token.type === "LPAREN")) {
        fail("Put × between two parts, like 105 × amount.");
      }
      return left;
    }
  };

  const expression = (depth) => {
    let left = term(depth);
    for (;;) {
      const token = peek();
      if (!token || (token.type !== "PLUS" && token.type !== "MINUS")) return left;
      position += 1;
      left = { kind: token.type === "PLUS" ? "add" : "subtract", left, right: term(depth) };
    }
  };

  try {
    const tree = expression(0);
    const rest = peek();
    if (rest) {
      if (rest.type === "RPAREN") return { error: "There is a ) without a matching (." };
      if (rest.type === "PERCENT") return { error: "Use % only right after a number, like 2%." };
      return { error: `"${rest.text}" is in the wrong place.` };
    }
    return { tree };
  } catch (error) {
    if (error && error.formulaRefusal) return { error: error.message };
    throw error;
  }
};

/** The tokens written back the one way the app shows them: `amount × 105 / 107`. */
const normalizeFormulaTokens = (tokens) => {
  let text = "";
  tokens.forEach((token, index) => {
    const previous = tokens[index - 1];
    const isSign = token.type === "PLUS" || token.type === "MINUS";
    const leading = !previous || ["PLUS", "MINUS", "MUL", "DIV", "LPAREN"].includes(previous.type);
    if (token.type === "NUMBER") text += String(Number(token.text));
    else if ((isSign && !leading) || token.type === "MUL" || token.type === "DIV") text += ` ${token.text} `;
    else text += token.text;
  });
  return text.trim();
};

/** The tree's value for `amount`, or `{ error }` (dividing by zero, or a number too big to keep). */
const evaluateFormulaTree = (tree, amount) => {
  const visit = (node) => {
    switch (node.kind) {
      case "number":
        return node.value;
      case "amount":
        return amount;
      case "negate":
        return -visit(node.operand);
      case "add":
        return visit(node.left) + visit(node.right);
      case "subtract":
        return visit(node.left) - visit(node.right);
      case "multiply":
        return visit(node.left) * visit(node.right);
      case "divide": {
        const left = visit(node.left);
        const right = visit(node.right);
        if (right === 0) {
          const error = new Error("The formula divides by zero.");
          error.formulaRefusal = true;
          throw error;
        }
        return left / right;
      }
      default:
        throw new Error(`Unknown formula node ${node.kind}`);
    }
  };
  try {
    const value = visit(tree);
    if (!Number.isFinite(value)) return { error: "The formula gives a number too big to use." };
    return { value };
  } catch (error) {
    if (error && error.formulaRefusal) return { error: error.message };
    throw error;
  }
};

const mentionsAmount = (tree) => {
  if (!tree) return false;
  if (tree.kind === "amount") return true;
  return mentionsAmount(tree.operand) || mentionsAmount(tree.left) || mentionsAmount(tree.right);
};

/** True when there is no formula: null, undefined, or only spaces. Such a slab uses its percent. */
const isBlankRebateFormula = (text) => text === null || text === undefined || String(text).trim() === "";

/**
 * Read a formula. `{ ok, error, normalized, tree, empty }`: `normalized` is the formula written the
 * app's way (`amount × 105 / 107`), `error` a plain sentence. A blank text is `{ ok: false, empty: true }`.
 */
const parseRebateFormula = (text) => {
  if (isBlankRebateFormula(text)) return formulaFailure("Type a formula, like amount × 105 / 107.", { empty: true });
  const source = String(text).trim();
  if (source.length > FORMULA_MAX_LENGTH) return formulaFailure(`Keep the formula under ${FORMULA_MAX_LENGTH} characters.`);
  const lexed = tokenizeFormula(source);
  if (lexed.error) return formulaFailure(lexed.error);
  const parsed = parseFormulaTokens(lexed.tokens);
  if (parsed.error) return formulaFailure(parsed.error);
  if (!mentionsAmount(parsed.tree)) {
    return formulaFailure("Use the word amount for the bill, like amount × 105 / 107.");
  }
  return { ok: true, error: "", normalized: normalizeFormulaTokens(lexed.tokens), tree: parsed.tree, empty: false };
};

/**
 * What the formula says is paid on `amount`, and the rebate that leaves.
 * `{ ok, error, normalized, payable, rebate }`; on failure `payable` and `rebate` are NaN, never 0.
 */
const evaluateRebateFormula = (text, amount) => {
  const parsed = parseRebateFormula(text);
  const failed = (error) => ({ ok: false, error, normalized: parsed.normalized || "", payable: Number.NaN, rebate: Number.NaN });
  if (!parsed.ok) return failed(parsed.error);
  const bill = Number(amount);
  if (amount === null || amount === undefined || amount === "" || !Number.isFinite(bill)) return failed("There is no bill amount to work on.");
  const result = evaluateFormulaTree(parsed.tree, bill);
  if (result.error) return failed(result.error);
  const payable = roundFormulaMoney(result.value);
  return { ok: true, error: "", normalized: parsed.normalized, payable, rebate: roundFormulaMoney(bill - payable) };
};

/** What is paid on `amount` (rounded to the paisa), or NaN when the formula cannot be worked out. */
const payableByFormula = (text, amount) => evaluateRebateFormula(text, amount).payable;

/** round2(amount - what is paid), or NaN when the formula cannot be worked out. */
const rebateByFormula = (text, amount) => evaluateRebateFormula(text, amount).rebate;

/**
 * The check made before a formula is saved: it reads, it uses `amount`, and on each of the check
 * bills it gives a payment between ₹0 and the bill. `{ ok, error, normalized }`.
 */
const validateRebateFormula = (text) => {
  const parsed = parseRebateFormula(text);
  if (!parsed.ok) return { ok: false, error: parsed.error, normalized: "", empty: parsed.empty === true };
  for (const amount of REBATE_FORMULA_CHECK_AMOUNTS) {
    const result = evaluateRebateFormula(text, amount);
    if (!result.ok) return { ok: false, error: result.error, normalized: parsed.normalized, empty: false };
    if (result.payable < 0) {
      return {
        ok: false,
        error: `On a ${formulaRupees(amount)} bill this gives ${formulaRupees(result.payable)} to pay. It must give what you pay, from ₹0 up to the bill.`,
        normalized: parsed.normalized,
        empty: false,
      };
    }
    if (result.payable > amount) {
      return {
        ok: false,
        error: `On a ${formulaRupees(amount)} bill this gives ${formulaRupees(result.payable)} to pay, more than the bill. It must give what you pay after the rebate.`,
        normalized: parsed.normalized,
        empty: false,
      };
    }
  }
  return { ok: true, error: "", normalized: parsed.normalized, empty: false };
};

/**
 * Short words for a label: `× 105 / 107` for `amount × 105 / 107` ("Rebate (× 105 / 107)"), the
 * whole formula when it does not start with `amount ×` or `amount /`. "" for a blank or unreadable one.
 */
const rebateFormulaLabel = (text) => {
  const parsed = parseRebateFormula(text);
  if (!parsed.ok) return "";
  return /^amount [×/] /.test(parsed.normalized) ? parsed.normalized.slice("amount ".length) : parsed.normalized;
};

/**
 * The live line under a slab's formula box: "₹10,700 → pay ₹10,500, rebate ₹200", the reason it
 * cannot be used, or "Uses the % above." when the box is empty. `{ text, isError, empty }`.
 */
const rebateFormulaPreview = (text, amount = REBATE_FORMULA_PREVIEW_AMOUNT) => {
  if (isBlankRebateFormula(text)) return { text: "Uses the % above.", isError: false, empty: true };
  const checked = validateRebateFormula(text);
  if (!checked.ok) return { text: checked.error, isError: true, empty: false };
  const result = evaluateRebateFormula(text, amount);
  if (!result.ok) return { text: result.error, isError: true, empty: false };
  return {
    text: `${formulaRupees(amount)} → pay ${formulaRupees(result.payable)}, rebate ${formulaRupees(result.rebate)}`,
    isError: false,
    empty: false,
  };
};

// ---- MIRROR END

module.exports = {
  FORMULA_MAX_LENGTH,
  REBATE_FORMULA_PREVIEW_AMOUNT,
  REBATE_FORMULA_CHECK_AMOUNTS,
  isBlankRebateFormula,
  parseRebateFormula,
  evaluateRebateFormula,
  payableByFormula,
  rebateByFormula,
  validateRebateFormula,
  rebateFormulaLabel,
  rebateFormulaPreview,
  formulaRupees,
};
