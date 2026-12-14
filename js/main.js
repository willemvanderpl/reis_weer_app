import {
  geocodePlace,
  searchPlaceSuggestions,
  reverseGeocodeCoords,
  fetchRoute,
  fetchForecastForWaypoints,
  evaluateWaypointsAtDeparture,
} from "./api.js?v=12";
import {
  initMap,
  getMapCenter,
  setMapTheme,
  renderRoute,
  renderRouteSegments,
  renderWeatherMarkers,
} from "./map.js?v=11";
import {
  sampleRouteWaypoints,
  selectVisibleWaypoints,
  assessDrivingHazards,
  computeEffectiveDurationSeconds,
  findNearestCity,
  SEVERITY_RANK,
} from "./waypoints.js?v=8";

const routeForm = document.getElementById("route-form");
const startInput = document.getElementById("start-input");
const endInput = document.getElementById("end-input");
const startSuggestionsEl = document.getElementById("start-suggestions");
const endSuggestionsEl = document.getElementById("end-suggestions");
const swapBtn = document.getElementById("swap-btn");
const gpsBtn = document.getElementById("gps-btn");
const planBtn = document.getElementById("plan-btn");
const summaryContainer = document.getElementById("route-summary");
const distanceEl = document.getElementById("summary-distance");
const durationEl = document.getElementById("summary-duration");
const weatherHighlightsEl = document.getElementById("weather-highlights");
const tempRangeEl = document.getElementById("summary-temp-range");
const maxRainEl = document.getElementById("summary-max-rain");
const statusEl = document.getElementById("status-message");
const hazardBannerEl = document.getElementById("hazard-banner");

const timeControlsEl = document.getElementById("time-controls");
const departureSlider = document.getElementById("departure-slider");
const departTimeLabel = document.getElementById("depart-time-label");
const arriveTimeLabel = document.getElementById("arrive-time-label");
const offsetLabel = document.getElementById("offset-label");
const resetTimeBtn = document.getElementById("reset-time-btn");
const breaksToggle = document.getElementById("breaks-toggle");

const themeToggleBtn = document.getElementById("theme-toggle");
const themeLabelEl = themeToggleBtn?.querySelector(".theme-label");
const hudPanelEl = document.getElementById("hud-panel");
const hudCollapseBtn = document.getElementById("hud-collapse-btn");

// Cached coordinates when the user picks an autocomplete suggestion (skips Nominatim)
let selectedStart = null;
let selectedEnd = null;

// Cached data for the currently displayed trip so the slider updates locally with 0 API calls
let activeTrip = null;

const initialTheme =
  document.documentElement.getAttribute("data-theme") === "light"
    ? "light"
    : "dark";

// Initialize the interactive map with the matching dark/light tile theme
initMap("map", initialTheme);

function syncThemeToggleLabel(theme) {
  if (themeLabelEl) {
    themeLabelEl.textContent = theme === "light" ? "Donker" : "Licht";
  }
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.setAttribute("content", theme === "light" ? "#e8e2d8" : "#071a29");
  }
}

syncThemeToggleLabel(initialTheme);

// Register lightweight network-first service worker for PWA installability
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch((err) => {
    console.warn("Service worker registration skipped:", err);
  });
}

themeToggleBtn?.addEventListener("click", () => {
  const current = document.documentElement.getAttribute("data-theme");
  const next = current === "light" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem("connectenzo-theme", next);
  setMapTheme(next);
  syncThemeToggleLabel(next);
});

function setHudCollapsed(collapsed) {
  if (!hudPanelEl || !hudCollapseBtn) return;
  hudPanelEl.classList.toggle("is-collapsed", collapsed);
  hudCollapseBtn.setAttribute("aria-expanded", String(!collapsed));
}

hudCollapseBtn?.addEventListener("click", () => {
  const isCollapsed = hudPanelEl.classList.contains("is-collapsed");
  setHudCollapsed(!isCollapsed);
});

