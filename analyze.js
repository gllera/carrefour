// analyze.js — turn a raw scrape payload into AI-friendly artifacts.
//
// The raw products.json is faithful but verbose: redundant text fields, the
// same promo boilerplate repeated on every product, and no computed signals
// (discount %, comparable unit price, category). That bloats token count and
// makes an LLM do arithmetic it shouldn't have to.
//
// This module derives two things from the raw payload:
//   buildAiPayload(payload) → compact, denormalized, enriched JSON for an LLM
//   renderReport(ai)        → deterministic Markdown digest of the offers
//
// Both are pure functions of the raw payload, so this file also runs standalone
// against an existing products.json without re-scraping:
//   node analyze.js [products.json] [outBase]
//     → writes <outBase>.ai.json and <outBase>.report.md
//
// SCHEMA = 'carrefour-ai/2' (/1 gave deferred offers an effectiveDiscountPct,
// typed ChequeAhorro offers `stacking`, and shared one validity per badge
// title). effectiveDiscountPct is an ESTIMATE of the
// immediate discount once the offer's condition is met. Deferred offers
// (coupons for a later purchase, ChequeAhorro accumulation) carry
// deferred:true and deferredValuePct instead, never effectiveDiscountPct.
// See classifyPromo.

const fs = require('fs');

const SCHEMA = 'carrefour-ai/2';

// Comparable units products are normalized to (€/kg, €/l, …) — drives both the
// LLM notes and the per-unit report sections. See parseUnitPrice.
const UNITS = ['kg', 'l', 'ud', 'lavado', 'm'];

// Single source of the "hidden product" rule: products flagged accessible:false
// by the scraper's store check are dropped from every consumer output
// (HTML, CSV, AI payload); products never checked stay visible.
const isVisible = (p) => p.accessible !== false;

const kb = (p) => Math.round(fs.statSync(p).size / 1024);

// Accent-free lowercase. scrape.js injects this function's source into the HTML
// page's script, so it must stay self-contained (no outside references).
const stripAccents = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => v == null ? null : Math.round(v * 100) / 100;
const num = (s) => parseFloat(String(s).replace(',', '.'));
const fmtNum = (v) => String(v).replace('.', ',');

// ---------------------------------------------------------------------------
// Promo classification. A badge title alone is not enough: themed badges
// ("Air Fryer", "Innovación") cover several mechanics, and the same title can
// carry different conditions ("5€ dto." with a 15 € or a 30 € minimum spend).
// So the mechanics are read from the description first and the title second;
// PROMO_RULES only covers badges whose description says nothing.
//
// effPct is the immediate discount on the qualifying purchase once the
// condition is met (e.g. "2ª unidad -50%": pay 1.5 for 2 = 25 % off the pair).
// Offers paid back later (a coupon for the next purchase, or money accumulated
// in the ChequeAhorro) are deferred: they get deferredValuePct, never effPct.
const PROMO_RULES = {
  'XXL Ahorro':       { type: 'bulk' },
  'Precio Imbatible': { type: 'price-flag' },
  'Super Precio':     { type: 'price-flag' },
  'Lote':             { type: 'bundle' },
  'Air Fryer':        { type: 'themed' },
  'Innovación':       { type: 'themed' },
};

const DATE = String.raw`(\d{2}\/\d{2}\/\d{4})`;
const AMOUNT = String.raw`(\d+(?:[.,]\d+)?)`;

