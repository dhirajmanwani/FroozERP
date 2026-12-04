import assert from "node:assert/strict";
import test from "node:test";
import { WHATSAPP_OPENED, describeChatHandoff, initialWhatsappSelection } from "./whatsappHandoff.js";

test("a bill's single customer with a number is preselected", () => {
  const picked = initialWhatsappSelection([{ key: "customer-1-98", phoneNumber: "9876543210", optIn: true }]);
  assert.deepEqual([...picked], ["customer-1-98"]);
});

test("nothing is preselected for several names, no number, or an opted-out customer", () => {
  assert.equal(initialWhatsappSelection([{ key: "a", phoneNumber: "1" }, { key: "b", phoneNumber: "2" }]).size, 0);
  assert.equal(initialWhatsappSelection([{ key: "a", phoneNumber: "" }]).size, 0);
  assert.equal(initialWhatsappSelection([{ key: "a", phoneNumber: "9876543210", optIn: false }]).size, 0);
  assert.equal(initialWhatsappSelection(null).size, 0);
});

test("the hand-off message claims only what happened", () => {
  const ok = describeChatHandoff({ opened: WHATSAPP_OPENED.APP, copied: true, name: "Ramesh", fileName: "Bill.pdf" });
  assert.equal(ok.tone, "ok");
  assert.match(ok.text, /chat with Ramesh/);
  assert.match(ok.text, /Ctrl\+V/);
  const notCopied = describeChatHandoff({ opened: WHATSAPP_OPENED.APP, copied: false, fileName: "Bill.pdf" });
  assert.equal(notCopied.tone, "warning");
  assert.doesNotMatch(notCopied.text, /Ctrl\+V/);
  assert.match(notCopied.text, /Bill\.pdf/);
  const browser = describeChatHandoff({ opened: WHATSAPP_OPENED.BROWSER, copied: true });
  assert.match(browser.text, /browser/);
  const failed = describeChatHandoff({ opened: "", copied: false, fileName: "Bill.pdf", error: "no app" });
  assert.equal(failed.tone, "error");
  assert.match(failed.text, /no app/);
  assert.match(describeChatHandoff({ opened: "app", copied: true, others: 2 }).text, /other 2/);
});

const appSource = (await import("node:fs")).readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
const rust = (await import("node:fs")).readFileSync(new URL("../../../src-tauri/src/lib.rs", import.meta.url), "utf8");