/**
 * Attach debounced Photon autocomplete + keyboard navigation to a text input.
 *
 * @param {HTMLInputElement} inputEl
 * @param {HTMLUListElement} listEl
 * @param {(place: { lat: number, lon: number, label: string, displayName: string }) => void} onSelect
 * @param {() => void} onClear
 */
function attachAutocomplete(inputEl, listEl, onSelect, onClear, onFocus) {
  let debounceTimer = null;
  let activeController = null;
  let currentItems = [];
  let activeIndex = -1;

  function closeList() {
    clearTimeout(debounceTimer);
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    listEl.hidden = true;
    listEl.innerHTML = "";
    currentItems = [];
    activeIndex = -1;
  }

  function highlightItem(index) {
    const nodes = listEl.querySelectorAll(".suggestion-item");
    nodes.forEach((node, idx) => {
      node.classList.toggle("active", idx === index);
    });
  }

  function pickItem(item) {
    inputEl.value = item.label;
    onSelect(item);
    closeList();
  }

  function renderSuggestions(items) {
    currentItems = items;
    activeIndex = -1;
    listEl.innerHTML = "";

    if (items.length === 0) {
      listEl.hidden = true;
      return;
    }

    for (const item of items) {
      const li = document.createElement("li");
      li.className = "suggestion-item";
      li.role = "option";

      const titleEl = document.createElement("span");
      titleEl.className = "suggestion-title";
      titleEl.textContent = item.title || item.label;
      li.appendChild(titleEl);

      if (item.subtitle) {
        const subEl = document.createElement("span");
        subEl.className = "suggestion-sub";
        subEl.textContent = item.subtitle;
        li.appendChild(subEl);
      }

      // Use mousedown instead of click so selection happens before the input blurs
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        pickItem(item);
      });

      listEl.appendChild(li);
    }

    listEl.hidden = false;
  }

  inputEl.addEventListener("input", () => {
    // User edited the text manually, so clear any previously cached coordinates
    onClear();
    clearTimeout(debounceTimer);

    const query = inputEl.value.trim();
    if (query.length < 2) {
      if (activeController) activeController.abort();
      closeList();
      return;
    }

    // Wait 200 ms after the last keystroke before calling Photon (biased toward map/GPS)
    debounceTimer = setTimeout(async () => {
      if (activeController) activeController.abort();
      activeController = new AbortController();

      const biasCoords = selectedStart?.isGps
        ? { lat: selectedStart.lat, lon: selectedStart.lon }
        : getMapCenter();

      try {
        const suggestions = await searchPlaceSuggestions(
          query,
          activeController.signal,
          biasCoords
        );
        // Never open a dropdown if the user already moved focus to another field
        if (document.activeElement !== inputEl) return;
        renderSuggestions(suggestions);
      } catch (err) {
        // Ignore expected AbortErrors when a newer keystroke cancels an older request
        if (err.name !== "AbortError") {
          closeList();
        }
      }
    }, 200);
  });

  inputEl.addEventListener("keydown", (event) => {
    if (listEl.hidden || currentItems.length === 0) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      activeIndex = (activeIndex + 1) % currentItems.length;
      highlightItem(activeIndex);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      activeIndex =
        (activeIndex - 1 + currentItems.length) % currentItems.length;
      highlightItem(activeIndex);
    } else if (event.key === "Enter" && activeIndex >= 0) {
      // Select highlighted suggestion instead of submitting the form prematurely
      event.preventDefault();
      pickItem(currentItems[activeIndex]);
    } else if (event.key === "Escape") {
      closeList();
    }
  });

  inputEl.addEventListener("focus", () => {
    if (onFocus) onFocus();
  });

  inputEl.addEventListener("blur", () => {
    closeList();
  });

  return { closeList };
}

const startAutocomplete = attachAutocomplete(
  startInput,
  startSuggestionsEl,
  (place) => {
    selectedStart = place;
  },
  () => {
    selectedStart = null;
  },
  () => {
    endAutocomplete.closeList();
  }
);

