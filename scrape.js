// Carrefour offers scraper
// Walks every page of a Carrefour offers category and dumps each product to
// JSON, CSV and a self-contained, searchable HTML page.
//
// Usage:
//   node scrape.js                          # default URL, output to ./products.{json,csv,html}
//   node scrape.js <url>                    # custom URL
//   node scrape.js <url> <outputBasename>   # custom URL + custom output prefix
//
// Env:
//   SCRAPE_POSTAL_CODE=NNNNN  postal code whose prices to scrape (required)
//   SCRAPE_STORE_ID=NNNNNN    store to check product availability against
//                             (optional; unset skips the check)
//   SCRAPE_WORKERS=N   concurrent campaign workers in hub mode (default 3)
//   SCRAPE_FORCE=1     re-scrape even if today's result is already cached
//   OUT_DIR=dir        where outputs (and the same-day cache) live (default cwd)
//   SCRAPE_MAX_FAILED_SHARE=0.05  share of campaigns, or of listing pages, a run
//                      may lose and still publish (see assessHealth)
//   SCRAPE_MAX_HIDDEN_SHARE=0.6   share of products the store check may hide
//                      before the check itself is distrusted (see assessHealth)
//   SCRAPE_MAX_UNVERIFIED_SHARE=0.2  share of store checks that may come back
//                      inconclusive (see assessHealth)
//
// Exit status: 0 only when the outputs were written (or today's are reused from
// the cache). A scrape that loses more than those limits, or that carrefour.es
// keeps blocking, exits 1 with a single `fatal: <why>` line last and writes
// nothing, so run.sh never publishes it. A signal exits 128+n at once.
//
// Hub mode (URL ends in /c): discovers every /g campaign and scrapes them in
// parallel. Single mode (/g): walks one listing.

const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());
const fs = require('fs');
const path = require('path');
const { buildAiPayload, renderReport, inferCategory, isVisible, eur, stripAccents, kb } = require('./analyze');

