// Qué fuentes corre una invocación de la ingesta, y cuántos fetches le tocan a
// cada una. Está separado del handler porque es la parte que hay que poder
// testear: el presupuesto de subrequests de Cloudflare es el límite real de la
// ingesta y ya nos rompió dos corridas enteras en silencio.

// Las fuentes, en el orden en que corren.
//
// allevents va última a propósito. Es la menos autoritativa —republica lo que
// ya venden las ticketeras— y la única que se cruza contra lo que hay en la
// base para no duplicar. Corriendo al final ve lo que las otras cuatro
// acaban de escribir; corriendo primera, como hasta ahora, se cruzaba contra
// datos de doce horas antes y podía meter un duplicado de un show que la
// ticketera cargaba cinco minutos después.
export const INGEST_SOURCES = [
  "allaccess",
  "daleplay",
  "ticketek",
  "livepass",
  "tuentrada",
  "allevents",
] as const;

export type IngestSource = (typeof INGEST_SOURCES)[number];

export type SourceSelection =
  { ok: true; sources: IngestSource[]; solo: boolean } | { ok: false; error: string };

// `?source=` vacío o ausente corre las cinco (modo manual, y el que usa
// `?debug=1` para mirar todo de una). El cron manda una fuente por invocación.
export function selectSources(raw: string | null | undefined): SourceSelection {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return { ok: true, sources: [...INGEST_SOURCES], solo: false };

  const match = INGEST_SOURCES.find((s) => s === value);
  if (!match) {
    return {
      ok: false,
      error: `source desconocida: "${value}". Validas: ${INGEST_SOURCES.join(", ")}`,
    };
  }
  return { ok: true, sources: [match], solo: true };
}

// ---------------------------------------------------------------------------
// Presupuesto de subrequests
//
// Cloudflare corta la invocación del Worker por cantidad de subrequests, y ahí
// entra todo: los fetches a las fuentes, cada llamada a Supabase y cada mail.
// Cuando se pasa, lo que corre último devuelve 0 y el mail de aviso falla, las
// dos cosas sin un solo error en el log. Por eso existen los topes de fetches,
// y por eso hay un test que verifica que el peor caso entra.
//
// El 14/09/2026 la cuenta pasó al plan Workers Paid y el techo pasó de 50 a
// 1000. Eso cambió la escala del problema: 50 era una restricción que moldeaba
// toda la ingesta —partirla por fuente, sacar Spotify del camino, topes de 8
// páginas que tardaban diez corridas en cargar Live Pass—; con 1000 cada fuente
// recorre su listado entero en una sola corrida.
//
// Y desde febrero de 2026 el default de los planes pagos es 10.000, no 1000:
// Cloudflare lo subió y de paso lo hizo configurable hasta 10 millones con
// `limits.subrequests` en la config de Wrangler. O sea que este número ya era
// viejo cuando se escribió lo de arriba.
//
// Ojo si alguna vez hay que subirlo de verdad: `limits` iría en wrangler.jsonc,
// que en el deploy se ignora —nitro genera su propio .output/server/wrangler.json
// y .wrangler/deploy/config.json apunta ahí—. Habría que emitirlo desde el
// plugin de nitro en vite.config.ts.
//
// El límite sigue existiendo y el test sigue estando: 10.000 es mucho, no es
// infinito, y ahora el que se acerca no es el scrapeo sino los avisos por push,
// que gastan un subrequest por suscripción y crecen con la gente, no con las
// fuentes.
// ---------------------------------------------------------------------------

export const TOPE_SUBREQUESTS = 10_000;

// ---------------------------------------------------------------------------
// Reintentos
//
// Un 502 de un segundo no puede costar doce horas de una fuente. Antes costaba:
// el listado es lo primero que se pide y de ahí sale todo lo demás, así que un
// único error pasajero volteaba la fuente entera hasta la corrida siguiente y
// mandaba el mail de aviso. Pasó con tuentrada el 29/09/2026, y cuando se fue a
// mirar el sitio contestaba 200 desde las dos redes.
//
// El costo se paga en subrequests, que es lo que `subrequestsPeorCaso` cuenta:
// el techo de cada fuente se multiplica por los intentos. Con los topes de hoy
// eso deja el peor caso de las seis juntas cerca de 1.600 sobre 10.000, así que
// entra igual de holgado que antes.
//
// Lo otro que se paga es tiempo, y ahí el número que importa no es el techo de
// Cloudflare sino los 60s a los que corta el `net.http_post` del cron —el
// Worker termina igual, pero queda registrado como timeout y parece una falla
// que no fue—. Por eso las esperas son cortas: un fetch que muere agrega 1,2s,
// y los de ficha van de a seis con `enTandas`, que lo amortiza.
// ---------------------------------------------------------------------------

/** Cuántas veces se pide una URL antes de darla por perdida. */
export const INTENTOS_POR_FETCH = 3;

