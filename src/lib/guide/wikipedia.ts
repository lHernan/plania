import type { GuideLanguage } from "./types";

/**
 * Points of interest and their facts from Wikipedia (S2, S4): every place the guide narrates has
 * a citable article, and the narration may only use what that article says. Retrieval lives here;
 * narration lives in narration.ts. Free and keyless; Wikimedia asks for an identifying User-Agent.
 */

const USER_AGENT = "Tachao/1.0 (https://tachao.app; tour guide)";
const MAX_ARTICLE_CHARS = 8000;
const MAX_RADIUS_M = 10_000;

export type DiscoveredPlace = {
  external_place_id: string;
  name: string;
  latitude: number;
  longitude: number;
  category: string | null;
  description: string | null;
  source_url: string | null;
  importance: number;
};

type GeoPage = {
  pageid?: number;
  title?: string;
  coordinates?: Array<{ lat?: number; lon?: number }>;
  description?: string;
  extract?: string;
  fullurl?: string;
  length?: number;
};

function apiUrl(lang: string): URL {
  const url = new URL(`https://${lang}.wikipedia.org/w/api.php`);
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("formatversion", "2");
  return url;
}

export function geosearchUrl(lang: string, lat: number, lon: number, radius: number): string {
  const url = apiUrl(lang);
  url.searchParams.set("generator", "geosearch");
  url.searchParams.set("ggscoord", `${lat}|${lon}`);
  url.searchParams.set("ggsradius", String(Math.max(10, Math.min(MAX_RADIUS_M, Math.round(radius)))));
  url.searchParams.set("ggslimit", "20");
  url.searchParams.set("prop", "coordinates|description|extracts|info");
  url.searchParams.set("exintro", "1");
  url.searchParams.set("explaintext", "1");
  url.searchParams.set("exlimit", "20");
  url.searchParams.set("inprop", "url");
  return url.toString();
}

/** Article size as a proxy for how much there is to tell: ~1 kB is a stub, ~300 kB a landmark. */
export function importanceFromLength(length: number | undefined): number {
  if (!length || length <= 0) return 0;
  return Math.max(0, Math.min(1, (Math.log10(length) - 3) / 2.5));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function parseGeosearch(body: unknown, lang: string): DiscoveredPlace[] {
  const pages = (body as { query?: { pages?: GeoPage[] } } | null)?.query?.pages;
  if (!Array.isArray(pages)) return [];
  const places: DiscoveredPlace[] = [];
  for (const page of pages) {
    const name = typeof page.title === "string" ? page.title.trim() : "";
    const coords = page.coordinates?.[0];
    if (!name || !isFiniteNumber(page.pageid) || !isFiniteNumber(coords?.lat) || !isFiniteNumber(coords?.lon)) continue;
    places.push({
      external_place_id: `wikipedia:${lang}:${page.pageid}`,
      name: name.slice(0, 300),
      latitude: coords.lat,
      longitude: coords.lon,
      category: typeof page.description === "string" && page.description.trim() ? page.description.trim().slice(0, 300) : null,
      description: typeof page.extract === "string" && page.extract.trim() ? page.extract.trim().slice(0, MAX_ARTICLE_CHARS) : null,
      source_url: typeof page.fullurl === "string" ? page.fullurl.slice(0, 1000) : null,
      importance: importanceFromLength(page.length),
    });
  }
  return places;
}

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT } });
  if (!response.ok) throw new Error(`Wikipedia error (${response.status})`);
  return response.json();
}

/** Geotagged articles around a point, in the guide language, or in English when it has none. */
export async function searchNearbyPlaces(lang: GuideLanguage, lat: number, lon: number, radius: number): Promise<DiscoveredPlace[]> {
  const places = parseGeosearch(await getJson(geosearchUrl(lang, lat, lon, radius)), lang);
  if (places.length > 0 || lang === "en") return places;
  return parseGeosearch(await getJson(geosearchUrl("en", lat, lon, radius)), "en");
}

export function placeSearchUrl(lang: string, name: string): string {
  const url = apiUrl(lang);
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", name);
  url.searchParams.set("gsrlimit", "1");
  url.searchParams.set("prop", "coordinates|description|extracts|info");
  url.searchParams.set("exintro", "1");
  url.searchParams.set("explaintext", "1");
  url.searchParams.set("inprop", "url");
  return url.toString();
}

/**
 * The article of a landmark recognised by name (from a photo), in the guide language or else in
 * English. Only geotagged articles count, so a person, a film or a concept never becomes a place.
 */
export async function searchPlaceByName(lang: GuideLanguage, name: string): Promise<DiscoveredPlace | null> {
  const query = name.trim().slice(0, 200);
  if (!query) return null;
  const [place] = parseGeosearch(await getJson(placeSearchUrl(lang, query)), lang);
  if (place || lang === "en") return place ?? null;
  return parseGeosearch(await getJson(placeSearchUrl("en", query)), "en")[0] ?? null;
}

/** The plain text of a place's article (capped), for stories beyond its introduction. */
export async function fetchArticleText(externalPlaceId: string): Promise<string | null> {
  const match = /^wikipedia:([a-z]{2,3}):(\d+)$/.exec(externalPlaceId);
  if (!match) return null;
  const url = apiUrl(match[1]);
  url.searchParams.set("prop", "extracts");
  url.searchParams.set("explaintext", "1");
  url.searchParams.set("pageids", match[2]);
  const body = (await getJson(url.toString())) as { query?: { pages?: Array<{ extract?: string }> } } | null;
  const extract = body?.query?.pages?.[0]?.extract;
  return typeof extract === "string" && extract.trim() ? extract.trim().slice(0, MAX_ARTICLE_CHARS) : null;
}
