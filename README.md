# Carrefour Offers Scraper

Scraper de las ofertas del supermercado online de Carrefour España. Recorre cada página de una categoría de ofertas y exporta cada producto a **JSON**, **CSV** y una página **HTML** autocontenida con búsqueda y filtros.

## Características

- **Modo hub** (`/c`): descubre todas las campañas `/g` de una categoría y las recorre en paralelo.
- **Modo único** (`/g`): recorre una sola campaña.
- Backoff compartido entre workers ante 429/5xx para no martillear Cloudflare. Un 403 o la página intermedia de Cloudflare ("Just a moment", "Attention Required") cuenta como bloqueo: todos los workers esperan 60 s, y tras 6 respuestas bloqueadas seguidas el scrape aborta en vez de insistir.
- Control de salud: el scrape termina con código ≠ 0 y no escribe nada, así que `run.sh` no publica, si
  - fallan más del 5 % de las campañas o de las páginas de listado (una página que sale vacía antes del total anunciado cuenta como fallida),
  - fallan 2 o más listados del hub (`/g` y categorías de promoción), o más de un tercio de ellos salen vacíos,
  - el modo hub reúne menos de 1000 productos,
  - la verificación de tienda oculta más del 60 % de los productos (señal de una redirección general) o deja sin respuesta concluyente más del 20 %.

  Por debajo de esos límites publica, pero lo deja anotado (ver `health` más abajo) y la página muestra un aviso de "incompleto". Por debajo de esos límites publica, pero lo deja anotado (ver `health` más abajo) y la página muestra un aviso de "incompleto".
- Los listados de carrefour.es se cortan en 1008 resultados, y pedir más allá devuelve un 403 de Cloudflare: el scraper nunca pasa de ahí, marca el listado como `capped`, y si contiene productos 3x2 recorre además las páginas `/s` del 3x2 para recuperar lo que el corte deja fuera.
- Imágenes/medios/fuentes bloqueados a nivel de request → scraping rápido.
- Contextos de navegador separados por worker para evitar solapamiento de resultados.
- Stealth plugin de Puppeteer para reducir detección de automatización.

## Instalación

```bash
npm install
```

Requiere Node.js 18+.

## Uso

```bash
export SCRAPE_POSTAL_CODE=28001   # obligatorio: código postal de los precios

# URL por defecto (ofertas del super), salida en ./products.{json,csv,html}
node scrape.js

# URL personalizada
node scrape.js https://www.carrefour.es/supermercado/ofertas/cat20968591/c

# URL + prefijo de salida personalizado
node scrape.js https://www.carrefour.es/.../g lacteos
```

### Variables de entorno

| Variable             | Por defecto | Descripción                                                        |
|----------------------|-------------|--------------------------------------------------------------------|
| `SCRAPE_POSTAL_CODE` | —           | **Obligatoria.** Código postal cuyos precios se scrapean           |
| `SCRAPE_STORE_ID`    | —           | Tienda contra la que se verifica la disponibilidad; sin ella no se verifica |
| `SCRAPE_WORKERS`     | `3`         | Workers concurrentes en modo hub                                   |
| `SCRAPE_MAX_FAILED_SHARE` | `0.05` | Fracción máxima de campañas, o de páginas de listado, que pueden fallar antes de dar el scrape por fallido |
| `SCRAPE_MAX_HIDDEN_SHARE` | `0.6`  | Fracción máxima de productos que puede ocultar la verificación de tienda (se evalúa con ≥ 500 verificados) |
| `SCRAPE_MAX_UNVERIFIED_SHARE` | `0.2` | Fracción máxima de verificaciones de tienda sin respuesta concluyente |

`run.sh` (scrape en Docker + publicación con `publish-dmz.sh`) las lee de `.env`, que git ignora: copia `.env.example` y rellénalo. Ahí van también el destino de la publicación (`CARREFOUR_DMZ_HOST`, `CARREFOUR_DMZ_DIR`), que `run.sh` comprueba antes de empezar el scrape. Ejecuta el contenedor con `--init`, para que una parada por timeout lo detenga de verdad. Los cambios en `scrape.js`, `analyze.js` o las dependencias sólo llegan a `run.sh` tras reconstruir la imagen: `docker build -t carrefour-scraper .`.

## Salida

