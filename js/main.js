import {
  geocodePlace,
  searchPlaceSuggestions,
  fetchRoute,
  fetchForecastForWaypoints,
  evaluateWaypointsAtDeparture,
} from "./api.js";
import {
  initMap,
  setMapTheme,
  renderRoute,
  renderWeatherMarkers,
} from "./map.js";
import { sampleRouteWaypoints, assessDrivingHazards } from "./waypoints.js";

const routeForm = document.getElementById("route-form");
const startInput = document.getElementById("start-input");
const endInput = document.getElementById("end-input");
const startSuggestionsEl = document.getElementById("start-suggestions");
const endSuggestionsEl = document.getElementById("end-suggestions");
const swapBtn = document.getElementById("swap-btn");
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
}

syncThemeToggleLabel(initialTheme);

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
function attachAutocomplete(inputEl, listEl, onSelect, onClear) {
  let debounceTimer = null;
  let activeController = null;
  let currentItems = [];
  let activeIndex = -1;

  function closeList() {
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
      li.textContent = item.label;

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

    // Wait 300 ms after the last keystroke before calling Photon
    debounceTimer = setTimeout(async () => {
      if (activeController) activeController.abort();
      activeController = new AbortController();

      try {
        const suggestions = await searchPlaceSuggestions(
          query,
          activeController.signal
        );
        renderSuggestions(suggestions);
      } catch (err) {
        // Ignore expected AbortErrors when a newer keystroke cancels an older request
        if (err.name !== "AbortError") {
          closeList();
        }
      }
    }, 300);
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
  }
);

swapBtn.addEventListener("click", () => {
  const tempText = startInput.value;
  startInput.value = endInput.value;
  endInput.value = tempText;

  const tempPlace = selectedStart;
  selectedStart = selectedEnd;
  selectedEnd = tempPlace;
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
 * Recalculate waypoint ETAs & weather for a given hour offset from baseTime
 * and update the map badges + summary highlights without hitting the network.
 */
function updateWeatherForOffset(offsetHours) {
  if (!activeTrip) return;

  const { waypoints, forecasts, totalDurationSeconds, baseTime } = activeTrip;
  const departureTime = new Date(
    baseTime.getTime() + offsetHours * 3600 * 1000
  );
  const arrivalTime = new Date(
    departureTime.getTime() + totalDurationSeconds * 1000
  );

  const evaluatedWaypoints = evaluateWaypointsAtDeparture(
    waypoints,
    forecasts,
    departureTime,
    totalDurationSeconds
  );

  renderWeatherMarkers(evaluatedWaypoints);

  departTimeLabel.textContent = formatDateTime(departureTime);
  arriveTimeLabel.textContent = formatDateTime(arrivalTime);
  offsetLabel.textContent = formatOffset(offsetHours);
  resetTimeBtn.disabled = offsetHours === 0;

  // Compute live trip temperature range & peak rain chance across all waypoints
  const validWeather = evaluatedWaypoints
    .map((wp) => wp.weather)
    .filter(Boolean);

  if (validWeather.length > 0) {
    const temps = validWeather.map((w) => w.temperatureC);
    const minTemp = Math.round(Math.min(...temps));
    const maxTemp = Math.round(Math.max(...temps));
    const maxRain = Math.max(...validWeather.map((w) => w.precipProb ?? 0));

    tempRangeEl.textContent =
      minTemp === maxTemp ? `${minTemp}°C` : `${minTemp}°C – ${maxTemp}°C`;
    maxRainEl.textContent = `${maxRain}%`;
    weatherHighlightsEl.hidden = false;

    // Aggregate driving hazard alerts across the entire route for this departure time
    let highestSeverity = "clear";
    const uniqueReasons = new Set();

    for (const weather of validWeather) {
      const { severity, reasons } = assessDrivingHazards(weather);
      if (severity === "warning") {
        highestSeverity = "warning";
      } else if (severity === "caution" && highestSeverity === "clear") {
        highestSeverity = "caution";
      }
      reasons.forEach((reason) => uniqueReasons.add(reason));
    }

    if (highestSeverity === "clear") {
      hazardBannerEl.hidden = true;
    } else {
      const prefix =
        highestSeverity === "warning"
          ? "⚠️ Waarschuwingen op de route:"
          : "⚡ Let op langs de route:";
      hazardBannerEl.textContent = `${prefix} ${Array.from(uniqueReasons).join(" · ")}`;
      hazardBannerEl.className = `hazard-banner hazard-banner--${highestSeverity}`;
      hazardBannerEl.hidden = false;
    }
  }
}

departureSlider.addEventListener("input", () => {
  updateWeatherForOffset(Number(departureSlider.value));
});

resetTimeBtn.addEventListener("click", () => {
  departureSlider.value = "0";
  updateWeatherForOffset(0);
});

routeForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const startQuery = startInput.value.trim();
  const endQuery = endInput.value.trim();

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
    // Reuse cached Photon coordinates if picked from autocomplete; otherwise geocode via Nominatim
    const [startPlace, endPlace] = await Promise.all([
      selectedStart ? Promise.resolve(selectedStart) : geocodePlace(startQuery),
      selectedEnd ? Promise.resolve(selectedEnd) : geocodePlace(endQuery),
    ]);

    const route = await fetchRoute(startPlace, endPlace);

    // Log raw OSRM data for inspection
    console.log("Raw OSRM route geometry coordinates ([lon, lat]):", route.coordinates);
    console.log("Total route duration (seconds):", route.durationSeconds);

    renderRoute(startPlace, endPlace, route.coordinates);

    distanceEl.textContent = formatDistance(route.distanceMeters);
    durationEl.textContent = formatDuration(route.durationSeconds);
    summaryContainer.hidden = false;

    // Sample waypoints and download their full 7-day hourly forecasts once
    setStatus("7-daagse weersverwachting langs de route ophalen...");
    const baseTime = new Date();
    const waypoints = sampleRouteWaypoints(
      route.coordinates,
      route.durationSeconds,
      baseTime
    );

    try {
      const forecasts = await fetchForecastForWaypoints(waypoints);
      activeTrip = {
        waypoints,
        forecasts,
        totalDurationSeconds: route.durationSeconds,
        baseTime,
      };

      departureSlider.value = "0";
      timeControlsEl.hidden = false;
      updateWeatherForOffset(0);

      setStatus(
        `7-daagse verwachting geladen voor ${waypoints.length} punten. Sleep de schuifregelaar om vertrektijden te vergelijken.`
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
});
