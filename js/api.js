import { haversineKm } from "./waypoints.js?v=8";

const NOMINATIM_BASE_URL = "https://nominatim.openstreetmap.org/search";
const PHOTON_BASE_URL = "https://photon.komoot.io/api";
const PHOTON_REVERSE_URL = "https://photon.komoot.io/reverse";
const OSRM_BASE_URL = "https://router.project-osrm.org/route/v1/driving";
const OPEN_METEO_BASE_URL = "https://api.open-meteo.com/v1/forecast";
const MAX_SNAP_DISTANCE_KM = 50;

// Tiny in-memory cache so backspacing or re-typing a place is 0 ms instant
const SUGGESTION_CACHE = new Map();
const MAX_CACHE_ENTRIES = 60;

/**
 * Normalize user address input for OpenStreetMap/Photon:
 * - Inserts a space into compact Dutch postcodes ("2611al" -> "2611 AL")
 *   so OSM matches them reliably.
 */
function normalizeAddressQuery(query) {
  return query
    .trim()
    .replace(/\b(\d{4})\s*([a-zA-Z]{2})\b/g, (_, digits, letters) => `${digits} ${letters.toUpperCase()}`);
}

/**
 * Format a Photon GeoJSON feature into a clean two-line suggestion
 * (title + subtitle) supporting cities, streets, house numbers, and postcodes.
 */
function formatPhotonSuggestion(props) {
  const streetLine = [props.street, props.housenumber].filter(Boolean).join(" ").trim();
  const locality = props.city || props.town || props.village || props.municipality || "";
  const postcodeLocality = [props.postcode, locality].filter(Boolean).join(" ").trim();

  let title = "";
  const subParts = [];

  if (props.name && streetLine && props.name.toLowerCase() !== streetLine.toLowerCase()) {
    // Named POI / station / hotel with a street address
    title = props.name;
    subParts.push(streetLine, postcodeLocality || locality, props.country);
  } else if (streetLine) {
    // Street (+ optional house number)
    title = streetLine;
    subParts.push(postcodeLocality || locality, props.state, props.country);
  } else if (props.name) {
    // City, town, village, or landmark
    title = props.name;
    if (props.postcode && !props.name.includes(props.postcode)) {
      subParts.push(props.postcode);
    }
    if (locality && locality.toLowerCase() !== props.name.toLowerCase()) {
      subParts.push(locality);
    }
    subParts.push(props.state, props.country);
  } else if (postcodeLocality) {
    // Postal code match without a separate name
    title = postcodeLocality;
    subParts.push(props.state, props.country);
  }

  // Deduplicate subtitle pieces (e.g., avoid repeating city == state)
  const seen = new Set([title.toLowerCase()]);
  const cleanSubParts = [];
  for (const part of subParts) {
    if (!part) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleanSubParts.push(part);
  }

  const subtitle = cleanSubParts.join(", ");
  const label = subtitle ? `${title}, ${subtitle}` : title;
  return { title, subtitle, label };
}

/**
 * Fetch typo-tolerant, multilingual autocomplete suggestions from Photon
 * supporting cities ("Parijs" / "Paris"), streets, house numbers, and postcodes.
 *
 * @param {string} query
 * @param {AbortSignal} [signal] - Allows cancelling stale in-flight requests
 * @param {{ lat: number, lon: number } | null} [biasCoords] - Optional proximity bias
 * @returns {Promise<Array<{ lat: number, lon: number, title: string, subtitle: string, label: string, displayName: string }>>}
 */
