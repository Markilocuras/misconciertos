import { describe, it, expect } from "vitest";

import {
  ESPERAS_REINTENTO_MS,
  INGEST_SOURCES,
  INTENTOS_POR_FETCH,
  TOPES,
  TOPE_SUBREQUESTS,
  esEstadoPasajero,
  selectSources,
  subrequestsPeorCaso,
  subrequestsPush,
  suscripcionesPushQueEntran,
  motivoDeCaida,
  ESPERAS_LISTADO_MS,
  TOPE_RETRY_AFTER_MS,
  esperaDeRetryAfter,
} from "@/lib/ingest-sources";

describe("selectSources", () => {
  it("sin parametro corre las cinco fuentes", () => {
    const sel = selectSources(null);
    expect(sel).toMatchObject({ ok: true, solo: false });
    if (sel.ok) expect(sel.sources).toEqual([...INGEST_SOURCES]);
  });

  it("trata el string vacio como ausente", () => {
    for (const raw of ["", "   "]) {
      const sel = selectSources(raw);
      expect(sel.ok).toBe(true);
      if (sel.ok) expect(sel.sources).toHaveLength(INGEST_SOURCES.length);
    }
  });

  it("con una fuente valida corre solo esa", () => {
    const sel = selectSources("livepass");
    expect(sel).toMatchObject({ ok: true, solo: true });
    if (sel.ok) expect(sel.sources).toEqual(["livepass"]);
  });

  it("ignora mayusculas y espacios de mas", () => {
    const sel = selectSources("  TicketeK  ");
    expect(sel).toMatchObject({ ok: true, solo: true });
    if (sel.ok) expect(sel.sources).toEqual(["ticketek"]);
  });

  // Un typo en el cron no puede terminar en una corrida que no hace nada y
  // devuelve 200: el handler contesta 400 con la lista de fuentes validas.
  it("rechaza una fuente desconocida", () => {
    const sel = selectSources("tickettek");
    expect(sel.ok).toBe(false);
    if (!sel.ok) {
      expect(sel.error).toContain("tickettek");
      expect(sel.error).toContain("ticketek");
    }
  });

  it("allevents corre ultima, despues de las ticketeras", () => {
    expect(INGEST_SOURCES[INGEST_SOURCES.length - 1]).toBe("allevents");
  });
});

// El presupuesto de subrequests es el limite real de la ingesta y se pasa en
// silencio: cuando revienta, lo que corre ultimo devuelve 0 y el mail de aviso
// falla, sin un solo error en el log. Estos dos tests son el unico lugar donde
// se nota antes de tiempo si alguien sube un tope.
describe("presupuesto de subrequests", () => {
  it("cada fuente sola entra en el techo de Cloudflare", () => {
    for (const source of INGEST_SOURCES) {
      expect(subrequestsPeorCaso([source], TOPES)).toBeLessThanOrEqual(TOPE_SUBREQUESTS);
    }
  });

  // No hace falta un juego de topes mas chico para el modo manual: las seis
  // juntas entran con los mismos numeros que una sola.
  it("las seis juntas tambien entran, con los mismos topes", () => {
    expect(subrequestsPeorCaso(INGEST_SOURCES, TOPES)).toBeLessThanOrEqual(TOPE_SUBREQUESTS);
  });

  // El techo subio de 50 a 1000 y despues a 10.000, pero no desaparecio, y este
  // es el test que lo recuerda. Con los topes de hoy el peor caso queda bien
  // abajo: si alguien los sube hasta rozarlo, que sea con esto en rojo y no con
  // una corrida que devuelve cero en silencio.
  it("deja margen de sobra, no entra raspando", () => {
    const peorCaso = subrequestsPeorCaso(INGEST_SOURCES, TOPES);
    expect(peorCaso).toBeLessThan(TOPE_SUBREQUESTS * 0.75);
  });

  // Los reintentos multiplican el techo de fetches, que es justo la clase de
  // cambio que este presupuesto existe para vigilar: subir INTENTOS_POR_FETCH
  // sale gratis en un dia tranquilo y revienta la corrida el dia que una fuente
  // se cae, que es el unico dia en que se usan.
  it("el peor caso cuenta los reintentos", () => {
    const sinReintentos = subrequestsPeorCaso(INGEST_SOURCES, TOPES, 1);
    const conReintentos = subrequestsPeorCaso(INGEST_SOURCES, TOPES);
    expect(conReintentos).toBeGreaterThan(sinReintentos);
    expect(conReintentos).toBeLessThanOrEqual(TOPE_SUBREQUESTS);
  });

  // El overhead son llamadas a Supabase y mails: no pasan por el reintento y no
  // se multiplican. Si algun dia se multiplicaran, el numero mentiria hacia
  // arriba y los topes terminarian mas chicos de lo necesario.
  it("los reintentos no multiplican el overhead", () => {
    const uno = subrequestsPeorCaso(["daleplay"], TOPES, 1);
    const tres = subrequestsPeorCaso(["daleplay"], TOPES, 3);
    // daleplay es un solo fetch, asi que la diferencia son exactamente los dos
    // intentos de mas y nada del overhead.
    expect(tres - uno).toBe(2);
  });

  // Los topes tienen que alcanzar para el listado entero de cada fuente, que es
  // todo el punto de haber pasado al plan pago: hoy Live Pass publica ~88
  // links, All Access ~25 y Ticketek ~63 items.
  it("los topes cubren de sobra lo que las fuentes publican hoy", () => {
    expect(TOPES.livepassEventos).toBeGreaterThanOrEqual(88);
    expect(TOPES.allaccessEventos).toBeGreaterThanOrEqual(25);
    expect(TOPES.ticketekArtistas + TOPES.ticketekShows).toBeGreaterThanOrEqual(63);
  });
});

