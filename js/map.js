import {
  describeWeatherCode,
  assessDrivingHazards,
  SEVERITY_RANK,
} from "./waypoints.js?v=8";

// Default map view centered on Western Europe before any route is planned
const DEFAULT_CENTER = [48.5, 5.0];
const DEFAULT_ZOOM = 5;

const OSM_TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const OSM_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

const SEGMENT_STYLES = {
  clear: { color: "#22c55e", weight: 4.5, opacity: 0.92 },
  notice: { color: "#fde047", weight: 4.8, opacity: 0.94 },
  caution: { color: "#f97316", weight: 5.2, opacity: 0.96 },
  warning: { color: "#ef4444", weight: 5.6, opacity: 0.98 },
};

let mapInstance = null;
let routeLayerGroup = null;
let routeSegmentsLayerGroup = null;
let weatherLayerGroup = null;

/**
 * Theme switching for the map tiles is handled purely via CSS filter on
 * `.leaflet-tile-pane` (see css/style.css), so switching Light/Dark is instant
 * and uses 100% free OpenStreetMap tiles with no API key required.
 *
 * @param {"dark" | "light"} _theme
 */
export function setMapTheme(_theme) {
  // No tile reload needed; CSS reacts automatically to <html data-theme="...">
}

/**
 * Initialize the Leaflet map inside the given container element ID.
 *
 * @param {string} containerId
 * @param {"dark" | "light"} [_initialTheme="dark"]
 */
export function initMap(containerId, _initialTheme = "dark") {
  mapInstance = L.map(containerId, { zoomControl: false }).setView(
    DEFAULT_CENTER,
    DEFAULT_ZOOM
  );

  // Place zoom controls at bottom-right so they never collide with the top HUD cards
  L.control.zoom({ position: "bottomright" }).addTo(mapInstance);

  L.tileLayer(OSM_TILE_URL, {
    maxZoom: 19,
    attribution: OSM_ATTRIBUTION,
  }).addTo(mapInstance);

  // Separate LayerGroups let us update colored route segments and weather badges
  // independently as the user drags the departure slider without resetting zoom.
  routeLayerGroup = L.layerGroup().addTo(mapInstance);
  routeSegmentsLayerGroup = L.layerGroup().addTo(mapInstance);
  weatherLayerGroup = L.layerGroup().addTo(mapInstance);
}

/**
 * Return the current center of the map viewport for proximity-biased autocomplete.
 * Falls back to the Netherlands/Benelux center before the map initializes.
 *
 * @returns {{ lat: number, lon: number }}
 */
export function getMapCenter() {
  if (!mapInstance) {
    return { lat: 52.1, lon: 5.1 };
  }
  const center = mapInstance.getCenter();
  return { lat: center.lat, lon: center.lng };
}

/**
 * Draw a dual-layer glowing driving route polyline and minimalist start/end pins,
 * then zoom to fit neatly around the floating HUD panels.
 *
 * @param {{ lat: number, lon: number, displayName: string }} start
 * @param {{ lat: number, lon: number, displayName: string }} end
 * @param {Array<[number, number]>} geoJsonCoords - OSRM coordinates in [lon, lat] order
 */
export function renderRoute(start, end, geoJsonCoords) {
  if (
    !mapInstance ||
    !routeLayerGroup ||
    !routeSegmentsLayerGroup ||
    !weatherLayerGroup
  ) {
    throw new Error("Map has not been initialized yet.");
  }

  routeLayerGroup.clearLayers();
  routeSegmentsLayerGroup.clearLayers();
  weatherLayerGroup.clearLayers();

  // GeoJSON (from OSRM) stores points as [lon, lat], whereas Leaflet expects [lat, lon].
  const leafletLatLngs = geoJsonCoords.map(([lon, lat]) => [lat, lon]);

  // Outer warm peach glow halo beneath the main route line (Marseille palette)
  L.polyline(leafletLatLngs, {
    color: "#ffb07c",
    weight: 12,
    opacity: 0.3,
    lineCap: "round",
    lineJoin: "round",
  }).addTo(routeLayerGroup);

  const routeLine = L.polyline(leafletLatLngs, {
    color: "#ff945c",
    weight: 4.5,
    opacity: 0.96,
    lineCap: "round",
    lineJoin: "round",
  }).addTo(routeLayerGroup);

  const startPin = L.divIcon({
    className: "route-pin-wrapper",
    html: '<div class="route-pin route-pin--start"></div>',
    iconSize: null,
  });

  const endPin = L.divIcon({
    className: "route-pin-wrapper",
    html: '<div class="route-pin route-pin--end"></div>',
    iconSize: null,
  });

  L.marker([start.lat, start.lon], { icon: startPin })
    .bindPopup(`<strong>Vertrekpunt</strong><br>${start.displayName}`)
    .addTo(routeLayerGroup);

  L.marker([end.lat, end.lon], { icon: endPin })
    .bindPopup(`<strong>Bestemming</strong><br>${end.displayName}`)
    .addTo(routeLayerGroup);

  // Offset fitBounds padding so the route frames cleanly beside the floating HUD
  const isDesktop = window.innerWidth > 768;
  mapInstance.fitBounds(routeLine.getBounds(), {
    paddingTopLeft: [isDesktop ? 410 : 40, 80],
    paddingBottomRight: [50, 145],
  });
}

