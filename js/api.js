const NOMINATIM_BASE_URL = "https://nominatim.openstreetmap.org/search";
const PHOTON_BASE_URL = "https://photon.komoot.io/api";
const OSRM_BASE_URL = "https://router.project-osrm.org/route/v1/driving";
const OPEN_METEO_BASE_URL = "https://api.open-meteo.com/v1/forecast";

/**
 * Fetch typo-tolerant autocomplete suggestions from Photon (OpenStreetMap-based).
 *
 * Why Photon instead of Nominatim for autocomplete?
 * Nominatim's public policy forbids search-as-you-type requests, whereas Photon
 * is built specifically for fast, fuzzy autocomplete without an API key.
 *
 * @param {string} query
 * @param {AbortSignal} [signal] - Allows cancelling stale in-flight requests
 * @returns {Promise<Array<{ lat: number, lon: number, label: string, displayName: string }>>}
 */
export async function searchPlaceSuggestions(query, signal) {
  const trimmed = query.trim();
  if (trimmed.length < 2) {
    return [];
  }

  const params = new URLSearchParams({
    q: trimmed,
    limit: "5",
  });

  const response = await fetch(`${PHOTON_BASE_URL}?${params.toString()}`, {
    signal,
    headers: { Accept: "application/json" },
  });

  if (!response.ok) {
    throw new Error(`Autocomplete service returned HTTP ${response.status}.`);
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

    // Build a concise, deduplicated label like "Rotterdam, South Holland, Netherlands"
    const parts = [props.name, props.city, props.state, props.country]
      .filter(Boolean)
      .filter((part, idx, arr) => arr.indexOf(part) === idx);

    const label = parts.join(", ");
    if (!label || seenLabels.has(label)) continue;

    seenLabels.add(label);
    suggestions.push({
      lat: Number(lat),
      lon: Number(lon),
      label,
      displayName: label,
    });
  }

  return suggestions;
}

/**
 * Convert a human-readable place name (e.g., "Delft, Netherlands")
 * into geographic coordinates using OpenStreetMap's Nominatim API.
 *
 * @param {string} query
 * @returns {Promise<{ lat: number, lon: number, displayName: string }>}
 */
export async function geocodePlace(query) {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new Error("Please enter a valid place name.");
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
      `Network error while looking up "${trimmed}". Check your internet connection.`
    );
  }

  if (!response.ok) {
    throw new Error(
      `Geocoding service returned HTTP ${response.status} for "${trimmed}".`
    );
  }

  const results = await response.json();
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error(
      `Could not find "${trimmed}". Try adding a country (e.g., "Rotterdam, Netherlands").`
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
  const coordPair = `${startCoords.lon},${startCoords.lat};${endCoords.lon},${endCoords.lat}`;
  const url = `${OSRM_BASE_URL}/${coordPair}?overview=full&geometries=geojson`;

  let response;
  try {
    response = await fetch(url);
  } catch (networkError) {
    throw new Error(
      "Network error while fetching the driving route. Please try again."
    );
  }

  if (!response.ok) {
    throw new Error(`Routing service returned HTTP ${response.status}.`);
  }

  const data = await response.json();
  if (data.code !== "Ok" || !data.routes || data.routes.length === 0) {
    throw new Error(
      "No driving route could be found between these two locations."
    );
  }

  const primaryRoute = data.routes[0];

  return {
    // Raw GeoJSON coordinates: array of [lon, lat] pairs along the road network
    coordinates: primaryRoute.geometry.coordinates,
    distanceMeters: primaryRoute.distance,
    durationSeconds: primaryRoute.duration,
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
      "temperature_2m,precipitation_probability,wind_speed_10m,wind_gusts_10m,visibility,weather_code",
    timezone: "UTC",
    forecast_days: "7",
  });

  let response;
  try {
    response = await fetch(`${OPEN_METEO_BASE_URL}?${params.toString()}`);
  } catch (networkError) {
    throw new Error(
      "Network error while fetching weather data from Open-Meteo."
    );
  }

  if (!response.ok) {
    throw new Error(`Weather service returned HTTP ${response.status}.`);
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

    return {
      ...waypoint,
      eta,
      weather: {
        timeUtc: `${hourly.time[hourIdx]}Z`,
        temperatureC: hourly.temperature_2m[hourIdx],
        precipProb: hourly.precipitation_probability[hourIdx],
        windSpeedKmh: hourly.wind_speed_10m[hourIdx],
        windGustsKmh: hourly.wind_gusts_10m?.[hourIdx] ?? null,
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