// Los avisos por push son el primer costo del proyecto que crece con la
// cantidad de gente y no con la de fuentes: los push services no tienen envio
// en lote como Resend, asi que va un POST por suscripcion. Por eso corren en su
// propia invocacion, y por eso el numero que importa es cuantas entran.
describe("presupuesto de los avisos por push", () => {
  it("una invocacion vacia casi no gasta", () => {
    expect(subrequestsPush(0)).toBeLessThanOrEqual(5);
  });

  it("cada suscripcion cuesta exactamente un subrequest", () => {
    expect(subrequestsPush(100) - subrequestsPush(99)).toBe(1);
  });

  it("entran miles de suscripciones en una sola corrida", () => {
    const entran = suscripcionesPushQueEntran();
    expect(entran).toBeGreaterThan(9000);
    expect(subrequestsPush(entran)).toBeLessThanOrEqual(TOPE_SUBREQUESTS);
    // Una mas ya no entra: es el borde exacto, no una estimacion.
    expect(subrequestsPush(entran + 1)).toBeGreaterThan(TOPE_SUBREQUESTS);
  });
});

// Reintentar de mas es tan malo como no reintentar: gasta subrequests y tiempo
// para llegar a la misma respuesta, y el cron corta a los 60s. Lo que decide
// cual es cual es esta funcion, y se equivoca en silencio.
describe("que se reintenta", () => {
  it("reintenta los 5xx, que es el caso que motivo todo esto", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(esEstadoPasajero(status)).toBe(true);
    }
  });

  it("reintenta el rate limit y el timeout", () => {
    expect(esEstadoPasajero(429)).toBe(true);
    expect(esEstadoPasajero(408)).toBe(true);
  });

  // Un 404 o un 403 dan lo mismo la segunda vez. El 403 sobre todo: cuando una
  // fuente empieza a bloquearnos hay que enterarse, no insistir.
  it("no reintenta lo que va a contestar igual", () => {
    for (const status of [400, 401, 403, 404, 410, 422]) {
      expect(esEstadoPasajero(status)).toBe(false);
    }
  });

  it("no reintenta un 2xx ni un redirect", () => {
    for (const status of [200, 204, 301, 302, 304]) {
      expect(esEstadoPasajero(status)).toBe(false);
    }
  });

  // La espera se indexa con el numero de intento, asi que si sobran o faltan
  // esperas el ultimo reintento sale con un undefined adentro del setTimeout —
  // que no falla, espera cero, y convierte el backoff en tres golpes seguidos.
  it("hay una espera por reintento, ni una mas", () => {
    expect(ESPERAS_REINTENTO_MS).toHaveLength(INTENTOS_POR_FETCH - 1);
  });

  it("las esperas crecen y son cortas, porque el cron corta a los 60s", () => {
    const total = ESPERAS_REINTENTO_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(2000);
    for (let i = 1; i < ESPERAS_REINTENTO_MS.length; i++) {
      expect(ESPERAS_REINTENTO_MS[i]).toBeGreaterThan(ESPERAS_REINTENTO_MS[i - 1]);
    }
  });
});