/** Lo que se espera antes de cada reintento. Uno menos que los intentos. */
export const ESPERAS_REINTENTO_MS = [300, 900] as const;

/**
 * Lo que se espera cuando el que falla es el listado de una fuente.
 *
 * Las esperas cortas de arriba están pensadas para un 502 de un segundo, y
 * sirven para eso. Contra un 429 no sirven para nada: un rate limit no se
 * levanta en 1,2s, así que los tres intentos se comen el mismo 429 y encima lo
 * golpean tres veces en un segundo, que es la forma de que te extiendan el
 * bloqueo. Pasó con allevents el 27/12/2026: `GET .../concerts -> 429`.
 *
 * Son más largas y van sólo acá, en el listado, por dos razones. Una, es el
 * fetch que decide la suerte de toda la fuente: lo que sigue sale de él. Dos,
 * es UNO por fuente, así que ocho segundos en el peor caso entran de sobra en
 * los 60s a los que corta el `net.http_post` del cron. Las fichas, que son
 * decenas y que individualmente no importan, se quedan con las cortas: ahí
 * ocho segundos por página sí harían timeout la corrida entera.
 */
export const ESPERAS_LISTADO_MS = [2_000, 6_000] as const;

/**
 * Techo de lo que se respeta de un `Retry-After`.
 *
 * Si la fuente dice cuánto esperar, le creemos: es mejor dato que cualquier
 * backoff que inventemos. Pero no sin tope — un `Retry-After: 3600` nos
 * dejaría colgados hasta que el cron corte y la corrida quede registrada como
 * timeout. Más que esto, mejor perder la corrida y avisar.
 */
export const TOPE_RETRY_AFTER_MS = 10_000;

/**
 * Cuánto pide esperar un `Retry-After`, o null si no sirve.
 *
 * Acepta las dos formas del header: segundos ("120") y fecha HTTP. Descarta lo
 * que no parsea, lo que ya pasó y lo que supera el techo.
 */
export function esperaDeRetryAfter(
  valor: string | null | undefined,
  ahora = Date.now(),
): number | null {
  if (!valor) return null;
  const crudo = valor.trim();
  if (!crudo) return null;

  const segundos = Number(crudo);
  const ms = Number.isFinite(segundos)
    ? segundos * 1000
    : Number.isNaN(Date.parse(crudo))
      ? NaN
      : Date.parse(crudo) - ahora;

  if (!Number.isFinite(ms) || ms <= 0 || ms > TOPE_RETRY_AFTER_MS) return null;
  return ms;
}

/**
 * Si vale la pena volver a pedir lo mismo.
 *
 * Sólo se reintenta lo que puede cambiar solo: 5xx, el 429 de rate limit y el
 * 408 de timeout. Un 4xx es determinístico —la URL no existe, o nos
 * bloquearon— y pedirlo de nuevo gasta un subrequest para llegar a la misma
 * respuesta, más lento. El 403 queda afuera a propósito aunque a veces sea
 * intermitente: cuando una fuente empieza a bloquearnos, lo que hay que hacer
 * es enterarse, no insistir.
 */
