import { EU_RISK_SPOTS, EU_CITIES } from "./euData.js?v=3";

const EARTH_RADIUS_KM = 6371;
const DENSE_STEP_KM = 35;
const MAX_DENSE_WAYPOINTS = 45;
const RISK_SPOT_MATCH_KM = 2.5;

export const SEVERITY_RANK = {
  clear: 0,
  notice: 1,
  caution: 2,
  warning: 3,
};

/**
 * Add recommended rest breaks (15 minutes per full 2 hours of driving)
 * when the break-adjusted ETA toggle is enabled.
 *
 * @param {number} drivingSeconds
 * @param {boolean} includeBreaks
 * @returns {number}
 */
export function computeEffectiveDurationSeconds(drivingSeconds, includeBreaks) {
  if (!includeBreaks) return drivingSeconds;
  const breakCount = Math.floor(drivingSeconds / 7200);
  return drivingSeconds + breakCount * 900;
}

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
 * Compute the forward compass bearing (0° = North, 90° = East, 180° = South, 270° = West)
 * between two [lon, lat] coordinates so we can evaluate true crosswinds and sun glare.
 *
 * @param {[number, number]} coordA - [lon, lat]
 * @param {[number, number]} coordB - [lon, lat]
 * @returns {number}
 */
export function computeBearingDeg([lon1, lat1], [lon2, lat2]) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLon = toRad(lon2 - lon1);

  const y = Math.sin(dLon) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);

  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/**
 * Estimate the road heading at `coordIndex` using a small window of ±3 points
 * so single-segment GPS kinks don't jitter the compass bearing.
 */
function getRoadBearingAt(geoJsonCoords, coordIndex) {
  const fromIdx = Math.max(0, coordIndex - 3);
  const toIdx = Math.min(geoJsonCoords.length - 1, coordIndex + 3);
  if (toIdx <= fromIdx) return null;
  return computeBearingDeg(geoJsonCoords[fromIdx], geoJsonCoords[toIdx]);
}

/**
 * Find the closest major European city within `maxKm` for instant offline
 * waypoint context (e.g., "Nabij Lyon") with zero API calls.
 */
export function findNearestCity(lat, lon, maxKm = 65) {
  let bestName = null;
  let bestDist = maxKm;

  for (const [name, cityLat, cityLon] of EU_CITIES) {
    // Fast bounding-box reject before running Haversine trigonometry
    if (Math.abs(cityLat - lat) > 0.7 || Math.abs(cityLon - lon) > 1.2) {
      continue;
    }
    const dist = haversineKm([lon, lat], [cityLon, cityLat]);
    if (dist < bestDist) {
      bestDist = dist;
      bestName = name;
    }
  }

  return bestName;
}

/**
 * Pure-math solar elevation & azimuth calculation (NOAA approximation, ~1° accuracy).
 * Used to detect Day / Dusk / Night phases and low-sun glare directly ahead of the driver.
 *
 * @param {number} lat
 * @param {number} lon
 * @param {Date} date
 * @returns {{ elevationDeg: number, azimuthDeg: number, phase: "day" | "dusk" | "night", phaseIcon: string, phaseLabel: string }}
 */
export function computeSunPosition(lat, lon, date) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const toDeg = (rad) => (rad * 180) / Math.PI;

  // Days since J2000.0 (2000-01-01 12:00 UTC)
  const d = date.getTime() / 86400000 - 10957.5;

  const g = toRad((357.529 + 0.98560028 * d) % 360);
  const q = (280.459 + 0.98564736 * d) % 360;
  const L = toRad(q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g));
  const e = toRad(23.439 - 0.00000036 * d);

  const sinDec = Math.sin(e) * Math.sin(L);
  const dec = Math.asin(sinDec);
  const raDeg = toDeg(Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)));

  const gmstDeg = (280.46061837 + 360.98564736629 * d) % 360;
  const hourAngle = toRad(gmstDeg + lon - raDeg);
  const latRad = toRad(lat);

  const sinAlt =
    Math.sin(latRad) * sinDec +
    Math.cos(latRad) * Math.cos(dec) * Math.cos(hourAngle);
  const elevationDeg = toDeg(Math.asin(Math.max(-1, Math.min(1, sinAlt))));

  const azY = -Math.sin(hourAngle) * Math.cos(dec);
  const azX =
    Math.sin(dec) * Math.cos(latRad) -
    Math.cos(dec) * Math.sin(latRad) * Math.cos(hourAngle);
  const azimuthDeg = (toDeg(Math.atan2(azY, azX)) + 360) % 360;

  let phase = "day";
  let phaseIcon = "☀️";
  let phaseLabel = "Dag";

  if (elevationDeg < -6) {
    phase = "night";
    phaseIcon = "🌙";
    phaseLabel = "Nacht";
  } else if (elevationDeg < 6) {
    phase = "dusk";
    phaseIcon = "🌅";
    phaseLabel = "Schemer";
  }

  return { elevationDeg, azimuthDeg, phase, phaseIcon, phaseLabel };
}

