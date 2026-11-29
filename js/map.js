import { describeWeatherCode, assessDrivingHazards } from "./waypoints.js";

// Default map view centered on Western Europe before any route is planned
const DEFAULT_CENTER = [48.5, 5.0];
const DEFAULT_ZOOM = 5;

let mapInstance = null;
let routeLayerGroup = null;
let weatherLayerGroup = null;

/**
 * Initialize the Leaflet map inside the given container element ID.
 *
 * @param {string} containerId
 */
export function initMap(containerId) {
  mapInstance = L.map(containerId).setView(DEFAULT_CENTER, DEFAULT_ZOOM);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(mapInstance);

  // Separate LayerGroups let us clear/update weather badges (e.g. when changing
  // departure time in Phase 3) without redrawing the route polyline.
  routeLayerGroup = L.layerGroup().addTo(mapInstance);
  weatherLayerGroup = L.layerGroup().addTo(mapInstance);
}

/**
 * Draw the driving route polyline and start/end markers, then zoom to fit.
 *
 * @param {{ lat: number, lon: number, displayName: string }} start
 * @param {{ lat: number, lon: number, displayName: string }} end
 * @param {Array<[number, number]>} geoJsonCoords - OSRM coordinates in [lon, lat] order
 */
export function renderRoute(start, end, geoJsonCoords) {
  if (!mapInstance || !routeLayerGroup || !weatherLayerGroup) {
    throw new Error("Map has not been initialized yet.");
  }

  routeLayerGroup.clearLayers();
  weatherLayerGroup.clearLayers();

  // GeoJSON (from OSRM) stores points as [lon, lat], whereas Leaflet expects [lat, lon].
  const leafletLatLngs = geoJsonCoords.map(([lon, lat]) => [lat, lon]);

  const routeLine = L.polyline(leafletLatLngs, {
    color: "#2563eb",
    weight: 5,
    opacity: 0.85,
  }).addTo(routeLayerGroup);

  L.marker([start.lat, start.lon])
    .bindPopup(`<strong>Vertrekpunt</strong><br>${start.displayName}`)
    .addTo(routeLayerGroup);

  L.marker([end.lat, end.lon])
    .bindPopup(`<strong>Bestemming</strong><br>${end.displayName}`)
    .addTo(routeLayerGroup);

  mapInstance.fitBounds(routeLine.getBounds(), { padding: [40, 40] });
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
      windSpeedKmh,
      windGustsKmh,
      visibilityKm,
      weatherCode,
    } = point.weather;
    const { icon, label } = describeWeatherCode(weatherCode);
    const { severity, reasons } = assessDrivingHazards(point.weather);

    const roundedTemp = Math.round(temperatureC);

    const badgeIcon = L.divIcon({
      className: "weather-badge-wrapper",
      html: `<div class="weather-badge weather-badge--${severity}"><span class="weather-icon">${icon}</span><span>${roundedTemp}°C</span></div>`,
      // Setting iconSize to null lets CSS size the pill dynamically to its text
      iconSize: null,
    });

    const title = point.isStart
      ? "Vertrekpunt"
      : point.isEnd
        ? "Bestemming"
        : `Op ${Math.round(point.distanceFromStartKm).toLocaleString("nl-NL")} km`;

    const visibilityText =
      visibilityKm !== null ? `${visibilityKm.toFixed(1)} km` : "—";
    const gustsText =
      windGustsKmh !== null ? ` (windstoten ${Math.round(windGustsKmh)} km/u)` : "";
    const hazardBlock =
      reasons.length > 0
        ? `<div class="weather-popup-hazards weather-popup-hazards--${severity}">⚠️ ${reasons.join(" · ")}</div>`
        : "";

    const popupHtml = `
      <div class="weather-popup">
        <div class="weather-popup-title">${title}</div>
        <div class="weather-popup-eta">Verwachte tijd: ${formatEta(point.eta)}</div>
        <div class="weather-popup-condition">${icon} ${label}</div>
        ${hazardBlock}
        <ul class="weather-popup-stats">
          <li><strong>Temp:</strong> ${temperatureC.toFixed(1)}°C</li>
          <li><strong>Kans op regen:</strong> ${precipProb ?? "—"}%</li>
          <li><strong>Zicht:</strong> ${visibilityText}</li>
          <li><strong>Wind:</strong> ${Math.round(windSpeedKmh)} km/u${gustsText}</li>
        </ul>
      </div>
    `;

    L.marker([point.lat, point.lon], { icon: badgeIcon })
      .bindPopup(popupHtml)
      .addTo(weatherLayerGroup);
  }
}