const endAutocomplete = attachAutocomplete(
  endInput,
  endSuggestionsEl,
  (place) => {
    selectedEnd = place;
  },
  () => {
    selectedEnd = null;
  },
  () => {
    startAutocomplete.closeList();
  }
);

// Close open autocomplete menus when clicking anywhere outside the input fields (e.g., on the map)
document.addEventListener("mousedown", (event) => {
  if (!event.target.closest(".input-group")) {
    startAutocomplete.closeList();
    endAutocomplete.closeList();
  }
});

swapBtn.addEventListener("click", () => {
  const tempText = startInput.value;
  startInput.value = endInput.value;
  endInput.value = tempText;

  const tempPlace = selectedStart;
  selectedStart = selectedEnd;
  selectedEnd = tempPlace;
});

/**
 * Parse a raw "lat,lon" coordinate string (e.g., from a GPS-shared URL) directly
 * without calling Nominatim.
 */
function parseLatLonQuery(query) {
  const match = query.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (!match) return null;
  const lat = Number(match[1]);
  const lon = Number(match[2]);
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  const nearest = findNearestCity(lat, lon);
  return {
    lat,
    lon,
    displayName: nearest ? `Huidige locatie (${nearest})` : "Huidige locatie",
    isGps: true,
  };
}

gpsBtn?.addEventListener("click", () => {
  if (!("geolocation" in navigator)) {
    setStatus("GPS-locatie wordt niet ondersteund door deze browser.", true);
    return;
  }

  startAutocomplete.closeList();
  gpsBtn.disabled = true;
  gpsBtn.classList.add("is-locating");
  setStatus("Huidige locatie ophalen via GPS...");

  navigator.geolocation.getCurrentPosition(
    async (position) => {
      const lat = position.coords.latitude;
      const lon = position.coords.longitude;

      // Show instant offline fallback right away, then upgrade to exact street/town via Photon
      const fallbackCity = findNearestCity(lat, lon);
      let placeLabel = fallbackCity
        ? `Huidige locatie (${fallbackCity})`
        : "Huidige locatie";

      startInput.value = placeLabel;
      selectedStart = { lat, lon, displayName: placeLabel, isGps: true };

      try {
        const exactName = await reverseGeocodeCoords(lat, lon);
        if (exactName && selectedStart?.isGps && selectedStart.lat === lat && selectedStart.lon === lon) {
          placeLabel = `Huidige locatie (${exactName})`;
          startInput.value = placeLabel;
          selectedStart = { lat, lon, displayName: placeLabel, isGps: true };
        }
      } catch {
        // Keep the instant offline fallback label if reverse-geocoding fails
      }

      gpsBtn.disabled = false;
      gpsBtn.classList.remove("is-locating");
      setStatus("Huidige locatie ingesteld als vertrekpunt.");
    },
    (error) => {
      gpsBtn.disabled = false;
      gpsBtn.classList.remove("is-locating");
      if (error.code === 1) {
        setStatus(
          "Locatietoegang geweigerd. Sta locatie toe in je browserinstellingen om GPS te gebruiken.",
          true
        );
      } else if (error.code === 3) {
        setStatus("Locatie ophalen duurde te lang. Probeer het opnieuw.", true);
      } else {
        setStatus("Kon huidige locatie niet bepalen.", true);
      }
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 }
  );
});

/**
 * Format meters as kilometers with one decimal place (e.g., "1.654,2 km").
 */
function formatDistance(meters) {
  const km = meters / 1000;
  return `${km.toLocaleString("nl-NL", { maximumFractionDigits: 1 })} km`;
}

/**
 * Format seconds as "Xu Ym" (e.g., "16u 25m").
 */
function formatDuration(seconds) {
  const totalMinutes = Math.round(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours === 0) {
    return `${minutes}m`;
  }
  return `${hours}u ${minutes}m`;
}

/**
 * Format a Date for the departure/arrival readout (e.g., "ma 08:30").
 */
