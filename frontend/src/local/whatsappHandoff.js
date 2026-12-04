/**
 * Handing a document to WhatsApp Desktop from the counter app (3 Oct 2026).
 *
 * The owner asked for "Send on WhatsApp" to open his WhatsApp straight on the customer's chat.
 * When the shop's WhatsApp Business API is not set up (or refuses), the app now: puts the bill's
 * PDF on the Windows clipboard as a file, opens WhatsApp on that customer's chat with the message
 * typed in, and tells the cashier to press Ctrl+V and Enter. WhatsApp lets no app press Send, so
 * that last step stays a person's.
 *
 * Only the wording and the choice of who is preselected live here; the clipboard and the opening
 * are Tauri commands (`copy_file_to_clipboard`, `open_whatsapp_chat`) in src-tauri/src/lib.rs.
 */

export const WHATSAPP_OPENED = Object.freeze({ APP: "app", BROWSER: "browser" });

/**
 * The recipients ticked when the send window opens. A bill or receipt carries its one customer, and
 * making the cashier tick the only name on the list was a click that did nothing but slow the
 * counter down. With several names, or a name without a usable number, nothing is preselected.
 */
export const initialWhatsappSelection = (recipients) => {
  const list = Array.isArray(recipients) ? recipients : [];
  if (list.length !== 1) return new Set();
  const [only] = list;
  const hasNumber = String(only?.phoneNumber || only?.whatsappNumber || only?.mobileNumber || "").trim() !== "";
  return hasNumber && only?.optIn !== false && typeof only?.key === "string" ? new Set([only.key]) : new Set();
};

/**
 * What the cashier reads after the hand-off. `opened` is what `open_whatsapp_chat` returned ("app",
 * "browser") or "" when it failed; `copied` is whether the PDF reached the clipboard. Only what
 * actually happened is claimed.
 */
export const describeChatHandoff = ({ opened = "", copied = false, fileName = "", name = "", error = "", others = 0 } = {}) => {
  const who = String(name || "").trim() || "the customer";
  const attach = copied
    ? "The PDF is copied: press Ctrl+V, then Enter."
    : `The PDF could not be copied, so it was saved as ${fileName}. Attach it, then Send.`;
  const rest = others > 0 ? ` Only the first number was opened; send to the other ${others} the same way.` : "";
  if (opened === WHATSAPP_OPENED.APP) {
    return { tone: copied ? "ok" : "warning", text: `WhatsApp is opening the chat with ${who}. ${attach}${rest}` };
  }
  if (opened === WHATSAPP_OPENED.BROWSER) {
    return { tone: "warning", text: `WhatsApp Desktop did not open, so the chat with ${who} is opening in the browser. ${attach}${rest}` };
  }
  return {
    tone: "error",
    text: `WhatsApp could not be opened${error ? `: ${error}` : ""}. ${copied ? "The PDF is copied; open the chat yourself and press Ctrl+V." : `The PDF was saved as ${fileName}.`}`,
  };
};

/**
 * The fast way to WhatsApp (4 Dec 2026). The owner: "whatsapp ka receipt banne me bht slow chlta
 * he ... seconds me hojana chahiye".
 *
 * Every send used to upload the whole PDF to the cloud first, only for the cloud to answer "the
 * WhatsApp Business API is not set up" before the counter app did the hand-off it was always going
 * to do. That upload, over the shop's internet and to a server that may be waking up, was most of
 * the wait. Now the counter app knows whether the API is set up (from the shop's settings, or from
 * the cloud's last answer) and, when it is not, goes straight to WhatsApp Desktop. The cloud is
 * still told, after the fact and without the PDF, so the WhatsApp log keeps every send.
 */
export const WHATSAPP_ROUTE = Object.freeze({ HANDOFF: "HANDOFF", SERVER: "SERVER" });

/**
 * Whether the shop's settings say the WhatsApp Business API is set up: true, false, or null when
 * these are not settings that arrived from the shop (the built-in defaults carry no `updated_at`).
 */
export const whatsappApiReadyFromSettings = (settings) => {
  if (!settings || typeof settings !== "object" || !Object.prototype.hasOwnProperty.call(settings, "updated_at")) return null;
  return settings.enabled === true
    && String(settings.phone_number_id || "").trim() !== ""
    && settings.access_token_configured === true;
};

/**
 * What was learnt is also kept on this computer, because the counter app's settings come from its
 * offline snapshot, which does not carry the WhatsApp settings: without this, the first bill after
 * every restart would wait on the cloud again. Storage that cannot be read just means "not known".
 */
export const WHATSAPP_API_STORAGE_KEY = "froozerp_whatsapp_api_ready";
const defaultStorage = () => {
  try { return globalThis.localStorage || null; } catch { return null; }
};
let knownApiReady = null;
/** Remember what was learnt (true or false); anything else leaves it as it was. */
export const rememberWhatsappApi = (ready, storage = defaultStorage()) => {
  if (ready !== true && ready !== false) return;
  knownApiReady = ready;
  try { storage?.setItem(WHATSAPP_API_STORAGE_KEY, ready ? "on" : "off"); } catch { /* this visit only */ }
};
/** What this app last learnt: true, false, or null when it does not know yet. */
export const knownWhatsappApiReady = (storage = defaultStorage()) => {
  if (knownApiReady !== null) return knownApiReady;
  try {
    const saved = storage?.getItem(WHATSAPP_API_STORAGE_KEY);
    if (saved === "on") return true;
    if (saved === "off") return false;
  } catch { /* not known */ }
  return null;
};
/** For tests. */
export const forgetWhatsappApi = () => { knownApiReady = null; };

/**
 * The after-the-fact log request carries no PDF. If the API was switched on since this computer
 * last heard, the cloud refuses it for exactly that reason, which is how this computer learns the
 * API is on: the next send goes through the cloud again.
 */
export const logRefusalMeansApiOn = (status, message) => status === 400 && /PDF document data is required/i.test(String(message || ""));

/**
 * Which way a send goes. Straight to WhatsApp Desktop only in the Windows app and only when the API
 * is known to be off; unknown or on, the cloud is asked first, as before.
 */
export const chooseWhatsappRoute = ({ desktop = false, apiReady = null } = {}) => (
  desktop === true && apiReady === false ? WHATSAPP_ROUTE.HANDOFF : WHATSAPP_ROUTE.SERVER
);

/**
 * "Send on WhatsApp" on a bill whose one customer has a number needs no second click: the chat
 * opens at once. Only on the hand-off route, where the last step (Enter in WhatsApp) is still the
 * cashier's; a send through the API always waits for the Send button.
 */
export const shouldAutoSendWhatsapp = ({ route, selectedCount = 0, autoSend = false } = {}) => (
  autoSend === true && route === WHATSAPP_ROUTE.HANDOFF && selectedCount === 1
);