const ORIGIN = 'https://www.carrefour.es';
const DEFAULT_URL = `${ORIGIN}/supermercado/ofertas/cat20968591/c`;
const POSTAL_CODE = process.env.SCRAPE_POSTAL_CODE;
// The promo grids list Carrefour's NATIONAL catalog, but each shopper is pinned
// to one store ("sale point") whose assortment is only a subset. A product in a
// grid but not in the store redirects to its category when opened — the "broken
// links" a shopper hits. We reproduce the target store during link verification
// (see verifyAccessibility) with this cookie so we can drop what they can't open.
// Format: <storeId>||<postal>|<deliveryMode>|<n>, copied from a live session's
// `salepoint` cookie. SCRAPE_STORE_ID picks the store; unset skips the check.
const STORE_ID = process.env.SCRAPE_STORE_ID;
const SALEPOINT = `${STORE_ID}||${POSTAL_CODE}|A_DOMICILIO|0`;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
// One product card in a listing grid — the selector every page-walk step keys on.
const SEL_CARD = '.product-card-list__item';
// A listing with zero results still renders: the app swaps the populated grid
// (`.product-card-list`) for a bare `.product-list` shell with no cards and no
// pagination. It carries no "no results" copy, so this container is the only
// positive signal that the page finished rendering and simply has nothing.
const SEL_EMPTY_LIST = '.product-list';
const PAGE_SIZE = 24;
// carrefour.es never lists past 42 pages × 24 = 1008 results. A bigger listing
// still reports "de 1008 productos" (its facet counts add up to more), and
// Cloudflare answers a listing request at offset >= 1008 with a 403 block page.
// So a total of 1008 means truncated, not complete, and the walk must never ask
// for a page past it.
const MAX_LISTING_RESULTS = 1008;
// Assumed page count when a listing shows no total (the walk stops early anyway
// on the first empty page, and never goes past MAX_LISTING_RESULTS).
const FALLBACK_MAX_PAGES = 27;
const NAV_TIMEOUT_MS = 90_000;
const SELECTOR_TIMEOUT_MS = 30_000;
const HEAD_TIMEOUT_MS = 10_000;
const RETRIES_PER_PAGE = 3;
// Grace period given to the cards once the empty shell has appeared, before a
// listing is believed to be genuinely empty (see waitForListing).
const EMPTY_CONFIRM_MS = 8_000;
const POLITE_DELAY_MS = 800;
const POLITE_JITTER_MS = 600;
const RATE_LIMIT_BACKOFF_MS = 15_000;
// Cloudflare's answer to a client it distrusts: a 403 (or a 503 challenge) whose
// page is the "Just a moment..." / "Attention Required! | Cloudflare"
// interstitial. Every worker backs off for BLOCK_BACKOFF_MS, and once
// MAX_CONSECUTIVE_BLOCKS responses in a row (across all workers) are blocked —
// two rounds of the default 3 workers, so the block outlived a back-off — the
// run aborts. 2026-10-08 instead retried ~960 times into 403s for 45 minutes
// and published with 321 of its 772 pages missing. No other day since
// 2026-10-07 saw a 403.
const BLOCK_BACKOFF_MS = 60_000;
const MAX_CONSECUTIVE_BLOCKS = 6;
const BLOCK_TITLE_RE = /^\s*(just a moment|attention required)/i;
const WORKER_STAGGER_MS = 1500;
const DEFAULT_WORKERS = 3;
const VERIFY_CONCURRENCY = 10;
const VERIFY_CHUNK = 200;
// Category label for products inferCategory can't classify (HTML grouping).
const OTHER_CATEGORY = 'Otros';
// Env knobs (documented in the header).
const ENV_WORKERS = parseInt(process.env.SCRAPE_WORKERS, 10);
const ENV_FORCE = process.env.SCRAPE_FORCE === '1';
const OUT_DIR = process.env.OUT_DIR || process.cwd();
const envShare = (name, fallback) => {
  const v = parseFloat(process.env[name]);
  return v >= 0 && v <= 1 ? v : fallback;
};
// How much a run may lose and still publish. Calibrated on every daily run from
// 2026-10-07 to 2026-12-04 (journal):
// - Campaigns and listing pages (a campaign lost on page 1 counts as one lost
//   page): a normal day loses at most 2 campaigns (worst share 0.7 %, 1 of
//   147) and no page; the two broken days lost 41.6 % of their pages
//   (2026-10-08, HTTP 403) and 61.8 % of their campaigns (2026-10-27, HTTP 503
//   and render timeouts). 5 % sits near the geometric mean of 0.7 % and
//   41.6 %, about 7x clear of each.
// - Hub listings (pass 1 `/g` campaigns and pass 2 promo categories, ~13-20 a
//   day) hold most of the offers but are drowned out in the campaign share by
//   the hundreds of small badge `/s` campaigns, so they are judged on their
//   own. The only one lost on a normal day was a single dead link
//   (`ofertashaloween26/g`, linked after Halloween, never rendering a listing)
//   on 4 days; 2 were lost only on 2026-10-27. So one lost hub listing marks
//   the run incomplete, and a second fails it. Exactly 2 hub listings (the
//   mascotas and parafarmacia promo categories) read empty every day, at most
//   15 % of them; more than a third reading empty means the page layout
//   changed under the scraper, not that the offers ran out.
// - Products: the fewest a day collected was 2,692 (2026-10-14). A floor of
//   1,000 (hub mode; 1 for a single listing) sits well under any day seen,
//   yet catches a scrape that reads (nearly) every listing as empty, which is
//   what a renamed card selector looks like.
// The store check hid 20-36 % of products every day in that window. A
// site-wide redirect (maintenance or consent page) lands every check off /p
// and hides ~100 %, so 60 % leaves room for a real assortment change and
// still catches that. It is judged only over a hub-sized sample: one small
// campaign can genuinely be mostly off one store's shelves (the smallest daily
// run in the window checked 2,692 products).
// An inconclusive store check (no answer, non-200, a block) leaves its product
// shown. A quarter of products is normally hidden, so with 20 % unverified
// about 5 % of the published cards could be dead links: past that, the page is
// closer to the unfiltered national catalogue than to the store's offers.
const HEALTH_LIMITS = {
  maxFailedShare: envShare('SCRAPE_MAX_FAILED_SHARE', 0.05),
  maxFailedHubListings: 1,
  maxEmptyHubShare: 1 / 3,
  minProductsHub: 1000,
  maxHiddenShare: envShare('SCRAPE_MAX_HIDDEN_SHARE', 0.6),
  hiddenMinSample: 500,
  maxUnverifiedShare: envShare('SCRAPE_MAX_UNVERIFIED_SHARE', 0.2),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const politeGap = () => sleep(POLITE_DELAY_MS + Math.floor(Math.random() * POLITE_JITTER_MS));

// Shared cool-down: when one worker is rate-limited, every worker waits.
let coolDownUntil = 0;
const awaitCoolDown = () => sleep(Math.max(0, coolDownUntil - Date.now()));
const tripCoolDown = (ms = RATE_LIMIT_BACKOFF_MS) => {
  coolDownUntil = Math.max(coolDownUntil, Date.now() + ms);
};

// An error that ends the whole run rather than one page or campaign: a
// persistent block (see navigate) or a scrape too incomplete to publish (see
// assessHealth). Every per-page and per-campaign catch rethrows it.
class FatalScrapeError extends Error {}
// Set once the run is aborting, so every worker stops at its next page load.
let fatalError = null;
// Blocked responses since the last unblocked one, across all workers.
let consecutiveBlocks = 0;
// Run-wide counters for the health block in products.json.
const runStats = { retries: 0, blocked: 0 };

// Carrefour listing URLs end in a kind marker: /c hub-category, /g campaign,
// /s promo campaign. One tolerant tail test so the checks can't drift apart.
const isListingKind = (url, kind) => new RegExp(`/${kind}(?:[?#].*)?$`).test(url);

function buildPageUrl(baseUrl, offset) {
  const u = new URL(baseUrl);
  if (offset > 0) u.searchParams.set('offset', String(offset));
  else u.searchParams.delete('offset');
  return u.toString();
}

async function autoScroll(page) {
  await page.evaluate(async () => {
    let last = -1;
    for (let i = 0; i < 30; i++) {
      window.scrollBy(0, 500);
      await new Promise((r) => setTimeout(r, 80));
      const h = document.body.scrollHeight;
      if (h === last && window.scrollY + window.innerHeight >= h - 5) break;
      last = h;
    }
    window.scrollTo(0, 0);
  });
}

async function readPageMeta(page) {
  return page.evaluate((selCard) => {
    const spans = document.querySelectorAll('.pagination__results-item');
    const num = (el) => parseInt((el?.innerText || '').replace(/\D/g, ''), 10);
    // "1 - 24 de 640 productos" → [from, to, total]
    const from = spans.length >= 3 ? num(spans[0]) : null;
    const to = spans.length >= 3 ? num(spans[1]) : null;
    return {
      cardCount: document.querySelectorAll(selCard).length,
      total: spans.length >= 3 ? num(spans[spans.length - 1]) : null,
      // The listing's real page window, which the card count is NOT a stand-in
      // for: promo category pages inject sponsored slots (30 cards over a
      // 24-wide window), and paging by that inflated size steps clean over the
      // products in between — a silent ~20% loss.
      pageSize: from && to && to >= from ? to - from + 1 : null,
    };
  }, SEL_CARD);
}

async function extractProducts(page) {
  return page.evaluate((origin, selCard) => {
    const absolutize = (h) => {
      if (!h) return null;
      try { return new URL(h, origin).toString(); } catch { return h; }
    };
    // Spanish notation: "." groups thousands, "," marks decimals, so
    // "2.463,33 €/kg" → 2463.33, "0,99 €" → 0.99, "12 €" → 12. With no comma,
    // only a dot followed by groups of exactly three digits is a thousands
    // separator ("1.250" → 1250); otherwise it is a decimal point ("1.99").
    const parsePrice = (s) => {
      const m = s && String(s).replace(/\s/g, '').match(/\d[\d.,]*/);
      if (!m) return null;
      let n = m[0].replace(/[.,]+$/, '');
      if (n.includes(',')) n = n.replace(/\./g, '').replace(',', '.');
      else if (/^\d{1,3}(\.\d{3})+$/.test(n)) n = n.replace(/\./g, '');
      const v = parseFloat(n);
      return Number.isFinite(v) ? v : null;
    };
    const txt = (el, sel) => el.querySelector(sel)?.innerText.trim() ?? null;
    const attr = (el, sel, n) => el.querySelector(sel)?.getAttribute(n) ?? null;
    const productIdFromHref = (h) =>
      h?.match(/\/([RP]-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)\/p\b/)?.[1]
      ?? h?.match(/\/(\d{4,})\/p\b/)?.[1]
      ?? null;

    return Array.from(document.querySelectorAll(selCard)).map((li, idx) => {
      const parent = li.querySelector('.product-card__parent');
      const titleA = li.querySelector('.product-card__title a, h2 a');
      const mediaA = li.querySelector('.product-card__media-link');
      const img = li.querySelector('.product-card__image');
      const badge = li.querySelector('.badge__name');

      const href = titleA?.getAttribute('href') ?? mediaA?.getAttribute('href') ?? null;
      const priceText = txt(li, '.product-card__price') ?? parent?.getAttribute('app_price') ?? null;
      const strikeText = li.querySelector('.product-card__price--strikethrough, .product-card__previous-price, [class*="strikethrough"]:not([class*="container"])')?.innerText.trim() ?? null;
      const ppuText = txt(li, '.product-card__price-per-unit');
      const badgeTitle = badge?.getAttribute('title') ?? badge?.innerText.trim() ?? null;
      const price = parsePrice(priceText);
      const originalPrice = parsePrice(strikeText);

      return {
        position: idx,
        productId: productIdFromHref(href),
        name: titleA?.innerText.trim() ?? img?.getAttribute('alt') ?? null,
        brand: parent?.getAttribute('brand') ?? null,
        url: absolutize(href),
        // Vue lazy-loads images: real URL is on data-src; src holds a base64
        // LQIP until the card enters the viewport. We block image requests
        // for speed, so off-screen cards never swap — read data-src first.
        imageUrl: img ? (img.getAttribute('data-src') || img.getAttribute('src')) : null,
        imageAlt: img?.getAttribute('alt') ?? null,
        priceText,
        price,
        originalPriceText: strikeText,
        originalPrice,
        pricePerUnitText: ppuText,
        pricePerUnit: parsePrice(ppuText),
        pricePerUnitAttr: parent?.getAttribute('app_price_per_unit') ?? null,
        catalog: parent?.getAttribute('catalog') ?? null,
        documentType: parent?.getAttribute('document_type') ?? null,
        // The cards no longer print a "-N%" label (checked 2026-12: a reduced
        // card carries only the struck-through and current prices), so the
        // label is derived from those two instead of read off the page.
        discountText: price > 0 && originalPrice > price
          ? `-${Math.round((1 - price / originalPrice) * 100)}%`
          : null,
        promo: badgeTitle ? {
          title: badgeTitle,
          color: badge?.getAttribute('style')?.match(/background-color\s*:\s*([^;]+)/i)?.[1].trim() ?? null,
          description: txt(li, '.tooltip__text-section'),
          validUntil: txt(li, '.tooltip__valid-until'),
          campaignUrl: absolutize(attr(li, '.badge__link', 'href')),
        } : null,
      };
    });
  }, ORIGIN, SEL_CARD);
}

// Waits for the listing to render and reports whether it came back empty.
// Waiting on the card selector alone can't tell "no offers in this category"
// apart from "the page never rendered", so a promo category that is simply out
// of stock burned three 30s retries and was logged as a failed campaign
// (mascotas-promocion and parafarmacia-promocion both did, every run since at
// least 2026-09-06). Race the two containers instead — but never trust the
// empty shell on sight, since it is also what the app paints before the cards
// hydrate: give the cards a grace period and only then call the listing empty.
// Neither container showing up is still a real failure and still retries.
async function waitForListing(page) {
  const sawEmpty = await Promise.any([
    page.waitForSelector(SEL_CARD, { timeout: SELECTOR_TIMEOUT_MS }).then(() => false),
    page.waitForSelector(SEL_EMPTY_LIST, { timeout: SELECTOR_TIMEOUT_MS }).then(() => true),
  ]).catch(() => { throw new Error(`Waiting for selector \`${SEL_CARD}\` failed`); });
  if (!sawEmpty) return false;
  await page.waitForSelector(SEL_CARD, { timeout: EMPTY_CONFIRM_MS }).catch(() => {});
  return (await page.$(SEL_CARD)) === null;
}

// Opens `url`, retrying transient failures, then hands the page to
// `ready(page, attempt)`, whose result it returns; a throw from `ready` (a
// listing that never rendered) is retried too. Every page the scraper opens
// goes through here, so all of them share the cool-down and the block detection.
async function navigate(page, url, ready, { waitUntil = 'networkidle2' } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      if (fatalError) throw fatalError;
      await awaitCoolDown();
      if (fatalError) throw fatalError;
      const resp = await page.goto(url, { waitUntil, timeout: NAV_TIMEOUT_MS });
      const status = resp?.status() ?? 0;
      // Blocked (see BLOCK_BACKOFF_MS): back every worker off for longer than
      // a rate limit, retry after it, and abort the run once the block
      // persists rather than keep hammering Cloudflare.
      const title = await page.title().catch(() => '');
      if (status === 403 || resp?.headers()['cf-mitigated'] === 'challenge' || BLOCK_TITLE_RE.test(title)) {
        runStats.blocked++;
        consecutiveBlocks++;
        tripCoolDown(BLOCK_BACKOFF_MS);
        const what = `HTTP ${status}${title ? ` "${title.trim().slice(0, 60)}"` : ''}`;
        if (consecutiveBlocks >= MAX_CONSECUTIVE_BLOCKS) {
          fatalError ??= new FatalScrapeError(`blocked by carrefour.es: ${consecutiveBlocks} blocked responses in a row (last: ${what}), aborting instead of retrying into the block`);
          throw fatalError;
        }
        console.error(`  ${what}: blocked (${consecutiveBlocks}/${MAX_CONSECUTIVE_BLOCKS} in a row), cool-down ${BLOCK_BACKOFF_MS}ms`);
        throw new Error(`blocked (${what})`);
      }
      consecutiveBlocks = 0;
      // Server-side trouble (rate limit, 5xx): trip a shared cool-down so
      // every worker pauses, then retry.
      if (status === 429 || (status >= 500 && status < 600)) {
        console.error(`  HTTP ${status}, cool-down ${RATE_LIMIT_BACKOFF_MS}ms`);
        tripCoolDown();
        throw new Error(`HTTP ${status}`);
      }
      if (!status) throw new Error('no HTTP response');
      // Any other 4xx (404, 410: the listing is gone) is not retried.
      if (status >= 400) throw Object.assign(new Error(`HTTP ${status}`), { noRetry: true });
      return await ready(page, attempt);
    } catch (e) {
      if (e instanceof FatalScrapeError) throw e;
      console.error(`  attempt ${attempt} failed: ${e.message}`);
      if (e.noRetry || attempt >= RETRIES_PER_PAGE) throw e;
      runStats.retries++;
      await sleep((1500 + Math.floor(Math.random() * 1500)) * attempt);
    }
  }
}

