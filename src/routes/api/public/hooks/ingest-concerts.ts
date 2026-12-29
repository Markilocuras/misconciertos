import { createFileRoute } from "@tanstack/react-router";

import { todayInBuenosAires, tomorrowInBuenosAires } from "@/lib/timezone";
import { describeError } from "@/lib/describe-error";
import { enTandas } from "@/lib/en-tandas";
import { resolveSpotifyArtistIds } from "@/lib/spotify";
import { estaEnBuenosAires, findVenueCoords } from "@/lib/venues";
import {
  sendIngestAlert,
  sendNewConcertsDigest,
  sendArtistAlerts,
  type AlertaDeArtista,
  type DigestConcert,
  type DigestRecipient,
  type FuenteCaida,
  type RecordatorioMail,
  sendShowReminderEmails,
} from "@/lib/email.server";
import {
  agruparPorDispositivo,
  agruparRecordatorios,
  sendArtistPushes,
  sendShowReminders,
  type SuscripcionPush,
} from "@/lib/push.server";
import { VAPID_PUBLIC_KEY, VAPID_SUBJECT } from "@/lib/site";
import { motivoDeCaida, selectSources, TOPES, type IngestSource } from "@/lib/ingest-sources";
import { fetchConReintentos } from "@/lib/fetch-con-reintentos";
import { ESPERAS_LISTADO_MS } from "@/lib/ingest-sources";
import {
  parseAllEventsListing,
  isBuenosAiresRegion,
  esDeOtraProvincia,
  parseLivePassEventLinks,
  parseLivePassEventPage,
  pareceNoMusical,
  pareceDudoso,
  esSlugBloqueado,
  extractAllAccessEventLinks,
  allAccessAnuncioSinFecha,
  parseAllAccessEventPage,
  parseDalePlayLive,
  parseTuEntradaEventLinks,
  parseTuEntradaEventPage,
  TUENTRADA_HOME,
  TUENTRADA_CATEGORIAS_NO_MUSICALES,
  tuEntradaCategoriaUrl,
  parseTicketekMusicList,
  parseTicketekArtistShows,
  parseTicketekShow,
  ticketekApiUrl,
  TICKETEK_SITE,
  safeHttpUrl,
  slugify,
  type ScrapedEvent,
} from "@/lib/ingest-parsers";

// Las cuatro fuentes sirven HTML estático y se leen con fetch directo. En
// allevents esto antes pasaba por Firecrawl, pero el listado viene renderizado
// del server: la API key nunca estuvo configurada y la fuente no aportó una
// sola fila hasta que se cambió por un fetch normal.
const ALLEVENTS_SOURCES: Array<{ key: string; url: string }> = [
  { key: "allevents-concerts", url: "https://allevents.in/buenos-aires/concerts" },
  { key: "allevents-music", url: "https://allevents.in/buenos-aires/music" },
];
const ALLACCESS_HOME = "https://www.allaccess.com.ar/";
const DALEPLAY_LIVE = "https://daleplay.la/live-shows/live/";
const LIVEPASS_LISTING = "https://livepass.com.ar/taxons/show";

// Los topes de fetches por fuente viven en @/lib/ingest-sources, junto al
// modelo de costo y al test que verifica que el peor caso entre en el techo de
// subrequests de Cloudflare, que desde el plan pago es 1000.
//
// Backfill de ids de Spotify (?spotify=1). Sigue en su propia invocación, y ya
// no por presupuesto: mezclarlo con el scrapeo hacía que cada corrida pisara
// con null los ids que el backfill ya había resuelto. El tope de acá es para
// no castigar a Spotify con una ráfaga, no por Cloudflare.
const MAX_SPOTIFY_BACKFILL_ARTISTS = 18;

const BROWSER_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "es-AR,es;q=0.9,en;q=0.8",
};

async function fetchHtml(url: string): Promise<string> {
  const res = await fetchConReintentos(url, { headers: BROWSER_HEADERS });
  return res.text();
}

// El listado de una fuente se reintenta con esperas largas: es un solo fetch,
// decide la suerte de toda la fuente, y contra un 429 las esperas cortas no
// hacen más que golpear tres veces el mismo bloqueo. Ver ESPERAS_LISTADO_MS.
async function fetchHtmlListado(url: string): Promise<string> {
  const res = await fetchConReintentos(
    url,
    { headers: BROWSER_HEADERS },
    {
      esperas: ESPERAS_LISTADO_MS,
    },
  );
  return res.text();
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetchConReintentos(url, {
    headers: { ...BROWSER_HEADERS, accept: "application/json" },
  });
  return res.json();
}

async function fetchJsonListado(url: string): Promise<unknown> {
  const res = await fetchConReintentos(
    url,
    { headers: { ...BROWSER_HEADERS, accept: "application/json" } },
    { esperas: ESPERAS_LISTADO_MS },
  );
  return res.json();
}

type ConcertRowInsert = {
  source: string;
  external_id: string;
  title: string;
  artist: string | null;
  venue: string | null;
  date: string | null;
  time: string | null;
  price: string | null;
  description: string | null;
  image_url: string | null;
  lat: number | null;
  lng: number | null;
  buy_url: string | null;
  last_seen_at: string;
  slug?: string;
  spotify_artist_id?: string | null;
};

function toRow(source: string, externalId: string, ev: ScrapedEvent): ConcertRowInsert {
  // Si la fuente publica la coordenada (Live Pass en su JSON-LD, Tu Entrada en
  // el embed de stay22), esa manda: vale más que VENUE_COORDS porque no depende
  // de que alguien haya cargado el lugar a mano, y así entran salas que la
  // tabla no conoce.
  //
  // Pero solo vale si cae en la provincia. Sin ese chequeo, Tu Entrada mete el
  // Anfiteatro Municipal de Rosario —coordenada real, pero en Santa Fe— y el
  // filtro por ciudad no lo agarra porque esa ficha no dice de qué ciudad es.
  const propias = estaEnBuenosAires(ev.lat ?? null, ev.lng ?? null)
    ? { lat: ev.lat!, lng: ev.lng! }
    : null;
  const coords = propias ?? findVenueCoords(ev.venue);
  return {
    source,
    external_id: externalId.slice(0, 500),
    title: ev.title,
    artist: ev.artist ?? null,
    venue: ev.venue ?? null,
    date: ev.date,
    time: ev.time ?? null,
    price: ev.price ?? null,
    description: ev.description ?? null,
    image_url: safeHttpUrl(ev.image_url),
    lat: coords.lat,
    lng: coords.lng,
    buy_url: safeHttpUrl(ev.buy_url),
    last_seen_at: new Date().toISOString(),
  };
}

