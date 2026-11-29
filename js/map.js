import { describeWeatherCode, assessDrivingHazards } from "./waypoints.js";

// Default map view centered on Western Europe before any route is planned
const DEFAULT_CENTER = [48.5, 5.0];
const DEFAULT_ZOOM = 5;

const TILE_THEMES = {
  dark: {
    url: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
  },
  light: {
    url: "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png",
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
  },
};

let mapInstance = null;
let baseTileLayer = null;
let routeLayerGroup = null;
let weatherLayerGroup = null;

/**
 * Swap the base tile layer between CartoDB Dark Matter and CartoDB Voyager
 * without clearing the active route or weather badges.
 *
 * @param {"dark" | "light"} theme
 */
export function setMapTheme(theme) {
  if (!mapInstance) return;

  const config = TILE_THEMES[theme === "light" ? "light" : "dark"];
  if (baseTileLayer) {
    mapInstance.removeLayer(baseTileLayer);
  }

  baseTileLayer = L.tileLayer(config.url, {
    maxZoom: 19,
    subdomains: "abcd",
    attribution: config.attribution,
  }).addTo(mapInstance);
  baseTileLayer.bringToBack();
}

/**
 * Initialize the Leaflet map inside the given container element ID.
 *
 * @param {string} containerId
 * @param {"dark" | "light"} [initialTheme="dark"]
 */
export function initMap(containerId, initialTheme = "dark") {
  mapInstance = L.map(containerId, { zoomControl: false }).setView(
    DEFAULT_CENTER,
    DEFAULT_ZOOM
  );

  // Place zoom controls at bottom-right so they never collide with the top HUD cards
  L.control.zoom({ position: "bottomright" }).addTo(mapInstance);

  setMapTheme(initialTheme);

  // Separate LayerGroups let us clear/update weather badges (e.g. when changing
  // departure time) without redrawing the route polyline.
  routeLayerGroup = L.layerGroup().addTo(mapInstance);
  weatherLayerGroup = L.layerGroup().addTo(mapInstance);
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
  if (!mapInstance || !routeLayerGroup || !weatherLayerGroup) {
    throw new Error("Map has not been initialized yet.");
  }

  routeLayerGroup.clearLayers();
  weatherLayerGroup.clearLayers();

  // GeoJSON (from OSRM) stores points as [lon, lat], whereas Leaflet expects [lat, lon].
  const leafletLatLngs = geoJsonCoords.map(([lon, lat]) => [lat, lon]);

  // Outer glow halo beneath the main route line for cockpit legibility on dark tiles
  L.polyline(leafletLatLngs, {
    color: "#38bdf8",
    weight: 11,
    opacity: 0.25,
    lineCap: "round",
    lineJoin: "round",
  }).addTo(routeLayerGroup);

  const routeLine = L.polyline(leafletLatLngs, {
    color: "#38bdf8",
    weight: 4.5,
    opacity: 0.95,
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
