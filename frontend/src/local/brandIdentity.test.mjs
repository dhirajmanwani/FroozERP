import test from "node:test";
import assert from "node:assert/strict";

import {
  BRAND_IDENTITY_STORAGE_KEY,
  BRAND_LOGO_EDGE,
  DEFAULT_BRAND_IDENTITY,
  DEFAULT_INVOICE_FOOTER,
  LEGACY_DEFAULT_BRAND_NAME,
  LEGACY_DEFAULT_BUSINESS_NAME,
  LEGACY_DEFAULT_INVOICE_FOOTER,
  checkBrandLogo,
  createBrandIdentityStore,
  displayBusinessName,
  displayInvoiceFooter,
  hasUnusableLogo,
  readCachedBrandIdentity,
  resolveBrandIdentity,
  shrinkBrandLogo,
  uploadedLogo,
} from "./brandIdentity.js";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const memoryStorage = () => {
  const map = new Map();
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  };
};

test("the big line is the business name and the small line brand - by company", () => {
  assert.deepEqual(resolveBrandIdentity({ business_name: " Frooz ", brand_name: "Feel the Freakin' Frooz", company_name: "SRT Company" }), {
    title: "Frooz",
    tagline: "Feel the Freakin' Frooz - by SRT Company",
    logo: null,
  });
});

test("blank fields fall back without printing empty separators", () => {
  assert.deepEqual(resolveBrandIdentity({}), { title: "THE PEP", tagline: "", logo: null });
  assert.equal(resolveBrandIdentity({ business_name: "Frooz", company_name: "SRT" }).tagline, "SRT");
  assert.equal(resolveBrandIdentity({ business_name: "Frooz", brand_name: "Fresh" }).tagline, "Fresh");
  assert.equal(resolveBrandIdentity(null).title, "THE PEP");
});

test("a brand name that repeats the business name is not printed twice", () => {
  assert.equal(resolveBrandIdentity({ business_name: "Frooz", brand_name: "FROOZ", company_name: "SRT" }).tagline, "SRT");
});

test("only an uploaded picture is ever drawn, never a web address or a path", () => {
  assert.equal(resolveBrandIdentity({ logo_url: PNG }).logo, PNG);
  for (const value of ["https://example.com/logo.png", "C:\\logo.png", "/branding/x.png", "data:image/svg+xml;base64,PHN2Zz4=", "", null]) {
    assert.equal(resolveBrandIdentity({ logo_url: value }).logo, null, String(value));
    assert.equal(uploadedLogo(value), null, String(value));
  }
});

test("an old typed path is reported as unusable, an empty field is not", () => {
  assert.equal(hasUnusableLogo({ logo_url: "/logo.png" }), true);
  assert.equal(hasUnusableLogo({ logo_url: PNG }), false);
  assert.equal(hasUnusableLogo({ logo_url: "" }), false);
  assert.equal(hasUnusableLogo({}), false);
});

test("the store starts from what this computer remembers, else the Frooz default", () => {
  assert.equal(readCachedBrandIdentity(memoryStorage()), DEFAULT_BRAND_IDENTITY);
  assert.equal(readCachedBrandIdentity(null), DEFAULT_BRAND_IDENTITY);
  const broken = { getItem: () => { throw new Error("blocked"); } };
  assert.equal(readCachedBrandIdentity(broken), DEFAULT_BRAND_IDENTITY);
  const corrupt = memoryStorage();
  corrupt.setItem(BRAND_IDENTITY_STORAGE_KEY, "{not json");
  assert.equal(readCachedBrandIdentity(corrupt), DEFAULT_BRAND_IDENTITY);

  const storage = memoryStorage();
  storage.setItem(BRAND_IDENTITY_STORAGE_KEY, JSON.stringify({ title: "Frooz", tagline: "SRT", logo: PNG }));
  assert.deepEqual(createBrandIdentityStore(storage).getSnapshot(), { title: "Frooz", tagline: "SRT", logo: PNG });
});