test("the send window hands off to WhatsApp Desktop only in the Windows app, and only as a fallback", () => {
  const start = appSource.indexOf("const handOffToWhatsappDesktop = async (pdfResult, fileName) => {");
  assert.ok(start > 0);
  const body = appSource.slice(start, appSource.indexOf("const send = async () => {", start));
  assert.match(body, /if \(!isDesktopShell\(\) \|\| MOBILE_SHELL \|\| !pdfResult\?\.blob\) return false;/);
  assert.match(body, /invokeTauriCommand\("copy_file_to_clipboard"/);
  assert.match(body, /invokeTauriCommand\("open_whatsapp_chat", \{ phone, text: caption \|\| "" \}\)/);
  // The Business API is still tried first unless this computer knows it is off (4 Dec 2026): then
  // the hand-off comes first and the cloud only gets the log line, without the PDF.
  const send = appSource.slice(appSource.indexOf("const send = async () => {", start), appSource.indexOf("return (", start));
  const fastRoute = send.indexOf("=== WHATSAPP_ROUTE.HANDOFF)");
  const firstHandoff = send.indexOf("handOffToWhatsappDesktop(");
  const upload = send.indexOf("/api/whatsapp/send-document");
  assert.ok(fastRoute > 0 && fastRoute < firstHandoff, "the early hand-off only on the known-off route");
  assert.ok(firstHandoff < upload && upload < send.indexOf("handOffToWhatsappDesktop(", firstHandoff + 1), "otherwise the API first, the hand-off as its fallback");
  const log = appSource.slice(appSource.indexOf("const logWhatsappHandoff = ", start), appSource.indexOf("const send = async () => {", start));
  assert.doesNotMatch(log, /pdfBase64/, "the log line never carries the PDF");
  assert.match(appSource, /useState\(\(\) => initialWhatsappSelection\(recipients\)\)/);
});

test("the Rust commands exist, are registered, and only ever build WhatsApp links from checked input", () => {
  for (const command of ["open_whatsapp_group", "open_whatsapp_chat", "copy_file_to_clipboard"]) {
    assert.match(rust, new RegExp(`fn ${command}\\(`));
    assert.match(rust, new RegExp(`\\n\\s+${command},\\n`), `${command} must be in generate_handler!`);
  }
  assert.match(rust, /whatsapp_invite_code_is_valid\(code\)/);
  assert.match(rust, /whatsapp_phone_is_valid\(phone\)/);
  assert.match(rust, /"whatsapp:\/\/chat\/\?code=\{\}"/);
  assert.match(rust, /"whatsapp:\/\/send\?phone=\{\}&text=\{\}"/);
});

test("the fast route: straight to WhatsApp Desktop only when the API is known to be off", async () => {
  const {
    WHATSAPP_ROUTE, chooseWhatsappRoute, forgetWhatsappApi, knownWhatsappApiReady, rememberWhatsappApi,
    shouldAutoSendWhatsapp, whatsappApiReadyFromSettings,
  } = await import("./whatsappHandoff.js");
  assert.equal(whatsappApiReadyFromSettings({ enabled: false, phone_number_id: "", access_token_configured: false }), null, "defaults are not the shop's settings");
  assert.equal(whatsappApiReadyFromSettings({ enabled: false, updated_at: "" }), false);
  assert.equal(whatsappApiReadyFromSettings({ enabled: true, phone_number_id: "123", access_token_configured: true, updated_at: "x" }), true);
  assert.equal(whatsappApiReadyFromSettings({ enabled: true, phone_number_id: "", access_token_configured: true, updated_at: "x" }), false);

  const store = new Map();
  const storage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) };
  forgetWhatsappApi();
  assert.equal(knownWhatsappApiReady(storage), null);
  rememberWhatsappApi(undefined, storage);
  assert.equal(knownWhatsappApiReady(storage), null, "nothing learnt, nothing remembered");
  rememberWhatsappApi(false, storage);
  assert.equal(knownWhatsappApiReady(storage), false);
  forgetWhatsappApi();
  assert.equal(knownWhatsappApiReady(storage), false, "kept on this computer across a restart");
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  forgetWhatsappApi();
  assert.equal(knownWhatsappApiReady(broken), null, "unreadable storage: not known");
  rememberWhatsappApi(true, broken);
  assert.equal(knownWhatsappApiReady(broken), true);

  assert.equal(chooseWhatsappRoute({ desktop: true, apiReady: false }), WHATSAPP_ROUTE.HANDOFF);
  assert.equal(chooseWhatsappRoute({ desktop: true, apiReady: null }), WHATSAPP_ROUTE.SERVER, "unknown: ask the cloud as before");
  assert.equal(chooseWhatsappRoute({ desktop: true, apiReady: true }), WHATSAPP_ROUTE.SERVER);
  assert.equal(chooseWhatsappRoute({ desktop: false, apiReady: false }), WHATSAPP_ROUTE.SERVER, "the browser has no hand-off");

  assert.equal(shouldAutoSendWhatsapp({ autoSend: true, route: WHATSAPP_ROUTE.HANDOFF, selectedCount: 1 }), true);
  assert.equal(shouldAutoSendWhatsapp({ autoSend: true, route: WHATSAPP_ROUTE.SERVER, selectedCount: 1 }), false, "the API never sends without the button");
  assert.equal(shouldAutoSendWhatsapp({ autoSend: true, route: WHATSAPP_ROUTE.HANDOFF, selectedCount: 0 }), false, "no number: wait for one");
  assert.equal(shouldAutoSendWhatsapp({ autoSend: false, route: WHATSAPP_ROUTE.HANDOFF, selectedCount: 1 }), false);
  forgetWhatsappApi();
  const { logRefusalMeansApiOn } = await import("./whatsappHandoff.js");
  assert.equal(logRefusalMeansApiOn(400, "PDF document data is required."), true);
  assert.equal(logRefusalMeansApiOn(400, "Select at least one WhatsApp number."), false);
  assert.equal(logRefusalMeansApiOn(500, "PDF document data is required."), false);
});