function classifyPromo(title, description) {
  if (!title) return null;
  const t = stripAccents(title);
  const d = stripAccents(description).replace(/\s+/g, ' ');
  const td = `${t} ${d}`;
  const online = /exclusivo online/.test(d) ? ' (solo online)' : '';
  const pctIn = (s) => { const m = s.match(/(\d+)\s*%/); return m ? +m[1] : null; };
  let m;

  // Deferred: the saving is accumulated in the ChequeAhorro ("2x1 Acumula",
  // "-20% Acumulación ChequeAhorro"). Carrefour's "Acumula/Acumulación" badges
  // always mean ChequeAhorro, even when the description omits the word.
  if (/chequeahorro|acumula/.test(td)) {
    if (/\b2\s*x\s*1\b/.test(t) || /ahorra la segunda/.test(d)) {
      return { type: 'chequeahorro', deferred: true, deferredValuePct: 50, minQty: 2,
        basis: 'al comprar 2 uds, el precio de la de menor importe se acumula en el ChequeAhorro' };
    }
    const pct = pctIn(t) ?? pctIn(d);
    return { type: 'chequeahorro', deferred: true, ...(pct != null ? { deferredValuePct: pct } : {}),
      basis: `el ${pct != null ? `${pct} % ` : ''}se acumula en el ChequeAhorro${online}` };
  }
  // Deferred: a coupon for a later purchase ("20% en Cupón", "50% que vuelve").
  if (/cupon|vuelve/.test(td)) {
    const pct = pctIn(t) ?? pctIn(d);
    return { type: 'cashback-coupon', deferred: true, ...(pct != null ? { deferredValuePct: pct } : {}),
      basis: 'cupón para una compra posterior' };
  }
  // "Te descontamos 5€ por la compra de 15€": immediate, best case at the threshold.
  if ((m = d.match(new RegExp(String.raw`descontamos ${AMOUNT}\s*€ por (?:la )?compra (?:minima )?de ${AMOUNT}\s*€`)))) {
    const [off, minSpend] = [num(m[1]), num(m[2])];
    return { type: 'spend-threshold', effPct: round1((off / minSpend) * 100), minSpend,
      basis: `${fmtNum(off)} € menos al gastar ${fmtNum(minSpend)} € en estos productos${online}` };
  }
  // "2ª unidad -70%" / "3ª unidad -50%": the Nth unit at -X% → X/N off the lot.
  const nth = d.match(/compra (\d+) unidades.*?descontamos el (\d+)\s*% en la (\d+)/);
  if (nth || (m = t.match(/(\d+)\s*[ªºa]?\s*unidad\s*-?\s*(\d+)\s*%/))) {
    const [n, pct] = nth ? [+nth[3], +nth[2]] : [+m[1], +m[2]];
    if (n >= 2) {
      return { type: n === 2 ? 'second-unit' : 'nth-unit', effPct: round1(pct / n), minQty: n,
        basis: `al comprar ${n} uds (-${pct} % en la ${n}ª)` };
    }
  }
  // "3x2": buy N, pay M → (N-M)/N off.
  const nxm = d.match(/compra (\d+) unidades.*?paga solo (\d+)/) || t.match(/\b(\d+)\s*x\s*(\d+)\b/);
  if (nxm && +nxm[1] > +nxm[2]) {
    const [n, k] = [+nxm[1], +nxm[2]];
    return { type: 'multibuy', effPct: round1(((n - k) / n) * 100), minQty: n, basis: `al comprar ${n} uds pagas ${k}` };
  }
  // "Comprando 2, -25%": X % off every unit when buying N.
  if ((m = td.match(/comprando (\d+)\s*,?\s*-\s*(\d+)\s*%/))) {
    return { type: 'multibuy-percent', effPct: +m[2], minQty: +m[1], basis: `-${m[2]} % al comprar ${m[1]} uds` };
  }
  // "Comprando 2 …, regalo de …": a free item, value unknown.
  if (/regalo/.test(d)) {
    const n = (m = d.match(/comprando (\d+)/)) ? +m[1] : null;
    return { type: 'bundle', ...(n ? { minQty: n } : {}), basis: n ? `regalo al comprar ${n} uds` : 'regalo' };
  }
  // "Comprando 2 …, la unidad sale a 9,71€": the discount depends on the
  // product's own price, so buildAiPayload computes effPct per product.
  if ((m = d.match(new RegExp(String.raw`comprando (\d+)\b.*?sale a ${AMOUNT}\s*€`)))) {
    const [n, deal] = [+m[1], num(m[2])];
    return { type: 'multibuy-price', minQty: n, dealUnitPrice: deal, basis: `cada ud. sale a ${m[2]} € al comprar ${n}` };
  }
  if (/envio gratis|gastos de envio/.test(td)) {
    const minSpend = (m = d.match(new RegExp(String.raw`compra minima de ${AMOUNT}\s*€`))) ? num(m[1]) : null;
    const order = (m = d.match(new RegExp(String.raw`pedidos superiores a ${AMOUNT}\s*€`))) && num(m[1]) !== minSpend ? `, pedido mínimo ${m[1]} €` : '';
    return { type: 'shipping', ...(minSpend != null ? { minSpend } : {}),
      basis: minSpend != null ? `envío gratis al gastar ${fmtNum(minSpend)} € en estos productos${order}${online}` : 'envío gratis' };
  }
  // "15% dto. en estos productos" / bare "-15%": immediate, unconditional.
  if ((m = d.match(/(\d+)\s*% dto/) || t.match(/^-\s*(\d+)\s*%$/))) return { type: 'percent-off', effPct: +m[1] };
  const exact = PROMO_RULES[title];
  if (exact) return { ...exact };
  if ((m = t.match(/-\s*(\d+)\s*%/))) return { type: 'percent-off', effPct: +m[1] };
  return { type: 'other' };
}

// dd/mm/yyyy → yyyy-mm-dd.
const toIso = (d) => {
  const m = (d || '').match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};

// The offer's validity window. The badge's validUntil is per product and wins:
// the description is the campaign's generic text, and a product can leave the
// offer before the campaign ends (badge "hasta el 05/12" under "del 24/11 al
// 10/12"). The description supplies the start ("del … al …").
function parseValidity(promo) {
  if (!promo) return {};
  const desc = promo.description || '';
  const range = desc.match(new RegExp(String.raw`del\s+${DATE}\s+al\s+${DATE}`, 'i'));
  const until = desc.match(new RegExp(String.raw`hasta el\s+${DATE}`, 'i'));
  const validUntil = toIso(promo.validUntil) || (range ? toIso(range[2]) : null) || (until ? toIso(until[1]) : null);
  let validFrom = range ? toIso(range[1]) : null;
  // Coupon descriptions carry the coupon's redemption window, which starts
  // after the offer ends: that is not the offer's start (ISO sorts lexically).
  if (validFrom && validUntil && validFrom > validUntil) validFrom = null;
  return { validFrom, validUntil };
}

