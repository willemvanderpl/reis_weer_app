const EARTH_RADIUS_KM = 6371;

/**
 * Calculate the great-circle distance (in km) between two [lon, lat] points
 * using the Haversine formula.
 *
 * Why Haversine instead of picking every N-th coordinate from OSRM?
 * OSRM packs many points tightly around city turns and very few on straight
 * highways. Measuring real cumulative distance keeps weather markers evenly
 * spaced along the actual journey.
 *
 * @param {[number, number]} coordA - [lon, lat]
 * @param {[number, number]} coordB - [lon, lat]
 * @returns {number}
 */
export function haversineKm([lon1, lat1], [lon2, lat2]) {
  const toRad = (deg) => (deg * Math.PI) / 180;

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;

  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Sample evenly spaced waypoints along a GeoJSON route and estimate the
 * arrival time (ETA) at each point based on the departure time.
 *
 * @param {Array<[number, number]>} geoJsonCoords - OSRM [lon, lat] array
 * @param {number} totalDurationSeconds - Total driving duration from OSRM
 * @param {Date} [departureTime=new Date()] - Trip start time
 * @returns {Array<{ lat: number, lon: number, distanceFromStartKm: number, eta: Date, isStart: boolean, isEnd: boolean }>}
 */
export function sampleRouteWaypoints(
  geoJsonCoords,
  totalDurationSeconds,
  departureTime = new Date()
) {
  if (!Array.isArray(geoJsonCoords) || geoJsonCoords.length === 0) {
    return [];
  }

  // Build a parallel array of cumulative distances (km) for every point on the route
  const cumulativeKm = [0];
  for (let i = 1; i < geoJsonCoords.length; i++) {
    const stepKm = haversineKm(geoJsonCoords[i - 1], geoJsonCoords[i]);
    cumulativeKm.push(cumulativeKm[i - 1] + stepKm);
  }

  const totalKm = cumulativeKm[cumulativeKm.length - 1];

  // Aim for ~1 waypoint per hour of driving, clamped so short trips get at least
  // start + middle + end (or 2 points for tiny trips) and long trips stay uncluttered.
  const durationHours = totalDurationSeconds / 3600;
  const targetCount =
    totalKm < 5 ? 2 : Math.max(3, Math.min(12, Math.round(durationHours) + 1));

  const waypoints = [];
  let cursor = 0;

  for (let i = 0; i < targetCount; i++) {
    const fraction = i / (targetCount - 1);
    const targetKm = fraction * totalKm;

    // Advance along the route until we reach (or pass) the target distance
    while (
      cursor < cumulativeKm.length - 1 &&
      cumulativeKm[cursor] < targetKm
    ) {
      cursor++;
    }

    const index = i === targetCount - 1 ? geoJsonCoords.length - 1 : cursor;
    const [lon, lat] = geoJsonCoords[index];
    const etaMs =
      departureTime.getTime() + fraction * totalDurationSeconds * 1000;

    waypoints.push({
      lat,
      lon,
      fraction,
      distanceFromStartKm: cumulativeKm[index],
      eta: new Date(etaMs),
      isStart: i === 0,
      isEnd: i === targetCount - 1,
    });
  }

  return waypoints;
}

/**
 * Translate Open-Meteo's WMO weather interpretation code into an emoji, label,
 * and visual severity level ("clear" | "caution" | "warning").
 * Reference: https://open-meteo.com/en/docs (WMO Weather interpretation codes)
 *
 * @param {number} code
 * @returns {{ icon: string, label: string, severity: "clear" | "caution" | "warning" }}
 */
export function describeWeatherCode(code) {
  if (code === 0) return { icon: "☀️", label: "Clear sky", severity: "clear" };
  if (code === 1) return { icon: "🌤️", label: "Mainly clear", severity: "clear" };
  if (code === 2) return { icon: "⛅", label: "Partly cloudy", severity: "clear" };
  if (code === 3) return { icon: "☁️", label: "Overcast", severity: "clear" };
  if (code === 45 || code === 48) return { icon: "🌫️", label: "Fog", severity: "caution" };
  if (code >= 51 && code <= 55) return { icon: "🌦️", label: "Drizzle", severity: "caution" };
  if (code === 56 || code === 57) return { icon: "🌨️", label: "Freezing drizzle", severity: "warning" };
  if (code >= 61 && code <= 65) return { icon: "🌧️", label: "Rain", severity: "warning" };
  if (code === 66 || code === 67) return { icon: "🌨️", label: "Freezing rain", severity: "warning" };
  if (code >= 71 && code <= 77) return { icon: "❄️", label: "Snow", severity: "warning" };
  if (code >= 80 && code <= 82) return { icon: "🌧️", label: "Rain showers", severity: "warning" };
  if (code >= 85 || code === 86) return { icon: "🌨️", label: "Snow showers", severity: "warning" };
  if (code >= 95 && code <= 99) return { icon: "⛈️", label: "Thunderstorm", severity: "warning" };

  return { icon: "🌡️", label: "Unknown", severity: "clear" };
}

/**
 * Evaluate driving hazards for a single waypoint's weather snapshot.
 *
 * Severity tiers (calibrated so Red is reserved for genuinely severe weather):
 * - "warning" (Red):    Severe conditions — deep freeze (≤ -3°C), dense fog (< 0.5 km
 *                       or rime fog), heavy rain/snow, freezing rain, thunderstorm,
 *                       or severe wind gusts (≥ 75 km/h).
 * - "caution" (Orange): Around freezing (-3°C to 3°C), fog / reduced visibility (< 5 km),
 *                       light–moderate rain/snow/drizzle, or strong gusts (50–74 km/h).
 * - "clear":            Normal driving conditions.
 *
 * @param {{ temperatureC: number, weatherCode: number, visibilityKm: number | null, windGustsKmh: number | null }} weather
 * @returns {{ severity: "clear" | "caution" | "warning", reasons: string[] }}
 */
export function assessDrivingHazards(weather) {
  if (!weather) {
    return { severity: "clear", reasons: [] };
  }

  const { temperatureC, weatherCode, visibilityKm, windGustsKmh } = weather;
  const warningReasons = [];
  const cautionReasons = [];

  // Temperature: deep freeze (red) vs around freezing (orange)
  if (temperatureC <= -3) {
    warningReasons.push("Severe freeze / ice risk");
  } else if (temperatureC <= 3) {
    cautionReasons.push(
      temperatureC <= 0 ? "Freezing (≤ 0°C)" : "Near freezing"
    );
  }

  // Visibility & fog: dense fog < 0.5 km or rime fog (red) vs fog / < 5 km (orange)
  if (weatherCode === 48 || (visibilityKm !== null && visibilityKm < 0.5)) {
    warningReasons.push("Dense fog (< 0.5 km)");
  } else if (weatherCode === 45 || (visibilityKm !== null && visibilityKm < 5)) {
    cautionReasons.push(weatherCode === 45 ? "Fog" : "Reduced visibility");
  }

  // Precipitation & storms: severe (red) vs light–moderate (orange)
  if (weatherCode === 65 || weatherCode === 82) {
    warningReasons.push("Heavy rain");
  } else if (
    (weatherCode >= 56 && weatherCode <= 57) ||
    (weatherCode >= 66 && weatherCode <= 67)
  ) {
    warningReasons.push("Freezing rain");
  } else if (weatherCode === 75 || weatherCode === 86) {
    warningReasons.push("Heavy snow");
  } else if (weatherCode >= 95 && weatherCode <= 99) {
    warningReasons.push("Thunderstorm");
  } else if (
    weatherCode === 71 ||
    weatherCode === 73 ||
    weatherCode === 77 ||
    weatherCode === 85
  ) {
    cautionReasons.push("Light / moderate snow");
  } else if (
    (weatherCode >= 51 && weatherCode <= 55) ||
    weatherCode === 61 ||
    weatherCode === 63 ||
    weatherCode === 80 ||
    weatherCode === 81
  ) {
    cautionReasons.push("Rain / drizzle");
  }

  // Wind gusts
  if (windGustsKmh !== null && windGustsKmh >= 75) {
    warningReasons.push("Severe wind gusts");
  } else if (windGustsKmh !== null && windGustsKmh >= 50) {
    cautionReasons.push("Strong wind gusts");
  }

  if (warningReasons.length > 0) {
    return {
      severity: "warning",
      reasons: [...warningReasons, ...cautionReasons],
    };
  }

  if (cautionReasons.length > 0) {
    return {
      severity: "caution",
      reasons: cautionReasons,
    };
  }

  return { severity: "clear", reasons: [] };
}