- `products.json` — payload completo con metadatos, resumen por campaña y todos los productos.
- `products.csv` — fila por producto, columnas clave para hojas de cálculo.
- `products.html` — página estática con todos los productos embebidos: búsqueda por nombre/marca, filtro por marca y promoción, orden por precio o nombre. Funciona offline.
- `products.ai.json` — vista compacta y enriquecida para análisis con un LLM (~75% más pequeña que `products.json`). Ver abajo.
- `products.report.md` — resumen determinista en Markdown: mejores descuentos, precio por unidad más barato, desglose de promociones, ofertas por categoría y marcas con más ofertas.

### Campos por producto (`products.json`)

`productId`, `name`, `brand`, `url`, `imageUrl`, `price`, `originalPrice`, `pricePerUnit`, `priceText`, `discountText`, `promo` (título, color, descripción, válido hasta, URL de campaña), `catalog`, `documentType`, `pageNumber`, `positionOnPage`, `sourceUrl`.

`discountText` (p. ej. `-23%`) se calcula a partir de `originalPrice` y `price`: las fichas ya no muestran esa etiqueta.

El payload lleva además un bloque `health`: productos reunidos, campañas, listados del hub y páginas intentados y fallidos, reintentos, bloqueos, la verificación de tienda (verificados, ocultos, sin respuesta concluyente) y si el scrape está `complete`. Cada campaña del resumen lleva `pages`, y `failedPages` (con `lostPages`) o `capped` cuando aplica. Una campaña cuyo enlace ya no existe (carrefour.es lo redirige a una página sin listado, normalmente la portada de ofertas) se marca `gone` con la ruta de destino: no es un fallo ni se reintenta, y `health.campaigns.gone` las cuenta. Una redirección a mitad de un listado sí cuenta como página fallida.

### Salida para IA (`products.ai.json`, esquema `carrefour-ai/2`)

Generada por `analyze.js`. Quita campos redundantes, deduplica las promociones en una tabla de consulta y añade señales calculadas para que un LLM no tenga que recomputarlas:

- **`promos[]`** — una entrada por oferta distinta (una misma insignia puede repetirse si cambian condiciones o vigencia; cada producto apunta a la suya), con `title`, `type` (`multibuy`, `second-unit`, `nth-unit`, `multibuy-percent`, `multibuy-price`, `percent-off`, `spend-threshold`, `cashback-coupon`, `chequeahorro`, `shipping`, `bundle`, `price-flag`, `bulk`, `themed`, `other`), `effectiveDiscountPct` estimado, `deferred` + `deferredValuePct`, la condición (`basis`, `minQty`, `minSpend`), `validFrom`/`validUntil` en ISO y la `description` original.
- **`products[]`** — por producto: `id`, `name`, `brand`, `price`, `wasPrice`/`discountPct` (sólo si había precio tachado), `unit` + `unitPrice` (€/kg, €/l, €/ud…; los precios por 100 g/100 ml se convierten a €/kg y €/l, y por docena a €/ud), `category` (inferida del nombre), `promo` (índice en `promos[]`) y `url`.
- **`summary`** — agregados ya calculados: rango y mediana de precios, conteos por tipo de promoción, desglose por promoción (`promoBreakdown`), categorías, marcas top, lo más barato por unidad de medida y los mayores descuentos inmediatos.

`effectiveDiscountPct` es una **estimación** del descuento inmediato si se cumple la condición (comprar `minQty` uds, o gastar `minSpend` €: en ese caso es el mejor caso). Las ofertas `deferred` (cupón o ChequeAhorro) se devuelven en una compra posterior: no llevan `effectiveDiscountPct`; su valor va en `deferredValuePct`.

`analyze.js` también funciona de forma independiente sobre un scrape existente, sin volver a scrapear:

```bash
node analyze.js products.json            # → products.ai.json + products.report.md
node analyze.js products.json salida     # prefijo de salida personalizado
```

## Notas

- El código postal (`SCRAPE_POSTAL_CODE`) va en el cookie `postalCode`, y la tienda (`SCRAPE_STORE_ID`) en el cookie `salepoint` al verificar los enlaces: los listados son nacionales, y un producto que tu tienda no tiene redirige a su categoría, así que se oculta.
- Las imágenes de los productos usan lazy-loading: el scraper lee `data-src` antes que `src` porque las imágenes de productos fuera del viewport nunca se cargan (los requests de imagen están bloqueados por velocidad).
- Licencia ISC (ver [`LICENSE`](LICENSE)), la misma que declara `package.json`. Respeta los `robots.txt` y los términos de servicio del sitio objetivo.
