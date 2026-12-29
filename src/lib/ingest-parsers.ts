// Parsers puros de las fuentes de conciertos. Sin dependencias de red ni de
// Supabase para poder testearlos con fixtures HTML/markdown descargados.

export type ScrapedEvent = {
  title: string;
  artist: string | null;
  venue: string | null;
  date: string | null; // YYYY-MM-DD
  time: string | null; // HH:MM
  price: string | null;
  description: string | null;
  image_url: string | null;
  buy_url: string | null;
  locality: string | null; // ciudad según la fuente, si la publica
  // Live Pass publica la coordenada del venue en su JSON-LD. Cuando viene, es
  // mejor que VENUE_COORDS: no depende de que alguien haya cargado el lugar a
  // mano, así que funciona con salas que la tabla no conoce.
  lat?: number | null;
  lng?: number | null;
  region?: string | null; // provincia según la fuente, si la publica
};

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  ene: 1,
  enero: 1,
  feb: 2,
  february: 2,
  febrero: 2,
  mar: 3,
  march: 3,
  marzo: 3,
  apr: 4,
  april: 4,
  abr: 4,
  abril: 4,
  may: 5,
  mayo: 5,
  jun: 6,
  june: 6,
  junio: 6,
  jul: 7,
  july: 7,
  julio: 7,
  aug: 8,
  august: 8,
  ago: 8,
  agosto: 8,
  sep: 9,
  sept: 9,
  september: 9,
  septiembre: 9,
  oct: 10,
  october: 10,
  octubre: 10,
  nov: 11,
  november: 11,
  noviembre: 11,
  dec: 12,
  december: 12,
  dic: 12,
  diciembre: 12,
};

function toIsoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function normalizeDate(input: string | null | undefined): string | null {
  if (!input) return null;
  const iso = input.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  // DD/MM/YYYY (formato de Dale Play)
  const dmy = input.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dmy) return toIsoDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  const parsed = new Date(input);
  if (!isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return null;
}