// The path a navigation ended on, when it is not the path that was asked for
// (query strings such as `?offset=` don't count); otherwise null.
function redirectedAway(requested, landed) {
  const path = (u) => { try { return new URL(u).pathname.replace(/\/+$/, ''); } catch { return null; } };
  const want = path(requested);
  const got = path(landed);
  return want && got && want !== got ? got : null;
}

// Loads one listing page. Returns `{ empty }`: true when the listing rendered
// with no products at all (see waitForListing). An empty read is never taken on
// one look, since a slow render reads the same: a page the listing's stated
// total says has cards (`expectCards`) is retried and then fails with
// `emptyBeforeTotal`, and an empty first page is reloaded once to confirm it.
// (Two promo categories really are empty every day.)
//
// `{ gone }`, only with `allowGone` (a listing's first page): the URL
// redirected to a page with no listing at all, which is how carrefour.es
// answers a dead campaign link (2026-12: it lands on the offers hub). That is
// a campaign that no longer exists, not a page that failed to load, so it is
// neither retried nor counted as lost. Later pages never take this path: a
// redirect mid-listing stays a failed page, never a silent early stop.
async function loadPage(page, url, { expectCards = false, allowGone = false } = {}) {
  return navigate(page, url, async (_, attempt) => {
    let empty;
    try {
      empty = await waitForListing(page);
    } catch (e) {
      const landed = allowGone ? redirectedAway(url, page.url()) : null;
      if (landed) return { empty: true, gone: landed };
      throw e;
    }
    if (empty) {
      if (expectCards) {
        throw Object.assign(new Error('read empty before the listing\'s stated total'), { emptyBeforeTotal: true });
      }
      if (attempt === 1) throw new Error('read empty, reloading once to confirm');
      return { empty: true };
    }
    await autoScroll(page);
    await sleep(300 + Math.floor(Math.random() * 400));
    return { empty: false };
  });
}

// Every string in the page comes from a third-party site, so all of it is
// escaped, links and images must be https:, and a promo colour must be plain
// hex or rgb()/rgba(). renderHtml also injects these three into the page's own
// script (by source, like stripAccents), so the browser applies the same rules.
const escapeHtml = (s) => s == null ? '' : String(s).replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// The URL normalized, if it is absolute https:; otherwise null (a scraped
// `javascript:` or `data:` link never reaches an href or src).
const httpsUrl = (u) => {
  try {
    const x = new URL(String(u ?? ''));
    return x.protocol === 'https:' ? x.href : null;
  } catch { return null; }
};
const safeColor = (c) => {
  const s = String(c ?? '').trim();
  const hex = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
  const rgb = /^rgba?\(\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*(?:,\s*(?:0|1|0?\.\d+|\d{1,3}%)\s*)?\)$/i;
  return hex.test(s) || rgb.test(s) ? s : null;
};