export function esEstadoPasajero(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

// Lo que gasta la invocación fuera de las fuentes: leer el secreto del cron,
// leer las filas conocidas, un upsert por fuente que traiga algo, y los dos
// que puede costar el mail de aviso si alguna vino vacía.
export function overheadSubrequests(cantidadDeFuentes: number): number {
  return 2 + cantidadDeFuentes + 2;
}

export type Topes = {
  allaccessEventos: number;
  ticketekArtistas: number;
  ticketekShows: number;
  livepassEventos: number;
  tuentradaEventos: number;
};

/**
 * Los topes, dimensionados para cubrir el listado entero de cada fuente.
 *
 * Hoy Live Pass publica ~88 links, All Access ~25 y Ticketek ~63 ítems: con
 * estos números cualquiera de las tres entra completa en una corrida, y sobra
 * margen para que crezcan al doble sin que nadie tenga que tocar esto.
 *
 * Antes había dos juegos, uno para la fuente sola y otro más chico para las
 * cinco juntas, porque con 50 subrequests había que repartir. Con 1000 no hace
 * falta: los dos modos entran con los mismos topes, así que quedó uno solo.
 */
export const TOPES: Topes = {
  allaccessEventos: 120,
  ticketekArtistas: 40,
  ticketekShows: 120,
  livepassEventos: 150,
  tuentradaEventos: 90,
};

// Peor caso de fetches a la fuente, con todos los topes llenos.
export function fetchesMaximos(source: IngestSource, topes: Topes): number {
  switch (source) {
    // Los dos listados de allevents; no abre página de evento.
    case "allevents":
      return 2;
    // La home más una página por evento nuevo.
    case "allaccess":
      return 1 + topes.allaccessEventos;
    // Un solo listado con todo adentro.
    case "daleplay":
      return 1;
    // La lista de música, más las páginas de artista, más las de show.
    case "ticketek":
      return 1 + topes.ticketekArtistas + topes.ticketekShows;
    // El listado más una página por evento nuevo.
    case "livepass":
      return 1 + topes.livepassEventos;
    // La home —que es el listado real—, los cuatro listados de categorias que
    // se usan como lista de exclusion, y una pagina por evento nuevo.
    case "tuentrada":
      return 1 + 4 + topes.tuentradaEventos;
  }
}

// Lo que gastaría, como techo, una invocación que corre estas fuentes.
//
// Los fetches a las fuentes van multiplicados por los intentos: el peor caso es
// que cada uno falle con algo pasajero las tres veces. El overhead no, porque
// son llamadas a Supabase y mails, que no pasan por el reintento.
export function subrequestsPeorCaso(
  sources: readonly IngestSource[],
  topes: Topes,
  intentos: number = INTENTOS_POR_FETCH,
): number {
  return (
    overheadSubrequests(sources.length) +
    intentos * sources.reduce((total, s) => total + fetchesMaximos(s, topes), 0)
  );
}

/**
 * Lo que gasta la invocación de los avisos por push (`?push=1`).
 *
 * Es el único costo del proyecto que crece con la cantidad de usuarios y no con
 * la cantidad de fuentes: los push services no tienen envío en lote como Resend
 * —que manda de a 100 por request—, así que va un POST por suscripción.
 *
 * Los cuatro fijos son leer el secreto, leer los conciertos sin avisar, leer las
 * suscripciones y marcarlos; el quinto es el delete de las expiradas, que sólo
 * ocurre si hubo alguna.
 */
export function subrequestsPush(suscripciones: number): number {
  return 5 + suscripciones;
}

/** Cuántas suscripciones a push entran en una invocación. */
export function suscripcionesPushQueEntran(tope = TOPE_SUBREQUESTS): number {
  return tope - 5;
}

// ---------------------------------------------------------------------------
// Cuándo dar una fuente por caída
//
// Vive acá, y no adentro del handler, por el mismo motivo que los topes: es la
// parte que hay que poder testear. Una fuente rota que no avisa cuesta meses —
// tuentrada estuvo 76 días sin escribir una sola fila— y el costo no fue la
// rotura sino el silencio.
// ---------------------------------------------------------------------------

export type ReporteDeFuente = {
  /** Ítems que el parser sacó del listado. */
  found?: number;
  /** Eventos que quedaron armados, después de abrir las fichas. */
  scraped: number;
  /** Cuántas fichas abrió la corrida. */
  intentadas?: number;
  /**
   * Cuántas de esas fichas se descartaron a propósito: de otra provincia, no
   * musicales, o anuncios a los que todavía no les pusieron fecha.
   *
   * Se descuentan antes de decidir si la fuente está rota. Sin esto, una
   * corrida cuyos únicos links nuevos eran descartes legítimos se ve igual que
   * un parser que dejó de funcionar: las dos terminan en `scraped: 0`.
   */
  descartadasAdrede?: number;
  error?: string;
};

export type MotivoDeCaida = "error" | "listadoVacio" | "fichasIlegibles";

/**
 * Por qué una fuente cuenta como caída, o null si vino bien.
 *
 * Los tres motivos son distintos y los tres hacen falta:
 *
 * - `error`: no respondió, o el upsert se cayó.
 * - `listadoVacio`: el listado respondió pero el parser no sacó ni un ítem. Se
 *   mira `found` y no `scraped` porque `scraped` baja a cero solo los días
 *   tranquilos —no había nada nuevo que guardar— y `found` no.
 * - `fichasIlegibles`: abrimos fichas que no descartamos nosotros y ninguna dio
 *   un evento. Es el que faltaba. tuentrada murió por acá: su listado seguía
 *   devolviendo 36 links, así que `found` nunca fue cero y la alerta nunca se
 *   disparó, pero el rediseño del sitio hacía que las 36 fichas devolvieran
 *   null.
 *
 * `fichasIlegibles` pide `intentadas > 0` a propósito: una corrida que no abrió
 * ninguna ficha porque ya conocía todos los links también termina con
 * `scraped: 0`, y eso es lo normal, no una falla.
 */
export function motivoDeCaida(r: ReporteDeFuente): MotivoDeCaida | null {
  if (r.error) return "error";
  if (r.found === 0) return "listadoVacio";
  // Lo que abrimos esperando un evento y no nos dio ninguno. Los descartes
  // deliberados no cuentan: ésos salieron bien, decidimos nosotros tirarlos.
  const ilegibles = (r.intentadas ?? 0) - (r.descartadasAdrede ?? 0);
  if (ilegibles > 0 && r.scraped === 0) return "fichasIlegibles";
  return null;
}
