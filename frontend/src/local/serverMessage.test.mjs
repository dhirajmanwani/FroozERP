import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CLOUD_OLDER_THAN_APP,
  CLOUD_ROUTE_UNKNOWN,
  SERVER_PAGE_ANSWER,
  looksLikeMarkup,
  markupAnswerWords,
  plainServerPayload,
  serverRefusalWords,
} from "./serverMessage.js";
import { noticeFromResult } from "./feedback.js";
import { describeLocalServiceFailure } from "./localServiceFailure.js";

/** What Express answers for a route it does not have -- the page the till printed on 29 Dec 2026. */
const EXPRESS_404 = '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot POST /pos/customers</pre>\n</body>\n</html>\n';

const axiosError = (status, data) => Object.assign(new Error("Request failed"), {
  isAxiosError: true,
  response: { status, data },
});

test("a page is recognised as a page, with or without its doctype", () => {
  assert.equal(looksLikeMarkup(EXPRESS_404), true);
  assert.equal(looksLikeMarkup("<pre>Cannot POST /pos/customers</pre>"), true);
  assert.equal(looksLikeMarkup("<html><body>nope</body></html>"), true);
  assert.equal(looksLikeMarkup("Stock is already sold."), false);
  assert.equal(looksLikeMarkup("5 < 6 and 7 > 6"), false);
  assert.equal(looksLikeMarkup(""), false);
  assert.equal(looksLikeMarkup(null), false);
});

test("an unknown route means the cloud is older than the app, and says so", () => {
  const words = serverRefusalWords(axiosError(404, EXPRESS_404));
  assert.equal(words, CLOUD_OLDER_THAN_APP);
  assert.doesNotMatch(words, /[<>]/, "not a scrap of markup reaches the screen");
  assert.match(words, /Nothing was saved/);
  // A method the route does not take is the same story.
  assert.equal(serverRefusalWords(axiosError(405, EXPRESS_404)), CLOUD_OLDER_THAN_APP);
  // And a 404 with no body at all still explains itself.
  assert.equal(serverRefusalWords(axiosError(404, undefined)), CLOUD_OLDER_THAN_APP);
});

test("any other page says what happened, with its status, and never shows the markup", () => {
  const words = serverRefusalWords(axiosError(502, "<html><body><h1>502 Bad Gateway</h1></body></html>"));
  assert.equal(words, markupAnswerWords(502));
  assert.match(words, /error page \(HTTP 502\)/);
  assert.match(words, /nothing was saved/);
  assert.doesNotMatch(words, /[<>]/);
});

test("the server's own words are still the truth when they are words", () => {
  assert.equal(serverRefusalWords(axiosError(400, { message: "Stock is already sold." })), "Stock is already sold.");
  assert.equal(serverRefusalWords(axiosError(400, { error: "Enter a valid mobile number." })), "Enter a valid mobile number.");
  assert.equal(serverRefusalWords(axiosError(409, "This customer already exists.")), "This customer already exists.");
});

test("a dump is cut to a message, never pasted whole onto the screen", () => {
  const stack = `Something broke\n    at one (a.js:1)\n    at two (b.js:2)`;
  assert.equal(serverRefusalWords(axiosError(500, stack)), "Something broke");
  const long = "x".repeat(900);
  assert.equal(serverRefusalWords(axiosError(500, long)).length, 300);
  assert.equal(serverRefusalWords(axiosError(500, { message: long })).length, 300);
});

test("nothing to say stays nothing, so the caller's own words are used", () => {
  assert.equal(serverRefusalWords(axiosError(500, "")), "");
  assert.equal(serverRefusalWords(axiosError(500, {})), "");
  assert.equal(serverRefusalWords(new Error("Network Error")), "");
  assert.equal(serverRefusalWords(null), "");
});

test("the notice a save shows carries the plain sentence, not the page", () => {
  const notice = noticeFromResult(axiosError(404, EXPRESS_404), { failure: "The customer could not be saved." });
  assert.equal(notice.tone, "error");
  assert.equal(notice.text, CLOUD_OLDER_THAN_APP);
  assert.doesNotMatch(notice.text, /DOCTYPE/);
});

test("the local-service message does the same", () => {
  const said = describeLocalServiceFailure(axiosError(404, EXPRESS_404), "The change could not be saved.");
  assert.equal(said, CLOUD_OLDER_THAN_APP);
  assert.doesNotMatch(said, /DOCTYPE/);
  // A server that did explain itself is still quoted.
  assert.equal(describeLocalServiceFailure(axiosError(400, { message: "Lot already closed." }), "fallback"), "Lot already closed.");
});

test("the page is replaced before any screen sees it, so every panel reads a sentence", () => {
  const error = axiosError(404, EXPRESS_404);
  const plain = plainServerPayload(error);
  assert.deepEqual(plain, { code: CLOUD_ROUTE_UNKNOWN, message: CLOUD_OLDER_THAN_APP });
  assert.equal(plainServerPayload(axiosError(502, "<html><body>bad</body></html>")).code, SERVER_PAGE_ANSWER);
  // A real answer is left exactly as it came: the server knows why it refused and this does not.
  assert.equal(plainServerPayload(axiosError(400, { message: "Stock is already sold." })), null);
  assert.equal(plainServerPayload(axiosError(409, "This customer already exists.")), null);
  assert.equal(plainServerPayload(new Error("Network Error")), null);
  assert.equal(plainServerPayload(null), null);
});

test("App mounts that replacement for everyone, signed in or not", () => {
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(app, /const plain = plainServerPayload\(error\);/);
  assert.match(app, /if \(plain && error\?\.response\) error\.response\.data = plain;/);
});