// One promos[] entry for a product's promo. Entries are deduplicated on their
// whole content, so products only share an entry when title, mechanics,
// validity window and description all match.
function describePromo(promo, price) {
  const cls = classifyPromo(promo.title, promo.description) || {};
  let effPct = cls.effPct;
  // A product already at or below the deal's unit price saves nothing (the
  // description usually means another pack size): no discount, not 0 %.
  if (cls.dealUnitPrice != null) {
    const pct = price > 0 ? round1((1 - cls.dealUnitPrice / price) * 100) : null;
    effPct = pct > 0 ? pct : undefined;
  }
  const { validFrom, validUntil } = parseValidity(promo);
  return {
    title: promo.title,
    type: cls.type || 'other',
    ...(effPct != null ? { effectiveDiscountPct: effPct } : {}),
    ...(cls.deferred ? { deferred: true } : {}),
    ...(cls.deferredValuePct != null ? { deferredValuePct: cls.deferredValuePct } : {}),
    ...(cls.basis ? { basis: cls.basis } : {}),
    ...(cls.minQty != null ? { minQty: cls.minQty } : {}),
    ...(cls.minSpend != null ? { minSpend: cls.minSpend } : {}),
    ...(validFrom ? { validFrom } : {}),
    ...(validUntil ? { validUntil } : {}),
    ...(promo.description ? { description: promo.description.replace(/\s+/g, ' ').trim() } : {}),
  };
}