/**
 * Smallest angle difference (0°..180°) between two compass headings.
 */
function angleDiffDeg(a, b) {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/**
 * Look up whether a given distance (km) along the route is on a salted main
 * highway or a secondary/side road using OSRM's step metadata.
 */
function findRoadClassAtKm(roadSegments, km) {
  if (!Array.isArray(roadSegments) || roadSegments.length === 0) {
    return { isMainHighway: true, roadRef: null };
  }
  for (const seg of roadSegments) {
    if (seg.endKm >= km) {
      return { isMainHighway: seg.isMainHighway, roadRef: seg.roadRef };
    }
  }
  const last = roadSegments[roadSegments.length - 1];
  return { isMainHighway: last.isMainHighway, roadRef: last.roadRef };
}

/**
 * Sample dense background waypoints (~every 35 km, capped at 45 points for a
 * single Open-Meteo batch call) and flag ~8–12 evenly spaced baseline points
 * so we can color every 35 km road segment without cluttering the map.
 *
 * @param {Array<[number, number]>} geoJsonCoords - OSRM [lon, lat] array
 * @param {number} totalDurationSeconds - Total driving duration from OSRM
 * @param {Date} [departureTime=new Date()] - Trip start time
 * @param {Array<{ endKm: number, roadRef: string | null, isMainHighway: boolean }>} [roadSegments=[]]
 * @returns {Array<object>}
 */
export function sampleRouteWaypoints(
  geoJsonCoords,
  totalDurationSeconds,
  departureTime = new Date(),
  roadSegments = []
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
  const durationHours = totalDurationSeconds / 3600;

  // Baseline visible markers: ~1 per hour of driving, clamped to 3..12 (or 2 for tiny trips)
  const baselineCount =
    totalKm < 5 ? 2 : Math.max(3, Math.min(12, Math.round(durationHours) + 1));

  // Dense background sampling: ~1 point per 35 km, at least baselineCount, capped at 45
  const denseCount =
    totalKm < 5
      ? 2
      : Math.max(
          baselineCount,
          Math.min(MAX_DENSE_WAYPOINTS, Math.ceil(totalKm / DENSE_STEP_KM) + 1)
        );

  // Choose evenly spaced indices within the dense array to act as always-visible baselines
  const baselineIndices = new Set([0, denseCount - 1]);
  for (let b = 1; b < baselineCount - 1; b++) {
    baselineIndices.add(Math.round((b * (denseCount - 1)) / (baselineCount - 1)));
  }

  const waypoints = [];
  let cursor = 0;

  for (let i = 0; i < denseCount; i++) {
    const fraction = i / (denseCount - 1);
    const targetKm = fraction * totalKm;

    // Advance along the route until we reach (or pass) the target distance
    while (
      cursor < cumulativeKm.length - 1 &&
      cumulativeKm[cursor] < targetKm
    ) {
      cursor++;
    }

    const coordIndex =
      i === denseCount - 1 ? geoJsonCoords.length - 1 : cursor;
    const [lon, lat] = geoJsonCoords[coordIndex];
    const etaMs =
      departureTime.getTime() + fraction * totalDurationSeconds * 1000;

    const roadInfo = findRoadClassAtKm(roadSegments, cumulativeKm[coordIndex]);

    waypoints.push({
      lat,
      lon,
      coordIndex,
      fraction,
      distanceFromStartKm: cumulativeKm[coordIndex],
      bearingDeg: getRoadBearingAt(geoJsonCoords, coordIndex),
      nearestCity: findNearestCity(lat, lon),
      isMainHighway: roadInfo.isMainHighway,
      roadRef: roadInfo.roadRef,
      eta: new Date(etaMs),
      isStart: i === 0,
      isEnd: i === denseCount - 1,
      isBaseline: baselineIndices.has(i),
      riskSpot: null,
    });
  }

  // Inject notorious EU bridges, dikes & alpine passes if the route passes within 2.5 km
  const stride = Math.max(1, Math.floor(geoJsonCoords.length / 400));
  const injectedSpots = [];

  for (const spot of EU_RISK_SPOTS) {
    let bestIdx = -1;
    let bestDist = RISK_SPOT_MATCH_KM;

    for (let idx = 0; idx < geoJsonCoords.length; idx += stride) {
      const [lon, lat] = geoJsonCoords[idx];
      if (Math.abs(lat - spot.lat) > 0.05 || Math.abs(lon - spot.lon) > 0.08) {
        continue;
      }
      const dist = haversineKm([lon, lat], [spot.lon, spot.lat]);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = idx;
      }
    }

    if (bestIdx !== -1 && totalKm > 0) {
      const distKm = cumulativeKm[bestIdx];
      const fraction = distKm / totalKm;
      const [lon, lat] = geoJsonCoords[bestIdx];
      const spotRoadInfo = findRoadClassAtKm(roadSegments, distKm);

      injectedSpots.push({
        lat,
        lon,
        coordIndex: bestIdx,
        fraction,
        distanceFromStartKm: distKm,
        bearingDeg: getRoadBearingAt(geoJsonCoords, bestIdx),
        nearestCity: findNearestCity(lat, lon),
        isMainHighway: spotRoadInfo.isMainHighway,
        roadRef: spotRoadInfo.roadRef,
        eta: new Date(
          departureTime.getTime() + fraction * totalDurationSeconds * 1000
        ),
        isStart: false,
        isEnd: false,
        isBaseline: false,
        riskSpot: spot,
      });
    }
  }

  if (injectedSpots.length > 0) {
    waypoints.push(...injectedSpots);
    waypoints.sort((a, b) => a.coordIndex - b.coordIndex);
  }

  return waypoints;
}