test("setting a new identity notifies listeners once and remembers it", () => {
  const storage = memoryStorage();
  const store = createBrandIdentityStore(storage);
  let calls = 0;
  const unsubscribe = store.subscribe(() => { calls += 1; });
  store.set(resolveBrandIdentity({ business_name: "Frooz", logo_url: PNG }));
  store.set(resolveBrandIdentity({ business_name: "Frooz", logo_url: PNG }));
  assert.equal(calls, 1);
  assert.equal(store.getSnapshot().title, "Frooz");
  assert.equal(JSON.parse(storage.map.get(BRAND_IDENTITY_STORAGE_KEY)).logo, PNG);
  unsubscribe();
  store.set({ title: "Other", tagline: "", logo: null });
  assert.equal(calls, 1);
});

test("a store whose storage refuses writes still updates the screen", () => {
  const store = createBrandIdentityStore({ getItem: () => null, setItem: () => { throw new Error("full"); } });
  store.set({ title: "Frooz", tagline: "", logo: null });
  assert.equal(store.getSnapshot().title, "Frooz");
});

const fakeTools = ({ width = 1000, height = 500, pngBytes = 1000, webpBytes = 1000, webpSupported = true, failOpen = false } = {}) => {
  const log = { drawn: null, asked: [] };
  const urlOf = (type, bytes) => `data:${type};base64,${"A".repeat(Math.ceil(bytes / 3) * 4)}`;
  return {
    log,
    tools: {
      createImageBitmap: async () => {
        if (failOpen) throw new Error("bad");
        return { width, height, close: () => {} };
      },
      createCanvas: (w, h) => ({
        width: w,
        height: h,
        getContext: () => ({ clearRect: () => {}, drawImage: (_bitmap, _x, _y, dw, dh) => { log.drawn = [dw, dh]; } }),
        toDataURL: (type, quality) => {
          log.asked.push([type, quality]);
          if (type === "image/webp") return webpSupported ? urlOf("image/webp", webpBytes) : urlOf("image/png", pngBytes);
          return urlOf("image/png", pngBytes);
        },
      }),
    },
  };
};

test("a logo is shrunk to the edge and kept as PNG when small enough", async () => {
  const { tools, log } = fakeTools();
  const dataUrl = await shrinkBrandLogo({}, tools);
  assert.deepEqual(log.drawn, [BRAND_LOGO_EDGE, BRAND_LOGO_EDGE / 2]);
  assert.match(dataUrl, /^data:image\/png;base64,/);
  assert.deepEqual(log.asked, [["image/png", undefined]]);
});

test("a heavy PNG falls back to WebP, which keeps transparency", async () => {
  const { tools } = fakeTools({ pngBytes: 150 * 1024, webpBytes: 20 * 1024 });
  assert.match(await shrinkBrandLogo({}, tools), /^data:image\/webp;base64,/);
});

test("without a WebP encoder the PNG is kept", async () => {
  const { tools } = fakeTools({ pngBytes: 150 * 1024, webpSupported: false });
  assert.match(await shrinkBrandLogo({}, tools), /^data:image\/png;base64,/);
});

test("an unreadable file says so in a sentence", async () => {
  const { tools } = fakeTools({ failOpen: true });
  await assert.rejects(shrinkBrandLogo({}, tools), /could not be opened as a picture/);
});

test("checkBrandLogo mirrors the server's 200 KB limit", () => {
  assert.equal(checkBrandLogo(PNG).ok, true);
  assert.equal(checkBrandLogo("").ok, false);
  assert.equal(checkBrandLogo("https://x/y.png").ok, false);
  const big = `data:image/png;base64,${"A".repeat(Math.ceil((201 * 1024) / 3) * 4)}`;
  assert.match(checkBrandLogo(big).message, /200 KB/);
});

test("an untouched seeded settings row is shown as THE PEP, never the old default name", () => {
  const seeded = {
    business_name: LEGACY_DEFAULT_BUSINESS_NAME,
    brand_name: LEGACY_DEFAULT_BRAND_NAME,
    company_name: "SRT Company",
    invoice_footer_text: LEGACY_DEFAULT_INVOICE_FOOTER,
  };
  assert.deepEqual(resolveBrandIdentity(seeded), { title: "THE PEP", tagline: "Pulp Eat Up. - by SRT Company", logo: null });
  assert.equal(displayBusinessName(seeded), "THE PEP");
  assert.equal(displayInvoiceFooter(seeded), DEFAULT_INVOICE_FOOTER);
  // The settings themselves are only read, never rewritten.
  assert.equal(seeded.business_name, "FroozERP Retail");
});