// ---------------------------------------------------------------------------
// Coarse category inference from the product name. catalog/documentType are
// always "food", so they're useless for grouping — but the name is reliable.
//
// Keywords match whole words of the accent-free name (each word may take a
// plural "s" / "es"): "pan" no longer matches "Pantene" or "panceta". A trailing
// "*" makes a keyword a prefix ("congelad*"); a leading "^" makes it match only
// at the start of the name.
//
// Spanish names lead with the product type ("Gel de ducha … con leche y miel",
// "Champú … aceite de aguacate"), so within a pass the keyword found earliest
// in the name wins, the longer keyword on a tie ("tomate frito" over "tomate"),
// then the earlier category. A word right after "sabor" / "aroma" is a flavour
// or scent ("Bebida energética sabor plátano"), never the product.
// Passes run in order; the first pass with a hit decides:
//   1. priority: pets and babies, whose food words ("pienso de pollo para
//      perro", "leche infantil") would otherwise land them in Carne/Lácteos;
//   2. strong: words that only name non-food goods ("champú", "detergente",
//      "facial", "lavados"), so flavour and scent words ("fresa", "limón",
//      "aceite de argán") never pull cosmetics or cleaners into food;
//   3. keywords: everything else;
//   4. fallback: a size in cl, a can or a bottle is a drink.
const CATEGORY_RULES = [
  { cat: 'Mascotas', priority: ['pienso', 'para perro', 'para gato', 'mascota', 'felix', 'whiskas', 'friskies', 'pedigree', 'purina', 'dentastix', 'brekkies', 'catisfactions'] },
  { cat: 'Bebé', priority: ['infantil', 'papilla', 'potito', 'pañal', 'toallitas bebe', 'bebe', 'blemil', 'almiron', 'nan optipro', 'nutriben', 'blevit', 'puleva peques', 'dodot', 'drynites', 'huggies', 'hero solo', 'pediasure', 'desde 4 meses', 'desde 6 meses', 'desde 8 meses', 'desde 10 meses', 'desde 12 meses', 'leche de continuacion', 'leche de crecimiento'] },
  { cat: 'Limpieza y hogar',
    strong: ['detergente', 'suavizante', 'lejia', 'limpia*', 'multiusos', 'friegasuelos', 'fregasuelos', 'lavavajilla', 'bayeta', 'estropajo', 'salvaunas', 'gamuza', 'fregona', 'mopa', 'escoba', 'recogedor', 'bolsa de basura', 'ambientador', 'insecticida', 'antimosquitos', 'colgador wc', 'wc', 'inodoro', 'desatascador', 'desinfectante', 'quitamanchas', 'eliminador de manchas', 'eliminador manchas', 'perfume para la ropa', 'lavados', 'pila', 'papel higienico', 'papel de cocina', 'rollo de cocina', 'servilleta', 'pañuelo', 'papel de aluminio', 'papel aluminio', 'film transparente', 'abrillantador', 'antical', 'baliza'],
    keywords: ['fairy', 'finish', 'ariel', 'skip', 'mimosin', 'don limpio', 'bref', 'somat', 'wipp', 'dixan', 'norit', 'lenor', 'vernel', 'glade', 'air wick', 'spontex', 'vileda', 'scottex', 'colhogar', 'renova', 'kh7', 'cillit bang', 'ajax', 'asevi', 'sanytol', 'energizer', 'duracell', 'varta'] },
  { cat: 'Cuidado personal',
    strong: ['gel de ducha', 'gel de baño', 'gel ducha', 'gel de afeitado', 'gel de masaje', 'gel limpiador', 'gel intimo', 'gel hidratante', 'gel ultra hidratante', 'gel de manos', 'gel fijador', 'limpiador facial', 'espuma limpiadora', 'champu', 'acondicionador', 'mascarilla', 'serum', 'tinte', 'coloracion', 'colorante permanente', 'laca', 'espuma de afeitar', 'after shave', 'aftershave', 'desodorante', 'antitranspirante', 'roll on', 'dentifrico', 'pasta de dientes', 'pasta dental', 'enjuague bucal', 'colutorio', 'cepillo dental', 'cepillo de dientes', 'hilo dental', 'protesis dental', 'colonia', 'eau de toilette', 'eau de parfum', 'perfume', 'crema hidratante', 'crema facial', 'crema corporal', 'crema de manos', 'crema de pies', 'crema de dia', 'crema de noche', 'crema antiarrugas', 'crema de peinar', 'crema depilatoria', 'crema solar', 'crema de afeitado', 'protector solar', 'bronceador', 'aftersun', 'leche corporal', 'leche limpiadora', 'leche solar', 'aceite capilar', 'aceite corporal', 'aceite facial', 'aceite limpiador', 'aceite de masaje', 'aceite diario', 'aceite en crema', 'aceite pre', 'elixir', 'capilar', 'facial', 'corporal', 'cabello', 'pelo', 'barba', 'piel sensible', 'piel seca', 'piel normal', 'piel grasa', 'piel mixta', 'contorno de ojos', 'contorno ojos', 'ojeras', 'desmaquillante', 'desmaquillador', 'micelar', 'jabon', 'lubricante', 'preservativo', 'protegeslip', 'salvaslip', 'compresa', 'tampon', 'incontinencia', 'braguitas', 'maquinilla', 'cuchilla', 'afeitar', 'afeitado', 'depilatori*', 'maquillaje', 'pintalabios', 'labial', 'rimel', 'esmalte de uñas', 'quitaesmalte', 'bastoncillos', 'peine', 'antiarrugas', 'anti arrugas', 'antiedad', 'anti edad', 'antimanchas', 'anti manchas', 'antiflacidez', 'anti flacidez', 'anticaida', 'antiencrespamiento', 'retinol', 'hialuronico', 'sin aclarado', 'spf', 'tratamiento intensivo', 'higiene intima', 'borrador de bolsas', 'recortadora', 'depiladora'],
    keywords: ['gel', 'espuma', 'hidratante', 'locion', 'neceser', 'parche', 'gillette', 'gillettelabs', 'nivea', 'l oreal', 'revitalift', 'pantene', 'garnier', 'herbal essences', 'dove', 'sanex', 'colgate', 'oral b', 'durex', 'evax', 'ausonia', 'tampax', 'gliss', 'tresemme', 'elvive', 'fructis', 'rexona', 'axe', 'veet', 'wilkinson', 'revuele', 'olay'] },
  { cat: 'Charcutería', keywords: ['jamon', 'chorizo', 'salchichon', 'fuet', 'embuchado', 'lomo embuchado', 'lomo iberico', 'lomo curado', 'mortadela', 'salami', 'salame', 'embutido', 'fiambre', 'pate', 'foie', 'sobrasada', 'cecina', 'lacon', 'chopped', 'paleta', 'guanciale', 'surtido iberico'] },
  { cat: 'Lácteos y huevos', keywords: ['leche', 'yogur', 'yogurt', 'queso', 'quesito', 'mantequilla', 'margarina', 'nata', 'kefir', 'cuajada', 'natillas', 'mascarpone', 'requeson', 'huevo', 'flan', 'bifidus', 'skyr', 'postre lacteo', 'mousse', 'arroz con leche', 'crema inglesa', 'crema de queso', 'crema de untar', 'preparado de soja', 'postre de soja', 'batido', 'actimel', 'activia', 'petit suisse', 'philadelphia', 'burrata', 'mozzarella'] },
  { cat: 'Pescado y marisco', keywords: ['atun', 'bonito', 'merluza', 'salmon', 'bacalao', 'gamba', 'gambon', 'langostino', 'marisco', 'sardina', 'sardinilla', 'anchoa', 'mejillon', 'almeja', 'berberecho', 'navaja', 'vieira', 'cigala', 'bogavante', 'centollo', 'buey de mar', 'pulpo', 'calamar', 'chipiron', 'chopiron', 'sepia', 'surimi', 'palitos de mar', 'pescado', 'boqueron', 'rape', 'dorada', 'lubina', 'corvina', 'lenguado', 'trucha', 'caballa', 'melva', 'huevas', 'caviar', 'bocas y pechos', 'pescanova', 'langosta', 'cola de rape', 'cola de langosta', 'lomo de merluza', 'lomo de bacalao', 'lomo de salmon', 'lomo de atun', 'solomillo de salmon', 'solomillo de atun', 'barrita de surimi', 'carne de vieira', 'carabinero', 'pota'] },
  { cat: 'Carne y aves', keywords: ['pollo', 'cerdo', 'ternera', 'vacuno', 'añojo', 'buey', 'vaca', 'lomo', 'chuleta', 'salchicha', 'hamburguesa', 'burger', 'bacon', 'panceta', 'pavo', 'cordero', 'costilla', 'solomillo', 'carne', 'magro', 'butifarra', 'pato', 'muslo', 'contramuslo', 'pechuga', 'alitas', 'entrecot', 'cadera', 'babilla', 'secreto iberico', 'presa iberica', 'pluma iberica', 'estofado', 'rabo', 'conejo', 'codorniz', 'cochinillo', 'lechazo', 'cabrito', 'san jacobo', 'cordon bleu', 'escalope', 'preparado de carne'] },
  { cat: 'Frutas y verduras', keywords: ['manzana', 'platano', 'naranja', 'tomate', 'lechuga', 'patata', 'cebolla', 'cebolleta', 'zanahoria', 'pimiento', 'fresa', 'verdura', 'ensalada', 'pepino', 'calabacin', 'calabaza', 'brocoli', 'coliflor', 'champiñon', 'seta', 'aguacate', 'mandarina', 'clementina', 'limon', 'pera', 'uva', 'sandia', 'melon', 'kiwi', 'fruta', 'mango', 'piña', 'alcachofa', 'lombarda', 'repollo', 'espinaca', 'acelga', 'puerro', 'berenjena', 'judias verdes', 'judia verde', 'canonigo', 'rucula', 'granada', 'caqui', 'arandano', 'frambuesa', 'melocoton', 'ciruela', 'cereza'] },
  { cat: 'Congelados', keywords: ['congelad*', 'ultracongelad*', 'helado', 'bombon helado', 'varitas', 'nuggets', 'croqueta', 'peskitos', 'fingers', 'patatas prefritas'] },
  { cat: 'Panadería y bollería', keywords: ['pan', 'pan de molde', 'bolleria', 'bollo', 'bollito', 'croissant', 'cruasan', 'magdalena', 'galleta', 'bizcocho', 'tostada', 'tosta', 'biscote', 'donut', 'napolitana', 'palmera', 'gofre', 'masa', 'hojaldre', 'vol au vent', 'tartaleta', 'berlina', 'bagel', 'brioche', 'panettone', 'pandoro', 'baguette', 'chapata', 'picos', 'regaña', 'colines', 'tortilla de trigo', 'tortilla mexicana', 'tortilla integral', 'tortilla de maiz', 'wrap', 'churro', 'porras', 'ensaimada', 'roscon', 'sobao', 'muffin', 'tarta', 'coulant'] },
  { cat: 'Cereales y dulces', keywords: ['cereal', 'muesli', 'granola', 'copos de avena', 'avena', 'mermelada', 'confitura', 'miel', 'cacao', 'crema de cacao', 'crema de chocolate', 'colacao', 'cola cao', 'nesquik', 'chocolate', 'chocolatina', 'bombon', 'turron', 'polvoron', 'mantecado', 'marquesa', 'torta imperial', 'pastel de yema', 'mazapan', 'peladilla', 'barquillo', 'calendario de adviento', 'nevadito', 'caramelo', 'chicle', 'gominola', 'golosina', 'regaliz', 'nocilla', 'nutella', 'barrita', 'kinder', 'ferrero'] },
  { cat: 'Aperitivos y snacks', keywords: ['patata frita', 'snack', 'aperitivo', 'frutos secos', 'almendra', 'nuez', 'nueces', 'cacahuete', 'crema de cacahuete', 'pistacho', 'avellana', 'anacardo', 'pipas', 'semillas', 'aceituna', 'nachos', 'tortitas', 'crackers', 'patata chip', 'chips', 'cortezas', 'bocabits', 'palomitas', 'kikos', 'canape', 'matutano', 'cheetos'] },
  { cat: 'Pasta, arroz y legumbres', keywords: ['pasta', 'espagueti', 'spaghetti', 'macarr*', 'tallarin', 'arroz', 'lenteja', 'garbanzo', 'garbanza', 'alubia', 'judion', 'judia blanca', 'fabes', 'fideo', 'fideua', 'cuscus', 'quinoa', 'legumbre', 'noodles', 'gnocchi', 'gnocchetti', 'fettu*', 'tortellini', 'ravioli', 'mezzelune', 'soja texturizada', 'tofu', 'letritas', 'penne', 'fusilli', 'tagliatelle'] },
  { cat: 'Aceite, salsas y condimentos', keywords: ['aceite', 'vinagre', 'salsa', 'ketchup', 'mayonesa', 'mostaza', 'tomate frito', 'sofrito', 'caldo', 'especia', 'pimienta', 'oregano', 'sal', 'sazonador', 'chutney', 'guacamole', 'hummus', 'alioli', 'pesto', 'pimenton', 'comino', 'curry', 'azafran', 'trufa rallada'] },
  { cat: 'Harina, azúcar y repostería', keywords: ['harina', '^azucar', 'edulcorante', 'sacarina', 'levadura', 'gasificante', 'bicarbonato', 'maicena', 'aroma de vainilla', 'gelatina', 'preparado para', 'preparado en polvo', 'tapioca', 'reposteria'] },
  { cat: 'Conservas', keywords: ['conserva', 'esparrago', 'maiz', 'guisante', 'encurtido', 'pepinillo', 'lata de', 'tomate triturado', 'tomate natural'] },
  { cat: 'Café e infusiones', keywords: ['cafe', 'te', 'infusion', 'manzanilla', 'poleo', 'tila', 'rooibos', 'boldo', 'valeriana', 'cola de caballo', 'en bolsitas', 'descafeinado', 'nescafe', 'dolce gusto', 'nespresso', 'tassimo', 'capsula', 'capuccino', 'cappuccino', 'espresso', 'achicoria', 'matcha'] },
  { cat: 'Bebidas', keywords: ['agua', 'refresco', 'cola', 'coca cola', 'pepsi', '7up', 'dr pepper', 'fanta', 'sprite', 'gaseosa', 'ginger ale', 'schweppes', 'kombucha', 'cerveza', 'vino', 'tinto', 'cava', 'champan', 'champagne', 'espumoso', 'lambrusco', 'sangria', 'tinto de verano', 'zumo', 'nectar', 'tonica', 'bitter', 'sidra', 'vermut', 'martini', 'ginebra', 'gin', 'ron', 'whisky', 'whiskey', 'vodka', 'eristoff', 'brandy', 'licor', 'crema de orujo', 'orujo', 'amaretto', 'pacharan', 'tequila', 'mojito', 'combinado', 'mosto', 'isotonic*', 'energetica', 'monster', 'aquarius', 'nestea', 'bebida', 'horchata', 'limonada', 'lemonade', 'royal bliss', 'trina', 'robinsons'] },
  { cat: 'Platos preparados', keywords: ['pizza', 'minipizza', 'preparado', 'precocinad*', 'lasaña', 'canelon', 'gyoza', 'dumplings', 'bao', 'empanada', 'empanadilla', 'pannini', 'panini', 'piadina', 'piccolinis', 'albondiga', 'gazpacho', 'salmorejo', 'vichyssoise', 'sopa', 'crema de', 'crema natural', 'pure', 'tortilla de patata', 'tortilla con cebolla', 'gratinado', 'rollito', 'paella', 'fabada', 'cocido', 'callos', 'ensaladilla', 'sandwich', 'burrito', 'kebab', 'ensalada de pasta'] },
];
const DRINK_FALLBACK = ['cl', 'lata', 'botella'];