/**
 * Selective marker display & clutter reduction:
 * - Always show Start, Destination, and any triggered curated bridge/pass.
 * - Promote at most 1 worst in-between 35 km point per baseline gap if worse than neighbors.
 * - Hide middle baseline markers when weather barely changed since the last visible
 *   badge (same severity, same icon, < 3°C temp diff, and < 250 km gap).
 *
 * @param {Array<object>} evaluatedWaypoints
 * @returns {Array<object>}
 */
export function selectVisibleWaypoints(evaluatedWaypoints) {
  if (!Array.isArray(evaluatedWaypoints) || evaluatedWaypoints.length === 0) {
    return [];
  }

  const assessments = evaluatedWaypoints.map((wp) =>
    assessDrivingHazards(wp.weather, {
      bearingDeg: wp.bearingDeg,
      eta: wp.eta,
      lat: wp.lat,
      lon: wp.lon,
      riskSpot: wp.riskSpot,
      isMainHighway: wp.isMainHighway,
    })
  );
  const severities = assessments.map((a) => SEVERITY_RANK[a.severity]);

  const baselinePositions = [];
  evaluatedWaypoints.forEach((wp, idx) => {
    if (wp.isBaseline) baselinePositions.push(idx);
  });

  const promotedIndices = new Set();

  // Always promote a curated bridge/dike/pass when a hazard actually triggers on it
  evaluatedWaypoints.forEach((wp, idx) => {
    if (wp.riskSpot && severities[idx] > 0) {
      promotedIndices.add(idx);
    }
  });

  // Inspect each gap between two consecutive baseline markers
  for (let b = 0; b < baselinePositions.length - 1; b++) {
    const leftIdx = baselinePositions[b];
    const rightIdx = baselinePositions[b + 1];
    const neighborMaxRank = Math.max(severities[leftIdx], severities[rightIdx]);

    let worstIdx = -1;
    let worstRank = neighborMaxRank;

    for (let i = leftIdx + 1; i < rightIdx; i++) {
      if (severities[i] > worstRank) {
        worstRank = severities[i];
        worstIdx = i;
      }
    }

    if (worstIdx !== -1) {
      promotedIndices.add(worstIdx);
    }
  }

  // Filter out redundant middle baseline markers when weather hasn't meaningfully changed
  const visible = [];
  let lastKept = null;

  for (let idx = 0; idx < evaluatedWaypoints.length; idx++) {
    const wp = evaluatedWaypoints[idx];
    const assessment = assessments[idx];
    const isPromoted = promotedIndices.has(idx);

    if (!wp.isBaseline && !isPromoted) continue;

    const icon =
      assessment.displayIconOverride ||
      (wp.weather ? describeWeatherCode(wp.weather.weatherCode).icon : "");
    const temp = wp.weather?.temperatureC ?? null;
    const rank = severities[idx];

    const mustKeep = wp.isStart || wp.isEnd || isPromoted || !lastKept;

    if (!mustKeep && lastKept) {
      const sameSeverity = rank === lastKept.rank;
      const sameIcon = icon === lastKept.icon;
      const smallTempDiff =
        temp !== null &&
        lastKept.temp !== null &&
        Math.abs(temp - lastKept.temp) < 3;
      const withinMaxGap = wp.distanceFromStartKm - lastKept.km < 250;

      if (sameSeverity && sameIcon && smallTempDiff && withinMaxGap) {
        continue;
      }
    }

    visible.push(isPromoted && !wp.isBaseline ? { ...wp, isPromotedHazard: true } : wp);
    lastKept = { rank, icon, temp, km: wp.distanceFromStartKm };
  }

  return visible;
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
  if (code === 0) return { icon: "☀️", label: "Onbewolkt", severity: "clear" };
  if (code === 1) return { icon: "🌤️", label: "Licht bewolkt", severity: "clear" };
  if (code === 2) return { icon: "⛅", label: "Half bewolkt", severity: "clear" };
  if (code === 3) return { icon: "☁️", label: "Bewolkt", severity: "clear" };
  if (code === 45 || code === 48) return { icon: "🌫️", label: "Mist", severity: "caution" };
  if (code >= 51 && code <= 55) return { icon: "🌦️", label: "Motregen", severity: "caution" };
  if (code === 56 || code === 57) return { icon: "🌨️", label: "Aanvriezende motregen", severity: "warning" };
  if (code >= 61 && code <= 65) return { icon: "🌧️", label: "Regen", severity: "warning" };
  if (code === 66 || code === 67) return { icon: "🌨️", label: "IJzel", severity: "warning" };
  if (code >= 71 && code <= 77) return { icon: "❄️", label: "Sneeuw", severity: "warning" };
  if (code >= 80 && code <= 82) return { icon: "🌧️", label: "Regenbuien", severity: "warning" };
  if (code === 85 || code === 86) return { icon: "🌨️", label: "Sneeuwbuien", severity: "warning" };
  if (code >= 95 && code <= 99) return { icon: "⛈️", label: "Onweer", severity: "warning" };

  return { icon: "🌡️", label: "Onbekend", severity: "clear" };
}