test("whatever the owner typed is shown as typed", () => {
  const typed = { business_name: "Sardar Fruits", brand_name: LEGACY_DEFAULT_BRAND_NAME, invoice_footer_text: "Visit again" };
  assert.equal(resolveBrandIdentity(typed).title, "Sardar Fruits");
  assert.equal(resolveBrandIdentity(typed).tagline, LEGACY_DEFAULT_BRAND_NAME);
  assert.equal(displayBusinessName(typed), "Sardar Fruits");
  assert.equal(displayInvoiceFooter(typed), "Visit again");
  assert.equal(displayBusinessName({ business_name: "  " }), "THE PEP");
});

test("the App's pre-load defaults carry THE PEP identity, not the old seeded words", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  const defaults = app.slice(app.indexOf("const defaultBusinessSettings = {"), app.indexOf("const defaultSaleRateSettings"));
  assert.match(defaults, /business_name: "THE PEP"/);
  assert.match(defaults, /brand_name: "Pulp Eat Up\."/);
  assert.doesNotMatch(defaults, /FroozERP Retail|FREAKIN/);
});

// A bill leaves the counter as a raster: html2canvas draws the invoice DOM and jsPDF embeds the
// bitmap, which is what print, Save as PDF and Send on WhatsApp all go through. That rasteriser
// does no layout -- it reads each element's style and paints it -- so `object-fit`, `width: auto`
// against an intrinsic ratio and a percentage height resolved from a content-sized parent are all
// beyond it. It squashed the mark while the box was a fixed 1.6:1, and then, once the box was
// sized by height alone, painted it at the picture's own size: several times too big and clipped.
// The box is therefore given a width in whole pixels by `local/rasterLogoSize.js` and the picture
// simply fills it. Both halves are pinned here, because either alone brings the bug back.
test("the invoice's logo box is sized in pixels and the picture fills it", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../App.css", import.meta.url), "utf8");
  const box = css.match(/\.brand-lockup-invoice \.brand-monogram \{([^}]*)\}/);
  assert.ok(box, "the invoice sizes the logo box in its own rule");
  assert.match(box[1], /aspect-ratio:\s*auto/, "no fixed shape is imposed on it");
  const picture = css.match(/\.brand-lockup-invoice \.brand-monogram img \{([^}]*)\}/);
  assert.ok(picture, "the invoice sizes the picture itself");
  assert.match(picture[1], /width:\s*100%/, "the picture fills the box the pixels gave it");
  assert.match(picture[1], /height:\s*100%/);
  // The screen keeps its fixed box; only the invoice is exempt...
  assert.match(css, /\.brand-monogram\.brand-monogram-wide \{\s*aspect-ratio: 1\.6 \/ 1;/);
  // ...and the exemption has to outscore it. `.brand-monogram.brand-monogram-wide` scores the
  // same as `.brand-lockup-invoice .brand-monogram` and comes later in the file, so without this
  // two-class rule the invoice box kept the screen's 1.6:1 shape and the fix did nothing.
  assert.match(
    css,
    /\.brand-lockup-invoice \.brand-monogram\.brand-monogram-wide \{[^}]*aspect-ratio:\s*auto/,
    "the invoice's exemption outscores the screen's wide box",
  );
});

// The pixels only exist because the picture's own proportions are known, and a picture with no
// width or height on it has none that the rasteriser can read.
test("the bill's logo is sized from the picture, and React asks for that as soon as it loads", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
  assert.match(source, /rasterLogoWidth\(\{/, "the width comes from local/rasterLogoSize.js");
  assert.match(source, /naturalWidth: picture\?\.naturalWidth/, "and from the picture's own size");
  assert.match(source, /picture\.addEventListener\("load", sizeInvoiceLogoBox\)/, "measured once it has loaded");
  assert.match(source, /if \(picture\.complete\) sizeInvoiceLogoBox\(\)/, "and straight away when it already has");
});