// Name / keyword normalizer for matching: accent-free, punctuation → space.
const normWords = (s) => stripAccents(s).replace(/[^a-z0-9]+/g, ' ').trim();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Keywords compiled once at load — inferCategory runs per product (twice: AI
// payload + HTML tagging).
function compileKeyword(cat, order, kw) {
  const head = kw.startsWith('^');
  const prefix = kw.endsWith('*');
  const core = normWords(kw.replace(/^\^|\*$/g, ''));
  const words = core.split(' ').map(escapeRe).join('(?:s|es)? ');
  const re = new RegExp(`${head ? '^' : ''} ${words}${prefix ? '' : '(?:s|es)? '}`, 'g');
  return { cat, order, re, len: core.length };
}
const compilePass = (field) => CATEGORY_RULES.flatMap((r, i) => (r[field] || []).map((kw) => compileKeyword(r.cat, i, kw)));
const CATEGORY_PASSES = [
  compilePass('priority'),
  compilePass('strong'),
  compilePass('keywords'),
  DRINK_FALLBACK.map((kw) => compileKeyword('Bebidas', 0, kw)),
];

const FLAVOUR_BEFORE = / (?:sabor|aroma)(?: (?:a|de))?$/;

// Index of the first match of compiled keyword k in n that isn't a flavour.
function firstMatch(k, n) {
  k.re.lastIndex = 0;
  for (let m; (m = k.re.exec(n)); k.re.lastIndex = m.index + 1) {
    if (!FLAVOUR_BEFORE.test(n.slice(0, m.index))) return m.index;
  }
  return -1;
}

function inferCategory(name) {
  const n = ` ${normWords(name)} `;
  for (const pass of CATEGORY_PASSES) {
    let best = null;
    for (const k of pass) {
      const index = firstMatch(k, n);
      if (index < 0) continue;
      if (!best || index < best.index || (index === best.index && (k.len > best.len || (k.len === best.len && k.order < best.order)))) {
        best = { index, len: k.len, order: k.order, cat: k.cat };
      }
    }
    if (best) return best.cat;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Unit price. Carrefour prices some products per 100 ml / 100 g and eggs per
// dozen; those are rescaled to €/l, €/kg and €/ud so every unitPrice of one unit
// is comparable. "3,47 €/l" → { unit: 'l', unitPrice: 3.47 };
// "0,35 €/100ml" → { unit: 'l', unitPrice: 3.5 }. Returns {} if absent.
const UNIT_SCALE = {
  kg: ['kg', 1], kilo: ['kg', 1], g: ['kg', 1000], gr: ['kg', 1000],
  l: ['l', 1], litro: ['l', 1], ml: ['l', 1000], cl: ['l', 100],
  ud: ['ud', 1], u: ['ud', 1], unidad: ['ud', 1], docena: ['ud', 1 / 12],
  lavado: ['lavado', 1], m: ['m', 1],
};
function parseUnitPrice(ppuText, pricePerUnit) {
  const m = (ppuText || '').match(/€\s*\/\s*(\d+(?:[.,]\d+)?)?\s*([a-zA-Z]+)/);
  if (!m || pricePerUnit == null) return {};
  const qty = m[1] ? num(m[1]) : 1;
  const raw = m[2].toLowerCase();
  const scale = UNIT_SCALE[raw];
  // An unknown unit keeps its own label (quantity included), so it never mixes
  // with a known one.
  if (!scale || !(qty > 0)) return { unit: m[1] ? `${m[1]}${raw}` : raw, unitPrice: round2(pricePerUnit) };
  return { unit: scale[0], unitPrice: round2((pricePerUnit * scale[1]) / qty) };
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// ---------------------------------------------------------------------------
// buildAiPayload: compact, denormalized, enriched view of the raw payload.
function buildAiPayload(payload) {
  const raw = (payload.products || []).filter((p) => isVisible(p) && (p.name || p.url));

  // Dedupe promos into a lookup table; products reference a promo by index.
  // The key is the entry's whole content (title, mechanics, validity window,
  // description), so a product never inherits another product's dates or
  // conditions under a shared title.
  const promoIndex = new Map(); // entry JSON -> id
  const promos = [];
  const promoIdFor = (p) => {
    if (!p.promo?.title) return null;
    const entry = describePromo(p.promo, p.price);
    const key = JSON.stringify(entry);
    if (promoIndex.has(key)) return promoIndex.get(key);
    const id = promos.length;
    promos.push({ id, ...entry });
    promoIndex.set(key, id);
    return id;
  };

  const products = raw.map((p) => {
    const promoId = promoIdFor(p);
    const { unit, unitPrice } = parseUnitPrice(p.pricePerUnitText, p.pricePerUnit);
    const discountPct = (p.originalPrice && p.price != null && p.originalPrice > p.price)
      ? Math.round((1 - p.price / p.originalPrice) * 100)
      : null;
    const category = inferCategory(p.name);
    return {
      id: p.productId || p.url,
      name: p.name,
      ...(p.brand ? { brand: p.brand } : {}),
      price: round2(p.price),
      ...(p.originalPrice != null ? { wasPrice: round2(p.originalPrice) } : {}),
      ...(discountPct != null ? { discountPct } : {}),
      ...(unit && unitPrice != null ? { unit, unitPrice } : {}),
      ...(category ? { category } : {}),
      ...(promoId != null ? { promo: promoId } : {}),
      url: p.url,
    };
  });

  // Aggregates — give the LLM the overview for free instead of making it
  // recompute over 1.6k rows.
  const prices = products.map((p) => p.price).filter((v) => v != null);
  const brandCounts = tally(products.map((p) => p.brand));
  const catCounts = tally(products.map((p) => p.category));
  const promoTypeCounts = tally(products.map((p) => p.promo != null ? promos[p.promo].type : null));

  // Per-promo product counts. Reporting a rate per *type* is misleading when a
  // type spans rates (e.g. "2ª unidad -50%" and "-70%" are both second-unit),
  // so we break down by the individual promo and attach its own count. Entries
  // of one title stay together (busiest title first) so its variants read as a
  // group.
  const promoCounts = new Array(promos.length).fill(0);
  for (const p of products) if (p.promo != null) promoCounts[p.promo]++;
  const titleCounts = new Map();
  for (const pr of promos) titleCounts.set(pr.title, (titleCounts.get(pr.title) || 0) + promoCounts[pr.id]);
  const promoBreakdown = promos
    .map((pr) => ({ ...pr, count: promoCounts[pr.id] }))
    .sort((a, b) => titleCounts.get(b.title) - titleCounts.get(a.title)
      || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0)
      || b.count - a.count || a.id - b.id);

  // Cheapest per comparable unit (kg / l / ud / lavado …).
  const byUnit = {};
  for (const p of products) {
    if (!p.unit || p.unitPrice == null) continue;
    (byUnit[p.unit] ??= []).push(p);
  }
  const cheapestPerUnit = {};
  for (const [u, arr] of Object.entries(byUnit)) {
    cheapestPerUnit[u] = arr.slice().sort((a, b) => a.unitPrice - b.unitPrice).slice(0, 8)
      .map((p) => ({ name: p.name, ...(p.brand ? { brand: p.brand } : {}), unitPrice: p.unitPrice, unit: u, price: p.price }));
  }

  const topImmediateDiscounts = products.filter((p) => p.discountPct != null)
    .sort((a, b) => b.discountPct - a.discountPct).slice(0, 20)
    .map((p) => ({ name: p.name, ...(p.brand ? { brand: p.brand } : {}), price: p.price, wasPrice: p.wasPrice, discountPct: p.discountPct }));

  const summary = {
    productCount: products.length,
    brandCount: brandCounts.length,
    categoryCount: catCounts.length,
    campaignCount: (payload.campaigns || []).length,
    price: {
      min: prices.length ? round2(Math.min(...prices)) : null,
      max: prices.length ? round2(Math.max(...prices)) : null,
      median: round2(median(prices)),
      mean: prices.length ? round2(prices.reduce((s, v) => s + v, 0) / prices.length) : null,
    },
    withPromo: products.filter((p) => p.promo != null).length,
    withImmediateDiscount: products.filter((p) => p.discountPct != null).length,
    uncategorized: products.filter((p) => !p.category).length,
    promoTypes: Object.fromEntries(promoTypeCounts),
    promoBreakdown,
    categories: Object.fromEntries(catCounts),
    topBrands: brandCounts.slice(0, 25).map(([brand, count]) => ({ brand, count })),
    cheapestPerUnit,
    topImmediateDiscounts,
  };

  return {
    schema: SCHEMA,
    scrapedAt: payload.scrapedAt,
    sourceUrl: payload.sourceUrl,
    currency: 'EUR',
    postalCode: payload.postalCode ?? null,
    notes: [
      'promos[] has one entry per distinct offer: the same badge title can appear several times with different conditions or validity windows. Each product points to its own entry.',
      'effectiveDiscountPct in promos[] estimates the immediate discount once the offer condition is met (minQty units, or minSpend € spent on the promo products; basis says which). For spend thresholds it is the best case, at exactly minSpend.',
      'Promos with deferred:true return value on a later purchase (a coupon, or money accumulated in the ChequeAhorro): deferredValuePct is that value, and they have no effectiveDiscountPct because they are not an immediate price cut.',
      `unitPrice is the price per unit (unit field: ${UNITS.join(', ')}); prices Carrefour shows per 100 g / 100 ml are converted to €/kg and €/l, and per dozen to €/ud, so compare unitPrice only within one unit.`,
      'discountPct is an immediate price cut, present only when a strikethrough original price was shown.',
      'category is inferred from the product name (heuristic); uncategorized products have no category field.',
    ],
    promos,
    summary,
    products,
  };
}

function tally(values) {
  const m = new Map();
  for (const v of values) if (v) m.set(v, (m.get(v) || 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

// ---------------------------------------------------------------------------
// renderReport: deterministic Markdown digest. No LLM — just the headline
// findings a shopper (or an LLM summarizing further) would want up front.
const eur = (v) => v == null ? '—' : `${v.toFixed(2).replace('.', ',')} €`;
const mdEsc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

function renderReport(ai) {
  const s = ai.summary;
  const L = [];
  L.push(`# Carrefour — Análisis de ofertas`);
  L.push('');
  L.push(`_Fuente: ${ai.sourceUrl} · capturado ${ai.scrapedAt} · CP ${ai.postalCode ?? '—'}_`);
  L.push('');

  L.push(`## Resumen`);
  L.push('');
  L.push(`- **Productos:** ${s.productCount}`);
  L.push(`- **Marcas:** ${s.brandCount} · **Categorías:** ${s.categoryCount} · **Campañas:** ${s.campaignCount}`);
  L.push(`- **Precio:** ${eur(s.price.min)} – ${eur(s.price.max)} (mediana ${eur(s.price.median)}, media ${eur(s.price.mean)})`);
  L.push(`- **Con promoción:** ${s.withPromo} · **con descuento inmediato (precio tachado):** ${s.withImmediateDiscount}`);
  if (s.uncategorized) L.push(`- **Sin categorizar:** ${s.uncategorized}`);
  L.push('');

  // Promociones — one row per distinct offer (not per type or per title), so
  // the discount and dates shown always match the products counted.
  L.push(`## Promociones`);
  L.push('');
  L.push(`| Promoción | Tipo | Productos | Dto. efectivo | Vigencia | Condición |`);
  L.push(`| --- | --- | ---: | ---: | --- | --- |`);
  for (const p of s.promoBreakdown) {
    const eff = p.effectiveDiscountPct != null ? `${fmtNum(p.effectiveDiscountPct)}%` : '—';
    const when = p.validFrom ? `${p.validFrom} → ${p.validUntil || '—'}` : (p.validUntil ? `hasta ${p.validUntil}` : '—');
    const note = p.deferred
      ? `diferido${p.deferredValuePct != null ? ` ${fmtNum(p.deferredValuePct)}%` : ''}: ${p.basis || ''}`
      : (p.basis || '');
    L.push(`| ${mdEsc(p.title)} | ${mdEsc(p.type)} | ${p.count} | ${eff} | ${when} | ${mdEsc(note)} |`);
  }
  L.push('');

  // Immediate discounts.
  if (s.topImmediateDiscounts.length) {
    L.push(`## Mayores descuentos inmediatos (precio tachado)`);
    L.push('');
    L.push(`| Producto | Marca | Antes | Ahora | Dto. |`);
    L.push(`| --- | --- | ---: | ---: | ---: |`);
    for (const p of s.topImmediateDiscounts) {
      L.push(`| ${mdEsc(p.name)} | ${mdEsc(p.brand || '')} | ${eur(p.wasPrice)} | ${eur(p.price)} | **−${p.discountPct}%** |`);
    }
    L.push('');
  }

  // Cheapest per unit: the known units in their usual order, then any other
  // unit the summary holds, so the report never drops a group the JSON has.
  L.push(`## Precio por unidad más barato`);
  L.push('');
  L.push(`_Comparativa de valor por unidad de medida (incluye productos básicos como sal, azúcar o harina). Los precios por 100 g / 100 ml se muestran convertidos a €/kg y €/l._`);
  L.push('');
  const units = [...UNITS, ...Object.keys(s.cheapestPerUnit).filter((u) => !UNITS.includes(u)).sort()];
  for (const u of units) {
    const arr = s.cheapestPerUnit[u];
    if (!arr?.length) continue;
    L.push(`### €/${u} (${u})`);
    L.push('');
    L.push(`| Producto | Marca | €/${u} | Precio |`);
    L.push(`| --- | --- | ---: | ---: |`);
    for (const p of arr) {
      L.push(`| ${mdEsc(p.name)} | ${mdEsc(p.brand || '')} | ${p.unitPrice.toFixed(2).replace('.', ',')} | ${eur(p.price)} |`);
    }
    L.push('');
  }

  // Categories.
  const cats = Object.entries(s.categories);
  if (cats.length) {
    L.push(`## Ofertas por categoría`);
    L.push('');
    L.push(`| Categoría | Productos |`);
    L.push(`| --- | ---: |`);
    for (const [cat, count] of cats) L.push(`| ${mdEsc(cat)} | ${count} |`);
    L.push('');
  }

  // Top brands.
  L.push(`## Marcas con más ofertas`);
  L.push('');
  L.push(`| Marca | Productos |`);
  L.push(`| --- | ---: |`);
  for (const { brand, count } of s.topBrands) L.push(`| ${mdEsc(brand)} | ${count} |`);
  L.push('');

  L.push(`---`);
  L.push(`_Descuentos efectivos estimados, con la condición de la oferta cumplida; los cupones y el ChequeAhorro (diferido) se devuelven en una compra posterior. Datos públicos de carrefour.es para uso personal._`);
  L.push('');
  return L.join('\n');
}

module.exports = { buildAiPayload, renderReport, inferCategory, isVisible, eur, stripAccents, kb };

// CLI: backfill/regenerate from an existing scrape without re-scraping.
if (require.main === module) {
  const path = require('path');
  const inPath = process.argv[2] || 'products.json';
  const outBase = process.argv[3] || inPath.replace(/\.json$/, '');
  const payload = JSON.parse(fs.readFileSync(inPath, 'utf8'));
  const ai = buildAiPayload(payload);
  const aiPath = path.resolve(`${outBase}.ai.json`);
  const mdPath = path.resolve(`${outBase}.report.md`);
  fs.writeFileSync(aiPath, JSON.stringify(ai));
  fs.writeFileSync(mdPath, renderReport(ai));
  console.log(`✓ ${ai.products.length} products, ${ai.promos.length} promos, ${ai.summary.categoryCount} categories`);
  console.log(`✓ AI JSON  → ${aiPath} (${kb(aiPath)} KB)`);
  console.log(`✓ report   → ${mdPath} (${kb(mdPath)} KB)`);
}
