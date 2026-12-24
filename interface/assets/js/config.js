/* ==========================================================
   Configuration de la plateforme Vigie / OBU Monitor
   Mode Réel connecté au serveur local et au Broker MQTT
   Aucune coordonnée GPS fixe : géolocalisation navigateur ou NEO-6M
   ========================================================== */
window.APP_CONFIG = {
  // false = appels réels à l'API REST du serveur
  MOCK: false,

  // Adresse du serveur local (suit dynamiquement l'origine HTTP en mode desktop/web)
  API_BASE: (typeof window !== "undefined" && window.location && /^https?:$/.test(window.location.protocol))
    ? window.location.origin
    : "http://localhost:8000",

  // Rafraîchissement de la télémétrie en direct (500 ms)
  LIVE_POLL_MS: 500,

  // Paramètres par défaut (alignés sur sketch.ino V4.0 : seuil 50 km/h, cadence 30s)
  SPEED_LIMIT_KMH: 50,
  TOLERANCE_KMH: 0,
  REFERENCE_SPEED: "can",
  OFFLINE_AFTER_S: 35,

  // Centrage dynamique via navigator.geolocation / GPS matériel (aucune coordonnée fixe)
  MAP_CENTER: null,
  MAP_ZOOM: 15,
  TILE_URL: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
  TILE_ATTRIBUTION: "&copy; <a href=\"https://www.openstreetmap.org/copyright\">OpenStreetMap</a> contributors",
  OSM_TILE_URL: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",

  MOCK_TIME_SCALE: 1
};