export function safeHttpUrl(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

function absolutizeUrl(input: string | null | undefined, baseUrl: string): string | null {
  if (!input) return null;
  try {
    return safeHttpUrl(new URL(input, baseUrl).toString());
  } catch {
    return safeHttpUrl(input);
  }
}

function stripMarkdown(input: string): string {
  return input
    .replace(/\*\*/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#8211;/g, "–")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function deriveArtist(title: string): string | null {
  const separators = [" • ", " - ", " en ", " in "];
  for (const separator of separators) {
    const [first] = title.split(separator);
    if (first && first.length >= 2 && first.length < title.length) return first.trim();
  }
  return title;
}

// Slug URL-safe: minúsculas, sin acentos, no-alfanuméricos colapsados a "-".
export function slugify(input: string): string {
  return input
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function formatArsPrice(amount: number): string {
  const rounded = Math.round(amount);
  const withDots = String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `ARS ${withDots}`;
}

// ---------------------------------------------------------------------------
// allevents.in — listado HTML. Antes esto pasaba por Firecrawl porque se creía
// que el listado se armaba en el cliente, pero allevents sirve las cards ya
// renderizadas: alcanza con un fetch por listado y se ahorra la dependencia
// (y la API key, que nunca llegó a estar configurada).
// ---------------------------------------------------------------------------

// "Thu, 03 Sep, 2026 - 07:00 PM", y también "Thu, 10 Sep • 07:00 PM + 1 more",
// que viene sin año.
function parseAllEventsDateTime(
  input: string,
  now: Date,
): { date: string | null; time: string | null } {
  const dm = input.match(/(\d{1,2})\s+([a-záéíóúñ]{3,})\.?,?\s*(\d{4})?/i);
  if (!dm) return { date: null, time: null };
  const month = MONTHS[dm[2].toLowerCase()];
  if (!month) return { date: null, time: null };

  let year = dm[3] ? Number(dm[3]) : now.getUTCFullYear();
  // Sin año explícito la fecha siempre es la próxima vez que cae ese día:
  // allevents no lista shows pasados, así que un mes ya vencido es del año que
  // viene. Sin esto, en diciembre todo enero entraría con fecha pasada y se
  // descartaría entero.
  if (!dm[3] && month < now.getUTCMonth() + 1) year += 1;

  const tm = input.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  let time: string | null = null;
  if (tm) {
    let hour = Number(tm[1]);
    const meridiem = tm[3]?.toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
    time = `${String(hour).padStart(2, "0")}:${tm[2]}`;
  }

  return { date: toIsoDate(year, month, Number(dm[1])), time };
}

export function parseAllEventsListing(html: string, now: Date = new Date()): ScrapedEvent[] {
  const cards = html.split('class="event-card event-card-link"').slice(1);
  const events: ScrapedEvent[] = [];

  for (const card of cards) {
    const linkMatch = card.match(/data-link="([^"]+)"/);
    const titleMatch = card.match(/<h3>\s*([\s\S]*?)\s*<\/h3>/);
    const dateMatch = card.match(/class="date"[^>]*>\s*([^<]+?)\s*<\/div>/);
    if (!linkMatch || !titleMatch || !dateMatch) continue;

    const venueMatch = card.match(/class="location[^"]*"[^>]*>\s*([^<]+?)\s*<\/div>/);
    // Las cards de arriba traen la imagen inline; las que entran por debajo del
    // fold vienen lazy y la dejan en data-src.
    const imageMatch =
      card.match(/class="banner-cont[^"]*"[^>]*background:url\(([^)]+)\)/) ??
      card.match(/class="banner-cont[^"]*"[^>]*data-src="([^"]+)"/);

    const title = decodeHtmlEntities(titleMatch[1]);
    const venue = venueMatch ? decodeHtmlEntities(venueMatch[1]) : null;
    const { date, time } = parseAllEventsDateTime(dateMatch[1], now);

    events.push({
      title,
      artist: deriveArtist(title),
      venue,
      date,
      time,
      price: null,
      description: venue ? `Concierto en ${venue}.` : null,
      image_url: imageMatch ? safeHttpUrl(imageMatch[1]) : null,
      buy_url: safeHttpUrl(linkMatch[1]),
      locality: null,
    });
  }

  return events.filter((e) => e.title && e.date && e.buy_url);
}

// ---------------------------------------------------------------------------
// allaccess.com.ar — home con links /event/<slug>; cada evento publica JSON-LD
// ---------------------------------------------------------------------------

export function extractAllAccessEventLinks(html: string): string[] {
  const links = [
    ...html.matchAll(/href=["'](?:https:\/\/www\.allaccess\.com\.ar)?(\/event\/[^"'?#]+)["']/g),
  ].map((m) => `https://www.allaccess.com.ar${m[1]}`);
  return [...new Set(links)];
}

type JsonLdEvent = {
  "@type"?: string;
  name?: string;
  description?: string;
  startDate?: string;
  image?: string | string[] | null;
  url?: string;
  location?: {
    name?: string;
    address?: { addressLocality?: string; addressRegion?: string };
    geo?: { latitude?: string | number; longitude?: string | number };
  };
  // schema.org permite una oferta o varias, y las fuentes usan las dos: All
  // Access manda una lista de Offer y Live Pass un AggregateOffer suelto.
  offers?: { price?: number | string } | Array<{ price?: number | string }>;
};

function extractJsonLdBlocks(html: string): unknown[] {
  const blocks = [
    ...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi),
  ].map((m) => m[1]);
  const parsed: unknown[] = [];
  for (const block of blocks) {
    try {
      const json = JSON.parse(block.trim());
      parsed.push(...(Array.isArray(json) ? json : [json]));
    } catch {
      // bloque malformado: lo ignoramos
    }
  }
  return parsed;
}

function comoLista<T>(input: T | T[] | null | undefined): T[] {
  if (input == null) return [];
  return Array.isArray(input) ? input : [input];
}

function extractOgImage(html: string): string | null {
  const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
  return m ? safeHttpUrl(m[1]) : null;
}

/**
 * Si la ficha es un show anunciado al que todavía no le pusieron fecha.
 *
 * All Access publica el evento en el JSON-LD apenas lo anuncia y le agrega el
 * `startDate` cuando confirma: hoy están así Slipknot, Karol G y Fito Páez en
 * Rosario. `parseAllAccessEventPage` devuelve null en ese caso, igual que
 * cuando la página no se puede leer, y las dos cosas no son lo mismo: ésta es
 * normal y la otra es la fuente rota.
 *
 * La diferencia importa para el aviso de fuente caída. Sin distinguirlas, una
 * corrida en la que los únicos links nuevos eran anuncios sin fecha —que es lo
 * que pasó el 29/12/2026, 5 de 5— se ve igual que un parser que dejó de
 * entender el HTML, y manda un mail que no corresponde.
 */
export function allAccessAnuncioSinFecha(html: string): boolean {
  const items = extractJsonLdBlocks(html) as JsonLdEvent[];
  const ev = items.find((i) => i && /event/i.test(String(i["@type"] ?? "")));
  if (!ev?.name) return false;
  return !ev.startDate;
}

export function parseAllAccessEventPage(html: string, pageUrl: string): ScrapedEvent | null {
  const items = extractJsonLdBlocks(html) as JsonLdEvent[];
  const ev = items.find((i) => i && /event/i.test(String(i["@type"] ?? "")));
  if (!ev?.name || !ev.startDate) return null;

  // Tomamos la parte de fecha/hora del string tal cual (las ticketeras suelen
  // publicar hora local aunque marquen "Z").
  const date = normalizeDate(ev.startDate);
  const timeMatch = ev.startDate.match(/T(\d{2}):(\d{2})/);
  const time =
    timeMatch && `${timeMatch[1]}:${timeMatch[2]}` !== "00:00"
      ? `${timeMatch[1]}:${timeMatch[2]}`
      : null;

  const prices = comoLista(ev.offers)
    .map((o) => Number(o.price))
    .filter((p) => Number.isFinite(p) && p > 0);
  const price = prices.length ? formatArsPrice(Math.min(...prices)) : null;

  const jsonImage = Array.isArray(ev.image) ? ev.image[0] : ev.image;
  const image = safeHttpUrl(jsonImage ?? null) ?? extractOgImage(html);

  const venue = ev.location?.name ?? null;
  const title = decodeHtmlEntities(ev.name);

  return {
    title,
    artist: deriveArtist(title),
    venue,
    date,
    time,
    price,
    description:
      ev.description && ev.description !== ev.name
        ? decodeHtmlEntities(ev.description)
        : venue
          ? `Concierto en ${venue}.`
          : null,
    image_url: image,
    buy_url: safeHttpUrl(ev.url) ?? pageUrl,
    locality: ev.location?.address?.addressLocality ?? null,
  };
}

// ---------------------------------------------------------------------------
// daleplay.la/live-shows/live — cards HTML de WordPress
// ---------------------------------------------------------------------------

export function parseDalePlayLive(html: string): ScrapedEvent[] {
  const cards = html.split(/<div class="events__grid__item"/).slice(1);
  const events: ScrapedEvent[] = [];

  for (const card of cards) {
    const titleMatch = card.match(/events__grid__item__top__title[^>]*>\s*([^<]+?)\s*</);
    const imageMatch = card.match(/<img[^>]+class="events__grid__item__top__bg"[^>]+src="([^"]+)"/);
    if (!titleMatch) continue;
    const artist = decodeHtmlEntities(titleMatch[1]);
    const image = imageMatch ? safeHttpUrl(imageMatch[1]) : null;

    const shows = card.split(/class="events__grid__item__bottom__event"/).slice(1);
    for (const show of shows) {
      const dateMatch = show.match(/__event__date[\s\S]*?<\/svg>\s*(\d{1,2}\/\d{1,2}\/\d{4})/);
      const locationMatch = show.match(/__event__location[^>]*>[\s\S]*?<\/div>\s*([^<]+?)\s*</);
      const linkMatch = show.match(/<a href="([^"]+)"[^>]*class="[^"]*__event__link/);
      if (!dateMatch || !locationMatch || !linkMatch) continue;

      const location = decodeHtmlEntities(locationMatch[1]);
      const dashIndex = location.lastIndexOf(" - ");
      const sinCiudad = dashIndex > 0 ? location.slice(0, dashIndex).trim() : location;
      const localityDelGuion = dashIndex > 0 ? location.slice(dashIndex + 3).trim() : null;

      // Cuando el show es del interior, Dale Play mete la ciudad adentro del
      // nombre del lugar: "Arena Maipú | Mendoza", "Hipodromo de La Plata | La
      // Plata". Eso no es parte del nombre y hace daño doble: ensucia la ficha,
      // y rompe el match contra VENUE_COORDS —que compara por substring— así
      // que hasta lugares cargados a mano se caían por no tener coordenada.
      // Se separa: el nombre queda limpio y la ciudad pasa a ser la locality,
      // que es donde sirve para decidir si el show entra.
      const pipeIndex = sinCiudad.indexOf(" | ");
      const venue = pipeIndex > 0 ? sinCiudad.slice(0, pipeIndex).trim() : sinCiudad;
      const ciudadDelPipe = pipeIndex > 0 ? sinCiudad.slice(pipeIndex + 3).trim() : null;
      const locality = localityDelGuion ?? ciudadDelPipe;

      events.push({
        title: artist,
        artist,
        venue,
        date: normalizeDate(dateMatch[1]),
        time: null,
        price: null,
        description: `Concierto en ${venue}.`,
        image_url: image,
        buy_url: safeHttpUrl(linkMatch[1]),
        locality,
      });
    }
  }

  return events.filter((e) => e.title && e.date && e.buy_url);
}

// ---------------------------------------------------------------------------
// ticketek.com.ar — SPA de Angular; los datos salen de su API CMS en JSON.
// La URL de la API lleva el querystring percent-encodeado dentro del path y
// usa "--" en lugar de "/" para rutas anidadas (así lo llama su propio front).
// ---------------------------------------------------------------------------

export const TICKETEK_API_BASE = "https://prod-cms-api.ticketek.com.ar/api/1.0/node%3Fpath%3D";
export const TICKETEK_SITE = "https://www.ticketek.com.ar";

export function ticketekApiUrl(path: string): string {
  return TICKETEK_API_BASE + path.replace(/\//g, "--");
}

function httpsImage(input: unknown): string | null {
  if (typeof input !== "string" || !input) return null;
  return safeHttpUrl(input.startsWith("//") ? `https:${input}` : input);
}

type UnknownRecord = Record<string, unknown>;

function collectByType(root: unknown, type: string, out: UnknownRecord[] = []): UnknownRecord[] {
  if (Array.isArray(root)) {
    for (const item of root) collectByType(item, type, out);
    return out;
  }
  if (root && typeof root === "object") {
    const record = root as UnknownRecord;
    if (record.type === type) out.push(record);
    for (const value of Object.values(record)) collectByType(value, type, out);
  }
  return out;
}

export type TicketekListItem = {
  name: string;
  url: string;
  venue: string | null;
  state: string | null;
  image: string | null;
};

export function parseTicketekMusicList(json: unknown): TicketekListItem[] {
  const widgets = (json as UnknownRecord | null)?.widgets;
  const items = collectByType(widgets, "tkt-artist-list-item");
  const seen = new Set<string>();
  const out: TicketekListItem[] = [];
  for (const item of items) {
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const url = typeof item.url === "string" ? item.url.trim() : "";
    if (!name || !url || seen.has(url)) continue;
    seen.add(url);
    const venue = (item.venue ?? null) as UnknownRecord | null;
    out.push({
      name,
      url,
      venue: typeof venue?.title === "string" ? venue.title : null,
      state: typeof venue?.state === "string" ? venue.state : null,
      image: httpsImage(item.image),
    });
  }
  return out;
}

export type TicketekArtistShow = {
  link: string;
  venue: string | null;
  locality: string | null;
  image: string | null;
};

export function parseTicketekArtistShows(json: unknown): TicketekArtistShow[] {
  const widgets = (json as UnknownRecord | null)?.widgets;
  const items = collectByType(widgets, "tkt-artist-shows-item");
  const out: TicketekArtistShow[] = [];
  for (const item of items) {
    const link = typeof item.link === "string" ? item.link.trim() : "";
    if (!link) continue;
    out.push({
      link,
      venue: typeof item["venue-title"] === "string" ? (item["venue-title"] as string) : null,
      locality:
        typeof item["venue-locality"] === "string" ? (item["venue-locality"] as string) : null,
      image: httpsImage(item.image),
    });
  }
  return out;
}

export type TicketekPerformance = {
  date: string; // YYYY-MM-DD (hora de Buenos Aires)
  time: string | null;
  price: string | null;
};

// Los timestamps de Ticketek ya vienen en hora argentina "disfrazada" de UTC
// (verificado contra date_display: 1792875600 → "Sabado 24 Octubre 21Hs"),
// así que se leen los componentes UTC tal cual, sin corrimiento.
function unixToArDateTime(ts: number): { date: string; time: string | null } {
  const iso = new Date(ts * 1000).toISOString();
  const time = iso.slice(11, 16);
  return { date: iso.slice(0, 10), time: time === "00:00" ? null : time };
}

function parsePriceNumber(input: unknown): number | null {
  if (typeof input !== "string" && typeof input !== "number") return null;
  const n = Number(String(input).replace(/\./g, "").replace(/,/g, "."));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function parseTicketekShow(json: unknown): TicketekPerformance[] {
  const widgets = (json as UnknownRecord | null)?.widgets;
  // Cada función es un objeto con perf_id + date (unix) + price_types.
  const perfs: UnknownRecord[] = [];
  (function walk(node: unknown) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === "object") {
      const record = node as UnknownRecord;
      if (typeof record.perf_id === "number" && typeof record.date === "number") {
        perfs.push(record);
      }
      Object.values(record).forEach(walk);
    }
  })(widgets);

  return perfs.map((perf) => {
    const { date, time } = unixToArDateTime(perf.date as number);
    const available: number[] = [];
    const all: number[] = [];
    (function collectPrices(node: unknown) {
      if (Array.isArray(node)) return node.forEach(collectPrices);
      if (node && typeof node === "object") {
        const record = node as UnknownRecord;
        if ("pc_id" in record) {
          const price = parsePriceNumber(record.price);
          if (price) {
            all.push(price);
            if (record.availability === "AVAILABLE") available.push(price);
          }
        }
        Object.values(record).forEach(collectPrices);
      }
    })(perf.price_types);
    const min = available.length ? Math.min(...available) : all.length ? Math.min(...all) : null;
    return { date, time, price: min ? formatArsPrice(min) : null };
  });
}

// ---------------------------------------------------------------------------
// livepass.com.ar — el listado sirve solo links y fechas (el título viene
// truncado y no dice el lugar), pero cada página de evento publica un JSON-LD
// completo: nombre, fecha con hora, venue, localidad, provincia y coordenadas.
// ---------------------------------------------------------------------------

const LIVEPASS_SITE = "https://livepass.com.ar";

export function parseLivePassEventLinks(html: string): string[] {
  const links: string[] = [];
  const vistos = new Set<string>();
  for (const m of html.matchAll(/href="(\/events\/[^"#?]+)"/g)) {
    const url = LIVEPASS_SITE + m[1];
    if (vistos.has(url)) continue;
    vistos.add(url);
    links.push(url);
  }
  return links;
}

function sinAcentos(input: string): string {
  return input.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Si la provincia que publica la fuente es Buenos Aires (provincia o ciudad).
 * Live Pass vende en todo el país y el mapa es de Buenos Aires, así que sin
 * este filtro entran shows de Córdoba, Neuquén o Mendoza.
 *
 * Escribe la misma provincia de tres formas distintas —"Buenos Aires",
 * "Provincia de Buenos Aires" y "Ciudad Autónoma de Buenos Aires"— y ninguna
 * distingue CABA de provincia de manera confiable: hay eventos de La Plata
 * marcados como "Buenos Aires" a secas. Por eso se aceptan las dos.
 */
export function isBuenosAiresRegion(region: string | null | undefined): boolean {
  if (!region) return false;
  const r = sinAcentos(region);
  if (/\b(caba|capital federal)\b/.test(r)) return true;
  return r.includes("buenos aires");
}

/**
 * Ciudades y provincias que no son Buenos Aires.
 *
 * El mapa cubre toda la provincia, así que Junín, Bahía Blanca y Mar del Plata
 * entran: esto saca lo de Córdoba, Mendoza, Santa Fe y compañía.
 *
 * Es una lista de rechazo y no de aceptación, y la diferencia importa. Una
 * ciudad bonaerense que no figure acá igual entra, y si el lugar no tiene
 * coordenada cae en `unknownVenues`, que es la lista de trabajo: se nota y se
 * arregla. Una lista de aceptación haría lo contrario —dejar afuera en
 * silencio cada suburbio que no se nos ocurrió— y el silencio es justo el modo
 * de fallar que venimos peleando en esta ingesta.
 */
const OTRAS_PROVINCIAS = [
  "cordoba",
  "mendoza",
  "rosario",
  "santa fe",
  "neuquen",
  "corrientes",
  "entre rios",
  "parana",
  "tucuman",
  "salta",
  "jujuy",
  "chaco",
  "resistencia",
  "misiones",
  "posadas",
  "san juan",
  "san luis",
  "la pampa",
  "santa rosa",
  "chubut",
  "comodoro",
  "trelew",
  "santa cruz",
  "formosa",
  "catamarca",
  "la rioja",
  "santiago del estero",
  "bariloche",
  "rio negro",
  "ushuaia",
  "tierra del fuego",
];

/**
 * Si la ciudad que publica la fuente delata que el show es de otra provincia.
 *
 * Mira la locality y nunca el nombre del lugar, y eso es a propósito: en CABA
 * hay una avenida Santa Fe y una calle Córdoba, así que cruzar esta lista
 * contra el nombre del venue sacaría del mapa shows porteños.
 *
 * Sin ciudad devuelve false. No saber de dónde es un show no es motivo para
 * tirarlo: si el lugar está en VENUE_COORDS entra, y si no, queda registrado
 * como venue sin coordenadas.
 */
export function esDeOtraProvincia(locality: string | null | undefined): boolean {
  if (!locality) return false;
  const l = sinAcentos(locality);
  // Dale Play manda cosas como "CABA | 20hs": si ya dice Buenos Aires, listo.
  if (isBuenosAiresRegion(l)) return false;
  return OTRAS_PROVINCIAS.some((p) => new RegExp(`\\b${p}\\b`).test(l));
}

// Live Pass manda los títulos de evento con los caracteres especiales pisados
// por "?": publica "A PERFECT CIRCLE + PUSCIFER?en Buenos Aires" y
// "Giant Rooks?en Vorterix". Es un defecto de ellos —los nombres de venue del
// mismo JSON-LD vienen con los acentos bien— pero nos rompe deriveArtist, que
// corta por " en " con espacios: sin limpiar, el artista termina siendo el
// título entero.
//
// Un "?" de verdad va seguido de espacio o cierra el texto. Uno pegado a la
// palabra siguiente es basura, y se cambia por el espacio que le falta.
function limpiarInterrogantesRotos(title: string): string {
  return title
    .replace(/\?(?=\S)/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Si el título delata que el evento no es musical.
 *
 * Live Pass no publica la categoría en ningún lado: no está en el JSON-LD, no
 * hay breadcrumb, y sus taxons agrupan por venue y no por género (`/taxons/
 * teatro` resultó ser casi todo Café Berlín, que es música). Así que lo único
 * que queda es leer el título.
 *
 * Esto es un colador, no un filtro: agarra lo que se nombra a sí mismo —una
 * lectura, un stand-up, un ballet— y no puede agarrar lo que no. "AUTOS ROBADOS
 * en el Teatro Opera LP" es una obra de teatro y por el título es idéntica a un
 * recital. Sobre las 76 fechas porteñas que Live Pass publica hoy, esto baja los
 * no-musicales de unos nueve a unos cuatro.
 *
 * Los términos son deliberadamente pocos y específicos. Un falso positivo acá
 * cuesta un recital que no entra al mapa, que es peor que un intruso que sí
 * entra: por eso no están "fiesta", "show" ni "espectáculo", que aparecen tanto
 * en eventos musicales como en los otros.
 */
const TERMINOS_NO_MUSICALES = [
  "stand up",
  "stand-up",
  "standup",
  "lectura",
  "ballet",
  "conferencia",
  "masterclass",
  "seminario",
  "obra de teatro",
  "teatro leido",
  "programas de",
  // Tu Entrada vende visitas guiadas a museos y edificios. Se nombran solas,
  // asi que el colador las agarra. "museo" a secas no entra: un recital en el
  // Museo de Arte Moderno lo dice igual en el titulo y seria un falso positivo.
  "visita guiada",
  // Tu Entrada tambien vende futbol: entro "CONMEBOL Libertadores 2026" en el
  // estadio de Platense. "conmebol" es inequivoco; "libertadores" a secas no,
  // porque puede ser el nombre de una gira o un tema.
  "conmebol",
  "copa libertadores",
];

/**
 * Eventos puntuales de Live Pass que no son musicales y que el título no delata.
 *
 * Es una lista a mano, y esta vez es la herramienta correcta: son producciones
 * concretas —una obra, una despedida de ballet— que ninguna regla automática
 * puede distinguir de un recital, porque la diferencia no está escrita en
 * ningún lado del HTML.
 *
 * Va por slug y no por título por dos motivos: una misma obra vuelve con varias
 * fechas y todas comparten el slug base, y el slug no cambia si le retocan el
 * título.
 *
 * Importa que exista aparte del filtro por palabras: borrar la fila de la base
 * no alcanza para sacar un evento del mapa. La ingesta arma su lista de
 * "conocidos" leyendo la base, así que al borrar una fila el link vuelve a
 * contar como nuevo y la corrida siguiente lo levanta de nuevo. Sin esta lista,
 * borrar es tirar agua al mar.
 */
const SLUGS_NO_MUSICALES = [
  "autos-robados",
  "inaki-urlezaga",
  "hecatombe-mi-primera-guerra-mundial",
  // De Tu Entrada. Ninguno de los tres se delata por el titulo ni cae en una
  // categoria que el sitio publique: "Midachi" y "Hablando Huevadas" son humor,
  // y "VISITA EL MUSEO DEL AGUA" es una visita guiada que no usa esas palabras.
  "midachi",
  "hablando-huevadas",
  "museodelagua",
];

export function esSlugBloqueado(url: string): boolean {
  const u = url.toLowerCase();
  return SLUGS_NO_MUSICALES.some((slug) => u.includes(slug));
}

export function pareceNoMusical(title: string): boolean {
  const t = sinAcentos(title);
  return TERMINOS_NO_MUSICALES.some((termino) => t.includes(termino));
}

function coordenada(input: unknown): number | null {
  const n = typeof input === "string" ? Number(input) : typeof input === "number" ? input : NaN;
  return Number.isFinite(n) ? n : null;
}

export function parseLivePassEventPage(html: string, pageUrl: string): ScrapedEvent | null {
  const items = extractJsonLdBlocks(html) as JsonLdEvent[];
  const ev = items.find((i) => i && /event/i.test(String(i["@type"] ?? "")));
  if (!ev?.name || !ev.startDate) return null;

  const date = normalizeDate(ev.startDate);
  const timeMatch = ev.startDate.match(/T(\d{2}):(\d{2})/);
  const time =
    timeMatch && `${timeMatch[1]}:${timeMatch[2]}` !== "00:00"
      ? `${timeMatch[1]}:${timeMatch[2]}`
      : null;

  const prices = comoLista(ev.offers)
    .map((o) => Number(o.price))
    .filter((p) => Number.isFinite(p) && p > 0);

  const jsonImage = Array.isArray(ev.image) ? ev.image[0] : ev.image;
  const venue = ev.location?.name ?? null;
  const title = limpiarInterrogantesRotos(decodeHtmlEntities(ev.name));

  return {
    title,
    artist: deriveArtist(title),
    venue,
    date,
    time,
    price: prices.length ? formatArsPrice(Math.min(...prices)) : null,
    // La descripción de Live Pass se ignora a propósito, a diferencia de la de
    // All Access. No es una descripción: es el bloque de condiciones de venta
    // de la ficha, aplastado sin espacios. Las 28 que habían entrado tenían una
    // mediana de 443 caracteres y la de Iron Maiden llegaba a 7.064, arrancando
    // con "PODÉS ABONAR CON TARJETAS VISA DE CRÉDITO Y DÉBITO...".
    //
    // Y las cortas tampoco sirven: son "ENTRADAPRECIOGENERALDesde $35.000..."
    // o el título con la dirección y la fecha, que ya tenemos en sus campos.
    // Ninguna de las 28 aportaba una sola línea sobre el show.
    description: venue ? `Concierto en ${venue}.` : null,
    image_url: safeHttpUrl(jsonImage ?? null) ?? extractOgImage(html),
    buy_url: safeHttpUrl(ev.url) ?? pageUrl,
    locality: ev.location?.address?.addressLocality ?? null,
    lat: coordenada(ev.location?.geo?.latitude),
    lng: coordenada(ev.location?.geo?.longitude),
    region: ev.location?.address?.addressRegion ?? null,
  };
}

// ---------------------------------------------------------------------------
// tuentrada.com — Ticketmaster Argentina, Next.js con App Router.
//
// Es la fuente que vende Luna Park, el Gran Rex y el Teatro Colón, que hasta
// ahora no tenían un solo show en el mapa.
//
// El listado real es la home, no /busqueda?categoria=música: esa devuelve seis
// destacados fijos y no pagina, mirá lo que mires. La home, en cambio, linkea
// unos cincuenta eventos.
//
// Entre los links de la home también hay páginas de venue ("teatro-gran-rex").
// No se pueden distinguir por el slug, así que entran igual y se caen solas al
// parsear: una página de venue no tiene fecha. Con el techo de 1000
// subrequests, gastar diez fetches en eso sale más barato que inventar una
// heurística que un día se equivoque y descarte un evento.
// ---------------------------------------------------------------------------

export const TUENTRADA_HOME = "https://www.tuentrada.com/";

/**
 * Las categorias de Tu Entrada que no son musica.
 *
 * El sitio clasifica sus eventos —su buscador filtra por musica, deportes,
 * teatro, familia y cultura— pero la ficha de cada evento no dice a cual
 * pertenece: las categorias que aparecen en el HTML son el menu de navegacion,
 * identico en todas las paginas.
 *
 * Asi que se usa al reves: se piden los listados de las categorias que NO son
 * musica y sus slugs se excluyen. Lo bueno es que la clasificacion la hace el
 * propio sitio, asi que no tiene falsos positivos: ningun evento musical
 * aparece en una de estas.
 *
 * Lo que NO es: un indice completo. Cada listado devuelve unos pocos
 * destacados y rotan — la Copa Libertadores figuraba en "deportes" un dia y al
 * siguiente ya no. Asi que es la red mas barata, no la mas confiable, y por eso
 * detras siguen pareceNoMusical y SLUGS_NO_MUSICALES.
 */
export const TUENTRADA_CATEGORIAS_NO_MUSICALES = ["deportes", "teatro", "familia", "cultura"];

export function tuEntradaCategoriaUrl(categoria: string): string {
  return `https://www.tuentrada.com/busqueda?categoria=${encodeURIComponent(categoria)}`;
}

// Lo que linkea la home y no es un evento. Va por prefijo porque son rutas
// fijas del sitio, no contenido.
const TUENTRADA_NO_EVENTOS = ["busqueda", "favicon", "_next", "ayuda", "login", "terminos"];

export function parseTuEntradaEventLinks(html: string): string[] {
  const links = new Set<string>();
  for (const trozo of html.split('href="').slice(1)) {
    const fin = trozo.indexOf('"');
    if (fin < 0) continue;
    const href = trozo.slice(0, fin).trim();
    // Los eventos son slugs relativos y sin barra: "ntvg-gira". Todo lo que
    // sea absoluto, ancla o ruta con barra es navegación del sitio.
    if (!href || href.includes("/") || href.includes(":") || href.startsWith("#")) continue;
    if (TUENTRADA_NO_EVENTOS.some((p) => href.startsWith(p))) continue;
    links.add(`https://www.tuentrada.com/${href}`);
  }
  return [...links];
}

/**
 * Saca un parámetro del embed de stay22 que Tu Entrada mete en cada ficha.
 *
 * Ese widget —un mapa de hoteles cerca del show— es, sin querer, la mejor
 * fuente de datos de la página: publica la coordenada del venue, su nombre y
 * la fecha en ISO. Vale más que el HTML visible, donde la fecha viene como
 * "Viernes 25 de Septiembre", sin año, y hay que adivinarlo.
 */
function stay22Param(html: string, nombre: string): string | null {
  // Los & del src vienen escapados como &amp;, así que el separador se acepta
  // de las dos formas.
  const re = new RegExp(`[?&](?:amp;)?${nombre}=([^&"']*)`);
  const m = html.slice(html.indexOf("stay22.com/embed")).match(re);
  if (!m) return null;
  const valor = decodeHtmlEntities(decodeURIComponent(m[1].replace(/\+/g, " "))).trim();
  return valor || null;
}

function numeroValido(raw: string | null): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n !== 0 ? n : null;
}

/**
 * La coordenada que stay22 pone cuando no sabe dónde queda el venue.
 *
 * Es el Obelisco, con quince decimales, idéntica en todas las fichas que no
 * reconoce. Y es una trampa: "Hipodromo De Tucuman" y "A Confirmar" la traen
 * igual, así que tomarla en serio pondría un show de Tucumán en el microcentro
 * porteño — exactamente la clase de pin mal puesto que obligó a auditar
 * VENUE_COORDS contra OSM en agosto.
 *
 * Descartarla no pierde nada: sin coordenada propia la fila cae a
 * VENUE_COORDS, y si el lugar tampoco está ahí, se descarta y el nombre queda
 * anotado en `unknownVenues`, que es la lista de trabajo.
 */
const TUENTRADA_COORD_GENERICA = { lat: -34.60369786376767, lng: -58.38160363203237 };

function coordenadaPropia(lat: number | null, lng: number | null) {
  if (lat == null || lng == null) return { lat: null, lng: null };
  const esGenerica =
    Math.abs(lat - TUENTRADA_COORD_GENERICA.lat) < 1e-6 &&
    Math.abs(lng - TUENTRADA_COORD_GENERICA.lng) < 1e-6;
  return esGenerica ? { lat: null, lng: null } : { lat, lng };
}

const DIAS_SEMANA = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];

/**
 * La fecha de una ficha de Tu Entrada, que publica dos y no siempre coinciden.
 *
 * La visible dice "Viernes 25 de Septiembre" —sin año— y el checkin del embed
 * de stay22 dice "2026-09-25". Parecería que gana el checkin, que ya viene en
 * ISO, pero miente: para el show de Tandil la ficha dice "Miércoles 16 de
 * Septiembre" y el checkin dice 2026-09-17, que cae jueves. Un checkin de hotel
 * no tiene por qué ser el día del show.
 *
 * Así que manda la visible, que además se valida sola: trae el día de la
 * semana. El año sale de probar el del checkin y sus vecinos hasta que el día
 * de la semana cierre — eso resuelve de paso el fin de año, cuando una ficha de
 * diciembre anuncia un show de enero.
 *
 * Si no cierra con ninguno, cae al checkin: una fecha corrida un día es mucho
 * mejor que perder el show.
 */
/**
 * Las funciones del show, tal como las publica el propio sitio.
 *
 * Tu Entrada es un Next.js con App Router: el payload que hidrata la página
 * viaja en el HTML, dentro de los `self.__next_f.push(...)`, y ahí está el
 * array `Sessions` con la fecha y la hora de cada función en ISO y con huso.
 * Eso es el dato de origen —lo mismo que ve el sitio para pintar la ficha— y
 * no depende de ninguna clase de CSS, que es exactamente lo que se rompió: el
 * 29/12/2026 el rediseño movió el título a un `<h1>`, dejó `checkin=` vacío y
 * convirtió `text-blue-light` en la clase de un ícono, así que las tres formas
 * de sacar la fecha fallaron a la vez y la fuente entera devolvió null durante
 * casi tres meses sin un solo error en el log.
 *
 * Las comillas vienen escapadas (`\"date\":\"...\"`), así que el separador se
 * acepta de las dos formas. El nombre de la clave se matchea entero a
 * propósito: `dateSaleStart` y `dateStartUnconfirmed` viven en el mismo objeto
 * y son otra cosa.
 */
function tieneFunciones(html: string): boolean {
  return sesionesTuEntrada(html).length > 0;
}

function sesionesTuEntrada(html: string): Array<{ date: string; time: string }> {
  const vistas = new Set<string>();
  const out: Array<{ date: string; time: string }> = [];
  for (const m of html.matchAll(/\\?"date\\?":\\?"(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/g)) {
    const clave = `${m[1]}T${m[2]}`;
    if (vistas.has(clave)) continue;
    vistas.add(clave);
    out.push({ date: m[1], time: m[2] });
  }
  out.sort((a, b) => `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`));
  return out;
}

function fechaTuEntrada(html: string, hoy: string): string | null {
  // Manda el payload del sitio. De varias funciones se toma la primera que no
  // haya pasado; si ya pasaron todas se devuelve la primera igual, para que el
  // descarte quede contado como `pastDate` y no como "la fuente no trajo nada".
  const sesiones = sesionesTuEntrada(html);
  if (sesiones.length > 0) {
    return (sesiones.find((s) => s.date >= hoy) ?? sesiones[0]).date;
  }

  const checkin = normalizeDate(stay22Param(html, "checkin"));
  // Sin anclar a la clase del contenedor: el rediseño la cambió y el día de la
  // semana que trae el texto ya es ancla suficiente.
  const visible = html.match(
    /(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)\s+(\d{1,2})\s+de\s+([a-záéíóúñ]+)/i,
  );
  if (!visible) return checkin;

  const diaSemana = sinAcentos(visible[1]).toLowerCase();
  const dia = Number(visible[2]);
  const mes = MONTHS[sinAcentos(visible[3]).toLowerCase()];
  if (!mes || !dia) return checkin;

  const anioBase = checkin ? Number(checkin.slice(0, 4)) : new Date().getUTCFullYear();
  for (const anio of [anioBase, anioBase + 1, anioBase - 1]) {
    const iso = toIsoDate(anio, mes, dia);
    const cae = DIAS_SEMANA[new Date(`${iso}T12:00:00Z`).getUTCDay()];
    if (cae === diaSemana) return iso;
  }
  return checkin;
}

export function parseTuEntradaEventPage(
  html: string,
  pageUrl: string,
  hoy: string = new Date().toISOString().slice(0, 10),
): ScrapedEvent | null {
  // Una ficha de evento se reconoce por publicar funciones o por tener el embed
  // de alojamiento; un listado no tiene ninguna de las dos cosas.
  //
  // Antes este filtro salía gratis: la home no tenía fecha y la función se caía
  // sola en el `if (!date)`. Dejó de salir gratis cuando la fecha pasó a poder
  // leerse del texto visible, porque la home también lista "Sábado 12 de
  // Diciembre" y pasaba el control con el `<h1>Eventos Destacados</h1>` de
  // título. Sin esto, el listado entero entraba a la base como si fuera un show.
  if (!tieneFunciones(html) && !html.includes("stay22.com/embed")) return null;

  // El título es el `<h1>` de la ficha, con la clase vieja como respaldo. Antes
  // se lo buscaba sólo por su clase (`<h2 class="text-2xl">`); el rediseño del
  // 29/12/2026 lo pasó a `<h1>` y se llevó el `text-2xl` puesto, así que el
  // regex dejó de matchear en todas las fichas a la vez y la fuente devolvió
  // null durante casi tres meses. El elemento es más estable que su estilo.
  const tituloMatch =
    html.match(/<h1[^>]*>\s*([^<]+?)\s*</) ?? html.match(/<h2 class="text-2xl[^"]*"[^>]*>([^<]+)</);
  const title = tituloMatch ? decodeHtmlEntities(tituloMatch[1]).trim() : "";
  if (!title) return null;

  // Sin fecha no hay evento: una página de venue llega hasta acá y se cae
  // justo en este punto, que es lo que las filtra sin tener que adivinar por
  // el slug cuál link de la home es un show y cuál no.
  const date = fechaTuEntrada(html, hoy);
  if (!date) return null;

  // La hora sale de la misma función que la fecha. El "Horario: 20:30" del HTML
  // viejo ya no está en la ficha, así que queda sólo como respaldo.
  const horaMatch = html.match(/Horario:\s*(?:<!--\s*-->)?\s*(\d{1,2}:\d{2})/);
  const time =
    sesionesTuEntrada(html).find((s) => s.date === date)?.time ??
    (horaMatch ? horaMatch[1].padStart(5, "0") : null);

  // El venue del embed es el que usa el mapa; el del HTML es el mismo texto
  // pero puede venir cortado por el layout.
  const venueHtml = html.match(/whitespace-nowrap">([^<]+)</);
  const venue =
    stay22Param(html, "venue") ?? (venueHtml ? decodeHtmlEntities(venueHtml[1]).trim() : null);

  // Cuando el show es del interior, la ficha lo dice en un subtítulo:
  // "<h3 ...><em>en Tandil</em></h3>". En los de Buenos Aires no aparece, así
  // que la ausencia no significa nada y la locality queda en null: el filtro
  // de provincia trata null como "no sé", que es lo correcto.
  const ciudadMatch = html.match(/<h3[^>]*>\s*<em>\s*en\s+([^<]+?)\s*<\/em>/i);
  const locality = ciudadMatch ? decodeHtmlEntities(ciudadMatch[1]).trim() : null;

  // La imagen del show vive bajo /bucket/events/ o /bucket/event-groups/. Sin
  // acotarlo a eso, el primer <img> de bucket.tuentrada.com que aparece es el
  // logo del navbar, y todas las fichas terminaban con la misma foto.
  const imagenMatch = html.match(
    /src="(https:\/\/bucket\.tuentrada\.com[^"]*\/bucket\/event[^"]+)"/,
  );

  return {
    title,
    artist: deriveArtist(title) ?? title,
    venue,
    date,
    time,
    price: null,
    // Como Ticketek: fabricar "Concierto en {venue}." deja todas las fichas
    // del mismo lugar diciendo lo mismo. El texto se compone al renderizar.
    description: null,
    image_url: imagenMatch ? safeHttpUrl(imagenMatch[1]) : null,
    buy_url: safeHttpUrl(pageUrl),
    locality,
    ...coordenadaPropia(
      numeroValido(stay22Param(html, "lat")),
      numeroValido(stay22Param(html, "lng")),
    ),
  };
}

/**
 * Términos que hacen sospechar, sin alcanzar para descartar.
 *
 * Son los que deliberadamente NO están en TERMINOS_NO_MUSICALES, y por un buen
 * motivo: ahí un falso positivo cuesta un recital que no llega al mapa. "Museo"
 * descarta un ciclo de jazz en el Museo de Arte Moderno; "libertadores" puede
 * ser el nombre de una gira; "teatro" es la mitad de los venues de la ciudad.
 *
 * Acá cuestan un clic, así que se puede sospechar tranquilo. Es el filtro que
 * antes no se podía escribir.
 */
const TERMINOS_DUDOSOS = [
  "museo",
  "visita",
  "libertadores",
  "copa ",
  "torneo",
  "partido",
  "expo",
  "feria",
  "congreso",
  "charla",
  "taller",
  "monologo",
  "comedia",
  "humor",
  "circo",
  "magia",
  "danza",
  "cine",
  "proyeccion",
  "muestra",
];

/**
 * Si el título da para sospechar que no es música.
 *
 * Distinto de `pareceNoMusical`, que descarta: esto solo manda a revisión. La
 * diferencia importa — un término acá puede equivocarse sin costo, uno allá no.
 *
 * Lo que ya se descarta no se marca además como dudoso: sería ruido en la
 * cola de revisión de cosas que ni siquiera entraron.
 */
export function pareceDudoso(title: string): boolean {
  if (pareceNoMusical(title)) return false;
  const t = sinAcentos(title).toLowerCase();
  return TERMINOS_DUDOSOS.some((termino) => t.includes(termino));
}