/**
 * Evaluate driving hazards for a single waypoint's weather snapshot + road context.
 *
 * 4-tier less-alarmist severity scale:
 * - "clear"   (Green):  Very doable, normal driving conditions.
 * - "notice"  (Yellow): Take note — near freezing (1–3°C), light rain/drizzle,
 *                       reduced visibility (1–5 km), low-sun glare, dark + rain,
 *                       or moderate crosswind/gusts.
 * - "caution" (Orange): Very careful — freezing (≤ 0°C), black-ice risk, fog
 *                       (0.3–1 km), heavier rain, light/moderate snow, strong crosswind.
 * - "warning" (Red):    Truly dangerous — severe freeze (≤ -5°C), dense fog (< 0.3 km),
 *                       freezing rain (IJzel), torrential rain, heavy snow,
 *                       thunderstorm, or extreme crosswind/storm gusts.
 *
 * Also returns `displayIconOverride` / `displayLabelOverride` ("🌫️" / "Mist")
 * whenever visibility triggers fog even if Open-Meteo's sky code says sunny.
 *
 * @param {object | null} weather
 * @param {{ bearingDeg?: number | null, eta?: Date, lat?: number, lon?: number, riskSpot?: object | null }} [context={}]
 * @returns {{ severity: "clear" | "notice" | "caution" | "warning", reasons: string[], crosswindKmh: number | null, sun: object | null, elevationM: number | null, displayIconOverride: string | null, displayLabelOverride: string | null }}
 */