function formatDateTime(date) {
  return date.toLocaleString("nl-NL", {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Format a slider offset in hours into a friendly badge (e.g., "Nu", "+5u", "+2d 4u").
 */
function formatOffset(hours) {
  if (hours === 0) return "Nu";
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  if (days === 0) return `+${remHours}u`;
  if (remHours === 0) return `+${days}d`;
  return `+${days}d ${remHours}u`;
}

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle("error", isError);
}

function setLoading(isLoading) {
  planBtn.disabled = isLoading;
  planBtn.textContent = isLoading ? "Plannen..." : "Plan route";
}

/**
 * Keep the browser URL in sync with the active route, departure offset, and
 * break-adjusted ETA preference so trips can be bookmarked or shared cleanly.
 */
function syncUrlParams(fromQuery, toQuery, offsetHours = 0, includeBreaks = false) {
  const params = new URLSearchParams();
  if (fromQuery) params.set("from", fromQuery);
  if (toQuery) params.set("to", toQuery);
  if (offsetHours > 0) params.set("offset", String(offsetHours));
  if (includeBreaks) params.set("breaks", "1");

  const query = params.toString();
  const nextUrl = query
    ? `${window.location.pathname}?${query}`
    : window.location.pathname;
  window.history.replaceState(null, "", nextUrl);
}

const SLIDER_COLORS = {
  clear: "#22c55e",
  notice: "#fde047",
  caution: "#f97316",
  warning: "#ef4444",
};

/**
 * Scan all 0..120 departure hours locally (~5–10 ms pure math, 0 API calls)
 * and paint green / amber / red safety zones directly onto the slider track.
 */
function updateSliderSafetyTrack() {
  if (!activeTrip) return;

  const maxHours = Number(departureSlider.max) || 120;
  const includeBreaks = Boolean(breaksToggle?.checked);
  const effectiveDuration = computeEffectiveDurationSeconds(
    activeTrip.drivingDurationSeconds,
    includeBreaks
  );

  const hourSeverities = [];
  for (let h = 0; h <= maxHours; h++) {
    const depTime = new Date(activeTrip.baseTime.getTime() + h * 3600 * 1000);
    const evaluated = evaluateWaypointsAtDeparture(
      activeTrip.waypoints,
      activeTrip.forecasts,
      depTime,
      effectiveDuration
    );

    let worst = "clear";
    for (const wp of evaluated) {
      const sev = assessDrivingHazards(wp.weather, {
        bearingDeg: wp.bearingDeg,
        eta: wp.eta,
        lat: wp.lat,
        lon: wp.lon,
        riskSpot: wp.riskSpot,
        isMainHighway: wp.isMainHighway,
      }).severity;
      if (SEVERITY_RANK[sev] > SEVERITY_RANK[worst]) {
        worst = sev;
        if (worst === "warning") break;
      }
    }
    hourSeverities.push(worst);
  }

  // Group consecutive hours with identical severity into clean CSS gradient stops
  const stops = [];
  const totalSlots = hourSeverities.length;
  let runStart = 0;

  for (let i = 1; i <= totalSlots; i++) {
    if (i === totalSlots || hourSeverities[i] !== hourSeverities[runStart]) {
      const color = SLIDER_COLORS[hourSeverities[runStart]];
      const startPct = ((runStart / totalSlots) * 100).toFixed(2);
      const endPct = ((i / totalSlots) * 100).toFixed(2);
      stops.push(`${color} ${startPct}% ${endPct}%`);
      runStart = i;
    }
  }

  departureSlider.style.background = `linear-gradient(to right, ${stops.join(", ")})`;
}

/**
 * Format peak precipitation across the route, reconciling WMO precipitation codes
 * with Open-Meteo's probability and mm/u so we never show "0%" alongside rain warnings.
 */
function formatRoutePrecipitation(validWeather) {
  const maxRainProb = Math.max(...validWeather.map((w) => w.precipProb ?? 0));
  const maxPrecipMm = Math.max(...validWeather.map((w) => w.precipMm ?? 0));
  const hasPrecipCode = validWeather.some(
    (w) =>
      (w.weatherCode >= 51 && w.weatherCode <= 67) ||
      (w.weatherCode >= 71 && w.weatherCode <= 86) ||
      (w.weatherCode >= 95 && w.weatherCode <= 99)
  );

  if (maxPrecipMm >= 0.1 && maxRainProb > 0) {
    return `${maxRainProb}% · ${maxPrecipMm.toLocaleString("nl-NL", { maximumFractionDigits: 1 })} mm/u`;
  }
  if (maxPrecipMm >= 0.1) {
    return `${maxPrecipMm.toLocaleString("nl-NL", { maximumFractionDigits: 1 })} mm/u`;
  }
  if (maxRainProb > 0) {
    return `${maxRainProb}%`;
  }
  if (hasPrecipCode) {
    return "< 0,1 mm/u";
  }
  return "0%";
}

/**
 * Build a concise "where" label for a waypoint inside the route hazard banner.
 */
function formatWaypointWhere(wp) {
  const kmText = `${Math.round(wp.distanceFromStartKm).toLocaleString("nl-NL")} km`;
  if (wp.riskSpot) return `${wp.riskSpot.name} (${kmText})`;
  if (wp.isStart) return wp.nearestCity ? `Vertrekpunt (${wp.nearestCity})` : "Vertrekpunt";
  if (wp.isEnd) return wp.nearestCity ? `Bestemming (${wp.nearestCity})` : "Bestemming";
  if (wp.nearestCity) return `Nabij ${wp.nearestCity} (${kmText})`;
  return `Op ${kmText}`;
}

/**
 * Render the left-hand HUD hazard banner with where & when for each alert.
 * For Red ("warning"), every single red waypoint is listed individually so
 * no severe pocket along the trip is ever hidden.
 */
function renderHazardBanner(evaluatedWaypoints) {
  let highestSeverity = "clear";
  const entriesBySeverity = { warning: [], caution: [], notice: [] };

  for (const wp of evaluatedWaypoints) {
    if (!wp.weather) continue;
    const { severity, reasons } = assessDrivingHazards(wp.weather, {
      bearingDeg: wp.bearingDeg,
      eta: wp.eta,
      lat: wp.lat,
      lon: wp.lon,
      riskSpot: wp.riskSpot,
      isMainHighway: wp.isMainHighway,
    });
    if (severity === "clear") continue;

    if (SEVERITY_RANK[severity] > SEVERITY_RANK[highestSeverity]) {
      highestSeverity = severity;
    }

    entriesBySeverity[severity].push({
      reasons: reasons.join(" · "),
      where: formatWaypointWhere(wp),
      when: formatDateTime(wp.eta),
    });
  }

  if (highestSeverity === "clear") {
    hazardBannerEl.hidden = true;
    hazardBannerEl.innerHTML = "";
    return;
  }

  const headerMap = {
    notice: "💡 Ter info langs de route",
    caution: "⚡ Wees voorzichtig langs de route",
    warning: `⚠️ Gevaarlijk op ${entriesBySeverity.warning.length} ${entriesBySeverity.warning.length === 1 ? "punt" : "punten"}`,
  };

  // For Red: list ALL red waypoints. For Orange/Yellow: list all matching waypoints
  // (deduplicating only back-to-back identical city+reason entries to keep it tidy).
  const rawItems = entriesBySeverity[highestSeverity];
  const displayItems =
    highestSeverity === "warning"
      ? rawItems
      : rawItems.filter((item, idx) => {
          if (idx === 0) return true;
          const prev = rawItems[idx - 1];
          return item.reasons !== prev.reasons || item.where !== prev.where;
        });

  hazardBannerEl.className = `hazard-banner hazard-banner--${highestSeverity}`;
  hazardBannerEl.innerHTML = "";

  const titleEl = document.createElement("div");
  titleEl.className = "hazard-banner-title";
  titleEl.textContent = headerMap[highestSeverity];
  hazardBannerEl.appendChild(titleEl);

  const listEl = document.createElement("ul");
  listEl.className = "hazard-list";

  for (const item of displayItems) {
    const li = document.createElement("li");
    li.className = "hazard-item";

    const reasonEl = document.createElement("span");
    reasonEl.className = "hazard-reason";
    reasonEl.textContent = item.reasons;

    const metaEl = document.createElement("span");
    metaEl.className = "hazard-meta";
    metaEl.textContent = `${item.where} · ${item.when}`;

    li.appendChild(reasonEl);
    li.appendChild(metaEl);
    listEl.appendChild(li);
  }

  hazardBannerEl.appendChild(listEl);
  hazardBannerEl.hidden = false;
}

/**
 * Recalculate waypoint ETAs & weather for a given hour offset from baseTime
 * and update the map badges + summary highlights without hitting the network.
 */
function updateWeatherForOffset(offsetHours) {
  if (!activeTrip) return;

  const {
    routeCoords,
    waypoints,
    forecasts,
    drivingDurationSeconds,
    baseTime,
    startQuery,
    endQuery,
  } = activeTrip;

  const includeBreaks = Boolean(breaksToggle?.checked);
  const effectiveDurationSeconds = computeEffectiveDurationSeconds(
    drivingDurationSeconds,
    includeBreaks
  );

  const departureTime = new Date(
    baseTime.getTime() + offsetHours * 3600 * 1000
  );
  const arrivalTime = new Date(
    departureTime.getTime() + effectiveDurationSeconds * 1000
  );

  const evaluatedWaypoints = evaluateWaypointsAtDeparture(
    waypoints,
    forecasts,
    departureTime,
    effectiveDurationSeconds
  );

  // Color every ~35 km road stretch, but only show baseline + promoted hazard pins
  renderRouteSegments(routeCoords, evaluatedWaypoints);
  renderWeatherMarkers(selectVisibleWaypoints(evaluatedWaypoints));

  durationEl.textContent = formatDuration(effectiveDurationSeconds);
  departTimeLabel.textContent = formatDateTime(departureTime);
  arriveTimeLabel.textContent = formatDateTime(arrivalTime);
  offsetLabel.textContent = formatOffset(offsetHours);
  resetTimeBtn.disabled = offsetHours === 0;
  syncUrlParams(startQuery, endQuery, offsetHours, includeBreaks);

  // Compute live trip temperature range & reconciled precipitation across all waypoints
  const validWeather = evaluatedWaypoints
    .map((wp) => wp.weather)
    .filter(Boolean);

  if (validWeather.length > 0) {
    const temps = validWeather.map((w) => w.temperatureC);
    const minTemp = Math.round(Math.min(...temps));
    const maxTemp = Math.round(Math.max(...temps));

    tempRangeEl.textContent =
      minTemp === maxTemp ? `${minTemp}°C` : `${minTemp}°C – ${maxTemp}°C`;
    maxRainEl.textContent = formatRoutePrecipitation(validWeather);
    weatherHighlightsEl.hidden = false;

    // Render left-hand hazard banner with where & when (listing all red spots)
    renderHazardBanner(evaluatedWaypoints);
  }
}

departureSlider.addEventListener("input", () => {
  updateWeatherForOffset(Number(departureSlider.value));
});

resetTimeBtn.addEventListener("click", () => {
  departureSlider.value = "0";
  updateWeatherForOffset(0);
});

breaksToggle?.addEventListener("change", () => {
  if (!activeTrip) return;
  updateSliderSafetyTrack();
  updateWeatherForOffset(Number(departureSlider.value));
});

async function planRoute(startQuery, endQuery, initialOffsetHours = 0) {
  if (!startQuery || !endQuery) {
    setStatus("Vul zowel een vertrekpunt als een bestemming in.", true);
    return;
  }

  startAutocomplete.closeList();
  endAutocomplete.closeList();

  setLoading(true);
  setStatus("Plaatsen opzoeken en autoroute berekenen...");
  summaryContainer.hidden = true;
  weatherHighlightsEl.hidden = true;
  hazardBannerEl.hidden = true;
  timeControlsEl.hidden = true;
  activeTrip = null;

  try {
    // Reuse cached Photon/GPS coordinates (or direct lat,lon URL params) before calling Nominatim
    const parsedStartCoords = parseLatLonQuery(startQuery);
    const parsedEndCoords = parseLatLonQuery(endQuery);

    const [startPlace, endPlace] = await Promise.all([
      selectedStart
        ? Promise.resolve(selectedStart)
        : parsedStartCoords
          ? Promise.resolve(parsedStartCoords)
          : geocodePlace(startQuery),
      selectedEnd
        ? Promise.resolve(selectedEnd)
        : parsedEndCoords
          ? Promise.resolve(parsedEndCoords)
          : geocodePlace(endQuery),
    ]);

    const urlStartQuery = startPlace.isGps
      ? `${startPlace.lat.toFixed(5)},${startPlace.lon.toFixed(5)}`
      : startQuery;
    const urlEndQuery = endPlace.isGps
      ? `${endPlace.lat.toFixed(5)},${endPlace.lon.toFixed(5)}`
      : endQuery;

    const route = await fetchRoute(startPlace, endPlace);

    renderRoute(startPlace, endPlace, route.coordinates);

    distanceEl.textContent = formatDistance(route.distanceMeters);
    durationEl.textContent = formatDuration(route.durationSeconds);
    summaryContainer.hidden = false;

    // Sample waypoints and download their hourly forecasts once
    setStatus("Weersverwachting langs de route ophalen...");
    const baseTime = new Date();
    const waypoints = sampleRouteWaypoints(
      route.coordinates,
      route.durationSeconds,
      baseTime,
      route.roadSegments
    );

    try {
      const forecasts = await fetchForecastForWaypoints(waypoints);
      const clampedOffset = Math.max(
        0,
        Math.min(Number(departureSlider.max) || 120, Math.round(initialOffsetHours))
      );

      activeTrip = {
        routeCoords: route.coordinates,
        waypoints,
        forecasts,
        drivingDurationSeconds: route.durationSeconds,
        baseTime,
        startQuery: urlStartQuery,
        endQuery: urlEndQuery,
      };

      departureSlider.value = String(clampedOffset);
      timeControlsEl.hidden = false;
      updateSliderSafetyTrack();
      updateWeatherForOffset(clampedOffset);

      setStatus(
        `Verwachting geladen voor ${waypoints.length} meetpunten (tot 5 dagen vooruit). Sleep de schuifregelaar om het veiligste vertrekmoment te kiezen.`
      );

      // On narrow mobile screens, collapse the search card so the map fills the viewport
      if (window.innerWidth <= 640) {
        setHudCollapsed(true);
      }
    } catch (weatherError) {
      // Keep the route visible even if the weather API fails
      console.error("Weather fetch failed:", weatherError);
      setStatus(
        `Route gepland, maar het weer kon niet worden geladen: ${weatherError.message}`,
        true
      );
    }
  } catch (error) {
    console.error("Route planning failed:", error);
    setStatus(error.message || "Er is iets misgegaan bij het plannen van de route.", true);
  } finally {
    setLoading(false);
  }
}

routeForm.addEventListener("submit", (event) => {
  event.preventDefault();
  planRoute(startInput.value.trim(), endInput.value.trim(), 0);
});

// Hydrate route automatically if opened via a shared URL (?from=...&to=...&offset=...&breaks=1)
const initialParams = new URLSearchParams(window.location.search);
const urlFrom = initialParams.get("from")?.trim();
const urlTo = initialParams.get("to")?.trim();
const urlOffset = Number(initialParams.get("offset")) || 0;
const urlBreaks = initialParams.get("breaks") === "1";

if (breaksToggle && urlBreaks) {
  breaksToggle.checked = true;
}

if (urlFrom && urlTo) {
  startInput.value = urlFrom;
  endInput.value = urlTo;
  planRoute(urlFrom, urlTo, urlOffset);
}