/**
 * Slice the road polyline into ~35 km stretches between consecutive dense
 * waypoints and color each segment by its worst weather hazard severity.
 *
 * @param {Array<[number, number]>} geoJsonCoords - OSRM [lon, lat] array
 * @param {Array<{ coordIndex: number, weather: object | null }>} evaluatedWaypoints
 */
export function renderRouteSegments(geoJsonCoords, evaluatedWaypoints) {
  if (!routeSegmentsLayerGroup) {
    throw new Error("Map has not been initialized yet.");
  }

  routeSegmentsLayerGroup.clearLayers();

  if (
    !Array.isArray(geoJsonCoords) ||
    !Array.isArray(evaluatedWaypoints) ||
    evaluatedWaypoints.length < 2
  ) {
    return;
  }

  for (let i = 0; i < evaluatedWaypoints.length - 1; i++) {
    const startWp = evaluatedWaypoints[i];
    const endWp = evaluatedWaypoints[i + 1];

    const fromIdx = Math.max(0, startWp.coordIndex ?? 0);
    const toIdx = Math.min(
      geoJsonCoords.length - 1,
      endWp.coordIndex ?? geoJsonCoords.length - 1
    );

    if (toIdx <= fromIdx) continue;

    const sevA = assessDrivingHazards(startWp.weather, {
      bearingDeg: startWp.bearingDeg,
      eta: startWp.eta,
      lat: startWp.lat,
      lon: startWp.lon,
      riskSpot: startWp.riskSpot,
      isMainHighway: startWp.isMainHighway,
    }).severity;
    const sevB = assessDrivingHazards(endWp.weather, {
      bearingDeg: endWp.bearingDeg,
      eta: endWp.eta,
      lat: endWp.lat,
      lon: endWp.lon,
      riskSpot: endWp.riskSpot,
      isMainHighway: endWp.isMainHighway,
    }).severity;
    const segmentSeverity =
      SEVERITY_RANK[sevA] >= SEVERITY_RANK[sevB] ? sevA : sevB;

    const segmentLatLngs = geoJsonCoords
      .slice(fromIdx, toIdx + 1)
      .map(([lon, lat]) => [lat, lon]);

    const style = SEGMENT_STYLES[segmentSeverity] || SEGMENT_STYLES.clear;

    L.polyline(segmentLatLngs, {
      ...style,
      lineCap: "round",
      lineJoin: "round",
    }).addTo(routeSegmentsLayerGroup);
  }
}

/**
 * Format a Date into a concise local ETA label (e.g., "zo 16:30").
 */