// Self-contained, searchable HTML page. Products are inlined as JSON so
// filtering/sorting runs entirely in the browser — works offline.
function renderHtml(payload, outPath) {
  const all = payload.products || [];
  // Skip products explicitly marked inaccessible (untouched products are kept).
  const products = all.filter(isVisible);
  const hiddenCount = all.length - products.length;
  const brands = new Set(products.map((p) => p.brand).filter(Boolean));
  const prices = products.map((p) => p.price).filter(Number.isFinite);
  const priceMin = prices.length ? Math.min(...prices) : 0;
  const priceMax = prices.length ? Math.max(...prices) : 0;
  const hiddenNote = hiddenCount ? ` · <strong>${hiddenCount}</strong> no disponibles ocultos` : '';
  // A run that lost a few pages or campaigns (under HEALTH_LIMITS) still
  // publishes, but says so.
  const h = payload.health;
  const lossNote = h && h.complete === false
    ? ` · <strong class="warn">incompleto: ${Number(h.pages?.failed) || 0} páginas / ${Number(h.campaigns?.failed) || 0} campañas fallidas</strong>`
    : '';
  // Human date for the header ("12 jul 2026, 23:16"); raw ISO kept in a title tooltip.
  const updatedAt = new Intl.DateTimeFormat('es-ES', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid',
  }).format(new Date(payload.scrapedAt));
  // Tag each product with an inferred type so the page can group by category
  // (the same heuristic the AI report uses); uncategorized → "Otros".
  const tagged = products.map((p) => ({ ...p, category: inferCategory(p.name) || OTHER_CATEGORY }));
  // Escape `<` so a stray `</script>` in product names can't close the tag.
  const dataJson = JSON.stringify(tagged).replace(/</g, '\\u003c');

  fs.writeFileSync(outPath, `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<title>Carrefour · ${products.length} ofertas</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root {
    --bg: #f6f7fb; --card: #fff; --text: #1a1a1a; --muted: #6b7280;
    --accent: #004e9f; --price: #c8102e;
    --shadow: 0 1px 2px rgba(15,23,42,.06), 0 1px 3px rgba(15,23,42,.04);
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); }
  header { position: sticky; top: 0; z-index: 10; background: #fff; border-bottom: 1px solid #e5e7eb; padding: 14px 24px; display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
  header h1 { margin: 0; font-size: 18px; color: var(--accent); }
  header .meta { color: var(--muted); font-size: 13px; }
  header .meta .warn { color: #b45309; }
  .controls { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .controls input, .controls select { border: 1px solid #d1d5db; border-radius: 6px; padding: 6px 10px; font-size: 13px; background: #fff; }
  .controls input:focus, .controls select:focus { outline: 2px solid var(--accent); outline-offset: -2px; }
  #count { color: var(--muted); font-size: 13px; }
  main { padding: 16px 24px 48px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 14px; }
  .card { background: var(--card); border-radius: 8px; box-shadow: var(--shadow); overflow: hidden; display: flex; flex-direction: column; text-decoration: none; color: inherit; transition: transform .12s, box-shadow .12s; position: relative; }
  .card:hover { transform: translateY(-2px); box-shadow: 0 4px 12px rgba(15,23,42,.10); }
  .card .imgwrap { aspect-ratio: 1 / 1; background: #fafafa; display: flex; align-items: center; justify-content: center; overflow: hidden; position: relative; }
  .card img { width: 100%; height: 100%; object-fit: contain; background: #fff; }
  .badge { position: absolute; left: 8px; top: 8px; font-size: 11px; font-weight: 600; color: #fff; padding: 4px 8px; border-radius: 999px; background: #A63793; max-width: calc(100% - 16px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .card .body { padding: 10px 12px; display: flex; flex-direction: column; flex: 1; }
  .card .brand { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin-bottom: 4px; }
  .card .name { font-size: 13px; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; min-height: calc(13px * 1.35 * 3); margin-bottom: 8px; }
  .card .price { font-weight: 700; font-size: 17px; color: var(--price); margin-top: auto; }
  .card .ppu { color: var(--muted); font-size: 12px; }
  .controls label.check { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text); cursor: pointer; user-select: none; }
  .group-title { display: flex; align-items: center; gap: 8px; width: 100%; margin: 20px 0 12px; padding: 0 0 6px; border: 0; border-bottom: 1px solid #e5e7eb; background: none; font: inherit; font-size: 15px; font-weight: 700; color: var(--accent); text-align: left; cursor: pointer; }
  .group:first-child .group-title { margin-top: 0; }
  .group-title .n { color: var(--muted); font-weight: 400; font-size: 13px; }
  .group-title .caret { display: inline-block; font-size: 11px; transition: transform .15s; }
  .group:not(.collapsed) .group-title .caret { transform: rotate(90deg); }
  .group.collapsed .grid { display: none; }
  .empty { text-align: center; padding: 60px 20px; color: var(--muted); }
  footer { padding: 24px; text-align: center; color: var(--muted); font-size: 12px; }
  a { color: var(--accent); }
</style>
</head>
<body>
<header>
  <h1>Carrefour · ofertas</h1>
  <span class="meta">${products.length} productos · ${brands.size} marcas · ${eur(priceMin)} – ${eur(priceMax)}${hiddenNote}${lossNote} · <span title="${escapeHtml(payload.scrapedAt)}">Actualizado ${escapeHtml(updatedAt)}</span></span>
  <div class="controls">
    <input id="q" type="search" placeholder="Buscar producto, marca…" autocomplete="off">
    <select id="brand"><option value="">Todas las marcas</option></select>
    <select id="promo"><option value="">Todas las promociones</option></select>
    <select id="sort">
      <option value="nameAsc">Nombre A–Z</option>
      <option value="default">Orden original</option>
      <option value="priceAsc">Precio: menor a mayor</option>
      <option value="priceDesc">Precio: mayor a menor</option>
    </select>
    <label class="check"><input id="group" type="checkbox" checked> Agrupar por tipo</label>
    <span id="count"></span>
  </div>
</header>
<main>
  <div id="grid" class="grid"></div>
  <div id="empty" class="empty" hidden>Sin resultados</div>
</main>
<footer>
  Datos obtenidos de
  <a href="${escapeHtml(httpsUrl(payload.sourceUrl) || '#')}" target="_blank" rel="noopener">carrefour.es</a>
</footer>
<script id="data" type="application/json">${dataJson}</script>
<script>
  const PRODUCTS = JSON.parse(document.getElementById('data').textContent);
  const $ = (id) => document.getElementById(id);
  const grid = $('grid'), countEl = $('count'), emptyEl = $('empty');
  const collapsed = new Set();  // product types the user has collapsed (kept across re-renders)
  const qEl = $('q'), brandEl = $('brand'), promoEl = $('promo'), sortEl = $('sort'), groupEl = $('group');

  const uniq = (key) => [...new Set(PRODUCTS
      .map(p => key === 'promo' ? p.promo?.title : p[key])
      .filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
  for (const [key, sel] of [['brand', brandEl], ['promo', promoEl]]) {
    for (const v of uniq(key)) {
      const o = document.createElement('option');
      o.value = v; o.textContent = v;
      sel.appendChild(o);
    }
  }

  const fmt = (v) => Number.isFinite(v) ? v.toFixed(2).replace('.', ',') + ' €' : '';
  // Same normalizer the scraper uses for category tagging (interpolated at
  // render time so client search can't drift from it).
  const norm = ${stripAccents.toString()};
  const OTROS = ${JSON.stringify(OTHER_CATEGORY)};
  // The scraper's own output rules (see escapeHtml), by source: everything
  // below lands in innerHTML, so every value passes through one of them.
  const esc = ${escapeHtml.toString()};
  const httpsUrl = ${httpsUrl.toString()};
  const safeColor = ${safeColor.toString()};

  function renderCard(p) {
    const promoTitle = p.promo?.title;
    const img = httpsUrl(p.imageUrl);
    const color = safeColor(p.promo?.color);
    return \`<a class="card" href="\${esc(httpsUrl(p.url) || '#')}" target="_blank" rel="noopener">
      <div class="imgwrap">
        \${img ? \`<img loading="lazy" src="\${esc(img)}" alt="">\` : ''}
        \${promoTitle ? \`<span class="badge"\${color ? \` style="background:\${esc(color)}"\` : ''}>\${esc(promoTitle)}</span>\` : ''}
      </div>
      <div class="body">
        <div class="brand">\${esc(p.brand)}</div>
        <div class="name">\${esc(p.name)}</div>
        <div class="price">\${esc(fmt(p.price))}</div>
        \${p.pricePerUnitText ? \`<div class="ppu">\${esc(p.pricePerUnitText)}</div>\` : ''}
      </div>
    </a>\`;
  }

  function apply() {
    const q = norm(qEl.value.trim());
    const brand = brandEl.value, promo = promoEl.value, sort = sortEl.value;
    let rows = PRODUCTS.filter(p => {
      if (brand && p.brand !== brand) return false;
      if (promo && p.promo?.title !== promo) return false;
      if (q && !(norm(p.name) + ' ' + norm(p.brand)).includes(q)) return false;
      return true;
    });
    if (sort === 'priceAsc') rows.sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity));
    else if (sort === 'priceDesc') rows.sort((a, b) => (b.price ?? -Infinity) - (a.price ?? -Infinity));
    else if (sort === 'nameAsc') rows.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'es'));
    if (groupEl.checked) {
      // Group by product type; keep the current sort within each group, order
      // the headings alphabetically with "Otros" last, and make each heading a
      // toggle that collapses/expands its cards (state in the collapsed set).
      grid.className = '';
      const groups = new Map();
      for (const p of rows) {
        const k = p.category || OTROS;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(p);
      }
      const names = [...groups.keys()].sort((a, b) =>
        a === OTROS ? 1 : b === OTROS ? -1 : a.localeCompare(b, 'es'));
      grid.innerHTML = names.map((name) => {
        const items = groups.get(name);
        const col = collapsed.has(name);
        return \`<section class="group\${col ? ' collapsed' : ''}" data-cat="\${esc(name)}">\`
          + \`<button class="group-title" type="button" aria-expanded="\${!col}">\`
          + \`<span class="caret">▸</span><span>\${esc(name)}</span> <span class="n">(\${items.length})</span></button>\`
          + \`<div class="grid">\${items.map(renderCard).join('')}</div>\`
          + \`</section>\`;
      }).join('');
    } else {
      grid.className = 'grid';
      grid.innerHTML = rows.map(renderCard).join('');
    }
    emptyEl.hidden = rows.length > 0;
    countEl.textContent = \`\${rows.length} / \${PRODUCTS.length}\`;
  }

  qEl.addEventListener('input', apply);
  for (const el of [brandEl, promoEl, sortEl, groupEl]) el.addEventListener('change', apply);
  // Toggle a group open/closed when its heading is clicked.
  grid.addEventListener('click', (e) => {
    const btn = e.target.closest('.group-title');
    if (!btn) return;
    const section = btn.closest('.group');
    const cat = section.dataset.cat;
    const col = !collapsed.has(cat);
    if (col) collapsed.add(cat); else collapsed.delete(cat);
    section.classList.toggle('collapsed', col);
    btn.setAttribute('aria-expanded', String(!col));
  });
  apply();
</script>
</body>
</html>`);
}