export async function searchPlaceSuggestions(query, signal, biasCoords = null) {
  const normalized = normalizeAddressQuery(query);
  if (normalized.length < 2) {
    return [];
  }

  // Round bias coords to 1 decimal (~11 km) so cache hits stay high while panning
  const biasKey =
    biasCoords && typeof biasCoords.lat === "number" && typeof biasCoords.lon === "number"
      ? `${biasCoords.lat.toFixed(1)},${biasCoords.lon.toFixed(1)}`
      : "none";
  const cacheKey = `${normalized.toLowerCase()}|${biasKey}`;

  if (SUGGESTION_CACHE.has(cacheKey)) {
    return SUGGESTION_CACHE.get(cacheKey);
  }

  const params = new URLSearchParams({
    q: normalized,
    limit: "6",
  });

  if (biasCoords && typeof biasCoords.lat === "number" && typeof biasCoords.lon === "number") {
    params.set("lat", biasCoords.lat.toFixed(3));
    params.set("lon", biasCoords.lon.toFixed(3));
  }

  const response = await fetch(`${PHOTON_BASE_URL}?${params.toString()}`, {
    signal,
    headers: { Accept: "application/json" },
  });

  if (!response.ok) {
    throw new Error(`Automatisch aanvullen gaf HTTP ${response.status} terug.`);
  }

  const data = await response.json();
  const features = Array.isArray(data?.features) ? data.features : [];

  const seenLabels = new Set();
  const suggestions = [];

  for (const feature of features) {
    const props = feature.properties || {};
    const coords = feature.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;

    // Photon returns GeoJSON [lon, lat] order — unpack accordingly
    const [lon, lat] = coords;
    const { title, subtitle, label } = formatPhotonSuggestion(props);

    if (!title || seenLabels.has(label.toLowerCase())) continue;

    seenLabels.add(label.toLowerCase());
    suggestions.push({
      lat: Number(lat),
      lon: Number(lon),
      title,
      subtitle,
      label,
      displayName: label,
    });
  }

  if (SUGGESTION_CACHE.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = SUGGESTION_CACHE.keys().next().value;
    SUGGESTION_CACHE.delete(oldestKey);
  }
  SUGGESTION_CACHE.set(cacheKey, suggestions);

  return suggestions;
}

/**
 * Reverse-geocode exact GPS coordinates via Photon to display the real
 * street/town name (e.g., "Delft" or "Markt, Delft") instead of only a major city.
 *
 * @param {number} lat
 * @param {number} lon
 * @returns {Promise<string | null>}
 */
export async function reverseGeocodeCoords(lat, lon) {
  const params = new URLSearchParams({
    lat: lat.toFixed(5),
    lon: lon.toFixed(5),
    limit: "1",
  });

  const response = await fetch(`${PHOTON_REVERSE_URL}?${params.toString()}`, {
    headers: { Accept: "application/json" },
  });

  if (!response.ok) return null;

  const data = await response.json();
  const props = data?.features?.[0]?.properties;
  if (!props) return null;

  const locality = props.city || props.town || props.village || props.municipality || "";
  const street = props.street || "";

  if (street && locality) return `${street}, ${locality}`;
  if (locality) return locality;
  if (props.name) return props.name;
  return null;
}

/**
 * Convert a human-readable place name (e.g., "Delft, Netherlands")
 * into geographic coordinates using OpenStreetMap's Nominatim API.
 *
 * @param {string} query
 * @returns {Promise<{ lat: number, lon: number, displayName: string }>}
 */
export async function geocodePlace(query) {
  const trimmed = normalizeAddressQuery(query);
  if (!trimmed) {
    throw new Error("Vul een geldige plaatsnaam in.");
  }

  const params = new URLSearchParams({
    q: trimmed,
    format: "json",
    limit: "1",
  });

  let response;
  try {
    response = await fetch(`${NOMINATIM_BASE_URL}?${params.toString()}`, {
      headers: {
        Accept: "application/json",
      },
    });
  } catch (networkError) {
    throw new Error(
      `Netwerkfout bij het zoeken naar "${trimmed}". Controleer je internetverbinding.`
    );
  }

  if (!response.ok) {
    throw new Error(
      `Locatieservice gaf HTTP ${response.status} terug voor "${trimmed}".`
    );
  }

  const results = await response.json();
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error(
      `Kon "${trimmed}" niet vinden. Probeer een land toe te voegen (bijv. "Rotterdam, Nederland").`
    );
  }

  const match = results[0];

  // Nominatim returns lat and lon as strings, so parse them to numbers here.
  return {
    lat: Number(match.lat),
    lon: Number(match.lon),
    displayName: match.display_name,
  };
}

/**
 * Fetch a driving route between two points using the public OSRM API.
 *
 * IMPORTANT coordinate order difference:
 * - OSRM URLs and GeoJSON geometry use [lon, lat] (Cartesian x, y order).
 * - Leaflet uses [lat, lon] (geographic latitude, longitude order).
 * We return OSRM's raw GeoJSON [lon, lat] array here and flip it in js/map.js.
 *
 * @param {{ lat: number, lon: number }} startCoords
 * @param {{ lat: number, lon: number }} endCoords
 * @returns {Promise<{ coordinates: Array<[number, number]>, distanceMeters: number, durationSeconds: number }>}
 */