function formatEta(date) {
  return date.toLocaleString("nl-NL", {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Render clickable weather pill badges along the route.
 *
 * @param {Array<{ lat: number, lon: number, distanceFromStartKm: number, eta: Date, isStart: boolean, isEnd: boolean, weather: object | null }>} weatherWaypoints
 */
export function renderWeatherMarkers(weatherWaypoints) {
  if (!weatherLayerGroup) {
    throw new Error("Map has not been initialized yet.");
  }

  weatherLayerGroup.clearLayers();

  for (const point of weatherWaypoints) {
    if (!point.weather) continue;

    const {
      temperatureC,
      precipProb,
      precipMm,
      windSpeedKmh,
      windGustsKmh,
      visibilityKm,
      weatherCode,
    } = point.weather;
    const { icon, label } = describeWeatherCode(weatherCode);
    const {
      severity,
      reasons,
      crosswindKmh,
      sun,
      elevationM,
      displayIconOverride,
      displayLabelOverride,
    } = assessDrivingHazards(point.weather, {
      bearingDeg: point.bearingDeg,
      eta: point.eta,
      lat: point.lat,
      lon: point.lon,
      riskSpot: point.riskSpot,
      isMainHighway: point.isMainHighway,
    });

    // If low visibility triggers fog/mist, display 🌫️ instead of a contradictory sun icon
    const badgeEmoji = displayIconOverride || icon;
    const conditionText = displayLabelOverride || label;

    const roundedTemp = Math.round(temperatureC);

    // Prefix curated bridge/dike/pass markers clearly so drivers spot them instantly
    const spotPrefix =
      point.riskSpot?.type === "bridge" || point.riskSpot?.type === "dike"
        ? '<span class="weather-icon">🌉</span>'
        : point.riskSpot?.type === "pass" || (elevationM !== null && elevationM >= 800 && severity !== "clear")
          ? '<span class="weather-icon">🏔️</span>'
          : "";

    const badgeIcon = L.divIcon({
      className: "weather-badge-wrapper",
      html: `<div class="weather-badge weather-badge--${severity}">${spotPrefix}<span class="weather-icon">${badgeEmoji}</span><span>${roundedTemp}°C</span></div>`,
      // Setting iconSize to null lets CSS size the pill dynamically to its text
      iconSize: null,
    });

    const kmText = `${Math.round(point.distanceFromStartKm).toLocaleString("nl-NL")} km`;
    let title;
    if (point.riskSpot) {
      const spotEmoji =
        point.riskSpot.type === "bridge" || point.riskSpot.type === "dike"
          ? "🌉"
          : point.riskSpot.type === "pass"
            ? "🏔️"
            : "💨";
      title = `${spotEmoji} ${point.riskSpot.name}`;
    } else if (point.isStart) {
      title = point.nearestCity ? `Vertrekpunt · ${point.nearestCity}` : "Vertrekpunt";
    } else if (point.isEnd) {
      title = point.nearestCity ? `Bestemming · ${point.nearestCity}` : "Bestemming";
    } else if (point.nearestCity) {
      title = point.isPromotedHazard
        ? `⚠️ Nabij ${point.nearestCity} · ${kmText}`
        : `Nabij ${point.nearestCity} · ${kmText}`;
    } else {
      title = point.isPromotedHazard
        ? `⚠️ Tussenpunt op ${kmText}`
        : `Op ${kmText}`;
    }

    const visibilityText =
      visibilityKm !== null ? `${visibilityKm.toFixed(1)} km` : "—";
    const gustsText =
      windGustsKmh !== null ? ` (windstoten ${Math.round(windGustsKmh)} km/u)` : "";
    const precipText =
      precipMm !== null && precipMm >= 0.1
        ? `${precipMm.toLocaleString("nl-NL", { maximumFractionDigits: 1 })} mm/u (${precipProb ?? "—"}%)`
        : `${precipProb ?? "—"}%`;
    const phaseText = sun ? ` · ${sun.phaseIcon} ${sun.phaseLabel}` : "";
    const crosswindLine =
      crosswindKmh !== null && crosswindKmh >= 20
        ? `<li><strong>Zijwind:</strong> ${Math.round(crosswindKmh)} km/u</li>`
        : "";
    const elevationLine =
      elevationM !== null && elevationM >= 600
        ? `<li><strong>Hoogte:</strong> ${Math.round(elevationM).toLocaleString("nl-NL")} m</li>`
        : "";
    const roadTypeText = point.isMainHighway
      ? point.roadRef
        ? `Snelweg (${point.roadRef})`
        : "Snelweg / hoofdweg"
      : point.roadRef
        ? `Binnenweg (${point.roadRef})`
        : "Binnenweg";
    const roadLine = `<li><strong>Weg:</strong> ${roadTypeText}</li>`;
    const hazardBlock =
      reasons.length > 0
        ? `<div class="weather-popup-hazards weather-popup-hazards--${severity}">⚠️ ${reasons.join(" · ")}</div>`
        : "";

    const popupHtml = `
      <div class="weather-popup">
        <div class="weather-popup-title">${title}</div>
        <div class="weather-popup-eta">Verwachte tijd: ${formatEta(point.eta)}${phaseText}</div>
        <div class="weather-popup-condition">${badgeEmoji} ${conditionText}</div>
        ${hazardBlock}
        <ul class="weather-popup-stats">
          <li><strong>Temp:</strong> ${temperatureC.toFixed(1)}°C</li>
          <li><strong>Neerslag:</strong> ${precipText}</li>
          <li><strong>Zicht:</strong> ${visibilityText}</li>
          <li><strong>Wind:</strong> ${Math.round(windSpeedKmh)} km/u${gustsText}</li>
          ${crosswindLine}
          ${elevationLine}
          ${roadLine}
        </ul>
      </div>
    `;

    L.marker([point.lat, point.lon], { icon: badgeIcon })
      .bindPopup(popupHtml)
      .addTo(weatherLayerGroup);
  }
}