function toCsv(rows) {
  const headers = [
    'productId', 'name', 'brand', 'price', 'priceText',
    'originalPrice', 'originalPriceText',
    'pricePerUnit', 'pricePerUnitText',
    'catalog', 'documentType', 'discountText',
    'promoTitle', 'promoValidUntil', 'promoDescription', 'promoUrl',
    'url', 'imageUrl', 'pageNumber', 'positionOnPage',
  ];
  const esc = (v) => {
    if (v == null) return '';
    const s = String(v).replace(/"/g, '""');
    return /[",\n\r]/.test(s) ? `"${s}"` : s;
  };
  const lines = [headers.join(',')];
  for (const r of rows) {
    const p = r.promo || {};
    lines.push([
      r.productId, r.name, r.brand, r.price, r.priceText,
      r.originalPrice, r.originalPriceText,
      r.pricePerUnit, r.pricePerUnitText,
      r.catalog, r.documentType, r.discountText,
      p.title, p.validUntil, p.description, p.campaignUrl,
      r.url, r.imageUrl, r.pageNumber, r.positionOnPage,
    ].map(esc).join(','));
  }
  return lines.join('\n');
}

// Why a finished run must not be published, as a list of reasons (empty: fine
// to publish). Pure, so the limits can be replayed against past runs.
//   health: { products?: { collected, min }, hubListings?: { attempted, failed, empty },
//             campaigns: { attempted, failed }, pages: { attempted, failed },
//             verify?: { checked, hidden, inconclusive } }
// A campaign lost on its first page counts as one lost page too; a listing
// that reads empty before its stated total counts every page it then skips.
// See HEALTH_LIMITS for where each limit comes from.
function assessHealth(health, limits = HEALTH_LIMITS) {
  const pct = (x) => `${(x * 100).toFixed(1)} %`;
  const problems = [];
  const over = (failed, attempted, limit, what) => {
    if (attempted > 0 && failed / attempted > limit) {
      problems.push(`${failed}/${attempted} ${what} (${pct(failed / attempted)} > ${pct(limit)})`);
    }
  };
  const p = health.products;
  if (p && p.collected < p.min) {
    problems.push(`only ${p.collected} products collected (fewer than ${p.min}: listings reading empty?)`);
  }
  const hub = health.hubListings;
  if (hub && hub.failed > limits.maxFailedHubListings) {
    problems.push(`${hub.failed}/${hub.attempted} hub listings (/g campaigns, promo categories) failed (more than ${limits.maxFailedHubListings})`);
  }
  if (hub) over(hub.empty || 0, hub.attempted, limits.maxEmptyHubShare, 'hub listings read empty (a changed page layout?)');
  over(health.campaigns.failed, health.campaigns.attempted, limits.maxFailedShare, 'campaigns failed');
  over(health.pages.failed, health.pages.attempted, limits.maxFailedShare, 'listing pages failed');
  const v = health.verify;
  if (v && v.checked >= limits.hiddenMinSample) {
    over(v.hidden, v.checked, limits.maxHiddenShare, 'products hidden by the store check, which is implausible (a site-wide redirect?)');
  }
  if (v) {
    over(v.inconclusive || 0, v.checked, limits.maxUnverifiedShare, 'store checks inconclusive, so the page would show products the store lacks');
  }
  return problems;
}

// Walks one listing page-by-page, feeding products to `ingest`. Pages within a
// campaign are walked sequentially — same shape as a real shopper paginating.
// The summary counts the pages accounted for (`pages`) and lists the ones lost
// (`failedPages`; an entry with `lostPages` stands for that many pages).
async function scrapeListing(page, baseUrl, ingest, workerId = '') {
  const tag = workerId ? `[w${workerId}]` : '';
  const campaign = baseUrl.split('/')[4] || baseUrl;
  console.log(`\n${tag}=== ${campaign}`);
  const first = await loadPage(page, buildPageUrl(baseUrl, 0), { allowGone: true });
  if (first.gone) {
    console.log(`${tag}  ${campaign}: gone (redirects to ${first.gone}, which has no listing)`);
    return { url: baseUrl, total: 0, collected: 0, pages: 1, empty: true, gone: first.gone };
  }
  if (first.empty) {
    console.log(`${tag}  ${campaign}: no offers right now (empty listing)`);
    return { url: baseUrl, total: 0, collected: 0, pages: 1, empty: true };
  }
  const meta = await readPageMeta(page);
  const pageSize = meta.pageSize || meta.cardCount || PAGE_SIZE;
  // Clamped so that no page request reaches the site's result cap.
  const total = Math.min(meta.total || (meta.cardCount * FALLBACK_MAX_PAGES), MAX_LISTING_RESULTS);
  const capped = meta.total >= MAX_LISTING_RESULTS;
  const totalPages = Math.ceil(total / pageSize);
  console.log(`${tag}  ${campaign}: ${total} products / ${totalPages} pages${capped ? ' (CAPPED: the site lists no more; the rest is unreachable by paging)' : ''}`);

  const firstPage = await extractProducts(page);
  ingest(firstPage, 1, baseUrl);
  let collected = firstPage.length;
  let pages = 1;
  const failedPages = [];

  // With a stated total, every page up to it must have cards; reading one
  // empty is a loss (no normal day since 2026-10-07 stopped short of a stated
  // total). Without one (an assumed FALLBACK_MAX_PAGES), an empty page is
  // simply where the listing ends.
  const expectCards = Boolean(meta.total);
  for (let pageNumber = 2; pageNumber <= totalPages; pageNumber++) {
    pages++;
    try {
      const { empty } = await loadPage(page, buildPageUrl(baseUrl, (pageNumber - 1) * pageSize), { expectCards });
      const products = empty ? [] : await extractProducts(page);
      ingest(products, pageNumber, baseUrl);
      collected += products.length;
      if (products.length === 0) {
        console.log(`${tag}  ${campaign}: empty page ${pageNumber} — stopping`);
        break;
      }
      if (pageNumber < totalPages) await politeGap();
    } catch (e) {
      if (e instanceof FatalScrapeError) throw e;
      console.error(`${tag}  ${campaign} page ${pageNumber} failed: ${e.message}`);
      if (e.emptyBeforeTotal) {
        // The rest of the listing is past this page: count it all as lost
        // rather than fetch more pages that will read empty too.
        const lostPages = totalPages - pageNumber + 1;
        failedPages.push({ page: pageNumber, error: e.message, lostPages });
        pages += lostPages - 1;
        break;
      }
      failedPages.push({ page: pageNumber, error: e.message });
    }
  }
  console.log(`${tag}  ${campaign}: done (${collected} cards visited)`);
  return {
    url: baseUrl, total, collected, pages,
    ...(failedPages.length ? { failedPages } : {}),
    ...(capped ? { capped } : {}),
  };
}

// Split a promo *category* URL (`…/<algo>-promocion/F-…/c`) into its category
// segments, or null if it isn't one. `/supermercado/la-despensa-promocion/F-x/c`
// → ['la-despensa-promocion']; the nested form keeps its parent:
// `/supermercado/limpieza-y-hogar/cuidado-de-la-ropa-promocion/F-x/c`
// → ['limpieza-y-hogar', 'cuidado-de-la-ropa-promocion'].
function promoCategorySegments(url) {
  let parts;
  try { parts = new URL(url).pathname.split('/').filter(Boolean); } catch { return null; }
  if (parts[0] !== 'supermercado') return null;
  const segs = parts.slice(1, -2); // drop the trailing `F-…` id and `/c` marker
  if (!segs.length || !segs[segs.length - 1].endsWith('-promocion')) return null;
  return segs;
}

// From a hub `/c` page, collect the two kinds of listing the offers live in:
//   • `/g` campaign pages — the fortnightly waves ("aceite1q26agosto", …)
//   • `…-promocion/F-…/c` category pages — the standing discount catalog
// The hub links both, but only the `/g` set was ever walked. That set empties
// out between campaign waves (2026-08-07: 4 campaigns → 158 products, while the
// promo categories held 2000+), so relying on it alone makes the whole scrape
// collapse for days at a time. Plain category links (`…/cat20002/c`) are the
// FULL catalog rather than offers, so only `-promocion` slugs qualify.
async function discoverCampaignUrls(page, hubUrl) {
  console.log(`Discovering campaigns from ${hubUrl}`);
  // Same status check, retries, cool-down and block handling as every listing
  // page: one 5xx here used to lose the whole day.
  await navigate(page, hubUrl, async () => {
    await sleep(2000);
    await autoScroll(page);
    await sleep(1500);
  });
  const links = await page.evaluate((origin) => {
    const seen = new Set();
    for (const a of document.querySelectorAll('a[href]')) {
      let url;
      try { url = new URL(a.getAttribute('href') || '', origin).toString(); } catch { continue; }
      if (!url.startsWith(origin + '/supermercado/')) continue;
      seen.add(url);
    }
    return [...seen];
  }, ORIGIN);

  const campaigns = links.filter((u) => /\/[^/]+\/[^/?#]+\/g(?:[?#].*)?$/.test(u));
  // A nested promo category is a subset of its top-level parent, so walking
  // both just re-reads the same products; keep the child only when its parent
  // isn't on the hub.
  const promoCandidates = links
    .map((url) => ({ url, segs: promoCategorySegments(url) }))
    .filter((c) => c.segs && isListingKind(c.url, 'c'));
  const topLevel = new Set(
    promoCandidates.filter((c) => c.segs.length === 1).map((c) => c.segs[0].replace(/-promocion$/, '')),
  );
  const promoCategories = promoCandidates
    .filter((c) => c.segs.length === 1 || !topLevel.has(c.segs[0]))
    .map((c) => c.url);

  console.log(`  found ${campaigns.length} campaign URLs`);
  for (const u of campaigns) console.log('    ' + u);
  console.log(`  found ${promoCategories.length} promo category URLs (of ${promoCandidates.length} linked)`);
  for (const u of promoCategories) console.log('    ' + u);
  return { campaigns, promoCategories };
}

// Each worker gets its own browser context — sharing one causes Carrefour's
// Vue app and the shared HTTP cache to render overlapping product sets across
// tabs, losing ~35% of unique products. Separate contexts (same Chrome, same
// IP) keep navigation deterministic.
async function newWorkerPage(browser) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setUserAgent(USER_AGENT);
  await page.setViewport({ width: 1366, height: 900 });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const t = req.resourceType();
    if (t === 'media' || t === 'font' || t === 'image') return req.abort();
    req.continue();
  });
  await page.setCookie(
    { name: 'postalCode',     value: POSTAL_CODE, domain: '.carrefour.es', path: '/' },
    { name: 'userPostalCode', value: POSTAL_CODE, domain: '.carrefour.es', path: '/' },
  );
  const close = async () => {
    await page.close().catch(() => {});
    await ctx.close().catch(() => {});
  };
  return { ctx, page, close };
}

// Carrefour's promo grids list the national catalog, but each shopper is pinned
// to one store whose assortment is a subset — a product in the grid but not in
// the store redirects to its category (a dead link) when opened. Reproduce the
// target store with the `salepoint` cookie, then HEAD each product URL following
// redirects: a live product lands on a /p URL, a store-missing one on /c (or the
// homepage). Mark the misses accessible:false so renderHtml and buildAiPayload
// drop them (they already filter on that flag). Only a definitive 200-not-on-/p
// hides a product; a non-200 or a network error leaves it visible — we never
// hide a real offer on an inconclusive check (rate limiting just hides fewer).
// But every inconclusive check is a product shown unfiltered, so they are
// counted (`inconclusive`, judged by assessHealth), and a chunk with no
// conclusive answer at all (a block, an outage) stops the checking: the rest
// are counted inconclusive rather than asked into a wall.
async function verifyAccessibility(browser, products) {
  const targets = products.filter((p) => p.url);
  if (!targets.length) return { checked: 0, dead: 0, inconclusive: 0 };
  const { page, close } = await newWorkerPage(browser);
  let dead = 0;
  let inconclusive = 0;
  try {
    await page.setCookie({ name: 'salepoint', value: SALEPOINT, domain: '.carrefour.es', path: '/' });
    // fetch() needs a same-origin document for the store cookies to apply.
    // Same retries and block handling as every listing; if it still can't be
    // opened, the run fails rather than publish an unchecked catalogue.
    await navigate(page, `${ORIGIN}/supermercado`, async () => {}, { waitUntil: 'domcontentloaded' })
      .catch((e) => {
        if (e instanceof FatalScrapeError) throw e;
        throw new FatalScrapeError(`store check could not open carrefour.es (${e.message}), not publishing an unchecked catalogue`);
      });
    for (let start = 0; start < targets.length; start += VERIFY_CHUNK) {
      const slice = targets.slice(start, start + VERIFY_CHUNK);
      const res = await page.evaluate(async (urls, conc, timeoutMs) => {
        const check = async (u) => {
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), timeoutMs);
          try {
            const r = await fetch(u, { method: 'HEAD', redirect: 'follow', signal: ac.signal });
            if (r.status !== 200) return null; // inconclusive
            return !new URL(r.url).pathname.endsWith('/p'); // dead unless it lands on a product URL
          } catch { return null; } finally { clearTimeout(timer); }
        };
        const hits = [];
        let unsure = 0;
        let i = 0;
        const worker = async () => {
          while (i < urls.length) {
            const idx = i++;
            const v = await check(urls[idx]);
            if (v === true) hits.push(idx); else if (v === null) unsure++;
          }
        };
        await Promise.all(Array.from({ length: Math.min(conc, urls.length) }, worker));
        return { hits, unsure };
      }, slice.map((p) => p.url), VERIFY_CONCURRENCY, HEAD_TIMEOUT_MS);
      for (const idx of res.hits) { slice[idx].accessible = false; dead++; }
      inconclusive += res.unsure;
      console.log(`  verified ${Math.min(start + VERIFY_CHUNK, targets.length)}/${targets.length} · ${dead} not in store · ${inconclusive} inconclusive`);
      if (res.unsure === slice.length) {
        const rest = targets.length - (start + slice.length);
        console.error(`  no conclusive store check in the last ${slice.length}: stopping, ${rest} left unchecked`);
        inconclusive += rest;
        break;
      }
    }
  } finally {
    await close();
  }
  return { checked: targets.length, dead, inconclusive };
}