export async function fetchRoute(startCoords, endCoords) {
  // OSRM expects "lon,lat;lon,lat" in the path — NOT "lat,lon".
  // steps=true gives us road refs (A2, E19, N201...) & speed limits in the same call.
  const coordPair = `${startCoords.lon},${startCoords.lat};${endCoords.lon},${endCoords.lat}`;
  const url = `${OSRM_BASE_URL}/${coordPair}?overview=full&geometries=geojson&steps=true`;

  let response;
  try {
    response = await fetch(url);
  } catch (networkError) {
    throw new Error(
      "Netwerkfout bij het ophalen van de autoroute. Probeer het opnieuw."
    );
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  // OSRM returns HTTP 400 with code "NoRoute" / "NoSegment" for overseas or
  // disconnected destinations (e.g., Amsterdam → Australia).
  if (
    response.status === 400 ||
    data?.code === "NoRoute" ||
    data?.code === "NoSegment"
  ) {
    throw new Error(
      "Geen directe autoroute mogelijk tussen deze locaties (ligt mogelijk overzee of buiten het wegennet)."
    );
  }

  if (!response.ok) {
    throw new Error(`Routeservice gaf HTTP ${response.status} terug.`);
  }

  if (data?.code !== "Ok" || !data.routes || data.routes.length === 0) {
    throw new Error(
      "Geen autoroute gevonden tussen deze twee locaties."
    );
  }

  const primaryRoute = data.routes[0];
  const coords = primaryRoute.geometry?.coordinates;

  if (!Array.isArray(coords) || coords.length < 2) {
    throw new Error("Geen geldige routelijn ontvangen van de routeservice.");
  }

  // OSRM silently snaps unreachable destinations (e.g., across an ocean) to the
  // nearest road on the same continent. Reject routes that snap > 50 km off target.
  const startSnapKm = haversineKm(
    [startCoords.lon, startCoords.lat],
    coords[0]
  );
  const endSnapKm = haversineKm(
    [endCoords.lon, endCoords.lat],
    coords[coords.length - 1]
  );

  if (startSnapKm > MAX_SNAP_DISTANCE_KM || endSnapKm > MAX_SNAP_DISTANCE_KM) {
    throw new Error(
      "Geen directe autoroute mogelijk tussen deze locaties (ligt mogelijk overzee of buiten het wegennet)."
    );
  }

  // Extract lightweight road-class intervals from OSRM steps so we can distinguish
  // salted main highways (motorways / ≥ 85 km/h) from secondary side roads.
  const roadSegments = [];
  let runningKm = 0;
  const motorwayRefPattern = /\b(A|E|M|AP|Autobahn)\s?-?\d+\b/i;

  for (const leg of primaryRoute.legs || []) {
    for (const step of leg.steps || []) {
      const distKm = (step.distance || 0) / 1000;
      const durHours = (step.duration || 0) / 3600;
      const avgSpeedKmh = durHours > 0 ? distKm / durHours : 0;
      const rawRef = typeof step.ref === "string" ? step.ref : "";
      const primaryRef = rawRef.split(";")[0].trim() || null;
      const isMainHighway =
        motorwayRefPattern.test(rawRef) || avgSpeedKmh >= 85;

      runningKm += distKm;
      if (distKm > 0) {
        roadSegments.push({
          endKm: runningKm,
          roadRef: primaryRef,
          isMainHighway,
        });
      }
    }
  }

  return {
    // Raw GeoJSON coordinates: array of [lon, lat] pairs along the road network
    coordinates: coords,
    distanceMeters: primaryRoute.distance,
    durationSeconds: primaryRoute.duration,
    roadSegments,
  };
}

/**
 * Find the index in Open-Meteo's UTC hourly time array closest to a target Date.
 *
 * Open-Meteo returns timestamps like "2026-11-29T15:00" without a trailing "Z"
 * even when timezone=UTC is requested, so we append "Z" to parse them as UTC.
 *
 * @param {string[]} utcTimeStrings
 * @param {Date} targetDate
 * @returns {number}
 */
function findClosestHourIndex(utcTimeStrings, targetDate) {
  const targetMs = targetDate.getTime();
  let bestIndex = 0;
  let smallestDiff = Infinity;

  for (let i = 0; i < utcTimeStrings.length; i++) {
    const slotMs = Date.parse(`${utcTimeStrings[i]}Z`);
    const diff = Math.abs(slotMs - targetMs);
    if (diff < smallestDiff) {
      smallestDiff = diff;
      bestIndex = i;
    }
  }

  return bestIndex;
}

/**
 * Download the raw 7-day hourly forecast table for all sampled waypoints in ONE
 * batch request to Open-Meteo.
 *
 * Why return the raw forecasts instead of picking just 1 hour right away?
 * Caching the full 168-hour forecast in memory lets the departure-time slider
 * re-evaluate every waypoint locally with zero extra API calls.
 *
 * @param {Array<{ lat: number, lon: number }>} waypoints
 * @returns {Promise<Array<object>>}
 */
export async function fetchForecastForWaypoints(waypoints) {
  if (!Array.isArray(waypoints) || waypoints.length === 0) {
    return [];
  }

  // Round to 4 decimal places (~11 m accuracy) to keep the batch query URL compact
  const latitudes = waypoints.map((wp) => wp.lat.toFixed(4)).join(",");
  const longitudes = waypoints.map((wp) => wp.lon.toFixed(4)).join(",");

  const params = new URLSearchParams({
    latitude: latitudes,
    longitude: longitudes,
    hourly:
      "temperature_2m,precipitation_probability,precipitation,wind_speed_10m,wind_gusts_10m,wind_direction_10m,dew_point_2m,relative_humidity_2m,visibility,weather_code",
    timezone: "UTC",
    forecast_days: "7",
  });

  let response;
  try {
    response = await fetch(`${OPEN_METEO_BASE_URL}?${params.toString()}`);
  } catch (networkError) {
    throw new Error(
      "Netwerkfout bij het ophalen van weergegevens via Open-Meteo."
    );
  }

  if (!response.ok) {
    throw new Error(`Weerservice gaf HTTP ${response.status} terug.`);
  }

  const data = await response.json();

  // Open-Meteo returns a single object for 1 coordinate, or an array for multiple.
  return Array.isArray(data) ? data : [data];
}

/**
 * Pure, instant lookup: given cached 7-day forecasts and a chosen departure time,
 * compute each waypoint's new ETA and pick the matching hourly weather slot.
 *
 * @param {Array<{ lat: number, lon: number, fraction: number, distanceFromStartKm: number, isStart: boolean, isEnd: boolean }>} waypoints
 * @param {Array<object>} locationForecasts - Raw Open-Meteo objects from fetchForecastForWaypoints
 * @param {Date} departureTime
 * @param {number} totalDurationSeconds
 * @returns {Array<object>}
 */
export function evaluateWaypointsAtDeparture(
  waypoints,
  locationForecasts,
  departureTime,
  totalDurationSeconds
) {
  return waypoints.map((waypoint, index) => {
    const eta = new Date(
      departureTime.getTime() + waypoint.fraction * totalDurationSeconds * 1000
    );

    const forecast = locationForecasts[index];
    const hourly = forecast?.hourly;

    if (!hourly || !Array.isArray(hourly.time) || hourly.time.length === 0) {
      return { ...waypoint, eta, weather: null };
    }

    const hourIdx = findClosestHourIndex(hourly.time, eta);

    const rawVisibilityMeters = hourly.visibility?.[hourIdx];
    const rawPrecipMm = hourly.precipitation?.[hourIdx];
    const rawWindDir = hourly.wind_direction_10m?.[hourIdx];
    const rawDewPoint = hourly.dew_point_2m?.[hourIdx];
    const rawHumidity = hourly.relative_humidity_2m?.[hourIdx];
    // Open-Meteo includes terrain altitude (meters) on every batch location for free
    const elevationM =
      typeof forecast?.elevation === "number" ? forecast.elevation : null;

    return {
      ...waypoint,
      eta,
      weather: {
        timeUtc: `${hourly.time[hourIdx]}Z`,
        temperatureC: hourly.temperature_2m[hourIdx],
        precipProb: hourly.precipitation_probability[hourIdx],
        precipMm: typeof rawPrecipMm === "number" ? rawPrecipMm : null,
        windSpeedKmh: hourly.wind_speed_10m[hourIdx],
        windGustsKmh: hourly.wind_gusts_10m?.[hourIdx] ?? null,
        windDirDeg: typeof rawWindDir === "number" ? rawWindDir : null,
        dewPointC: typeof rawDewPoint === "number" ? rawDewPoint : null,
        humidityPct: typeof rawHumidity === "number" ? rawHumidity : null,
        elevationM,
        // Open-Meteo returns visibility in meters; convert to km for readability
        visibilityKm:
          typeof rawVisibilityMeters === "number"
            ? rawVisibilityMeters / 1000
            : null,
        weatherCode: hourly.weather_code[hourIdx],
      },
    };
  });
}