// Sólo guardamos shows futuros con venue geolocalizable (el mapa es de CABA:
// un venue fuera de la tabla de coordenadas queda descartado a propósito).
// Motivo por el que una fila scrapeada no llega a la base. Interesa
// distinguirlos: "noCoords" es el único accionable, porque son eventos reales
// de Buenos Aires cuyo venue todavía no está en VENUE_COORDS. Los otros dos son
// descartes correctos (el evento ya pasó, o vino incompleto de la fuente).
type DiscardReason = "noTitleOrDate" | "pastDate" | "noCoords";

function discardReason(row: ConcertRowInsert, today: string): DiscardReason | null {
  if (!row.title || !row.date) return "noTitleOrDate";
  if (row.date < today) return "pastDate";
  if (row.lat == null || row.lng == null) return "noCoords";
  return null;
}

// Duplicados dentro del mismo batch rompen el upsert de Postgres
// ("cannot affect row a second time"), así que dedupeamos por external_id.
function dedupeByExternalId(rows: ConcertRowInsert[]): ConcertRowInsert[] {
  const map = new Map<string, ConcertRowInsert>();
  for (const row of rows) map.set(row.external_id, row);
  return [...map.values()];
}

type SourceReport = {
  // Cuántos ítems sacó el parser del listado, ANTES de descartar por conocidos,
  // por provincia o por tope de fetches. Es el único número que distingue "la
  // fuente no tiene nada nuevo" —normal— de "la fuente se rompió": `scraped`
  // baja a cero solos los días tranquilos, `found` no.
  found?: number;
  scraped: number;
  upserted: number;
  discarded: number;
  skipped?: number;
  // Parte de `skipped`: lo que se descartó por ser de otra provincia. Va
  // aparte porque es el número que dice si el filtro de zona está haciendo su
  // trabajo. Cuando no existía, esos shows se caían más adelante como "venue
  // sin coordenadas" y se mezclaban con los que de verdad hay que cargar.
  fueraDeZona?: number;
  // Cuantas filas se mandaron a revision en vez de publicarse. Si esto sube de
  // golpe, o el filtro se paso de sospechoso o la fuente cambio lo que vende.
  dudosos?: number;
  // Desglose de `discarded`. Sin esto un venue que falta en VENUE_COORDS se cae
  // en silencio, que es como estuvimos perdiendo shows durante semanas sin
  // enterarnos: el contador subía pero no decía de qué.
  discardedBy?: Record<DiscardReason, number>;
  // Los venues concretos que hay que agregar a VENUE_COORDS. Es la lista de
  // trabajo: cada nombre acá es un evento que se está perdiendo.
  unknownVenues?: string[];
  // Cuántas páginas de ficha abrió la corrida. Junto con `scraped` es lo que
  // distingue "no había nada nuevo que abrir" —normal— de "abrí fichas y no
  // pude parsear ni una", que es una fuente rota. Sin este número las dos
  // situaciones se ven igual desde afuera: `scraped: 0`.
  //
  // Es el agujero por el que tuentrada se murió callada. Su listado seguía
  // devolviendo 36 links, así que `found` nunca bajó a cero y la alerta nunca
  // se disparó, pero el rediseño del sitio hacía que las 36 fichas parsearan
  // null. Resultado: 76 días sin escribir una fila y sin un solo aviso.
  intentadas?: number;
  // Cuántas de esas fichas se descartaron a propósito (otra provincia, no
  // musical, anuncio sin fecha). Se descuentan de `intentadas` para decidir si
  // la fuente está rota: ver motivoDeCaida en @/lib/ingest-sources.
  descartadasAdrede?: number;
  error?: string;
  parsedSample?: ScrapedEvent[];
};