// ---------------------------------------------------------------------------
// Dar una fuente por caída
//
// El caso que importa es `fichasIlegibles`: es el que no existía, y el que dejó
// a tuentrada muerta y callada 76 días. El resto de los tests están para que
// nadie lo arregle de la manera fácil —alertar siempre que `scraped` sea cero—,
// que convertiría cada día tranquilo en un mail de falsa alarma.
// ---------------------------------------------------------------------------
describe("motivoDeCaida", () => {
  it("avisa cuando la fuente cortó con error", () => {
    expect(motivoDeCaida({ scraped: 0, error: "GET ... -> 503" })).toBe("error");
  });

  it("el error manda, aunque los contadores se vean bien", () => {
    expect(motivoDeCaida({ found: 36, scraped: 12, error: "upsert falló" })).toBe("error");
  });

  it("avisa cuando el listado no devolvió un solo ítem", () => {
    expect(motivoDeCaida({ found: 0, scraped: 0 })).toBe("listadoVacio");
  });

  it("avisa cuando abrió fichas y no pudo parsear ninguna", () => {
    // tuentrada, tal como estuvo desde el rediseño: el listado seguía sano y
    // las 36 fichas devolvían null.
    expect(motivoDeCaida({ found: 36, scraped: 0, intentadas: 36 })).toBe("fichasIlegibles");
  });

  it("alcanza con una sola ficha ilegible si fue la única que abrió", () => {
    expect(motivoDeCaida({ found: 20, scraped: 0, intentadas: 1 })).toBe("fichasIlegibles");
  });

  it("no avisa un día tranquilo: el listado trae links pero ya se conocían todos", () => {
    // Éste es el caso que hay que NO confundir con el anterior. No abrió
    // ninguna ficha, así que no hay evidencia de nada roto.
    expect(motivoDeCaida({ found: 36, scraped: 0, intentadas: 0 })).toBeNull();
  });

  it("tampoco avisa si la fuente no informa cuántas fichas abrió", () => {
    // daleplay y allevents sacan todo del listado y no abren fichas: nunca
    // mandan `intentadas`, y un `scraped: 0` suyo no significa rotura.
    expect(motivoDeCaida({ found: 35, scraped: 0 })).toBeNull();
  });

  it("no avisa cuando la fuente trajo eventos", () => {
    expect(motivoDeCaida({ found: 36, scraped: 14, intentadas: 14 })).toBeNull();
  });

  // El caso que trajo la corrida real del 29/12/2026 contra producción, y que
  // la primera versión de esta regla marcaba como caída sin serlo: los 5 links
  // nuevos de All Access eran 2 shows de otra provincia y 3 anuncios a los que
  // todavía no les pusieron fecha. Cinco descartes legítimos, cero eventos, y
  // la fuente perfectamente sana.
  it("no avisa cuando todo lo que abrió se descartó a propósito", () => {
    expect(
      motivoDeCaida({ found: 20, scraped: 0, intentadas: 5, descartadasAdrede: 5 }),
    ).toBeNull();
  });

  it("avisa si aunque sea una de las que abrió no se explica por un descarte", () => {
    expect(motivoDeCaida({ found: 20, scraped: 0, intentadas: 5, descartadasAdrede: 4 })).toBe(
      "fichasIlegibles",
    );
  });

  it("los descartes deliberados no tapan una fuente que sí trajo algo", () => {
    expect(
      motivoDeCaida({ found: 20, scraped: 3, intentadas: 8, descartadasAdrede: 5 }),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Esperas del listado y Retry-After
//
// El 27/12/2026 allevents contestó `GET .../concerts -> 429` y la fuente se
// cayó igual, con reintentos y todo: las esperas de 300 y 900 ms no levantan un
// rate limit, sólo lo golpean tres veces en un segundo.
// ---------------------------------------------------------------------------
describe("ESPERAS_LISTADO_MS", () => {
  it("tiene una espera menos que los intentos, igual que la tabla corta", () => {
    expect(ESPERAS_LISTADO_MS).toHaveLength(INTENTOS_POR_FETCH - 1);
  });

  it("espera de verdad: contra un rate limit, mucho más que la tabla corta", () => {
    const listado = ESPERAS_LISTADO_MS.reduce((a, b) => a + b, 0);
    const corta = ESPERAS_REINTENTO_MS.reduce((a, b) => a + b, 0);
    expect(listado).toBeGreaterThan(corta * 5);
  });

  it("el peor caso de un listado entra holgado en los 60s del cron", () => {
    expect(ESPERAS_LISTADO_MS.reduce((a, b) => a + b, 0)).toBeLessThan(30_000);
  });
});

describe("esperaDeRetryAfter", () => {
  const AHORA = Date.parse("2026-12-27T03:00:00Z");

  it("entiende los segundos", () => {
    expect(esperaDeRetryAfter("5", AHORA)).toBe(5_000);
  });

  it("entiende la fecha HTTP", () => {
    expect(esperaDeRetryAfter("Sun, 27 Dec 2026 03:00:06 GMT", AHORA)).toBe(6_000);
  });

  it("descarta lo que supera el techo, para no colgarse hasta que corte el cron", () => {
    expect(esperaDeRetryAfter("3600", AHORA)).toBeNull();
    expect(esperaDeRetryAfter(String(TOPE_RETRY_AFTER_MS / 1000 + 1), AHORA)).toBeNull();
  });

  it("acepta justo el techo", () => {
    expect(esperaDeRetryAfter(String(TOPE_RETRY_AFTER_MS / 1000), AHORA)).toBe(TOPE_RETRY_AFTER_MS);
  });

  it("descarta lo que ya pasó, lo vacío y lo que no parsea", () => {
    expect(esperaDeRetryAfter("Sun, 27 Dec 2026 02:59:00 GMT", AHORA)).toBeNull();
    expect(esperaDeRetryAfter("0", AHORA)).toBeNull();
    expect(esperaDeRetryAfter("", AHORA)).toBeNull();
    expect(esperaDeRetryAfter("   ", AHORA)).toBeNull();
    expect(esperaDeRetryAfter("pronto", AHORA)).toBeNull();
    expect(esperaDeRetryAfter(null, AHORA)).toBeNull();
    expect(esperaDeRetryAfter(undefined, AHORA)).toBeNull();
  });
});