// Drain a queue of campaign listing URLs across a pool of worker pages, feeding
// every product to `ingest` and pushing each campaign's summary to `summaries`.
// Each worker gets its own context (see newWorkerPage) so their product sets
// don't overlap. Failures are recorded per-campaign, never abort the pool.
async function scrapeCampaigns(browser, urls, ingest, summaries, workers, label = '') {
  if (!urls.length) return;
  const effectiveWorkers = Math.min(workers, urls.length);
  const queue = urls.slice();
  if (effectiveWorkers > 1) console.log(`\nStarting ${effectiveWorkers} parallel workers for ${urls.length} ${label}campaign(s)`);
  const startedAt = Date.now();
  await Promise.all(Array.from({ length: effectiveWorkers }, async (_, id) => {
    const { page, close } = await newWorkerPage(browser);
    // Stagger so all workers don't pound Cloudflare at the same instant.
    await sleep(id * WORKER_STAGGER_MS);
    try {
      let u;
      while ((u = queue.shift())) {
        const tag = effectiveWorkers > 1 ? id + 1 : '';
        try {
          summaries.push(await scrapeListing(page, u, ingest, tag));
        } catch (e) {
          if (e instanceof FatalScrapeError) throw e;
          console.error(`${tag ? `[w${tag}] ` : ''}campaign ${u} failed: ${e.message}`);
          // Lost on its first page: that page counts as a lost page too.
          summaries.push({ url: u, error: e.message, pages: 1, failedPages: [{ page: 1, error: e.message }] });
        }
        if (queue.length) await politeGap();
      }
    } finally {
      await close();
    }
  }));
  if (effectiveWorkers > 1) {
    console.log(`Parallel ${label}scrape finished in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  }
}

// The offers hub only lists the 7 category `/g` campaigns + 3x2, so headline
// promos ("50% que vuelve", "super precio", "2ª unidad", "30%", …) are missed —
// they live on `…/s` pages the hub never links. But every product carries a
// promo badge that DOES link its campaign, so we harvest those `/s` URLs from
// the products already scraped and walk the ones not yet covered. Skip
// `envio-gratis` (a shipping perk, not a discount). Skip `3x2` too while its
// `/g` campaign covers it, but not once a listing holding 3x2 products hit the
// result cap (`cappedUrls`, see MAX_LISTING_RESULTS): there are more 3x2 offers
// than the cap (2010 on 2026-12-04, 930 of them via the 3x2 `/g`), so the
// truncated tail is reachable only through the badge's own `/s` pages.
// Same `/s` page structure as `/g`, so scrapeListing handles them.
function discoverPromoCampaignsFromProducts(products, alreadyScraped = [], cappedUrls = []) {
  const done = new Set(alreadyScraped);
  const capped = new Set(cappedUrls);
  const slugOf = (u) => { try { return new URL(u).pathname.split('/')[2]; } catch { return null; } };
  const truncatedSlugs = new Set(products
    .filter((p) => p.promo?.campaignUrl && (p.sourceUrls ?? [p.sourceUrl]).some((u) => capped.has(u)))
    .map((p) => slugOf(p.promo.campaignUrl)));
  const skipSlugs = new Set(['envio-gratis', ...(truncatedSlugs.has('3x2') ? [] : ['3x2'])]);
  const found = new Set();
  for (const p of products) {
    const cu = p.promo?.campaignUrl;
    if (!cu || !isListingKind(cu, 's') || done.has(cu) || found.has(cu)) continue;
    const slug = slugOf(cu);
    if (!slug || skipSlugs.has(slug)) continue;
    found.add(cu);
  }
  return [...found];
}

// Only run the scrape when invoked directly; when required as a module
// (e.g. to regenerate the HTML from products.json) just expose the renderer.
if (require.main === module) (async () => {
  // Stop at once on a signal: systemd's TimeoutStartSec reaching run.sh's
  // `docker run --init`, a `docker stop`, a Ctrl-C. Puppeteer's own SIGTERM
  // handler only closes Chrome and leaves node running on, failing page after
  // page with a dead browser for as long as the queue lasts (measured: still
  // going 30 s after SIGTERM). Exiting also kills Chrome (puppeteer's exit hook).
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      console.error(`fatal: received ${sig}, aborting the scrape`);
      process.exit(128 + require('os').constants.signals[sig]);
    });
  }
  if (!POSTAL_CODE) throw new Error('SCRAPE_POSTAL_CODE is not set (see .env.example)');
  const rawArgs = process.argv.slice(2);
  const force = rawArgs.includes('--force') || ENV_FORCE;
  const positional = rawArgs.filter((a) => !a.startsWith('--'));
  const baseUrl = positional[0] || DEFAULT_URL;
  const outBase = positional[1] || 'products';
  // Outputs — and the same-day cache — live in OUT_DIR: the mounted volume in
  // Docker (Dockerfile sets ENV OUT_DIR=/output), or cwd for a direct run.
  const outPath = (ext) => path.resolve(OUT_DIR, `${outBase}.${ext}`);

  // The offers don't change within a day, so a second run today is wasted work
  // (and risks rate limits). If we already have today's scrape, reuse it as the
  // cache and stop. --force / SCRAPE_FORCE=1 overrides.
  if (!force && fs.existsSync(outPath('json'))) {
    try {
      const prev = JSON.parse(fs.readFileSync(outPath('json'), 'utf8'));
      const prevDay = String(prev.scrapedAt || '').slice(0, 10);
      if (prevDay === new Date().toISOString().slice(0, 10)) {
        const n = prev.collected ?? prev.products?.length ?? '?';
        console.log(`Carrefour scraper: ya scrapeado hoy (${prev.scrapedAt}, ${n} productos).`);
        console.log(`Usando el resultado en cache -> ${outPath('json')}`);
        console.log(`(usa --force o SCRAPE_FORCE=1 para volver a scrapear)`);
        return;
      }
    } catch { /* unreadable / pre-cache file — fall through and scrape */ }
  }

  const isHub = isListingKind(baseUrl, 'c');
  const workers = isHub
    ? Math.max(1, Number.isFinite(ENV_WORKERS) ? ENV_WORKERS : DEFAULT_WORKERS)
    : 1;

  console.log('Carrefour scraper');
  console.log('  base URL:', baseUrl);
  console.log('  mode:    ', isHub ? `hub (walk every /g campaign + promo category, ${workers} workers)` : 'single listing');
  console.log('  out:     ', `${OUT_DIR}/${outBase}.{json,csv,html,ai.json,report.md}`);
  console.log();

  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
  });

  try {
    // Discover campaign URLs (hub mode) using a throwaway worker page.
    let urls = [baseUrl];
    let promoCategoryUrls = [];
    if (isHub) {
      const { page, close } = await newWorkerPage(browser);
      try {
        ({ campaigns: urls, promoCategories: promoCategoryUrls } = await discoverCampaignUrls(page, baseUrl));
        if (urls.length === 0 && promoCategoryUrls.length === 0) {
          throw new Error('No /g campaigns and no -promocion /c categories found on hub — is this really a hub page?');
        }
      } finally {
        await close();
      }
    }

    // Collect products. Map preserves insertion order, so it doubles as the
    // ordered output list. Duplicates across campaigns just append to
    // `sourceUrls` on the first-seen entry.
    const seen = new Map();
    const ingest = (products, pageNumber, sourceUrl) => {
      for (const p of products) {
        if (!p.name && !p.url) continue; // banner / sponsored slot
        const key = p.productId || p.url || `${sourceUrl}#${pageNumber}:${p.position}:${p.name}`;
        const existing = seen.get(key);
        if (existing) {
          existing.sourceUrls ??= [existing.sourceUrl];
          if (!existing.sourceUrls.includes(sourceUrl)) existing.sourceUrls.push(sourceUrl);
          continue;
        }
        const { position, ...rest } = p;
        seen.set(key, { ...rest, pageNumber, positionOnPage: position, sourceUrl });
      }
    };

    // Pass 1 — the campaigns discovered on the offers hub (`/g`, single listing).
    const summaries = [];
    await scrapeCampaigns(browser, urls, ingest, summaries, workers);

    // Pass 2 (hub mode) — the standing discount catalog in the hub's promo
    // category pages. Carries the bulk of the offers whenever the `/g` wave is
    // between cycles, and overlaps it heavily otherwise (dedup absorbs that).
    await scrapeCampaigns(browser, promoCategoryUrls, ingest, summaries, workers, 'promo category ');
    // Passes 1 and 2 are the hub listings, judged as their own group (see
    // HEALTH_LIMITS); in single mode, the one listing.
    const hubListings = summaries.slice();

    // Pass 3 (hub mode) — headline promos reachable only via product badges
    // (`…/s`): "50% que vuelve", "super precio", "2ª unidad", etc. Discover them
    // from the products just scraped and walk the ones the hub didn't list.
    if (isHub) {
      const cappedUrls = summaries.filter((s) => s.capped).map((s) => s.url);
      if (cappedUrls.length) {
        console.log(`\n${cappedUrls.length} listing(s) hit the ${MAX_LISTING_RESULTS}-result cap (truncated):`);
        for (const u of cappedUrls) console.log('    ' + u);
      }
      const promoUrls = discoverPromoCampaignsFromProducts([...seen.values()], [...urls, ...promoCategoryUrls], cappedUrls);
      if (promoUrls.length) {
        console.log(`\nDiscovered ${promoUrls.length} promo campaign(s) from product badges (…/s)`);
        await scrapeCampaigns(browser, promoUrls, ingest, summaries, workers, 'promo ');
      }
    }

    // Persist results
    const ordered = [...seen.values()];

    // What the run lost on the way. Judged before the store check, which is
    // not worth its requests for a scrape that won't be published.
    const failedCampaigns = summaries.filter((c) => c.error).length;
    const failedPages = summaries.reduce((n, c) =>
      n + (c.failedPages || []).reduce((k, f) => k + (f.lostPages || 1), 0), 0);
    const health = {
      complete: failedCampaigns === 0 && failedPages === 0,
      products: { collected: ordered.length, min: isHub ? HEALTH_LIMITS.minProductsHub : 1 },
      hubListings: {
        attempted: hubListings.length,
        failed: hubListings.filter((c) => c.error).length,
        empty: hubListings.filter((c) => c.empty).length,
      },
      campaigns: { attempted: summaries.length, failed: failedCampaigns, gone: summaries.filter((c) => c.gone).length },
      pages: { attempted: summaries.reduce((n, c) => n + (c.pages || 0), 0), failed: failedPages },
      retries: runStats.retries,
      blocked: runStats.blocked,
      limits: HEALTH_LIMITS,
    };
    console.log(`\nhealth: ${ordered.length} products · ${health.hubListings.failed}/${health.hubListings.attempted} hub listings, ${failedCampaigns}/${health.campaigns.attempted} campaigns and ${failedPages}/${health.pages.attempted} listing pages failed · ${health.retries} retries · ${health.blocked} blocked responses`);
    const refuseIfUnhealthy = () => {
      const problems = assessHealth(health);
      if (problems.length) throw new FatalScrapeError(`scrape too incomplete to publish, wrote nothing: ${problems.join('; ')}`);
    };
    refuseIfUnhealthy();

    // Grids list the national catalog; some products aren't in the target store
    // and would open as dead links (redirect to their category). Flag those so
    // the outputs drop them. products.json keeps every product (with the flag)
    // as the raw record; the presentation/analysis outputs hide accessible:false.
    let verif = { checked: 0, dead: 0 };
    if (STORE_ID) {
      console.log('\nVerifying product links against store…');
      verif = await verifyAccessibility(browser, ordered);
      console.log(`✓ verified ${verif.checked} links · ${verif.dead} not available in store (hidden) · ${verif.inconclusive} inconclusive (shown)`);
      health.verify = { checked: verif.checked, hidden: verif.dead, inconclusive: verif.inconclusive };
      refuseIfUnhealthy();
    } else {
      console.log('\nSCRAPE_STORE_ID unset — skipping the store availability check');
    }

    const reportedTotal = summaries.reduce((s, c) => s + (c.total || 0), 0);
    const jsonPath = outPath('json');
    const csvPath = outPath('csv');
    const htmlPath = outPath('html');
    const aiPath = outPath('ai.json');
    const reportPath = outPath('report.md');
    const payload = {
      scrapedAt: new Date().toISOString(),
      sourceUrl: baseUrl,
      hubMode: isHub,
      health,
      campaigns: summaries,
      reportedTotal,
      collected: ordered.length,
      products: ordered,
    };
    // products.json = complete raw record (dead links flagged). CSV/HTML/AI are
    // consumer outputs, so they drop the store-unavailable products.
    const visible = ordered.filter(isVisible);
    fs.writeFileSync(jsonPath, JSON.stringify(payload));
    fs.writeFileSync(csvPath, toCsv(visible));
    renderHtml(payload, htmlPath);

    // AI-friendly artifacts: a compact, enriched, denormalized JSON for LLMs
    // and a deterministic Markdown digest. Built from a shallow copy carrying
    // postalCode so products.json itself stays unchanged.
    const ai = buildAiPayload({ ...payload, postalCode: POSTAL_CODE });
    fs.writeFileSync(aiPath, JSON.stringify(ai));
    fs.writeFileSync(reportPath, renderReport(ai));

    console.log();
    console.log(`✓ collected ${ordered.length} unique products across ${summaries.length} campaign(s) (sum of campaign totals: ${reportedTotal})`);
    console.log(`  ${visible.length} available in store · ${verif.dead} hidden (not in store / dead link)`);
    console.log(`✓ saved JSON   → ${jsonPath}`);
    console.log(`✓ saved CSV    → ${csvPath}`);
    console.log(`✓ saved HTML   → ${htmlPath} (${visible.length} products, ${kb(htmlPath)} KB)`);
    console.log(`✓ saved AI     → ${aiPath} (${ai.products.length} products, ${ai.promos.length} promos, ${kb(aiPath)} KB)`);
    console.log(`✓ saved report → ${reportPath} (${kb(reportPath)} KB)`);
    if (!health.complete) {
      console.log(`⚠ incomplete: ${failedPages} listing pages / ${failedCampaigns} campaigns failed (within the limits; noted on the page and in products.json "health")`);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  // A known reason to stop is one plain line, and the last one in the log.
  if (e instanceof FatalScrapeError) console.error(`fatal: ${e.message}`);
  else console.error('fatal:', e);
  process.exit(1);
});

module.exports = { renderHtml, assessHealth, verifyAccessibility, scrapeListing, escapeHtml, httpsUrl, safeColor };
