import { describe, expect, it } from "vitest";

import { fetchConReintentos } from "@/lib/fetch-con-reintentos";

// Este helper corre dos veces por día, sin nadie mirando, y todo lo que puede
// hacer mal lo hace en silencio: no reintentar, reintentar un 404, perderse el
// error original, esperar cero entre golpes. Nada de eso tira una excepción ni
// se ve en la corrida siguiente, así que va con test.
//
// Las esperas y el fetch se inyectan: los tests no duermen de verdad ni tocan
// la red.

type Respuesta = { status: number } | { error: string };

/** Un fetch de mentira que devuelve una respuesta distinta por intento. */
function fetchFalso(respuestas: Respuesta[]) {
  const urls: string[] = [];
  const impl = (async (url: string) => {
    urls.push(String(url));
    const r = respuestas[urls.length - 1] ?? respuestas[respuestas.length - 1];
    if ("error" in r) throw new Error(r.error);
    return { ok: r.status >= 200 && r.status < 300, status: r.status } as Response;
  }) as unknown as typeof fetch;
  return { impl, llamadas: () => urls.length };
}

const sinDormir = async () => {};

describe("fetchConReintentos", () => {
  it("no reintenta lo que salió bien", async () => {
    const f = fetchFalso([{ status: 200 }]);
    const res = await fetchConReintentos("https://x.test/", {}, { fetchImpl: f.impl });
    expect(res.status).toBe(200);
    expect(f.llamadas()).toBe(1);
  });

  // El caso que motivó todo: tuentrada contestó 502 una vez y volvió sola.
  it("se recupera de un 502 pasajero", async () => {
    const f = fetchFalso([{ status: 502 }, { status: 200 }]);
    const res = await fetchConReintentos(
      "https://www.tuentrada.com/",
      {},
      { fetchImpl: f.impl, esperar: sinDormir },
    );
    expect(res.status).toBe(200);
    expect(f.llamadas()).toBe(2);
  });

  it("se rinde después de los intentos y tira el último error", async () => {
    const f = fetchFalso([{ status: 502 }]);
    await expect(
      fetchConReintentos("https://x.test/", {}, { fetchImpl: f.impl, esperar: sinDormir }),
    ).rejects.toThrow("GET https://x.test/ -> 502");
    expect(f.llamadas()).toBe(3);
  });

  // Insistir sobre un 404 gasta dos subrequests y dos esperas para llegar a la
  // misma respuesta. El presupuesto de la ingesta se cuenta en subrequests.
  it("no reintenta un 404", async () => {
    const f = fetchFalso([{ status: 404 }]);
    await expect(
      fetchConReintentos("https://x.test/", {}, { fetchImpl: f.impl, esperar: sinDormir }),
    ).rejects.toThrow("-> 404");
    expect(f.llamadas()).toBe(1);
  });

  it("no reintenta un 403: si una fuente nos bloquea hay que enterarse", async () => {
    const f = fetchFalso([{ status: 403 }]);
    await expect(
      fetchConReintentos("https://x.test/", {}, { fetchImpl: f.impl, esperar: sinDormir }),
    ).rejects.toThrow("-> 403");
    expect(f.llamadas()).toBe(1);
  });

  // Un fetch que rechaza es DNS, conexión cortada o TLS. Antes de esto era
  // indistinguible de una fuente rota, y volteaba la corrida igual.
  it("reintenta un error de red y conserva el error si no se recupera", async () => {
    const f = fetchFalso([{ error: "network error" }]);
    await expect(
      fetchConReintentos("https://x.test/", {}, { fetchImpl: f.impl, esperar: sinDormir }),
    ).rejects.toThrow("network error");
    expect(f.llamadas()).toBe(3);
  });

  it("un error de red que se recupera devuelve la respuesta buena", async () => {
    const f = fetchFalso([{ error: "network error" }, { status: 200 }]);
    const res = await fetchConReintentos(
      "https://x.test/",
      {},
      { fetchImpl: f.impl, esperar: sinDormir },
    );
    expect(res.status).toBe(200);
  });

  // Las esperas crecen, y la que se usa es la del intento que acaba de fallar.
  // Si se indexaran mal, el backoff serían tres golpes seguidos.
  it("espera entre intentos, en orden y una vez menos que los intentos", async () => {
    const f = fetchFalso([{ status: 503 }]);
    const esperado: number[] = [];
    await expect(
      fetchConReintentos(
        "https://x.test/",
        {},
        {
          fetchImpl: f.impl,
          esperar: async (ms) => {
            esperado.push(ms);
          },
          intentos: 4,
          esperas: [10, 20, 30],
        },
      ),
    ).rejects.toThrow();
    expect(f.llamadas()).toBe(4);
    expect(esperado).toEqual([10, 20, 30]);
  });

  it("no espera después del último intento", async () => {
    const f = fetchFalso([{ status: 500 }]);
    let esperas = 0;
    await expect(
      fetchConReintentos(
        "https://x.test/",
        {},
        {
          fetchImpl: f.impl,
          esperar: async () => {
            esperas++;
          },
          intentos: 2,
          esperas: [10],
        },
      ),
    ).rejects.toThrow();
    expect(esperas).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Retry-After
//
// Cuando la fuente dice cuánto esperar, ese dato es mejor que cualquier backoff
// que inventemos; el caso que lo motivó es el 429 de allevents del 27/12/2026.
// Con tope, eso sí: un Retry-After de una hora nos dejaría colgados hasta que
// el cron corte y la corrida quedaría registrada como timeout.
// ---------------------------------------------------------------------------
describe("fetchConReintentos y el Retry-After", () => {
  /** Como fetchFalso, pero con headers. */
  function conHeaders(respuestas: Array<{ status: number; retryAfter?: string }>) {
    let i = 0;
    const impl = (async () => {
      const r = respuestas[i++] ?? respuestas[respuestas.length - 1];
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        headers: { get: (n: string) => (n === "retry-after" ? (r.retryAfter ?? null) : null) },
      } as unknown as Response;
    }) as unknown as typeof fetch;
    return impl;
  }

  const esperasVistas = () => {
    const vistas: number[] = [];
    return { vistas, esperar: async (ms: number) => void vistas.push(ms) };
  };

  it("espera lo que pide la fuente en vez de la tabla", async () => {
    const e = esperasVistas();
    const res = await fetchConReintentos(
      "https://x.test/",
      {},
      {
        fetchImpl: conHeaders([{ status: 429, retryAfter: "3" }, { status: 200 }]),
        esperar: e.esperar,
        esperas: [300, 900],
      },
    );
    expect(res.status).toBe(200);
    expect(e.vistas).toEqual([3_000]);
  });

  it("cae a la tabla cuando el Retry-After no sirve o no viene", async () => {
    const e = esperasVistas();
    await fetchConReintentos(
      "https://x.test/",
      {},
      {
        fetchImpl: conHeaders([{ status: 429, retryAfter: "3600" }, { status: 200 }]),
        esperar: e.esperar,
        esperas: [2_000, 6_000],
      },
    );
    expect(e.vistas).toEqual([2_000]);
  });

  it("no se cuelga con una respuesta sin headers", async () => {
    const e = esperasVistas();
    const impl = (async () => ({ ok: false, status: 503 }) as unknown as Response) as typeof fetch;
    await expect(
      fetchConReintentos(
        "https://x.test/",
        {},
        { fetchImpl: impl, esperar: e.esperar, esperas: [300, 900] },
      ),
    ).rejects.toThrow("503");
    expect(e.vistas).toEqual([300, 900]);
  });
});