export function assessDrivingHazards(weather, context = {}) {
  const sun =
    context.eta && typeof context.lat === "number" && typeof context.lon === "number"
      ? computeSunPosition(context.lat, context.lon, context.eta)
      : null;

  if (!weather) {
    return {
      severity: "clear",
      reasons: [],
      crosswindKmh: null,
      sun,
      elevationM: null,
      displayIconOverride: null,
      displayLabelOverride: null,
    };
  }

  const {
    temperatureC,
    weatherCode,
    visibilityKm,
    windGustsKmh,
    windDirDeg,
    dewPointC,
    humidityPct,
    precipMm,
    elevationM,
  } = weather;

  const { bearingDeg, riskSpot, isMainHighway = true } = context;
  const isExposedBridgeOrDike =
    riskSpot?.type === "bridge" || riskSpot?.type === "dike";

  const warningReasons = [];
  const cautionReasons = [];
  const noticeReasons = [];

  // 1. Precipitation & storms
  const isPrecipitating =
    (precipMm !== null && precipMm >= 0.1) ||
    (weatherCode >= 51 && weatherCode <= 67) ||
    (weatherCode >= 71 && weatherCode <= 86) ||
    (weatherCode >= 95 && weatherCode <= 99);

  if (weatherCode === 65 || weatherCode === 82) {
    warningReasons.push("Zware regen");
  } else if (
    (weatherCode >= 56 && weatherCode <= 57) ||
    (weatherCode >= 66 && weatherCode <= 67)
  ) {
    warningReasons.push("IJzel");
  } else if (weatherCode === 75 || weatherCode === 86) {
    warningReasons.push("Zware sneeuwval");
  } else if (weatherCode >= 95 && weatherCode <= 99) {
    warningReasons.push("Onweer");
  } else if (
    weatherCode === 71 ||
    weatherCode === 73 ||
    weatherCode === 77 ||
    weatherCode === 85
  ) {
    cautionReasons.push("Lichte / matige sneeuw");
  } else if (weatherCode === 63 || weatherCode === 81) {
    cautionReasons.push("Matige regen");
  } else if (
    (weatherCode >= 51 && weatherCode <= 55) ||
    weatherCode === 61 ||
    weatherCode === 80
  ) {
    noticeReasons.push("Lichte regen / motregen");
  }

  // 2. Road-aware Temperature & Black-Ice Risk:
  //    - Exposed bridges/dikes freeze first (strictest).
  //    - Salted main highways (snelwegen) are lower risk than unsalted side roads (binnenwegen).
  const isCondensationRisk =
    (dewPointC !== null && temperatureC - dewPointC <= 1.5) ||
    (humidityPct !== null && humidityPct >= 90);
  const isWetOrHumid = isPrecipitating || isCondensationRisk;

  if (isExposedBridgeOrDike) {
    if (temperatureC <= -5) {
      warningReasons.push("Strenge vorst (brug/dijk)");
    } else if (temperatureC <= 4 && isWetOrHumid) {
      cautionReasons.push("Kans op gladheid (brug/dijk)");
    } else if (temperatureC <= 0) {
      cautionReasons.push("Vorst (brug/dijk)");
    }
  } else if (isMainHighway) {
    // Salted motorways: lower tier for freezing temps; Red reserved for IJzel/storms
    if (temperatureC <= -5) {
      cautionReasons.push("Strenge vorst (snelweg)");
    } else if (temperatureC <= 2 && isWetOrHumid) {
      noticeReasons.push("Kans op gladheid (snelweg)");
    } else if (temperatureC <= 0) {
      noticeReasons.push("Vorst (snelweg)");
    }
  } else {
    // Secondary / side roads: less salted, higher black-ice danger
    if (temperatureC <= -5 || (temperatureC <= -3 && isWetOrHumid)) {
      warningReasons.push("Gladheid / strenge vorst (binnenweg)");
    } else if (temperatureC <= 3 && isWetOrHumid) {
      cautionReasons.push("Kans op gladheid (binnenweg)");
    } else if (temperatureC <= 0) {
      cautionReasons.push("Vorst (binnenweg)");
    } else if (temperatureC <= 3) {
      noticeReasons.push("Rond het vriespunt (binnenweg)");
    }
  }

  // 3. Visibility & fog — also override sun/cloud icon to 🌫️ when fog is present
  const isDenseFog =
    weatherCode === 48 || (visibilityKm !== null && visibilityKm < 0.3);
  const isFog =
    !isDenseFog &&
    (weatherCode === 45 || (visibilityKm !== null && visibilityKm < 1));
  const isReducedVisibility =
    !isDenseFog && !isFog && visibilityKm !== null && visibilityKm < 5;

  let displayIconOverride = null;
  let displayLabelOverride = null;

  if (isDenseFog) {
    warningReasons.push("Dichte mist (< 300 m)");
    displayIconOverride = "🌫️";
    displayLabelOverride = "Dichte mist";
  } else if (isFog) {
    cautionReasons.push("Mist (< 1 km zicht)");
    displayIconOverride = "🌫️";
    displayLabelOverride = "Mist";
  } else if (isReducedVisibility) {
    noticeReasons.push("Beperkt zicht");
  }

  // 4. True Crosswind (Zijwind) — goes straight from Green to Orange (55–69 km/u) and Red (≥ 70 km/u)
  let crosswindKmh = null;
  if (
    typeof windGustsKmh === "number" &&
    typeof windDirDeg === "number" &&
    typeof bearingDeg === "number"
  ) {
    const relRad = ((windDirDeg - bearingDeg) * Math.PI) / 180;
    crosswindKmh = windGustsKmh * Math.abs(Math.sin(relRad));
  }

  const cautionCrosswind = isExposedBridgeOrDike ? 50 : 55;
  const warningCrosswind = 70;

  if (crosswindKmh !== null && crosswindKmh >= warningCrosswind) {
    warningReasons.push(`Zware zijwind (${Math.round(crosswindKmh)} km/u)`);
  } else if (windGustsKmh !== null && windGustsKmh >= 80) {
    warningReasons.push("Zware windstoten");
  } else if (crosswindKmh !== null && crosswindKmh >= cautionCrosswind) {
    cautionReasons.push(`Stevige zijwind (${Math.round(crosswindKmh)} km/u)`);
  } else if (windGustsKmh !== null && windGustsKmh >= 60) {
    cautionReasons.push("Krachtige windstoten");
  }

  // 5. Nightfall + precipitation/fog & Low-Sun Glare (tegenlicht)
  if (sun) {
    if (sun.phase === "night" && (isPrecipitating || isFog || isDenseFog)) {
      noticeReasons.push("Donker + neerslag/mist");
    } else if (
      typeof bearingDeg === "number" &&
      weatherCode <= 2 &&
      !isDenseFog &&
      !isFog &&
      sun.elevationDeg >= 2 &&
      sun.elevationDeg <= 16 &&
      angleDiffDeg(sun.azimuthDeg, bearingDeg) <= 25
    ) {
      noticeReasons.push("Laagstaande zon (tegenlicht)");
    }
  }

  let severity = "clear";
  if (warningReasons.length > 0) {
    severity = "warning";
  } else if (cautionReasons.length > 0) {
    severity = "caution";
  } else if (noticeReasons.length > 0) {
    severity = "notice";
  }

  return {
    severity,
    reasons: [...warningReasons, ...cautionReasons, ...noticeReasons],
    crosswindKmh,
    sun,
    elevationM: elevationM ?? null,
    displayIconOverride,
    displayLabelOverride,
  };
}
