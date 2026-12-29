/**
 * The words a failed request is allowed to put on the screen.
 *
 * 29 Dec 2026: saving a customer from the till showed the counter a page of markup --
 * `<!DOCTYPE html> ... <pre>Cannot POST /pos/customers</pre>` -- because the only rule was "if the
 * server sent a string, print the string". Express answers an unknown route with an HTML page, and
 * an unknown route is exactly what a cloud running an older build than the app has.
 *
 * So a server's own words are still trusted, but only when they are words: a JSON `message` or
 * `error`, or a short plain-text line. A page of markup is not a sentence, and neither is a
 * thousand characters of stack trace. What a person needs then is what it means for them -- the
 * two halves are out of step and nothing was saved -- which is what this says instead.
 */

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

/** The most of a server's own line worth showing. Past this it is a dump, not a message. */
const MAX_SERVER_WORDS = 300;

/** Does this body look like a page rather than a sentence? */
export const looksLikeMarkup = (value) => {
  const body = text(value);
  if (!body) return false;
  if (/^<!doctype\s|^<\?xml|^<html[\s>]/i.test(body)) return true;
  // A route-not-found page is the common case and sometimes arrives without its doctype.
  return /<\/?(html|head|body|pre|title)\b/i.test(body);
};

export const CLOUD_OLDER_THAN_APP = "This computer is asking the cloud for something it does not have yet, so the cloud is running an older version. Nothing was saved. Tell the office to update the cloud, then try again.";

/** What to say when the answer was a page. A 404 page has a cause worth naming. */
export const markupAnswerWords = (status) => {
  const code = Number(status);
  if (code === 404 || code === 405) return CLOUD_OLDER_THAN_APP;
  return `The server answered with an error page${Number.isFinite(code) && code > 0 ? ` (HTTP ${code})` : ""}, not a result, so nothing was saved.`;
};

/**
 * The server's own explanation for a failed request, or "" when it gave none worth showing.
 *
 * @param {*} error an axios error, or anything else
 * @returns {string}
 */
export const serverRefusalWords = (error) => {
  const response = error && typeof error === "object" ? error.response : null;
  const data = response && typeof response === "object" ? response.data : undefined;
  if (data && typeof data === "object") {
    const words = text(data.message) || text(data.error);
    return words.slice(0, MAX_SERVER_WORDS);
  }
  if (typeof data === "string") {
    const body = text(data);
    if (!body) return "";
    if (looksLikeMarkup(body)) return markupAnswerWords(response?.status);
    // A plain-text answer: its first line, and only as much of it as is a message.
    return body.split("\n")[0].trim().slice(0, MAX_SERVER_WORDS);
  }
  // No body at all. A status on its own still tells the person something true.
  const status = Number(response?.status);
  if (status === 404 || status === 405) return CLOUD_OLDER_THAN_APP;
  return "";
};

/** The code a page-shaped answer is given, so a screen can tell this apart from a real refusal. */
export const CLOUD_ROUTE_UNKNOWN = "CLOUD_ROUTE_UNKNOWN";
export const SERVER_PAGE_ANSWER = "SERVER_PAGE_ANSWER";

/**
 * A JSON body to put in place of a page, so that every screen -- not only the ones that go
 * through `noticeFromResult` -- reads a sentence where it looks for `data.message`.
 *
 * Returns null when the answer was not a page and should be left exactly as it came.
 */
export const plainServerPayload = (error) => {
  const response = error && typeof error === "object" ? error.response : null;
  const data = response && typeof response === "object" ? response.data : undefined;
  if (typeof data !== "string" || !looksLikeMarkup(data)) return null;
  const status = Number(response?.status);
  return {
    code: status === 404 || status === 405 ? CLOUD_ROUTE_UNKNOWN : SERVER_PAGE_ANSWER,
    message: markupAnswerWords(status),
  };
};
