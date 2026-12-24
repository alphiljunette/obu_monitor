/* ==========================================================
   Accès aux données
   Deux implémentations avec exactement les mêmes fonctions :
     - real : appelle l'API REST du serveur (MOCK = false)
     - mock : simule des bus et des utilisateurs dans le navigateur
   Le reste de l'application ne sait pas laquelle est utilisée.
   ========================================================== */
(function () {
  "use strict";

  const C = window.APP_CONFIG;
  const DEFAULTS = {
    limit: C.SPEED_LIMIT_KMH,
    reference: C.REFERENCE_SPEED,
    offline: C.OFFLINE_AFTER_S,
    tolerance: C.TOLERANCE_KMH || 0,
    refresh: Math.round(C.LIVE_POLL_MS / 1000)
  };
  const TOKEN_KEY = "vigie_token";
  const USER_KEY = "vigie_user";

  /* ---------------- Session ---------------- */
  const Session = {
    get token() { try { return localStorage.getItem(TOKEN_KEY); } catch (e) { return null; } },
    get user() { try { return JSON.parse(localStorage.getItem(USER_KEY)); } catch (e) { return null; } },
    save(token, user) {
      try {
        localStorage.setItem(TOKEN_KEY, token);
        localStorage.setItem(USER_KEY, JSON.stringify(user || {}));
      } catch (e) { /* stockage indisponible */ }
    },
    clear() {
      try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY); } catch (e) { /* rien */ }
    }
  };

  const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (message, status) => { const e = new Error(message); e.status = status; throw e; };

  /* ==========================================================
     1. API RÉELLE
     Contrat complet : voir README.md
     ========================================================== */
  async function http(method, path, body) {
    const headers = { "Content-Type": "application/json" };
    if (Session.token) headers.Authorization = "Bearer " + Session.token;
    let res;
    try {
      res = await fetch(C.API_BASE + path, {
        method,
        cache: "no-store",
        headers,
        body: body ? JSON.stringify(body) : undefined
      });
    } catch (e) {
      fail("Serveur injoignable. Vérifiez l'adresse de l'API dans config.js.");
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* réponse vide */ }
    if (!res.ok) fail((data && (data.message || data.detail)) || "Erreur " + res.status, res.status);
    return data;
  }

  const ts = (v) => (v ? new Date(v).getTime() : null);

  function normLive(p) {
    return {
      id: p.id_vehicule ?? p.id,
      name: p.nom ?? p.name ?? p.id_vehicule ?? p.id,
      lat: num(p.latitude ?? p.lat),
      lng: num(p.longitude ?? p.lng ?? p.lon),
      gps_source: p.gps_source || null,
      gps_hardware: !!p.gps_hardware,
      can: num(p.vitesse_can ?? p.vitesse_roue ?? p.speed_kmh),
      gnss: num(p.vitesse_gnss ?? p.gnss_kmh),
      distance_km: num(p.distance_km ?? p.cumul_km),
      cumul_km: num(p.cumul_km ?? p.distance_km),
      vmax_jour_kmh: num(p.vmax_jour_kmh),
      odometre_total: num(p.odometre_total),
      etat_vitesse: p.etat_vitesse || null,
      pre_alerte: !!p.pre_alerte,
      overspeed_alarm: !!p.overspeed_alarm,
      anomalie_capteur: !!p.anomalie_capteur,
      frequency: num(p.frequence_hz),
      plate: p.plaque ?? p.plate ?? "",
      imei: p.imei ?? p.id_boitier ?? "",
      bearing: num(p.cap ?? p.bearing),
      limit: num(p.vitesse_max_kmh),           // null = limite par défaut
      alertSince: ts(p.alerte_depuis),         // facultatif : début de l'excès en cours
      deferred: !!(p.differe ?? p.deferred),
      t: ts(p.timestamp_reception ?? p.timestamp_capture ?? p.timestamp)
    };
  }

  function normPoint(p) {
    return {
      t: ts(p.timestamp_capture ?? p.timestamp),
      tr: ts(p.timestamp_reception),
      lat: num(p.latitude ?? p.lat),
      lng: num(p.longitude ?? p.lng ?? p.lon),
      gps_source: p.gps_source || null,
      can: num(p.vitesse_can ?? p.vitesse_roue ?? p.speed_kmh),
      gnss: num(p.vitesse_gnss ?? p.gnss_kmh),
      cumul_km: num(p.cumul_km ?? p.distance_km),
      vmax_jour_kmh: num(p.vmax_jour_kmh),
      odometre_total: num(p.odometre_total),
      etat_vitesse: p.etat_vitesse || null,
      pre_alerte: !!p.pre_alerte,
      overspeed_alarm: !!p.overspeed_alarm,
      segment_reset: !!p.segment_reset,
      cap: num(p.cap ?? p.bearing),
      deferred: !!(p.differe ?? p.deferred)
    };
  }

  function normInfraction(i) {
    const t = ts(i.timestamp_infraction ?? i.timestamp_capture);
    const tr = ts(i.timestamp_reception);
    return {
      id: i.id,
      vehicle: i.id_vehicule ?? i.vehicle_id,
      t,
      tr,
      speed: num(i.vitesse_can ?? i.vitesse),
      limit: num(i.limite) ?? C.SPEED_LIMIT_KMH,
      lat: num(i.latitude ?? i.lat),
      lng: num(i.longitude ?? i.lng ?? i.lon),
      gps_source: i.gps_source || null,
      deferred: !!(i.differe ?? i.deferred),
      latency: num(i.latence_ms) ?? (t !== null && tr !== null ? tr - t : null)
    };
  }

  const normUser = (u) => ({
    id: u.id ?? u.username,
    username: u.username,
    email: u.email,
    role: u.role ?? "operateur",
    active: (u.actif ?? u.active) !== false
  });
  const normSettings = (r) => ({
    limit: num(r.limite_vitesse_kmh) ?? DEFAULTS.limit,
    reference: r.vitesse_reference === "gnss" ? "gnss" : r.vitesse_reference === "can" ? "can" : DEFAULTS.reference,
    telemInterval: num(r.frequence_envoi_s) ?? 30,
    sdInterval: num(r.intervalle_sd_s) ?? 5,
    stopSleep: num(r.delai_arret_s) ?? 60,
    fraudDiffPct: num(r.seuil_ecart_hall_gps_pct) ?? 20,
    offline: num(r.hors_ligne_apres_s) ?? DEFAULTS.offline,
    tolerance: num(r.tolerance_kmh) ?? DEFAULTS.tolerance,
    refresh: num(r.actualisation_s) ?? DEFAULTS.refresh,
    mqttBroker: (r.mqtt_broker || "broker.hivemq.com").trim(),
    mqttPort: num(r.mqtt_port) ?? 1883,
    mqttTopicPrefix: (r.mqtt_topic_prefix || "bajaj").trim().replace(/^\/+|\/+$/g, "") || "bajaj"
  });
  const modeQs = (mode, prefix = "?") => (mode === "sim" ? `${prefix}mode=sim` : "");

  const normVehicle = (r) => {
    if (typeof r === "string") {
      return {
        id: r, name: r, plate: "", driver: "", maxSpeed: 50, preAlertSpeed: 45,
        status: "offline", key: null, id_boitier: r, imei: r, numero_sim: "",
        diametre_pneu_mm: 410, nb_aimants: 4, circonference_m: 1.2881,
        resolution_spatiale_m: 0.32201, facteur_kmh: 1.1592, config_sync_status: "pending"
      };
    }
    const id = r.id_vehicule ?? r.device_id ?? r.id;
    const vmax = num(r.vitesse_max_kmh ?? r.speed_limit ?? r.maxSpeed);
    return {
      id,
      name: r.nom ?? r.name ?? id,
      plate: r.plaque ?? r.plate ?? "",
      driver: r.conducteur ?? r.driver ?? "",
      maxSpeed: vmax,
      preAlertSpeed: num(r.vitesse_prealerte_kmh) ?? (vmax != null ? Math.max(0, vmax - 5) : 45),
      status: r.status ?? "offline",
      imei: r.imei ?? r.id_boitier ?? id ?? "",
      id_boitier: r.id_boitier ?? r.imei ?? id ?? "",
      numero_sim: r.numero_sim ?? "",
      diametre_pneu_mm: num(r.diametre_pneu_mm) ?? 410,
      nb_aimants: num(r.nb_aimants) ?? 4,
      circonference_m: num(r.circonference_m) ?? 1.2881,
      resolution_spatiale_m: num(r.resolution_spatiale_m) ?? 0.32201,
      facteur_kmh: num(r.facteur_kmh) ?? 1.1592,
      config_sync_status: r.config_sync_status ?? "pending",
      last_config_sync_at: r.last_config_sync_at ?? null,
      mode: r.mode ?? "prod",
      key: r.cle_api ?? r.key ?? null
    };
  };
  const vehicleBody = (d) => ({
    nom: d.name,
    plaque: d.plate || null,
    conducteur: d.driver || null,
    vitesse_max_kmh: d.maxSpeed,
    imei: d.id_boitier || d.imei || null,
    id_boitier: d.id_boitier || d.imei || null,
    numero_sim: d.numero_sim != null ? String(d.numero_sim).trim() : "",
    diametre_pneu_mm: d.diametre_pneu_mm != null ? Number(d.diametre_pneu_mm) : 410,
    nb_aimants: d.nb_aimants != null ? Number(d.nb_aimants) : 4
  });

  const real = {
    login: (username, password) => http("POST", "/api/v1/auth/login", { username, password }),
    forgotPassword: (username) => http("POST", "/api/v1/auth/forgot-password", { username }),
    getResetStatus: (token) => http("GET", "/api/auth/reset-status?token=" + encodeURIComponent(token || "")),
    resetPassword: (token, password, confirm_password) => http("POST", "/api/v1/auth/reset-password", { token, password, confirm_password }),

    async listResetRequests() {
      return await http("GET", "/api/v1/admin/reset-requests");
    },
    async approveResetRequest(token) {
      return await http("POST", "/api/v1/admin/reset-requests/" + encodeURIComponent(token) + "/approve", {});
    },
    async rejectResetRequest(token) {
      return await http("POST", "/api/v1/admin/reset-requests/" + encodeURIComponent(token) + "/reject", {});
    },
    async getSmtpConfig() {
      return await http("GET", "/api/v1/admin/smtp");
    },
    async saveSmtpConfig(cfg) {
      return await http("PUT", "/api/v1/admin/smtp", cfg);
    },
    async testSmtpEmail(toEmail) {
      return await http("POST", "/api/v1/admin/smtp/test", toEmail ? { to: toEmail } : {});
    },

    async listUsers() {
      return (await http("GET", "/api/v1/admin/users")).map(normUser);
    },
    async createUser(d) {
      return normUser(await http("POST", "/api/v1/admin/users", { username: d.username, email: d.email, password: d.password, role: d.role }));
    },
    async updateUser(id, patch) {
      const body = {};
      if (patch.role !== undefined) body.role = patch.role;
      if (patch.active !== undefined) body.actif = patch.active;
      if (patch.email !== undefined) body.email = patch.email;
      return normUser(await http("PATCH", "/api/v1/admin/users/" + encodeURIComponent(id), body));
    },
    async deleteUser(id) { await http("DELETE", "/api/v1/admin/users/" + encodeURIComponent(id)); },

    async createVehicle(d, mode = "prod") {
      return normVehicle(Object.assign({ id_vehicule: d.id }, await http("POST", "/api/v1/admin/vehicles" + modeQs(mode), Object.assign({ id_vehicule: d.id, mode }, vehicleBody(d)))));
    },
    async registerVehicle(d, mode = "prod") {
      return normVehicle(await http("POST", "/api/v1/vehicles" + modeQs(mode), {
        device_id: d.device_id,
        id_boitier: d.id_boitier || d.device_id,
        nom: d.name || d.nom || undefined,
        plate: d.plate || "",
        driver: d.driver || "",
        numero_sim: d.numero_sim || "",
        diametre_pneu_mm: d.diametre_pneu_mm != null ? Number(d.diametre_pneu_mm) : 410,
        nb_aimants: d.nb_aimants != null ? Number(d.nb_aimants) : 4,
        speed_limit: d.speed_limit != null ? Number(d.speed_limit) : 50.0,
        status: d.status || "offline",
        mode
      }));
    },
    async updateVehicle(id, d, mode = "prod") {
      return normVehicle(Object.assign({ id_vehicule: id }, await http("PATCH", "/api/v1/admin/vehicles/" + encodeURIComponent(id) + modeQs(mode), Object.assign({ mode }, vehicleBody(d)))));
    },
    async syncVehicleConfig(id, mode = "prod") {
      return await http("POST", "/api/v1/vehicles/" + encodeURIComponent(id) + "/sync-config" + modeQs(mode), { mode });
    },
    async deleteVehicle(id, mode = "prod") { await http("DELETE", "/api/v1/admin/vehicles/" + encodeURIComponent(id) + modeQs(mode)); },
    async removeVehicle(id, mode = "prod") { await http("DELETE", "/api/v1/vehicles/" + encodeURIComponent(id) + modeQs(mode)); },
    async regenerateKey(id, mode = "prod") {
      const r = await http("POST", "/api/v1/admin/vehicles/" + encodeURIComponent(id) + "/regenerate-key" + modeQs(mode), { mode });
      return { id, key: r.cle_api ?? r.key ?? null };
    },

    async getSettings(mode = "prod") { return normSettings(await http("GET", "/api/v1/settings" + modeQs(mode))); },
    async saveSettings(s, mode = "prod") {
      const payload = {
        mode,
        hors_ligne_apres_s: s.offline,
        actualisation_s: s.refresh,
        frequence_envoi_s: s.telemInterval != null ? Number(s.telemInterval) : 30,
        intervalle_sd_s: s.sdInterval != null ? Number(s.sdInterval) : 5,
        delai_arret_s: s.stopSleep != null ? Number(s.stopSleep) : 60,
        seuil_ecart_hall_gps_pct: s.fraudDiffPct != null ? Number(s.fraudDiffPct) : 20,
        mqtt_broker: s.mqttBroker || "broker.hivemq.com",
        mqtt_port: Number(s.mqttPort || 1883),
        mqtt_topic_prefix: (s.mqttTopicPrefix || "bajaj").trim().replace(/^\/+|\/+$/g, "") || "bajaj"
      };
      if (s.limit != null) payload.limite_vitesse_kmh = s.limit;
      if (s.reference != null) payload.vitesse_reference = s.reference;
      if (s.tolerance != null) payload.tolerance_kmh = s.tolerance;
      return normSettings(await http("PUT", "/api/v1/settings" + modeQs(mode), payload));
    },

    async getVehicles(mode = "prod") {
      const list = await http("GET", "/api/v1/vehicles" + modeQs(mode));
      return list.map(normVehicle);
    },
    async getLive(mode = "prod") {
      return (await http("GET", "/api/v1/vehicles/live" + modeQs(mode))).map(normLive);
    },
    async getTrack(id, date, startTime, endTime, mode = "prod") {
      const params = ["date=" + encodeURIComponent(date || "")];
      if (startTime) params.push("start_time=" + encodeURIComponent(startTime));
      if (endTime) params.push("end_time=" + encodeURIComponent(endTime));
      if (mode === "sim") params.push("mode=sim");
      const rows = await http("GET", "/api/v1/vehicles/" + encodeURIComponent(id) + "/track?" + params.join("&"));
      return rows.map(normPoint);
    },
    async getInfractions(id, date, startTime, endTime, mode = "prod") {
      const params = [];
      if (id) params.push("vehicle_id=" + encodeURIComponent(id));
      if (date) params.push("date=" + encodeURIComponent(date));
      if (startTime) params.push("start_time=" + encodeURIComponent(startTime));
      if (endTime) params.push("end_time=" + encodeURIComponent(endTime));
      if (mode === "sim") params.push("mode=sim");
      const q = params.length ? ("?" + params.join("&")) : "";
      const rows = await http("GET", "/api/v1/infractions" + q);
      return rows.map(normInfraction).sort((a, b) => a.t - b.t);
    },
    async selectSimulationVehicle(vehicleId) {
      return await http("POST", "/api/v1/simulation/select", { vehicle_id: vehicleId });
    },
    async getSimulationStatus() {
      return await http("GET", "/api/v1/simulation/status");
    },
    async getSimulationFrames(limit = 40) {
      return await http("GET", "/api/v1/simulation/frames?limit=" + encodeURIComponent(limit));
    },
    async clearSimulationData() {
      return await http("POST", "/api/v1/simulation/clear", {});
    },
    async sendSimulationLocation(lat, lng, deviceId, mode = "prod") {
      return await http("POST", "/api/v1/simulation/location", {
        latitude: lat,
        longitude: lng,
        device_id: deviceId || null,
        mode
      });
    },
    async sendTelemetry(payload, mode = "sim") {
      return await http("POST", "/api/v1/telemetry" + modeQs(mode), Object.assign({ mode }, payload));
    },
    async control(payload) {
      return await http("POST", "/api/v1/control", payload);
    },
    async resetMission(deviceId, mode = "prod") {
      return await http("POST", "/api/v1/simulation/reset_mission", { device_id: deviceId || "BAJAJ-OBU-01", mode });
    }
  };

  /* ==========================================================
     2. SIMULATEUR (mode démo)
     ========================================================== */

  /* ----- Comptes de démonstration (mots de passe en clair : démo uniquement) ----- */
  const USERS_KEY = "vigie_mock_users";
  const RESET_KEY = "vigie_mock_reset";

  function users() {
    let list = null;
    try {
      const u = JSON.parse(localStorage.getItem(USERS_KEY));
      if (Array.isArray(u)) list = u;
    } catch (e) { /* valeur par défaut */ }
    if (!list) list = [{ username: "admin", email: "admin@vigie.local", password: "admin123" }];
    return list.map((u) => Object.assign({ role: u.username === "admin" ? "admin" : "operateur", active: true }, u));
  }
  const publicUser = (u) => ({ id: u.username, username: u.username, email: u.email, role: u.role, active: u.active });
  const isLastAdmin = (list, u) => u.role === "admin" && u.active && list.filter((x) => x.role === "admin" && x.active).length <= 1;
  const saveUsers = (u) => localStorage.setItem(USERS_KEY, JSON.stringify(u));
  const findUser = (name) => users().find((u) => u.username.toLowerCase() === String(name).trim().toLowerCase());
  const sessionFor = (u) => ({ token: "demo-" + Date.now(), user: { username: u.username, email: u.email, role: u.role } });

  /* ----- Trajets neutres (mode démo local uniquement, sans coordonnées géographiques fixes) ----- */
  const ROUTES = {
    BUS_01: { name: "Bus 01", mode: "loop", pts: [[0, 0], [0.003, 0.002], [0.005, -0.001], [0.002, -0.004]] },
    BUS_02: { name: "Bus 02", mode: "pingpong", pts: [[0, 0], [-0.004, -0.003], [-0.007, -0.006]] },
    BUS_03: { name: "Bus 03", mode: "pingpong", pts: [[0, 0], [0.002, 0.004], [0.004, 0.008]] }
  };

  const VEH_KEY = "vigie_mock_vehicles";
  const SETTINGS_KEY = "vigie_mock_settings";
  function vehicles() {
    try {
      const v = JSON.parse(localStorage.getItem(VEH_KEY));
      if (Array.isArray(v)) return v;
    } catch (e) { /* valeur par défaut */ }
    return Object.keys(ROUTES).map((id) => ({ id, name: ROUTES[id].name, plate: "", driver: "", maxSpeed: null }));
  }
  const cleanVehicle = (v) => ({ id: v.id, name: v.name, plate: v.plate || "", driver: v.driver || "", maxSpeed: v.maxSpeed == null ? null : Number(v.maxSpeed) });
  const saveVehicles = (v) => localStorage.setItem(VEH_KEY, JSON.stringify(v));
  // Un véhicule ajouté en démo emprunte l'un des trajets existants.
  const routeFor = (id) => ROUTES[id] || ROUTES[Object.keys(ROUTES)[hash(id) % Object.keys(ROUTES).length]];
  const newKey = () => "vg_" + Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const simFor = (id) => sim[id] || (sim[id] = { s: hash(id) % 2000, v: 40, target: 42, until: 0 });
  function storedSettings() {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch (e) { return {}; }
  }

  function metres(a, b) {
    const R = 6371000, k = Math.PI / 180;
    const dLat = (b[0] - a[0]) * k;
    const dLng = (b[1] - a[1]) * k * Math.cos(((a[0] + b[0]) / 2) * k);
    return R * Math.hypot(dLat, dLng);
  }

  Object.values(ROUTES).forEach((r) => {
    if (r.mode === "loop") r.pts = r.pts.concat([r.pts[0]]);
    r.cum = [0];
    for (let i = 1; i < r.pts.length; i++) r.cum.push(r.cum[i - 1] + metres(r.pts[i - 1], r.pts[i]));
    r.length = r.cum[r.cum.length - 1];
  });

  function positionAt(r, s) {
    let d;
    if (r.mode === "loop") {
      d = ((s % r.length) + r.length) % r.length;
    } else {
      const m = ((s % (2 * r.length)) + 2 * r.length) % (2 * r.length);
      d = m <= r.length ? m : 2 * r.length - m;
    }
    let i = 1;
    while (i < r.cum.length - 1 && r.cum[i] < d) i++;
    const f = (d - r.cum[i - 1]) / (r.cum[i] - r.cum[i - 1] || 1);
    return [
      r.pts[i - 1][0] + (r.pts[i][0] - r.pts[i - 1][0]) * f,
      r.pts[i - 1][1] + (r.pts[i][1] - r.pts[i - 1][1]) * f
    ];
  }

  /* ----- Direct : trois bus qui roulent, dont un qui force l'allure au début ----- */
  const sim = {};
  let lastTick = Date.now();
  Object.keys(ROUTES).forEach((id, i) => {
    sim[id] = { s: 150 + i * 500, v: 38 + i * 4, target: 42, until: 0 };
  });
  sim.BUS_02.v = 60;
  sim.BUS_02.target = 74;
  sim.BUS_02.until = Date.now() + 14000;

  function tickSim() {
    const now = Date.now();
    const raw = Math.floor((now - lastTick) / 1000);
    if (raw < 1) return;
    lastTick += raw * 1000;
    const steps = Math.min(raw, 30);
    for (let n = 0; n < steps; n++) {
      for (const id in sim) {
        const b = sim[id];
        if (lastTick >= b.until) {
          const rush = Math.random() < 0.25;
          b.target = rush ? 66 + Math.random() * 20 : 28 + Math.random() * 26;
          b.until = lastTick + (rush ? 7000 + Math.random() * 8000 : 10000 + Math.random() * 16000);
        }
        b.v = Math.max(0, b.v + (b.target - b.v) * 0.22 + (Math.random() - 0.5) * 1.4);
        b.s += (b.v / 3.6) * C.MOCK_TIME_SCALE;
      }
    }
  }

  /* ----- Historique : journée reconstituée de façon reproductible ----- */
  function hash(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    return h >>> 0;
  }
  function rng(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const dayCache = new Map();

  function buildDay(id, date) {
    const veh = vehicles().find((v) => v.id === id);
    const limit = veh && veh.maxSpeed != null ? Number(veh.maxSpeed) : C.SPEED_LIMIT_KMH;
    const trigger = limit + (C.TOLERANCE_KMH || 0);
    const key = id + "|" + date;                       // graine : le trajet ne change pas avec la limite
    const cacheKey = key + "|" + limit + "|" + (C.TOLERANCE_KMH || 0);
    if (dayCache.has(cacheKey)) return dayCache.get(cacheKey);

    const route = routeFor(id);
    const rnd = rng(hash(key));
    const start = new Date(date + "T06:00:00").getTime();
    const end = Math.min(new Date(date + "T18:00:00").getTime(), Date.now());
    const STEP = 10000;
    const points = [];
    let s = rnd() * route.length, v = 30, target = 40, until = 0;

    for (let t = start; t <= end; t += STEP) {
      if (t >= until) {
        const rush = rnd() < 0.05;
        target = rush ? 64 + rnd() * 20 : 22 + rnd() * 32;
        until = t + (rush ? 20000 + rnd() * 40000 : 40000 + rnd() * 120000);
      }
      v = Math.max(0, v + (target - v) * 0.35 + (rnd() - 0.5) * 3);
      s += (v / 3.6) * (STEP / 1000);
      const pos = positionAt(route, s);
      points.push({ t, lat: pos[0], lng: pos[1], can: v, gnss: Math.max(0, v * 0.985 + (rnd() - 0.5) * 1.6) });
    }

    // Un excès = une suite de points au-dessus de la limite ; on garde le plus rapide.
    const infractions = [];
    let peak = null;
    const close = () => {
      if (!peak) return;
      const deferred = rnd() < 0.3; // enregistré hors réseau, envoyé plus tard
      const slow = rnd() < 0.15;    // réseau dégradé mais en temps réel
      const latency = deferred ? 30000 + rnd() * 900000 : slow ? 1800 + rnd() * 2400 : 180 + rnd() * 1300;
      infractions.push({
        id: key + "|" + peak.t,
        vehicle: id,
        t: peak.t,
        tr: Math.round(peak.t + latency),
        speed: peak.can,
        limit,
        lat: peak.lat,
        lng: peak.lng,
        deferred,
        latency: Math.round(latency)
      });
      peak = null;
    };
    points.forEach((p) => {
      if (p.can > trigger) { if (!peak || p.can > peak.can) peak = p; }
      else close();
    });
    close();

    const day = { points, infractions };
    dayCache.set(cacheKey, day);
    return day;
  }

  const mock = {
    async login(username, password) {
      await wait(350);
      const u = findUser(username);
      if (!u || u.password !== password) fail("Nom ou mot de passe incorrect.", 401);
      if (!u.active) fail("Ce compte est désactivé. Contactez un administrateur.", 403);
      return sessionFor(u);
    },
    async forgotPassword(username) {
      await wait(450);
      if (!findUser(username)) fail("Aucun compte ne porte ce nom.", 404);
      const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem(RESET_KEY, JSON.stringify({ token, username: findUser(username).username }));
      return { message: "Lien de réinitialisation envoyé.", demoToken: token };
    },
    async resetPassword(token, password) {
      await wait(450);
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(RESET_KEY)); } catch (e) { /* invalide */ }
      if (!saved || saved.token !== token) fail("Ce lien n'est plus valide. Refaites une demande.", 400);
      saveUsers(users().map((u) => (u.username === saved.username ? Object.assign({}, u, { password }) : u)));
      localStorage.removeItem(RESET_KEY);
      return { message: "Mot de passe modifié." };
    },

    async listUsers() { await wait(150); return users().map(publicUser); },
    async createUser(d) {
      await wait(300);
      if (findUser(d.username)) fail("Ce nom est déjà utilisé.", 409);
      const u = { username: d.username.trim(), email: d.email.trim(), password: d.password, role: d.role === "admin" ? "admin" : "operateur", active: true };
      saveUsers(users().concat([u]));
      return publicUser(u);
    },
    async updateUser(id, patch) {
      await wait(150);
      const list = users();
      const u = list.find((x) => x.username === id);
      if (!u) fail("Utilisateur introuvable.", 404);
      const demotes = (patch.role && patch.role !== "admin") || patch.active === false;
      if (demotes && isLastAdmin(list, u)) fail("Il doit rester au moins un administrateur actif.", 409);
      if (patch.role) u.role = patch.role === "admin" ? "admin" : "operateur";
      if (typeof patch.active === "boolean") u.active = patch.active;
      saveUsers(list);
      return publicUser(u);
    },
    async deleteUser(id) {
      await wait(150);
      const list = users();
      const u = list.find((x) => x.username === id);
      if (!u) fail("Utilisateur introuvable.", 404);
      if (isLastAdmin(list, u)) fail("Il doit rester au moins un administrateur actif.", 409);
      saveUsers(list.filter((x) => x !== u));
    },

    async createVehicle(d) {
      await wait(250);
      const list = vehicles();
      if (list.some((v) => v.id.toLowerCase() === d.id.toLowerCase())) fail("Cet identifiant existe déjà.", 409);
      const v = cleanVehicle(d);
      saveVehicles(list.concat([v]));
      return Object.assign({}, v, { key: newKey() });
    },
    async updateVehicle(id, d) {
      await wait(150);
      const v = cleanVehicle(Object.assign({}, d, { id }));
      saveVehicles(vehicles().map((x) => (x.id === id ? v : x)));
      return Object.assign({}, v, { key: null });
    },
    async deleteVehicle(id) {
      await wait(150);
      saveVehicles(vehicles().filter((v) => v.id !== id));
      delete sim[id];
    },
    async regenerateKey(id) { await wait(150); return { id, key: newKey() }; },

    async getSettings() { return Object.assign({}, DEFAULTS, storedSettings()); },
    async saveSettings(s) {
      await wait(200);
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
      dayCache.clear();
      return s;
    },

    async getVehicles() {
      return vehicles().map(cleanVehicle);
    },
    async getLive() {
      tickSim();
      return vehicles().map((veh) => {
        const id = veh.id;
        const b = simFor(id);
        const pos = positionAt(routeFor(id), b.s);
        return {
          id,
          name: veh.name,
          lat: pos[0],
          lng: pos[1],
          can: b.v,
          gnss: Math.max(0, b.v * 0.985 + (Math.random() - 0.5) * 1.6),
          plate: veh.plate || "",
          limit: veh.maxSpeed == null ? null : Number(veh.maxSpeed),
          t: Date.now()
        };
      });
    },
    async getTrack(id, date) {
      await wait(250);
      return buildDay(id, date).points;
    },
    async getInfractions(id, date) {
      await wait(250);
      return buildDay(id, date).infractions;
    }
  };

  const impl = C.MOCK ? mock : real;

  function applySettings(s) {
    C.SPEED_LIMIT_KMH = s.limit;
    C.REFERENCE_SPEED = s.reference;
    C.OFFLINE_AFTER_S = s.offline;
    C.TOLERANCE_KMH = s.tolerance;
    C.LIVE_POLL_MS = Math.max(1, s.refresh) * 1000;
  }

  window.Session = Session;
  window.Api = Object.assign({}, impl, {
    // Charge les réglages du serveur (limite, vitesse de référence…) dans la configuration.
    async loadSettings() {
      try { applySettings(await impl.getSettings()); } catch (e) { /* on garde config.js */ }
    },
    async saveSettings(s) {
      const saved = await impl.saveSettings(s);
      applySettings(saved);
      return saved;
    }
  });
})();