export const Route = createFileRoute("/api/public/hooks/ingest-concerts")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        // Auth con secreto dedicado almacenado en public.cron_secrets (solo
        // service_role puede leerlo). No reutilizamos la anon key, que es pública.
        const provided =
          request.headers.get("x-cron-secret") ??
          request.headers.get("Authorization")?.replace("Bearer ", "");
        if (!provided) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data: secretRow, error: secretErr } = await supabaseAdmin
          .from("cron_secrets")
          .select("value")
          .eq("id", "ingest")
          .maybeSingle();
        if (secretErr || !secretRow?.value) {
          return new Response(JSON.stringify({ error: "Server not configured" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }

        const { timingSafeEqual } = await import("crypto");
        const a = Buffer.from(provided);
        const b = Buffer.from(secretRow.value);
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }

        const url = new URL(request.url);
        const debug = url.searchParams.get("debug") === "1";
        const today = todayInBuenosAires();
        const results: Record<string, SourceReport> = {};

        // El upsert solo le pone el id de Spotify a lo que vuelve a aparecer en
        // el scrapeo, así que un show que ya salió del listado —o que se guardó
        // antes de que existiera la columna— se quedaba con null para siempre y
        // su ficha seguía linkeando a la búsqueda en vez de al perfil. Este modo
        // resuelve esas filas aparte, sobre los shows futuros, que son los
        // únicos que se muestran. No scrapea nada: es solo Spotify + update.
        if (url.searchParams.get("spotify") === "1") {
          const { data: sinId, error: sinIdErr } = await supabaseAdmin
            .from("concerts")
            .select("id, artist")
            .is("spotify_artist_id", null)
            .not("artist", "is", null)
            .gte("date", today)
            .order("date", { ascending: true });
          if (sinIdErr) {
            return new Response(JSON.stringify({ error: sinIdErr.message }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }

          const pendientes = (sinId ?? []).filter((r) => r.artist?.trim());
          // Varias fechas del mismo artista se resuelven con una sola búsqueda,
          // así que el tope se cuenta en artistas distintos, no en filas.
          const todos: string[] = [];
          for (const row of pendientes) {
            const artist = (row.artist as string).trim();
            if (!todos.includes(artist)) todos.push(artist);
          }

          // Los que Spotify no matchea —festivales, tributos, títulos de evento
          // usados como artista— quedan pendientes para siempre. Tomando
          // siempre los primeros por fecha taparían a los que sí se pueden
          // resolver, así que la ventana rota un bloque por día y en unas pocas
          // corridas recorre toda la lista.
          const bloque = Math.floor(Date.now() / 86_400_000);
          const desde =
            todos.length > 0 ? (bloque * MAX_SPOTIFY_BACKFILL_ARTISTS) % todos.length : 0;
          const artistas = [...todos.slice(desde), ...todos.slice(0, desde)].slice(
            0,
            MAX_SPOTIFY_BACKFILL_ARTISTS,
          );

          const ids = await resolveSpotifyArtistIds(
            artistas,
            process.env.SPOTIFY_CLIENT_ID,
            process.env.SPOTIFY_CLIENT_SECRET,
          );
          let filas = 0;
          for (const [artist, spotifyId] of ids) {
            const target = pendientes
              .filter((r) => (r.artist as string).trim() === artist)
              .map((r) => r.id);
            if (target.length === 0) continue;
            const { error: updErr } = await supabaseAdmin
              .from("concerts")
              .update({ spotify_artist_id: spotifyId })
              .in("id", target);
            if (updErr) {
              console.error("[ingest-concerts] backfill spotify fallo", artist, updErr);
              continue;
            }
            filas += target.length;
          }

          return new Response(
            JSON.stringify({
              ok: true,
              spotifyBackfill: {
                pendientes: pendientes.length,
                intentados: artistas.length,
                resueltos: ids.size,
                filas,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        // El mail de conciertos nuevos sale en su propia invocación (?digest=1)
        // desde que la ingesta corre una fuente por vez: viviendo adentro del
        // scrapeo saldría un mail por fuente, cinco por corrida.
        //
        // Qué cuenta como "nuevo" ya no se deduce de la corrida sino de una
        // marca en la fila: digest_sent_at en null es un show que todavía no se
        // avisó. Aguanta mejor que la lógica vieja: si el envío falla, los
        // conciertos quedan sin marcar y entran en el próximo mail en vez de
        // perderse, y el cron del digest no tiene que caer justo después del
        // scrapeo para ver lo que se acaba de escribir.
        if (url.searchParams.get("digest") === "1") {
          // Repaso de sospechosos, antes de armar el mail.
          //
          // El marcado que hace `upsert` solo alcanza a lo que la corrida
          // fetcheó, y una fuente solo abre lo que no conoce: una fila que ya
          // estaba nunca vuelve a pasar por el filtro. Sin este repaso, ampliar
          // la lista de términos no tendría efecto sobre nada de lo ya cargado
          // —"Aniversario Copa Davis" seguiría en el mapa— y el feature solo
          // serviría para el futuro.
          //
          // Va acá y no en su propia invocación porque es una consulta y un
          // update, y porque tiene que correr antes de armar el digest: lo que
          // queda pendiente no se publica, así que tampoco se avisa por mail.
          let repasados = 0;
          const { data: aRevisar } = await supabaseAdmin
            .from("concerts")
            .select("id, title")
            .is("review_status", null)
            .gte("date", today);
          const sospechosos = (aRevisar ?? []).filter((c) => pareceDudoso(c.title));
          if (sospechosos.length > 0) {
            const { error: repErr } = await supabaseAdmin
              .from("concerts")
              .update({ review_status: "pendiente" })
              .in(
                "id",
                sospechosos.map((c) => c.id),
              )
              .is("review_status", null);
            if (repErr) console.error("[ingest-concerts] repaso de dudosos", repErr);
            else repasados = sospechosos.length;
          }

          const { data: sinAvisar, error: sinAvisarErr } = await supabaseAdmin
            .from("concerts")
            .select("id, title, artist, venue, date, time, slug")
            .is("digest_sent_at", null)
            .gte("date", today)
            // Lo pendiente no está en el mapa: avisarlo por mail sería mandar a
            // la gente a un link que no existe.
            .or("review_status.is.null,review_status.eq.aprobado")
            .order("date", { ascending: true });
          if (sinAvisarErr) {
            return new Response(JSON.stringify({ error: sinAvisarErr.message }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }

          const nuevos = sinAvisar ?? [];
          const responder = (digest: Record<string, unknown>) =>
            new Response(JSON.stringify({ ok: true, digest }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });

          if (nuevos.length === 0) return responder({ new: 0, sent: 0, failed: 0, repasados });

          const apiKey = process.env.RESEND_API_KEY;
          if (!apiKey) {
            return responder({
              new: nuevos.length,
              sent: 0,
              failed: 0,
              error: "RESEND_API_KEY not set",
            });
          }

          const { data: destinatarios, error: destErr } = await supabaseAdmin.rpc(
            "list_concert_digest_recipients",
          );
          if (destErr) {
            console.error("[ingest-concerts] recipients failed", destErr);
            return responder({ new: nuevos.length, sent: 0, failed: 0, error: destErr.message });
          }

          const result = await sendNewConcertsDigest(
            apiKey,
            nuevos as DigestConcert[],
            (destinatarios ?? []) as DigestRecipient[],
          );

          // Avisos por artista. Van en la misma invocación que el digest y no
          // en una propia porque comparten la definición de "nuevo": los
          // conciertos con digest_sent_at en NULL. Separarlos obligaría a
          // llevar una segunda marca por suscripción para lo mismo.
          //
          // El match es por slug del artista: cada fuente lo escribe a su
          // manera ("CONOCIENDO RUSIA", "Conociendo Rusia") y quien se anotó lo
          // hizo desde la ficha de una de ellas.
          const { data: suscripciones, error: alertasErr } = await supabaseAdmin
            .from("artist_alerts")
            .select("artist, email, unsubscribe_token");
          if (alertasErr) console.error("[ingest-concerts] artist_alerts failed", alertasErr);

          const porArtista = new Map<string, typeof suscripciones>();
          for (const s of suscripciones ?? []) {
            const clave = slugify(s.artist);
            if (!porArtista.has(clave)) porArtista.set(clave, []);
            porArtista.get(clave)!.push(s);
          }

          // Un mail por persona, no uno por artista: quien sigue a tres que
          // anuncian el mismo día recibe uno solo.
          const porMail = new Map<string, AlertaDeArtista>();
          for (const c of nuevos) {
            if (!c.artist) continue;
            for (const s of porArtista.get(slugify(c.artist)) ?? []) {
              const ya = porMail.get(s.email);
              const item = { artista: s.artist, concierto: c as DigestConcert };
              if (ya) ya.conciertos.push(item);
              else
                porMail.set(s.email, {
                  email: s.email,
                  unsubscribe_token: s.unsubscribe_token,
                  conciertos: [item],
                });
            }
          }

          const alertas = await sendArtistAlerts(apiKey, [...porMail.values()]);

          // Se marcan solo si no falló ningún envío. Si Resend rechazó un lote,
          // esos conciertos quedan sin marcar y salen en el próximo digest;
          // preferimos un mail repetido antes que un show que no se avisó
          // nunca. Sin destinatarios también se marcan: no hay a quién avisarle,
          // y si no, el primero que se suscriba recibiría el acumulado entero.
          //
          // Los avisos por artista entran en la misma condición: si uno falló,
          // esos conciertos quedan sin marcar y se reintenta todo en la próxima
          // corrida. Cuesta un digest repetido, que es el precio que este
          // proyecto ya eligió pagar antes que perder un aviso.
          let marcados = 0;
          if (result.failed === 0 && alertas.failed === 0) {
            const { error: marcaErr } = await supabaseAdmin
              .from("concerts")
              .update({ digest_sent_at: new Date().toISOString() })
              .in(
                "id",
                nuevos.map((c) => c.id),
              );
            if (marcaErr) console.error("[ingest-concerts] marcar digest fallo", marcaErr);
            else marcados = nuevos.length;
          }

          return responder({
            new: nuevos.length,
            ...result,
            marcados,
            repasados,
            alertasDeArtista: { destinatarios: porMail.size, ...alertas },
          });
        }

        // Los avisos por push salen en su propia invocación (?push=1) y no
        // pegados al digest. Cuesta una segunda marca —push_sent_at— para la
        // misma definición de "nuevo", y se paga a propósito: compartiendo
        // digest_sent_at, un push service caído dejaría los conciertos sin
        // marcar y repetiría el mail a todo el mundo en la corrida siguiente.
        // Separados, cada canal falla y reintenta solo.
        if (url.searchParams.get("push") === "1") {
          const privateKey = process.env.VAPID_PRIVATE_KEY;

          const { data: sinAvisar, error: sinAvisarErr } = await supabaseAdmin
            .from("concerts")
            .select("id, title, artist, venue, date, time, slug")
            .is("push_sent_at", null)
            .gte("date", today)
            // Lo pendiente de revisión no está en el mapa: notificarlo sería
            // mandar a la gente a un link que no existe.
            .or("review_status.is.null,review_status.eq.aprobado")
            .order("date", { ascending: true });
          if (sinAvisarErr) {
            return new Response(JSON.stringify({ error: sinAvisarErr.message }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }

          const nuevos = sinAvisar ?? [];
          const responder = (push: Record<string, unknown>) =>
            new Response(JSON.stringify({ ok: true, push }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });

          if (nuevos.length === 0) return responder({ new: 0, sent: 0, failed: 0 });
          if (!privateKey) {
            return responder({
              new: nuevos.length,
              sent: 0,
              failed: 0,
              error: "VAPID_PRIVATE_KEY not set",
            });
          }

          const { data: suscripciones, error: subsErr } = await supabaseAdmin
            .from("push_subscriptions")
            .select("artist, endpoint, p256dh, auth")
            // La tabla ahora guarda dos cosas: seguir un artista y seguir un
            // show. Acá sólo van las primeras; las de show las manda
            // `?recordatorios=1`, que promete otra cosa.
            .not("artist", "is", null);
          if (subsErr) {
            console.error("[ingest-concerts] push_subscriptions failed", subsErr);
            return responder({ new: nuevos.length, sent: 0, failed: 0, error: subsErr.message });
          }

          // Mismo cruce que los avisos por mail: por slug del artista, porque
          // cada fuente lo escribe a su manera y quien se anotó lo hizo desde la
          // ficha de una de ellas.
          const porArtista = new Map<string, SuscripcionPush[]>();
          for (const s of suscripciones ?? []) {
            // El filtro de arriba ya las dejó afuera; esto es lo que hace que
            // el tipo cierre y el cruce no dependa de que el filtro siga ahí.
            if (!s.artist) continue;
            const clave = slugify(s.artist);
            if (!porArtista.has(clave)) porArtista.set(clave, []);
            porArtista.get(clave)!.push(s as SuscripcionPush);
          }

          const pares: Array<{ suscripcion: SuscripcionPush; concierto: DigestConcert }> = [];
          for (const c of nuevos) {
            if (!c.artist) continue;
            for (const s of porArtista.get(slugify(c.artist)) ?? []) {
              pares.push({ suscripcion: s, concierto: c as DigestConcert });
            }
          }

          const avisos = agruparPorDispositivo(pares);
          const resultado = await sendArtistPushes(avisos, {
            publicKey: VAPID_PUBLIC_KEY,
            privateKey,
            subject: VAPID_SUBJECT,
          });

          // Las que contestaron 404/410 ya no existen del lado del navegador.
          // Borrarlas es lo que evita reintentarlas dos veces por día para
          // siempre, y es la única forma en que esta tabla se limpia sola.
          let borradas = 0;
          if (resultado.expiradas.length > 0) {
            const { error: delErr } = await supabaseAdmin
              .from("push_subscriptions")
              .delete()
              .in("endpoint", resultado.expiradas);
            if (delErr) console.error("[ingest-concerts] limpiar push expiradas", delErr);
            else borradas = resultado.expiradas.length;
          }

          // Misma condición que el digest: se marcan sólo si no falló ningún
          // envío. Una suscripción expirada no cuenta como falla —es una baja,
          // no un problema—, así que no bloquea el marcado; si lo hiciera, un
          // teléfono viejo dejaría los conciertos sin avisar para siempre.
          let marcados = 0;
          if (resultado.failed === 0) {
            const { error: marcaErr } = await supabaseAdmin
              .from("concerts")
              .update({ push_sent_at: new Date().toISOString() })
              .in(
                "id",
                nuevos.map((c) => c.id),
              );
            if (marcaErr) console.error("[ingest-concerts] marcar push fallo", marcaErr);
            else marcados = nuevos.length;
          }

          return responder({
            new: nuevos.length,
            dispositivos: avisos.length,
            sent: resultado.sent,
            failed: resultado.failed,
            borradas,
            marcados,
            ...(resultado.error ? { error: resultado.error } : {}),
          });
        }

        // Recordatorio del dia anterior: la otra promesa, la del boton
        // "Avisame de este show".
        //
        // El camino normal es el Cron Trigger de Cloudflare (src/tasks/
        // recordatorios.ts). Esto queda para dispararlo a mano sin esperar a la
        // madrugada, y llama exactamente a la misma funcion para que no puedan
        // divergir.
        if (url.searchParams.get("recordatorios") === "1") {
          const { enviarRecordatorios } = await import("@/lib/recordatorios.server");
          return new Response(
            JSON.stringify({ ok: true, recordatorios: await enviarRecordatorios() }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        // Qué fuentes corre esta invocación. El cron manda una por vez
        // (`?source=allaccess`, etc.): así cada una tiene los 50 subrequests de
        // Cloudflare para ella sola y los topes de fetches pueden ser
        // razonables. Sin el parámetro corren las cinco, que es el modo para
        // correr a mano y para `?debug=1`, y ahí los topes bajan.
        const seleccion = selectSources(url.searchParams.get("source"));
        if (!seleccion.ok) {
          return new Response(JSON.stringify({ error: seleccion.error }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        const correr = (s: IngestSource) => seleccion.sources.includes(s);

        // Filas futuras ya conocidas: evita re-fetchear páginas de evento de
        // All Access y duplicar shows que Dale Play linkea a otra ticketera.
        const { data: existingRows } = await supabaseAdmin
          .from("concerts")
          .select("source, external_id, buy_url, slug, artist, venue, date")
          .gte("date", today);
        const knownAllAccessUrls = new Set(
          (existingRows ?? [])
            .filter((r) => r.source === "allaccess")
            .map((r) => r.external_id.split("#")[0]),
        );
        // allevents republica shows que ya entraron por la ticketera, y su link
        // nunca coincide (es una URL de allevents), asi que el cruce tiene que ser
        // por lo que de verdad identifica al show: el artista y la fecha. Un
        // artista no toca dos veces en Buenos Aires la misma noche.
        const artistDateKey = (artist: string, date: string) => `${slugify(artist)}|${date}`;
        const knownArtistDates = new Set(
          (existingRows ?? [])
            .filter((r) => r.artist && r.date)
            .map((r) => artistDateKey(r.artist as string, r.date as string)),
        );
        // Segundo cruce, para cuando ni el link ni el nombre del artista
        // coinciden: allevents publica "YEM World Tour" donde Dale Play publica
        // "Morat" (es la gira de su disco Ya Es Mañana). Mismo escenario la misma
        // noche es, en la práctica, el mismo show.
        //
        // Es una regla estricta y a propósito se aplica solo a allevents, que es
        // la fuente menos autoritativa: republica lo que ya venden las ticketeras.
        // Equivocarse cuesta perder un show que solo estaba ahí; no hacerlo cuesta
        // pines duplicados, que es peor para un mapa que se mira de un vistazo.
        const venueDateKey = (venue: string | null, date: string): string | null => {
          const { lat, lng } = findVenueCoords(venue);
          return lat == null || lng == null ? null : `${lat},${lng}|${date}`;
        };
        const knownVenueDates = new Set(
          (existingRows ?? [])
            .map((r) => (r.date ? venueDateKey(r.venue, r.date) : null))
            .filter((k): k is string => k !== null),
        );
        const buyUrlsElsewhere = new Set(
          (existingRows ?? [])
            .filter((r) => r.source !== "daleplay" && r.buy_url)
            .map((r) => r.buy_url as string),
        );

        // Slugs: los existentes se conservan (URLs estables); los nuevos se
        // generan y desempatan contra todo lo ya usado.
        const existingSlugByKey = new Map(
          (existingRows ?? [])
            .filter((r) => r.slug)
            .map((r) => [`${r.source}\0${r.external_id}`, r.slug as string]),
        );
        const usedSlugs = new Set(existingSlugByKey.values());

        function assignSlugs(rows: ConcertRowInsert[]) {
          for (const row of rows) {
            const kept = existingSlugByKey.get(`${row.source}\0${row.external_id}`);
            if (kept) {
              row.slug = kept;
              continue;
            }
            const base =
              slugify(`${row.artist || row.title}-${row.venue ?? ""}-${row.date ?? ""}`) ||
              "concierto";
            let candidate = base;
            let i = 2;
            while (usedSlugs.has(candidate)) candidate = `${base}-${i++}`;
            row.slug = candidate;
            usedSlugs.add(candidate);
          }
        }

        async function upsert(
          sourceKey: string,
          rows: ConcertRowInsert[],
          scraped: number,
          skipped = 0,
          found?: number,
          fueraDeZona = 0,
          fichas?: { intentadas: number; descartadasAdrede?: number },
        ) {
          // Clasificamos los descartes antes de deduplicar, para poder decir
          // qué se cayó y por qué. Los venues desconocidos además van al log
          // del Worker: son los que hay que agregar a VENUE_COORDS a mano.
          const usable: ConcertRowInsert[] = [];
          const discardedBy: Record<DiscardReason, number> = {
            noTitleOrDate: 0,
            pastDate: 0,
            noCoords: 0,
          };
          const unknownVenues = new Set<string>();
          for (const row of rows) {
            const reason = discardReason(row, today);
            if (!reason) {
              usable.push(row);
              continue;
            }
            discardedBy[reason] += 1;
            if (reason === "noCoords" && row.venue) unknownVenues.add(row.venue);
          }
          if (unknownVenues.size > 0) {
            console.warn(
              `[ingest-concerts] ${sourceKey}: ${unknownVenues.size} venue(s) sin coordenadas, ` +
                `${discardedBy.noCoords} evento(s) perdidos -> ${[...unknownVenues].join(" | ")}`,
            );
          }

          // Ojo: las filas salen sin spotify_artist_id a propósito, y por dos
          // motivos. Uno, resolver los ids acá cuesta una búsqueda por artista y
          // por fuente, sin tope: una corrida normal se comía ~57 subrequests
          // solo en eso y reventaba el techo de 50 de Cloudflare, dejando sin
          // presupuesto a las fuentes que corren últimas y al mail de aviso.
          // Dos, cuando la búsqueda no encontraba al artista escribía null, así
          // que cada corrida le borraba al backfill los ids que ya había
          // resuelto. Al no mandar la columna, el upsert la deja como está y el
          // cron spotify-backfill-daily (06:00 UTC) la completa.
          const kept = dedupeByExternalId(usable);
          assignSlugs(kept);
          let dudosos = 0;
          if (kept.length > 0) {
            const { error } = await supabaseAdmin
              .from("concerts")
              .upsert(kept, { onConflict: "source,external_id" });
            if (error) throw error;

            // Lo sospechoso se manda a revisión en vez de publicarse. Va en un
            // UPDATE aparte y no en el upsert a propósito: el upsert pisa todas
            // las columnas que le pasás, así que incluir review_status ahí le
            // borraría a cada corrida lo que una persona ya decidió.
            //
            // El `is null` es esa misma garantía escrita: solo toca lo que
            // nadie miró todavía.
            const sospechosos = kept.filter((r) => pareceDudoso(r.title));
            if (sospechosos.length > 0) {
              const { error: revErr } = await supabaseAdmin
                .from("concerts")
                .update({ review_status: "pendiente" })
                .eq("source", sourceKey)
                .in(
                  "external_id",
                  sospechosos.map((r) => r.external_id),
                )
                .is("review_status", null);
              if (revErr) console.error(`[ingest-concerts] ${sourceKey} marcar dudosos`, revErr);
              else dudosos = sospechosos.length;
            }
          }
          results[sourceKey] = {
            ...(found !== undefined ? { found } : {}),
            scraped,
            upserted: kept.length,
            discarded: scraped - kept.length,
            ...(skipped ? { skipped } : {}),
            ...(fueraDeZona ? { fueraDeZona } : {}),
            ...(dudosos ? { dudosos } : {}),
            ...(fichas
              ? {
                  intentadas: fichas.intentadas,
                  ...(fichas.descartadasAdrede
                    ? { descartadasAdrede: fichas.descartadasAdrede }
                    : {}),
                }
              : {}),
            ...(Object.values(discardedBy).some((n) => n > 0) ? { discardedBy } : {}),
            ...(unknownVenues.size > 0 ? { unknownVenues: [...unknownVenues].sort() } : {}),
          };
        }

        // --- allaccess.com.ar (fetch directo + JSON-LD por evento) -----------
        if (correr("allaccess")) {
          try {
            const home = await fetchHtmlListado(ALLACCESS_HOME);
            const links = extractAllAccessEventLinks(home);
            const newLinks = links.filter((l) => !knownAllAccessUrls.has(l));
            const toFetch = newLinks.slice(0, TOPES.allaccessEventos);
            const skipped = links.length - toFetch.length;

            // All Access también vende en todo el país, y su JSON-LD publica la
            // ciudad. Sin este filtro, Tucumán, Rosario, Corrientes y Córdoba
            // llegaban hasta el final y se caían como "venue sin coordenada",
            // que es la lista de lo que hay que cargar a mano: cuatro entradas
            // por corrida de lugares que nunca íbamos a querer cargar.
            let fueraDeZona = 0;
            // Los shows anunciados sin fecha son normales acá, y hay que
            // contarlos aparte: si los únicos links nuevos de la corrida son
            // de ésos, la fuente no está rota aunque no traiga un solo evento.
            let sinFecha = 0;
            const events = await enTandas(
              toFetch,
              async (link) => {
                const html = await fetchHtml(link);
                const ev = parseAllAccessEventPage(html, link);
                if (!ev) {
                  if (allAccessAnuncioSinFecha(html)) sinFecha += 1;
                  return null;
                }
                if (esDeOtraProvincia(ev.locality)) {
                  fueraDeZona += 1;
                  return null;
                }
                return ev;
              },
              (link, err) => console.error(`[ingest-concerts] allaccess event ${link} failed`, err),
            );

            if (debug) {
              results["allaccess"] = {
                found: links.length,
                scraped: events.length,
                upserted: 0,
                discarded: 0,
                skipped: skipped + fueraDeZona,
                fueraDeZona,
                parsedSample: events.slice(0, 5),
              };
            } else {
              // El mismo show puede tener varias fechas en la misma página, y el
              // external_id lleva la fecha para no pisarlas entre sí.
              const rows = events.map((ev) => toRow("allaccess", `${ev.buy_url}#${ev.date}`, ev));
              for (const ev of events) {
                if (ev.buy_url) buyUrlsElsewhere.add(ev.buy_url);
              }
              await upsert(
                "allaccess",
                rows,
                events.length,
                skipped + fueraDeZona,
                links.length,
                fueraDeZona,
                { intentadas: toFetch.length, descartadasAdrede: fueraDeZona + sinFecha },
              );
            }
          } catch (err) {
            console.error("[ingest-concerts] allaccess failed", err);
            results["allaccess"] = {
              scraped: 0,
              upserted: 0,
              discarded: 0,
              error: describeError(err),
            };
          }
        }

        // --- daleplay.la (fetch directo, cards HTML) --------------------------
        if (correr("daleplay")) {
          try {
            const page = await fetchHtmlListado(DALEPLAY_LIVE);
            const all = parseDalePlayLive(page);
            // Dale Play vende en todo el país y el mapa es de la provincia de
            // Buenos Aires. Antes esto se resolvía solo, y mal: los venues de
            // Córdoba o Mendoza no estaban en VENUE_COORDS, así que se caían
            // como "sin coordenadas" y ensuciaban `unknownVenues`, que es la
            // lista de lugares que hay que cargar a mano. Diez entradas por
            // corrida de shows que nunca íbamos a querer, tapando las dos o
            // tres que sí. Y era frágil: bastaba cargar Arena Maipú para que
            // Mendoza entrara al mapa.
            const enZona = all.filter((ev) => !esDeOtraProvincia(ev.locality));
            const fueraDeZona = all.length - enZona.length;
            // Si el show ya entró por otra ticketera (p.ej. Dale Play linkea a
            // All Access), no lo duplicamos.
            const events = enZona.filter((ev) => !ev.buy_url || !buyUrlsElsewhere.has(ev.buy_url));
            const skipped = all.length - events.length;

            if (debug) {
              results["daleplay"] = {
                found: all.length,
                scraped: events.length,
                upserted: 0,
                discarded: 0,
                skipped,
                fueraDeZona,
                parsedSample: events.slice(0, 5),
              };
            } else {
              const rows = events.map((ev) => toRow("daleplay", `${ev.buy_url}#${ev.date}`, ev));
              await upsert("daleplay", rows, events.length, skipped, all.length, fueraDeZona);
            }
          } catch (err) {
            console.error("[ingest-concerts] daleplay failed", err);
            results["daleplay"] = {
              scraped: 0,
              upserted: 0,
              discarded: 0,
              error: describeError(err),
            };
          }
        }

        // --- ticketek.com.ar (API CMS JSON, solo Buenos Aires) ----------------
        if (correr("ticketek")) {
          try {
            const listJson = await fetchJsonListado(ticketekApiUrl("musica"));
            // El total de la lista, antes de quedarnos con Buenos Aires: es lo que
            // dice si la API sigue respondiendo lo que esperamos.
            const listItems = parseTicketekMusicList(listJson);
            const baItems = listItems.filter((i) =>
              ["Capital Federal", "Buenos Aires"].includes(i.state ?? ""),
            );

            // Candidatos: shows directos (artista/venue) + los shows de BA de las
            // páginas de artista (un fetch extra cada una, acotado).
            type Candidate = {
              link: string;
              name: string;
              venue: string | null;
              image: string | null;
            };
            const candidates = new Map<string, Candidate>();
            for (const item of baItems.filter((i) => i.url.includes("/"))) {
              candidates.set(item.url, {
                link: item.url,
                name: item.name,
                venue: item.venue,
                image: item.image,
              });
            }
            const artistPages = baItems
              .filter((i) => !i.url.includes("/"))
              .slice(0, TOPES.ticketekArtistas);
            const porArtista = await enTandas(
              artistPages,
              async (item) => ({
                item,
                shows: parseTicketekArtistShows(await fetchJson(ticketekApiUrl(item.url))),
              }),
              (item, err) =>
                console.error(`[ingest-concerts] ticketek artist ${item.url} failed`, err),
            );
            // El merge va acá afuera y en orden, no adentro de las tandas: la
            // regla es "el primero que aparece gana", y eso tiene que depender
            // del orden del listado y no de cuál fetch volvió antes.
            for (const { item, shows } of porArtista) {
              for (const show of shows) {
                const locality = show.locality ?? "";
                if (!/^(Capital Federal|Buenos Aires)/.test(locality)) continue;
                if (!candidates.has(show.link)) {
                  candidates.set(show.link, {
                    link: show.link,
                    name: item.name,
                    venue: show.venue ?? item.venue,
                    image: show.image ?? item.image,
                  });
                }
              }
            }

            const knownTicketekUrls = new Set(
              (existingRows ?? [])
                .filter((r) => r.source === "ticketek")
                .map((r) => r.external_id.split("#")[0]),
            );
            const toFetch = [...candidates.values()]
              .filter((c) => !knownTicketekUrls.has(`${TICKETEK_SITE}/${c.link}`))
              .slice(0, TOPES.ticketekShows);
            const skipped = candidates.size - toFetch.length;

            const porShow = await enTandas(
              toFetch,
              async (candidate) => ({
                candidate,
                perfs: parseTicketekShow(await fetchJson(ticketekApiUrl(candidate.link))),
              }),
              (candidate, err) =>
                console.error(`[ingest-concerts] ticketek show ${candidate.link} failed`, err),
            );

            const events: ScrapedEvent[] = [];
            for (const { candidate, perfs } of porShow) {
              const buyUrl = `${TICKETEK_SITE}/${candidate.link}`;
              for (const perf of perfs) {
                events.push({
                  title: candidate.name,
                  artist: candidate.name,
                  venue: candidate.venue,
                  date: perf.date,
                  time: perf.time,
                  price: perf.price,
                  // Ticketek no trae descripción y fabricarla acá como
                  // "Concierto en {venue}." dejaba 31 fichas del Movistar Arena
                  // diciendo exactamente lo mismo. El texto de la ficha se
                  // compone al renderizar, con los datos de la fila: ver
                  // src/lib/concert-copy.ts.
                  description: null,
                  image_url: candidate.image,
                  buy_url: buyUrl,
                  locality: null,
                });
              }
            }

            const kept = events.filter((ev) => !ev.buy_url || !buyUrlsElsewhere.has(ev.buy_url));
            if (debug) {
              results["ticketek"] = {
                found: listItems.length,
                scraped: events.length,
                upserted: 0,
                discarded: 0,
                skipped,
                parsedSample: kept.slice(0, 5),
              };
            } else {
              const rows = kept.map((ev) => toRow("ticketek", `${ev.buy_url}#${ev.date}`, ev));
              await upsert(
                "ticketek",
                rows,
                events.length,
                skipped + (events.length - kept.length),
                listItems.length,
                0,
                { intentadas: toFetch.length },
              );
            }
          } catch (err) {
            console.error("[ingest-concerts] ticketek failed", err);
            results["ticketek"] = {
              scraped: 0,
              upserted: 0,
              discarded: 0,
              error: describeError(err),
            };
          }
        }

        // --- livepass.com.ar (listado + JSON-LD por evento) -------------------
        if (correr("livepass")) {
          try {
            // El listado solo sirve links: el título viene truncado con puntos
            // suspensivos y no dice ni el lugar ni la provincia. Todo eso está en
            // el JSON-LD de la página de cada evento, así que hay que abrirlas.
            const links = parseLivePassEventLinks(await fetchHtmlListado(LIVEPASS_LISTING));
            const knownLivePassUrls = new Set(
              (existingRows ?? [])
                .filter((r) => r.source === "livepass")
                .map((r) => r.external_id.split("#")[0]),
            );
            // El bloqueo por slug va antes que todo: asi no se gasta un fetch en
            // una pagina que de todas formas se iba a descartar.
            const nuevos = links.filter((l) => !knownLivePassUrls.has(l) && !esSlugBloqueado(l));
            const toFetch = nuevos.slice(0, TOPES.livepassEventos);

            let fueraDeZona = 0;
            let noMusicales = 0;
            const events = await enTandas(
              toFetch,
              async (link) => {
                const ev = parseLivePassEventPage(await fetchHtml(link), link);
                if (!ev) return null;
                // Live Pass vende en todo el país y esto es un mapa de Buenos
                // Aires: sin el filtro entran Córdoba, Neuquén y compañía.
                if (!isBuenosAiresRegion(ev.region)) {
                  fueraDeZona += 1;
                  return null;
                }
                // Y vende de todo, no solo música: su listado mezcla recitales con
                // teatro, ballet y stand-up. Ver pareceNoMusical, que es un colador
                // y no un filtro: algo se va a colar igual.
                if (pareceNoMusical(ev.title)) {
                  noMusicales += 1;
                  return null;
                }
                return ev;
              },
              (link, err) => console.error(`[ingest-concerts] livepass event ${link} failed`, err),
            );

            // Lo salteado son los links que no se miraron en esta corrida: los que
            // ya estaban más los que quedaron fuera del tope, más los que se
            // abrieron y resultaron ser de otra provincia.
            const skipped = links.length - toFetch.length + fueraDeZona + noMusicales;

            if (debug) {
              results["livepass"] = {
                found: links.length,
                scraped: events.length,
                upserted: 0,
                discarded: 0,
                skipped,
                fueraDeZona,
                parsedSample: events.slice(0, 5),
              };
            } else {
              const rows = events.map((ev) => toRow("livepass", `${ev.buy_url}#${ev.date}`, ev));
              await upsert("livepass", rows, events.length, skipped, links.length, fueraDeZona, {
                intentadas: toFetch.length,
                descartadasAdrede: fueraDeZona + noMusicales,
              });
            }
          } catch (err) {
            console.error("[ingest-concerts] livepass failed", err);
            results["livepass"] = {
              scraped: 0,
              upserted: 0,
              discarded: 0,
              error: describeError(err),
            };
          }
        }

        // --- tuentrada.com (Ticketmaster Argentina) ---------------------------
        //
        // El listado es la home: /busqueda?categoria=música devuelve seis
        // destacados fijos y no pagina. Entre sus links hay páginas de venue,
        // que no se distinguen por el slug y se caen solas al parsear.
        if (correr("tuentrada")) {
          try {
            const home = await fetchHtmlListado(TUENTRADA_HOME);
            const links = parseTuEntradaEventLinks(home);
            const conocidos = new Set(
              (existingRows ?? [])
                .filter((r) => r.source === "tuentrada")
                .map((r) => r.external_id.split("#")[0]),
            );
            // Tu Entrada no vende solo música: se colaron la Copa Libertadores
            // y dos visitas guiadas a museos. El sitio sí clasifica sus
            // eventos, pero la ficha no dice a qué categoría pertenece, así que
            // se usa al revés: se piden los listados de las categorías que NO
            // son música y sus slugs se excluyen. Es una lista de exclusión que
            // arma el propio sitio, mucho más confiable que leerle el título —
            // ningún evento musical aparece en una de esas categorías.
            //
            // Van antes del tope y de los fetches de ficha: lo que se excluye
            // acá no gasta un fetch.
            const noMusicalesPorCategoria = new Set<string>();
            for (const categoria of TUENTRADA_CATEGORIAS_NO_MUSICALES) {
              try {
                const listado = await fetchHtml(tuEntradaCategoriaUrl(categoria));
                for (const l of parseTuEntradaEventLinks(listado)) noMusicalesPorCategoria.add(l);
              } catch (err) {
                // Que falle un listado no puede voltear la fuente: sin él
                // quedan las otras dos redes, el título y la lista de slugs.
                console.error(`[ingest-concerts] tuentrada categoria ${categoria} failed`, err);
              }
            }

            const nuevos = links.filter(
              (l) => !conocidos.has(l) && !noMusicalesPorCategoria.has(l) && !esSlugBloqueado(l),
            );
            const toFetch = nuevos.slice(0, TOPES.tuentradaEventos);

            // Vende en todo el país. La ficha dice la ciudad sólo cuando el
            // show es del interior ("<em>en Tandil</em>"), así que la ausencia
            // no significa nada y el filtro trata null como "no sé".
            let fueraDeZona = 0;
            let noMusicales = 0;
            const events = await enTandas(
              toFetch,
              async (link) => {
                // `today` y no el default del parser: la corrida razona en huso
                // de Buenos Aires y el Worker corre en UTC.
                const ev = parseTuEntradaEventPage(await fetchHtml(link), link, today);
                if (!ev) return null;
                if (esDeOtraProvincia(ev.locality)) {
                  fueraDeZona += 1;
                  return null;
                }
                // Tercera red, para lo que no cayó en una categoría publicada y
                // sí se delata por el título ("VISITA GUIADA AMIA").
                if (pareceNoMusical(ev.title)) {
                  noMusicales += 1;
                  return null;
                }
                return ev;
              },
              (link, err) => console.error(`[ingest-concerts] tuentrada event ${link} failed`, err),
            );
            const skipped = links.length - toFetch.length + fueraDeZona + noMusicales;

            if (debug) {
              results["tuentrada"] = {
                found: links.length,
                scraped: events.length,
                upserted: 0,
                discarded: 0,
                skipped,
                fueraDeZona,
                parsedSample: events.slice(0, 5),
              };
            } else {
              const rows = events.map((ev) => toRow("tuentrada", `${ev.buy_url}#${ev.date}`, ev));
              // Es ticketera: Dale Play linkea acá, así que sus buy_url tienen
              // que estar en el cruce que evita el duplicado.
              for (const ev of events) {
                if (ev.buy_url) buyUrlsElsewhere.add(ev.buy_url);
              }
              await upsert("tuentrada", rows, events.length, skipped, links.length, fueraDeZona, {
                intentadas: toFetch.length,
                descartadasAdrede: fueraDeZona + noMusicales,
              });
            }
          } catch (err) {
            console.error("[ingest-concerts] tuentrada failed", err);
            results["tuentrada"] = {
              scraped: 0,
              upserted: 0,
              discarded: 0,
              error: describeError(err),
            };
          }
        }

        // --- allevents.in (fetch directo, cards del listado) -----------------
        //
        // Va última: es la fuente menos autoritativa y la única que se cruza
        // contra lo que ya hay en la base para no duplicar, así que le conviene
        // mirar después de que las ticketeras escribieron lo suyo.
        if (correr("allevents")) {
          try {
            // Los dos listados se solapan casi por completo, pero cada uno trae
            // algun evento que el otro no: se juntan y se deduplica por link.
            //
            // Cada uno va en su propio try. Antes compartían el del bloque, así
            // que un 429 en el primero —que se solapa con el segundo en casi
            // todo— tiraba la fuente entera y se perdían también los eventos
            // del segundo, que estaba sano. Eso es exactamente lo que pasó el
            // 27/12/2026. Sólo se da por caída si fallan los dos.
            const seen = new Set<string>();
            const events: ScrapedEvent[] = [];
            const fallos: string[] = [];
            for (const { url: sourceUrl } of ALLEVENTS_SOURCES) {
              try {
                const html = await fetchHtmlListado(sourceUrl);
                for (const ev of parseAllEventsListing(html)) {
                  if (!ev.buy_url || seen.has(ev.buy_url)) continue;
                  seen.add(ev.buy_url);
                  events.push(ev);
                }
              } catch (err) {
                fallos.push(describeError(err));
                console.error(`[ingest-concerts] allevents listado ${sourceUrl} failed`, err);
              }
            }
            if (fallos.length === ALLEVENTS_SOURCES.length) {
              throw new Error(fallos.join(" | "));
            }

            const fresh = events.filter((ev) => {
              if (!ev.date) return true;
              if (ev.artist && knownArtistDates.has(artistDateKey(ev.artist, ev.date)))
                return false;
              const key = venueDateKey(ev.venue, ev.date);
              return !(key && knownVenueDates.has(key));
            });
            const skipped = events.length - fresh.length;

            if (debug) {
              results["allevents"] = {
                found: events.length,
                scraped: fresh.length,
                upserted: 0,
                discarded: 0,
                skipped,
                parsedSample: fresh.slice(0, 5),
              };
            } else {
              const rows = fresh.map((ev) =>
                toRow("allevents", ev.buy_url ?? `${ev.title}:${ev.date}`, ev),
              );
              await upsert("allevents", rows, fresh.length, skipped, events.length);
            }
          } catch (err) {
            console.error("[ingest-concerts] allevents failed", err);
            results["allevents"] = {
              scraped: 0,
              upserted: 0,
              discarded: 0,
              error: describeError(err),
            };
          }
        }

        // Aviso de fuente caída. Va después de todo lo demás por la misma razón
        // que el digest: que un problema mandando mails no voltee una corrida
        // que ya guardó los conciertos.
        //
        // Qué cuenta como fuente caída vive en @/lib/ingest-sources, con los
        // tres motivos y el porqué de cada uno.
        let alerta: { fuentes: string[]; sent: boolean; error?: string } | undefined;
        if (!debug) {
          const caidas: FuenteCaida[] = Object.entries(results)
            .map(([source, r]) => ({ source, r, motivo: motivoDeCaida(r) }))
            .filter((x) => x.motivo !== null)
            .map(({ source, r, motivo }) => ({
              source,
              found: r.found ?? 0,
              ...(r.error ? { error: r.error } : {}),
              ...(motivo === "fichasIlegibles"
                ? { detalle: `abrió ${r.intentadas} ficha(s) y no pudo parsear ninguna` }
                : {}),
            }));

          if (caidas.length > 0) {
            const nombres = caidas.map((c) => c.source);
            console.warn(`[ingest-concerts] fuentes sin datos: ${nombres.join(", ")}`);
            const apiKey = process.env.RESEND_API_KEY;
            const to = process.env.ALERT_EMAIL;
            if (!apiKey || !to) {
              alerta = {
                fuentes: nombres,
                sent: false,
                error: !apiKey ? "RESEND_API_KEY not set" : "ALERT_EMAIL not set",
              };
            } else {
              alerta = { fuentes: nombres, ...(await sendIngestAlert(apiKey, to, caidas)) };
            }
          }
        }

        return new Response(
          JSON.stringify({
            ok: true,
            fuentes: seleccion.sources,
            results,
            ...(alerta ? { alerta } : {}),
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    },
  },
});
