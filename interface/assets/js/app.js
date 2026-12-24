/* ==========================================================
   OBU Monitor — Logique Applicative Complète & UI/UX Lovable
   ========================================================== */
(function () {
  "use strict";

  const C = window.APP_CONFIG || {};
  const Api = window.Api;
  const Session = window.Session;

  // Redirection si non authentifié
  if (!Session || !Session.token) {
    location.replace("./login.html");
    return;
  }

  // Initialisation dès chargement
  document.addEventListener("DOMContentLoaded", () => {
    if (Api && Api.loadSettings) {
      Api.loadSettings().then(initApp).catch(() => initApp());
    } else {
      initApp();
    }
  });

  function initApp() {
    const $ = (sel, root) => (root || document).querySelector(sel);
    const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

    const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const pad = (n) => String(n).padStart(2, "0");
    const int = (n) => (n == null || isNaN(n) ? "—" : String(Math.round(n)));
    const fmtDec = (n, d = 1) => (n == null || isNaN(n) ? "—" : Number(n).toFixed(d).replace(".", ","));
    const fmtTime = (t) => t ? new Date(t).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }) : "—";
    const fmtTimeSec = (t) => t ? new Date(t).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—";

    function fmtLatency(ms) {
      if (ms == null || isNaN(ms)) return "—";
      if (ms < 1000) return Math.round(ms) + " ms";
      if (ms < 60000) return (ms / 1000).toFixed(1).replace(".", ",") + " s";
      const total = Math.round(ms / 1000);
      return Math.floor(total / 60) + " min " + pad(total % 60) + " s";
    }

    /* ---------------- 1. Données Modèles & Flotte (100 % vierge par défaut) ---------------- */
    const DEFAULT_BAJAJ_FLEET = [];
    const DEFAULT_ALERTS = [];
    const DEFAULT_MISSIONS = [];

    function purgeStaleFleetCache() {
      const explicitKeys = [
        "vigie_mock_vehicles",
        "vigie_mock_settings",
        "vigie_mock_tracks",
        "vigie_mock_infractions",
        "obu_fleet_cache",
        "fleet_cache"
      ];
      [window.localStorage, window.sessionStorage].forEach((store) => {
        if (!store) return;
        explicitKeys.forEach((k) => {
          try { store.removeItem(k); } catch (e) {}
        });
        try {
          const toDelete = [];
          for (let i = 0; i < store.length; i++) {
            const k = store.key(i);
            if (!k) continue;
            if (k === "vigie_token" || k === "vigie_user" || k === "vigie_mock_users" || k === "vigie_mock_reset") continue;
            if (/mock|demo|fleet|bajaj|track|infraction/i.test(k) && !/token|user|session|auth/i.test(k)) {
              toDelete.push(k);
            }
          }
          toDelete.forEach((k) => store.removeItem(k));
        } catch (e) {}
      });
    }
    purgeStaleFleetCache();

    // État local de la flotte et géolocalisation navigateur
    let fleetVehicles = [];
    let registeredVehicles = [];
    let selectedVehicleId = null;
    let userPickedVehicle = false;
    let autoSelectedLiveOnce = false;
    let speedLimit = C.SPEED_LIMIT_KMH || 50;
    let alertsList = [...DEFAULT_ALERTS];
    let liveTrackSeries = [];
    let currentSimStatus = null;

    const userGeo = {
      lat: null,
      lng: null,
      accuracy: null,
      status: "pending",
      lastSentAt: 0,
      lastSentLat: null,
      lastSentLng: null
    };
    let mapCenteredOnGeo = false;
    let mapCenteredOnHw = false;

    const todayISO = () => {
      const d = new Date();
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    };

    try {
      const nowDate = new Date();
      const dateFr = nowDate.toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });
      if ($("#dashTodayDate")) $("#dashTodayDate").textContent = dateFr;
      if ($("#dashSpeedChartSubtitle")) $("#dashSpeedChartSubtitle").textContent = `${dateFr} · Vitesse mesurée en km/h`;
    } catch (e) {}

    /* ---------------- 2. Utilisateur & Session ---------------- */
    const user = Session.user || { username: "Exploitant", role: "operateur" };
    const userInitial = (user.username || "EX").substring(0, 2).toUpperCase();
    
    if ($("#userName")) $("#userName").textContent = user.username || "Espace exploitant";
    if ($("#userRole")) $("#userRole").textContent = user.role === "admin" ? "Administrateur" : "Visiteur / Exploitant";
    if ($("#sidebarUserAvatar")) $("#sidebarUserAvatar").textContent = userInitial;
    if ($("#topbarAvatar")) $("#topbarAvatar").textContent = userInitial;

    const isAdmin = user.role === "admin";
    if ($("#adminNavWrap")) {
      $("#adminNavWrap").style.display = isAdmin ? "" : "none";
    }
    if ($("#adminUsersLink")) {
      $("#adminUsersLink").style.display = isAdmin ? "flex" : "none";
    }
    if ($("#adminLink")) {
      $("#adminLink").style.display = isAdmin ? "flex" : "none";
      $("#adminLink").hidden = !isAdmin;
    }

    $("#logout").addEventListener("click", () => {
      Session.clear();
      location.replace("./login.html");
    });

    /* ---------------- 3. Navigation par Vues ---------------- */
    const views = {
      dashboard: $("#view-dashboard"),
      map: $("#view-map"),
      vehicles: $("#view-vehicles"),
      trips: $("#view-trips"),
      alerts: $("#view-alerts"),
      missions: $("#view-missions"),
      users: $("#view-users"),
      settings: $("#view-settings")
    };

    const breadcrumbs = {
      dashboard: "Tableau de bord",
      map: "Carte en direct",
      vehicles: "Ma flotte",
      trips: "Historique des trajets",
      alerts: "Journal des alertes",
      missions: "Gestion des missions",
      users: "Comptes utilisateurs",
      settings: "Paramètres"
    };

    function switchView(viewName) {
      if (!views[viewName]) return;

      // Met à jour les liens de navigation
      $$(".side-link").forEach((link) => {
        link.classList.toggle("active", link.dataset.view === viewName);
      });

      // Affiche la vue cible
      Object.keys(views).forEach((k) => {
        if (views[k]) {
          views[k].classList.toggle("is-active", k === viewName);
        }
      });

      // Met à jour le fil d'Ariane
      if ($("#topbarBreadcrumb")) {
        $("#topbarBreadcrumb").textContent = breadcrumbs[viewName] || "Tableau de bord";
      }

      // Ferme la sidebar sur mobile
      $("#appSidebar").classList.remove("open");
      $("#sidebarOverlay").classList.remove("active");

      // Actions spécifiques lors du basculement
      if (viewName === "dashboard") {
        if (dashMap) setTimeout(() => dashMap.invalidateSize(), 150);
        drawSpeedTrend();
      } else if (viewName === "map") {
        if (liveMap) setTimeout(() => liveMap.invalidateSize(), 150);
        updateMapSelectedVehicle();
      } else if (viewName === "trips") {
        initHistory();
      } else if (viewName === "users" && isAdmin) {
        loadUsersTable();
      } else if (viewName === "settings") {
        loadSettingsForm();
      }

      window.scrollTo({ top: 0, behavior: "smooth" });
    }

    // Clics sur les liens de navigation
    $$(".side-link[data-view]").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    const initialHashView = (location.hash || "").replace(/^#/, "");
    if (initialHashView && views[initialHashView]) {
      if ((initialHashView === "users" || initialHashView === "missions" || initialHashView === "settings") && !isAdmin) {
        switchView("dashboard");
      } else {
        switchView(initialHashView);
      }
    }

    // Boutons de raccourci (ex: "Ouvrir la carte", "Tout voir")
    $$("[data-nav]").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.nav));
    });

    // Mobile sidebar toggle
    if ($("#sidebarToggle")) {
      $("#sidebarToggle").addEventListener("click", () => {
        $("#appSidebar").classList.add("open");
        $("#sidebarOverlay").classList.add("active");
      });
    }
    if ($("#sidebarCloseBtn")) {
      $("#sidebarCloseBtn").addEventListener("click", () => {
        $("#appSidebar").classList.remove("open");
        $("#sidebarOverlay").classList.remove("active");
      });
    }
    if ($("#sidebarOverlay")) {
      $("#sidebarOverlay").addEventListener("click", () => {
        $("#appSidebar").classList.remove("open");
        $("#sidebarOverlay").classList.remove("active");
      });
    }

    /* ---------------- 4. Cartes Leaflet & Géolocalisation ---------------- */
    const TILE_URL = C.TILE_URL || "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
    const INITIAL_WORLD_CENTER = [0, 0];
    const INITIAL_WORLD_ZOOM = 2;
    const GEO_ZOOM = C.MAP_ZOOM || 15;

    function createLeafletMap(containerId) {
      const el = document.getElementById(containerId);
      if (!el || typeof L === "undefined") return null;

      const initCenter = (userGeo.lat != null && userGeo.lng != null) ? [userGeo.lat, userGeo.lng] : INITIAL_WORLD_CENTER;
      const initZoom = (userGeo.lat != null && userGeo.lng != null) ? GEO_ZOOM : INITIAL_WORLD_ZOOM;

      const map = L.map(el, {
        zoomControl: true,
        scrollWheelZoom: true
      }).setView(initCenter, initZoom);

      L.tileLayer(TILE_URL, {
        attribution: '&copy; <a href="https://openstreetmap.org/copyright">OpenStreetMap</a>',
        maxZoom: 19
      }).addTo(map);

      return map;
    }

    const dashMap = createLeafletMap("dashMap");
    const liveMap = createLeafletMap("liveMap");
    const dashMarkers = new Map();
    const liveMarkers = new Map();

    const formatCoords = (lat, lng) => (lat != null && lng != null) ? `${Number(lat).toFixed(4)}, ${Number(lng).toFixed(4)}` : "En attente GPS";

    function updateLocationLabels() {
      const selVeh = fleetVehicles.find(v => v.id === selectedVehicleId) || fleetVehicles[0];
      const activeHw = fleetVehicles.find(v => v.gps_hardware && v.latitude != null && v.longitude != null);
      let label = "Géolocalisation en attente…";
      if (selVeh && selVeh.latitude != null && selVeh.longitude != null) {
        label = selVeh.gps_hardware
          ? `${Number(selVeh.latitude).toFixed(4)}, ${Number(selVeh.longitude).toFixed(4)} (NEO-6M)`
          : `${Number(selVeh.latitude).toFixed(4)}, ${Number(selVeh.longitude).toFixed(4)}`;
      } else if (activeHw) {
        label = `${activeHw.latitude.toFixed(4)}, ${activeHw.longitude.toFixed(4)} (NEO-6M)`;
      } else if (userGeo.lat != null && userGeo.lng != null) {
        label = `${userGeo.lat.toFixed(4)}, ${userGeo.lng.toFixed(4)}`;
      } else if (userGeo.status === "denied") {
        label = "Géolocalisation refusée";
      } else if (userGeo.status === "unsupported") {
        label = "Géolocalisation indisponible";
      }

      if ($("#dashMapLocationText")) $("#dashMapLocationText").textContent = label;
      if ($("#liveMapLocationText")) $("#liveMapLocationText").textContent = label;
      const headerEl = $("#headerLiveCoords");
      if (headerEl) {
        const hasFix = (selVeh && selVeh.latitude != null && selVeh.longitude != null) || !!activeHw || userGeo.lat != null;
        headerEl.textContent = hasFix ? `${label} · UTC+3` : "Position GPS dynamique · UTC+3";
      }
    }

    function haversineMeters(lat1, lng1, lat2, lng2) {
      const R = 6371000;
      const toRad = (deg) => (deg * Math.PI) / 180;
      const dLat = toRad(lat2 - lat1);
      const dLng = toRad(lng2 - lng1);
      const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
        Math.sin(dLng / 2) * Math.sin(dLng / 2);
      return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    function pushBrowserLocationToServer(lat, lng, force) {
      if (!Api || !Api.sendSimulationLocation || lat == null || lng == null) return;
      const now = Date.now();
      const movedFar = userGeo.lastSentLat == null || userGeo.lastSentLng == null ||
        haversineMeters(userGeo.lastSentLat, userGeo.lastSentLng, lat, lng) > 15;
      if (!force && !movedFar && (now - userGeo.lastSentAt) < 5000) return;
      userGeo.lastSentAt = now;
      userGeo.lastSentLat = lat;
      userGeo.lastSentLng = lng;
      Api.sendSimulationLocation(lat, lng, null, "prod").catch(() => {});
    }

    function initGeolocation() {
      updateLocationLabels();
      if (!("geolocation" in navigator)) {
        userGeo.status = "unsupported";
        updateLocationLabels();
        return;
      }

      navigator.geolocation.watchPosition(
        (pos) => {
          const { latitude, longitude, accuracy } = pos.coords;
          const isFirstFix = (userGeo.lat == null || userGeo.lng == null);
          const driftMeters = isFirstFix ? Infinity : haversineMeters(userGeo.lat, userGeo.lng, latitude, longitude);

          // Filtre anti-dérive statique : ignorer tout micro-déplacement <= 15 mètres
          if (!isFirstFix && driftMeters <= 15) {
            userGeo.accuracy = accuracy;
            return;
          }

          userGeo.lat = latitude;
          userGeo.lng = longitude;
          userGeo.accuracy = accuracy;
          userGeo.status = "ok";

          if (!mapCenteredOnGeo && !mapCenteredOnHw) {
            mapCenteredOnGeo = true;
            if (dashMap) dashMap.setView([latitude, longitude], GEO_ZOOM, { animate: true });
            if (liveMap) liveMap.setView([latitude, longitude], GEO_ZOOM, { animate: true });
          }

          // Associe la position navigateur filtrée aux véhicules simulés sans GPS matériel
          fleetVehicles.forEach((v) => {
            if (!v.gps_hardware && !v.is_demo) {
              v.latitude = latitude;
              v.longitude = longitude;
              v.gps_source = "browser";
            }
          });

          pushBrowserLocationToServer(latitude, longitude, true);
          updateLocationLabels();
          updateMapMarkers();
          renderFleetCards();
        },
        () => {
          userGeo.status = "denied";
          updateLocationLabels();
        },
        {
          enableHighAccuracy: true,
          maximumAge: 5000,
          timeout: 15000
        }
      );
    }

    const TRUCK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2"/><path d="M15 18H9"/><path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14"/><circle cx="17" cy="18" r="2"/><circle cx="7" cy="18" r="2"/></svg>';

    function getSpeedZone(spd, limitVal, etatVitesse, overspeedAlarm) {
      const lim = Number(limitVal || speedLimit || 50);
      const preLim = Math.max(0, lim - 5);
      const val = Number(spd || 0);
      const tag = String(etatVitesse || "").toUpperCase();
      if (overspeedAlarm === true || tag === "SURVITESSE") {
        return { key: "SURVITESSE", markerClass: "danger blink-alert", pillClass: "danger", color: "#ef4444", label: "Survitesse" };
      }
      if (tag === "PRE_ALERTE") {
        return { key: "PRE_ALERTE", markerClass: "prealert", pillClass: "prealert", color: "#f59e0b", label: "Pré-alerte : proche limite" };
      }
      if (tag === "NORMAL") {
        return { key: "NORMAL", markerClass: "", pillClass: "online", color: "#10b981", label: "Normal" };
      }
      if (val > lim) {
        return { key: "SURVITESSE", markerClass: "danger blink-alert", pillClass: "danger", color: "#ef4444", label: "Survitesse" };
      }
      if (val > preLim) {
        return { key: "PRE_ALERTE", markerClass: "prealert", pillClass: "prealert", color: "#f59e0b", label: "Pré-alerte : proche limite" };
      }
      return { key: "NORMAL", markerClass: "", pillClass: "online", color: "#10b981", label: "Normal" };
    }

    function formatMarkerPopupHtml(v, zone) {
      const statusText = v.etat === "offline" ? "Hors ligne" : zone.label;
      return `<strong>${esc(v.nom)}</strong> (${esc(v.id)})<br>Vitesse : <strong>${int(v.vitesse)} km/h</strong><br>État : <span style="color:${zone.color};font-weight:600;">${esc(statusText)}</span>`;
    }

    function formatMarkerTooltipText(v, zone) {
      const statusText = v.etat === "offline" ? "Hors ligne" : zone.label;
      return `${v.nom} · ${int(v.vitesse)} km/h · ${statusText}`;
    }

    function createVehicleMarker(v, isSelected) {
      const zone = getSpeedZone(v.vitesse, v.vitesse_max_kmh, v.etat_vitesse, v.overspeed_alarm);
      const stateClass = v.etat === "offline" ? "offline" : zone.markerClass;

      const icon = L.divIcon({
        className: "marker-shell",
        html: `
          <div class="map-marker ${stateClass}">
            ${TRUCK_SVG}
            <div class="map-marker-label">${esc(v.nom)} · ${int(v.vitesse)} km/h</div>
          </div>
        `,
        iconSize: [34, 34],
        iconAnchor: [17, 17]
      });

      return icon;
    }

    function syncMarkerLiveState(marker, pos, v, zone, isSelected) {
      marker.setLatLng(pos);
      marker.setZIndexOffset(isSelected ? 1500 : (v.is_demo ? 0 : 1000));

      const stateClass = v.etat === "offline" ? "offline" : zone.markerClass;
      const el = typeof marker.getElement === "function" ? marker.getElement() : null;
      const badge = el ? el.querySelector(".map-marker") : null;
      const label = el ? el.querySelector(".map-marker-label") : null;

      if (badge && label) {
        badge.className = stateClass ? `map-marker ${stateClass}` : "map-marker";
        label.textContent = `${v.nom} · ${int(v.vitesse)} km/h`;
      } else {
        marker.setIcon(createVehicleMarker(v, isSelected));
      }

      if (typeof marker.setTooltipContent === "function") {
        marker.setTooltipContent(formatMarkerTooltipText(v, zone));
      }
      if (typeof marker.setPopupContent === "function") {
        marker.setPopupContent(formatMarkerPopupHtml(v, zone));
      }
    }

    function updateMapMarkers() {
      const validIds = new Set();

      fleetVehicles.forEach((v) => {
        if (v.latitude == null || v.longitude == null) return;
        const pos = [Number(v.latitude), Number(v.longitude)];
        if (!Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return;
        validIds.add(v.id);

        const zone = getSpeedZone(v.vitesse, v.vitesse_max_kmh, v.etat_vitesse, v.overspeed_alarm);
        const isSel = (v.id === selectedVehicleId);

        // Mise à jour continue sur la carte Dashboard (y compris si lat/lon inchangés)
        if (dashMap) {
          let m = dashMarkers.get(v.id);
          if (!m) {
            const icon = createVehicleMarker(v, isSel);
            m = L.marker(pos, { icon, zIndexOffset: isSel ? 1500 : (v.is_demo ? 0 : 1000) })
              .bindTooltip(formatMarkerTooltipText(v, zone), { direction: "top", offset: [0, -16] })
              .bindPopup(formatMarkerPopupHtml(v, zone))
              .addTo(dashMap);
            m.on("click", () => {
              selectVehicleFromMap(v.id);
              m.openPopup();
            });
            dashMarkers.set(v.id, m);
          } else {
            syncMarkerLiveState(m, pos, v, zone, isSel);
          }
        }

        // Mise à jour continue sur la carte Live (y compris si lat/lon inchangés)
        if (liveMap) {
          let lm = liveMarkers.get(v.id);
          if (!lm) {
            const icon = createVehicleMarker(v, isSel);
            lm = L.marker(pos, { icon, zIndexOffset: isSel ? 1500 : (v.is_demo ? 0 : 1000) })
              .bindTooltip(formatMarkerTooltipText(v, zone), { direction: "top", offset: [0, -16] })
              .bindPopup(formatMarkerPopupHtml(v, zone))
              .addTo(liveMap);
            lm.on("click", () => {
              selectVehicleFromMap(v.id);
              lm.openPopup();
            });
            liveMarkers.set(v.id, lm);
          } else {
            syncMarkerLiveState(lm, pos, v, zone, isSel);
          }
        }
      });

      // Suppression des marqueurs des boîtiers supprimés ou sans coordonnées
      if (dashMap) {
        for (const [id, marker] of dashMarkers.entries()) {
          if (!validIds.has(id)) {
            dashMap.removeLayer(marker);
            dashMarkers.delete(id);
          }
        }
      }
      if (liveMap) {
        for (const [id, marker] of liveMarkers.entries()) {
          if (!validIds.has(id)) {
            liveMap.removeLayer(marker);
            liveMarkers.delete(id);
          }
        }
      }
    }

    let serverReachable = false;
    let latestExportHistory = { vehicle_id: null, date: null, points: [] };

    function selectVehicleFromMap(vid) {
      if (!vid) return;
      selectedVehicleId = vid;
      userPickedVehicle = true;
      if ($("#mapVehicleSelect")) $("#mapVehicleSelect").value = vid;
      if ($("#dashChartVehicleSelect")) $("#dashChartVehicleSelect").value = vid;
      if ($("#missionVehicleSelect")) $("#missionVehicleSelect").value = vid;
      if ($("#histVehicle")) $("#histVehicle").value = vid;
      syncSelectedVehicleTrack(vid);
      renderAll();
      drawSpeedTrend();
    }

    function focusVehicleOnLiveMap(vid) {
      if (!vid) return;
      selectVehicleFromMap(vid);
      switchView("map");
      setTimeout(() => {
        const target = fleetVehicles.find(v => v.id === vid);
        if (target && liveMap && target.latitude != null && target.longitude != null) {
          liveMap.flyTo([Number(target.latitude), Number(target.longitude)], 17, { animate: true, duration: 0.6 });
          const lm = liveMarkers.get(vid);
          if (lm) setTimeout(() => lm.openPopup(), 250);
        }
      }, 180);
    }

    async function syncSelectedVehicleTrack(targetId) {
      const vid = targetId || selectedVehicleId;
      if (!vid || !Api || !Api.getTrack) return;
      try {
        const pts = await Api.getTrack(vid, todayISO()).catch(() => []);
        if ((targetId || selectedVehicleId) === selectedVehicleId) {
          liveTrackSeries = Array.isArray(pts) ? pts : [];
          drawSpeedTrend();
        }
      } catch (e) {}
    }

    function askConfirm(title, text) {
      const dlg = $("#confirmDialog");
      if (!dlg || typeof dlg.showModal !== "function") {
        return Promise.resolve(window.confirm(text || title));
      }
      if ($("#confirmTitle")) $("#confirmTitle").textContent = title || "Confirmation";
      if ($("#confirmText")) $("#confirmText").textContent = text || "Confirmer cette action ?";
      return new Promise((resolve) => {
        const onClose = () => {
          dlg.removeEventListener("close", onClose);
          resolve(dlg.returnValue === "ok");
        };
        dlg.addEventListener("close", onClose);
        dlg.returnValue = "cancel";
        dlg.showModal();
      });
    }

    /* ---------------- 5. Rendus des Écrans ---------------- */

    // Rendu des 4 KPIs du Tableau de bord
    function renderKPIs() {
      const total = fleetVehicles.length;
      const active = fleetVehicles.filter(v => v.etat === "online").length;
      const stopped = fleetVehicles.filter(v => v.etat === "stopped").length;
      const offline = fleetVehicles.filter(v => v.etat === "offline").length;

      const maxSpeedVeh = fleetVehicles.length
        ? fleetVehicles.reduce((max, v) => (v.vitesse_max_jour || v.vitesse || 0) > (max.vitesse_max_jour || max.vitesse || 0) ? v : max, fleetVehicles[0])
        : null;
      const maxSpd = maxSpeedVeh ? (maxSpeedVeh.vitesse_max_jour || maxSpeedVeh.vitesse || 0) : 0;

      const totalKm = fleetVehicles.reduce((sum, v) => sum + (v.distance_mission || 0), 0);
      const avgKm = total > 0 ? (totalKm / total).toFixed(1) : "0,0";

      if ($("#kpiActiveCount")) $("#kpiActiveCount").textContent = pad(active);
      if ($("#kpiTotalCount")) $("#kpiTotalCount").textContent = pad(total);
      if ($("#kpiActiveDetail")) $("#kpiActiveDetail").textContent = `${stopped} à l’arrêt · ${offline} hors ligne`;

      if ($("#kpiMaxSpeed")) $("#kpiMaxSpeed").textContent = int(maxSpd);
      if ($("#kpiMaxSpeedNote")) {
        const noteTime = maxSpeedVeh && maxSpeedVeh.last_seen ? fmtTime(maxSpeedVeh.last_seen) : "En attente";
        $("#kpiMaxSpeedNote").textContent = maxSpeedVeh ? `${maxSpeedVeh.nom} · ${noteTime}` : "Aucun véhicule";
      }

      if ($("#kpiTotalDist")) $("#kpiTotalDist").textContent = fmtDec(totalKm);
      if ($("#kpiAvgDist")) {
        $("#kpiAvgDist").textContent = total > 0 ? `Moyenne ${avgKm.replace(".", ",")} km par véhicule` : "Aucun trajet enregistré";
      }

      if ($("#kpiAlertCount")) $("#kpiAlertCount").textContent = pad(alertsList.length);
      if ($("#kpiLastAlertNote")) {
        const lastAlert = alertsList[0];
        $("#kpiLastAlertNote").textContent = lastAlert ? `Dernière alerte : ${fmtTime(lastAlert.horodatage)}` : "Aucune alerte enregistrée";
      }
      if ($("#navAlertCount")) {
        $("#navAlertCount").textContent = String(alertsList.length);
        $("#navAlertCount").hidden = alertsList.length === 0;
        $("#navAlertCount").style.display = alertsList.length > 0 ? "" : "none";
      }
      if ($("#topbarAlertDot")) {
        $("#topbarAlertDot").hidden = alertsList.length === 0;
        $("#topbarAlertDot").style.display = alertsList.length > 0 ? "block" : "none";
      }
      if ($("#dashVehiclesBadge")) $("#dashVehiclesBadge").textContent = `${total} véhicule${total > 1 ? "s" : ""}`;
      if ($("#mapFleetCount")) $("#mapFleetCount").textContent = `${total} véhicule${total > 1 ? "s" : ""} enregistré${total > 1 ? "s" : ""}`;
    }

    // Rendu de la liste latérale "Mes véhicules"
    function renderDashVehicleList() {
      const container = $("#dashVehicleList");
      if (!container) return;

      if (fleetVehicles.length === 0) {
        container.innerHTML = `<div style="padding:18px 12px;text-align:center;color:var(--muted-foreground);font-size:13px;">Aucun véhicule réel enregistré — en attente d'un boîtier OBU</div>`;
        return;
      }

      container.innerHTML = fleetVehicles.map((v) => {
        const isSel = v.id === selectedVehicleId;
        const zone = getSpeedZone(v.vitesse, v.vitesse_max_kmh, v.etat_vitesse, v.overspeed_alarm);
        const speedColor = v.etat === "offline" && !v.hasLive ? "inherit" : zone.color;
        const zoneTag = (v.etat !== "offline" && zone.key !== "NORMAL")
          ? ` · <span style="color:${zone.color};font-weight:600;">${esc(zone.label)}</span>`
          : "";
        const liveTag = v.hasLive ? ' · <span style="color:var(--primary);font-weight:600;">Direct</span>' : (!v.is_demo ? ' · <span style="color:var(--muted-foreground);">Attente</span>' : "");
        return `
          <div class="vehicle-row ${isSel ? "selected" : ""}" data-vid="${esc(v.id)}">
            <span class="vehicle-symbol">${TRUCK_SVG}</span>
            <div class="vehicle-meta">
              <div class="vehicle-name">${esc(v.nom)}</div>
              <div class="vehicle-id">${esc(v.id)} · ${esc(v.immatriculation || v.plaque || "—")}${liveTag}${zoneTag}</div>
            </div>
            <div class="vehicle-speed" style="color:${speedColor};">
              ${v.etat === "offline" && !v.hasLive ? "—" : int(v.vitesse)} <span>km/h</span>
            </div>
          </div>
        `;
      }).join("");

      $$(".vehicle-row", container).forEach((row) => {
        row.addEventListener("click", () => {
          const vid = row.dataset.vid;
          selectVehicleFromMap(vid);
          const target = fleetVehicles.find(v => v.id === vid);
          if (target && dashMap && target.latitude != null && target.longitude != null) {
            dashMap.flyTo([Number(target.latitude), Number(target.longitude)], 17, { animate: true, duration: 0.5 });
            const dm = dashMarkers.get(vid);
            if (dm) dm.openPopup();
          }
        });
      });
    }

    // Rendu des Cartes de la vue "Ma flotte"
    function renderFleetCards() {
      const grid = $("#fleetCardsGrid");
      if (!grid) return;

      const filterText = ($("#fleetSearchInput") ? $("#fleetSearchInput").value.trim().toLowerCase() : "");
      const filtered = fleetVehicles.filter(v => {
        if (!filterText) return true;
        return (v.nom && v.nom.toLowerCase().includes(filterText)) ||
               (v.id && v.id.toLowerCase().includes(filterText)) ||
               (v.chauffeur && v.chauffeur.toLowerCase().includes(filterText)) ||
               (v.immatriculation && v.immatriculation.toLowerCase().includes(filterText));
      });

      if ($("#fleetCardCount")) {
        $("#fleetCardCount").textContent = `${filtered.length} véhicule${filtered.length > 1 ? "s" : ""} enregistré${filtered.length > 1 ? "s" : ""}`;
      }

      if (filtered.length === 0) {
        grid.innerHTML = `<div class="panel" style="grid-column:1/-1;padding:28px;text-align:center;color:var(--muted-foreground);">
          ${fleetVehicles.length === 0
            ? "Aucun véhicule réel enregistré — en attente d'un boîtier OBU"
            : "Aucun véhicule ne correspond à votre recherche."}
        </div>`;
        return;
      }

      grid.innerHTML = filtered.map((v) => {
        const zone = getSpeedZone(v.vitesse, v.vitesse_max_kmh, v.etat_vitesse, v.overspeed_alarm);
        let statusLabel = v.etat === "offline" ? "Hors ligne" : (v.etat === "stopped" ? "À l’arrêt · Normal" : "En ligne");
        let statusClass = v.etat === "offline" ? "offline" : "online";
        if (v.etat !== "offline" && zone.key === "SURVITESSE") {
          statusLabel = "Survitesse";
          statusClass = "danger";
        } else if (v.etat !== "offline" && zone.key === "PRE_ALERTE") {
          statusLabel = "Pré-alerte : proche limite";
          statusClass = "prealert";
        }

        const isSynced = v.config_sync_status === "synced";
        const syncBadge = !v.is_demo
          ? `<span class="status-pill ${isSynced ? "online" : "prealert"}" title="${isSynced ? "Configuration transmise au boîtier OBU" : "Configuration en file d'attente pour le prochain contact du boîtier"}" style="font-size:11px;">${isSynced ? "Synchronisé" : "En attente du boîtier"}</span>`
          : "";
        const simLabel = v.numero_sim ? ` · SIM ${esc(v.numero_sim)}` : "";
        const wheelLabel = v.diametre_pneu_mm ? ` · Pneu ${int(v.diametre_pneu_mm)} mm (${v.nb_aimants || 4} aimants)` : "";

        return `
          <article class="vehicle-card" data-card-vid="${esc(v.id)}" style="cursor:pointer;">
            <div class="card-head">
              <span class="vehicle-symbol">${TRUCK_SVG}</span>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
                <span class="status-pill ${statusClass}"><i class="dot"></i>${statusLabel}</span>
                ${syncBadge}
                ${!v.is_demo ? `<button type="button" class="btn-action" data-sync-vid="${esc(v.id)}" title="Synchroniser la configuration MQTT vers le boîtier" style="height:24px;padding:0 8px;font-size:11px;">Sync MQTT</button>` : ""}
                ${!v.is_demo ? `<button type="button" class="btn-action" data-del-vid="${esc(v.id)}" title="Supprimer ce boîtier" style="height:24px;padding:0 8px;font-size:11px;color:var(--destructive);border-color:rgba(239,68,68,0.35);">Supprimer</button>` : ""}
              </div>
            </div>
            <h2>${esc(v.nom)}</h2>
            <p class="text-xs text-muted-foreground" style="margin-top:2px;font-size:12px;color:var(--muted-foreground);">
              ${esc(v.id_boitier || v.id)} · ${esc(v.immatriculation || v.plaque || "—")}${simLabel}${wheelLabel}
            </p>
            <dl>
              <div>
                <dt>Chauffeur</dt>
                <dd>${esc(v.chauffeur || "Non assigné")}</dd>
              </div>
              <div>
                <dt>Vitesse actuelle</dt>
                <dd style="color:${v.etat === "offline" ? "inherit" : zone.color};font-weight:600;">${int(v.vitesse)} km/h</dd>
              </div>
              <div>
                <dt>Seuils (Pré-alerte / Max)</dt>
                <dd>${int(v.vitesse_prealerte_kmh != null ? v.vitesse_prealerte_kmh : Math.max(0, (v.vitesse_max_kmh || 50) - 5))} / ${int(v.vitesse_max_kmh || 50)} km/h</dd>
              </div>
              <div>
                <dt>Odomètre / Vmax Jour</dt>
                <dd>${fmtDec(v.odometre_total || 0, 2)} km · ${int(v.vitesse_max_jour || 0)} km/h</dd>
              </div>
            </dl>
            <div class="card-foot">
              <span style="font-size:12px;color:var(--muted-foreground);display:flex;align-items:center;gap:4px;">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"></path><circle cx="12" cy="10" r="3"></circle></svg>
                ${esc(v.gps_hardware ? `${formatCoords(v.latitude, v.longitude)} · NEO-6M` : formatCoords(v.latitude, v.longitude))}
              </span>
              <a href="#" class="view-on-map-link" data-vid="${esc(v.id)}">
                Localiser
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 7h10v10"></path><path d="M7 17 17 7"></path></svg>
              </a>
            </div>
          </article>
        `;
      }).join("");

      $$("[data-sync-vid]", grid).forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const vid = btn.dataset.syncVid;
          if (!vid || !Api || !Api.syncVehicleConfig) return;
          try {
            const res = await Api.syncVehicleConfig(vid, "prod");
            toast(res.config_sync_status === "synced"
              ? `Configuration envoyée et synchronisée avec ${vid}.`
              : `Configuration mise en file d'attente pour ${vid} (${res.config_sync ? res.config_sync.topic : "MQTT"}).`);
            await pollLiveFleet();
          } catch (err) {
            toast("Erreur synchro : " + err.message);
          }
        });
      });

      $$("[data-del-vid]", grid).forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const vid = btn.dataset.delVid;
          if (!vid) return;
          const ok = await askConfirm("Supprimer le boîtier", `Voulez-vous vraiment retirer '${vid}' de votre flotte ?`);
          if (!ok) return;
          try {
            if (Api && Api.removeVehicle) await Api.removeVehicle(vid);
            if (selectedVehicleId === vid) selectedVehicleId = null;
            toast(`Boîtier ${vid} supprimé.`);
            await pollLiveFleet();
          } catch (err) {
            toast("Erreur suppression : " + err.message);
          }
        });
      });

      $$(".vehicle-card[data-card-vid]", grid).forEach((card) => {
        card.addEventListener("click", (e) => {
          if (e.target.closest("[data-del-vid]") || e.target.closest(".view-on-map-link")) return;
          focusVehicleOnLiveMap(card.dataset.cardVid);
        });
      });

      $$(".view-on-map-link", grid).forEach((a) => {
        a.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          focusVehicleOnLiveMap(a.dataset.vid);
        });
      });
    }

    if ($("#fleetSearchInput")) {
      $("#fleetSearchInput").addEventListener("input", renderFleetCards);
    }

    // Rendu du bandeau d'information véhicule sur la Carte en Direct
    function updateMapSelectedVehicle() {
      const v = fleetVehicles.find(item => item.id === selectedVehicleId) || fleetVehicles[0];
      if (!v) {
        if ($("#barVehName")) $("#barVehName").textContent = "Aucun véhicule";
        if ($("#barVehId")) $("#barVehId").textContent = "Boîtier : —";
        if ($("#barVehPlate")) $("#barVehPlate").textContent = "Immat : —";
        if ($("#barVehDriver")) $("#barVehDriver").textContent = "Chauffeur : —";
        if ($("#barVehStatus")) {
          $("#barVehStatus").className = "status-pill offline";
          $("#barVehStatus").innerHTML = `<i class="dot"></i>Hors ligne`;
        }
        if ($("#barVehSpeed")) {
          $("#barVehSpeed").textContent = "0 km/h";
          $("#barVehSpeed").style.color = "inherit";
        }
        if ($("#barVehMission")) $("#barVehMission").textContent = "Cumul Mission : 0,000 km";
        if ($("#barVehVmax")) $("#barVehVmax").textContent = "Vmax Jour : 0,0 km/h";
        if ($("#barVehOdo")) $("#barVehOdo").textContent = "Odomètre : 0,000 km";
        if ($("#barVehUpdated")) $("#barVehUpdated").textContent = "MàJ : —";
        if ($("#barVehCanGnss")) $("#barVehCanGnss").textContent = "Hall : 0 km/h · GNSS : —";
        return;
      }

      const zone = getSpeedZone(v.vitesse, v.vitesse_max_kmh, v.etat_vitesse, v.overspeed_alarm);
      let statusLabel = v.etat === "offline" ? "Hors ligne" : (v.etat === "stopped" ? "À l’arrêt · Normal" : "En ligne");
      let statusClass = v.etat === "offline" ? "offline" : "online";
      if (v.etat !== "offline" && zone.key === "SURVITESSE") {
        statusLabel = "Survitesse";
        statusClass = "danger";
      } else if (v.etat !== "offline" && zone.key === "PRE_ALERTE") {
        statusLabel = "Pré-alerte : proche limite";
        statusClass = "prealert";
      }

      if ($("#barVehName")) $("#barVehName").textContent = v.nom;
      if ($("#barVehId")) $("#barVehId").textContent = `Boîtier : ${v.id}`;
      if ($("#barVehPlate")) $("#barVehPlate").textContent = `Immat : ${v.immatriculation || v.plaque || "—"}`;
      if ($("#barVehDriver")) $("#barVehDriver").textContent = `Chauffeur : ${v.chauffeur || "Non assigné"}`;
      if ($("#barVehStatus")) {
        $("#barVehStatus").className = `status-pill ${statusClass}`;
        $("#barVehStatus").innerHTML = `<i class="dot"></i>${statusLabel}`;
      }
      if ($("#barVehSpeed")) {
        $("#barVehSpeed").textContent = `${int(v.vitesse)} km/h`;
        $("#barVehSpeed").style.color = v.etat === "offline" ? "inherit" : zone.color;
      }
      if ($("#barVehMission")) $("#barVehMission").textContent = `Cumul Mission : ${fmtDec(v.distance_mission || 0, 3)} km`;
      if ($("#barVehVmax")) $("#barVehVmax").textContent = `Vmax Jour : ${fmtDec(v.vitesse_max_jour || v.vitesse || 0, 1)} km/h`;
      if ($("#barVehOdo")) $("#barVehOdo").textContent = `Odomètre : ${fmtDec(v.odometre_total || 0, 3)} km`;
      if ($("#barVehUpdated")) $("#barVehUpdated").textContent = `MàJ : ${v.last_seen ? fmtTimeSec(v.last_seen) : "En attente"}`;
      if ($("#barVehCanGnss")) {
        const canSpd = v.vitesse_can != null ? int(v.vitesse_can) : int(v.vitesse);
        const gnssSpd = v.vitesse_gnss != null ? `${int(v.vitesse_gnss)} km/h` : "—";
        $("#barVehCanGnss").textContent = `Hall : ${canSpd} km/h · GNSS : ${gnssSpd}`;
      }
    }

    // Sélecteurs de véhicule (Carte, Courbe Dashboard, Missions)
    let mapSelectBound = false;
    let dashSelectBound = false;
    let missionSelectBound = false;

    function syncSimpleVehicleSelect(sel, allowAllLabel) {
      if (!sel) return;
      const sig = fleetVehicles.map(v => `${v.id}:${v.nom}:${v.immatriculation || v.plaque || ""}`).join("|");
      if (sel.dataset.sig !== sig) {
        sel.dataset.sig = sig;
        const head = allowAllLabel ? `<option value="">${allowAllLabel}</option>` : "";
        sel.innerHTML = head + fleetVehicles.map(v => `
          <option value="${esc(v.id)}">
            ${esc(v.nom)} · ${esc(v.immatriculation || v.plaque || "—")}
          </option>
        `).join("");
      }
      if (selectedVehicleId && fleetVehicles.some(v => v.id === selectedVehicleId)) {
        sel.value = selectedVehicleId;
      } else if (!allowAllLabel && fleetVehicles.length > 0) {
        sel.value = fleetVehicles[0].id;
      } else if (allowAllLabel && !selectedVehicleId) {
        sel.value = "";
      }
    }

    function populateMapVehicleSelect() {
      const sel = $("#mapVehicleSelect");
      if (sel) {
        syncSimpleVehicleSelect(sel, "Toute la flotte");
        if (!mapSelectBound) {
          mapSelectBound = true;
          sel.addEventListener("change", () => {
            if (sel.value) {
              selectVehicleFromMap(sel.value);
              const target = fleetVehicles.find(v => v.id === sel.value);
              if (target && liveMap && target.latitude != null && target.longitude != null) {
                liveMap.flyTo([Number(target.latitude), Number(target.longitude)], 17, { animate: true, duration: 0.6 });
                const lm = liveMarkers.get(sel.value);
                if (lm) setTimeout(() => lm.openPopup(), 250);
              }
            } else if (liveMap) {
              if (userGeo.lat != null && userGeo.lng != null) {
                liveMap.setView([userGeo.lat, userGeo.lng], GEO_ZOOM, { animate: true });
              } else {
                liveMap.setView(INITIAL_WORLD_CENTER, INITIAL_WORLD_ZOOM, { animate: true });
              }
              renderAll();
            }
          });
        }
      }

      const dashSel = $("#dashChartVehicleSelect");
      if (dashSel) {
        syncSimpleVehicleSelect(dashSel, null);
        if (!dashSelectBound) {
          dashSelectBound = true;
          dashSel.addEventListener("change", () => {
            if (!dashSel.value) return;
            selectedVehicleId = dashSel.value;
            userPickedVehicle = true;
            syncSelectedVehicleTrack(selectedVehicleId);
            renderAll();
          });
        }
      }

      const missSel = $("#missionVehicleSelect");
      if (missSel) {
        syncSimpleVehicleSelect(missSel, null);
        if (!missionSelectBound) {
          missionSelectBound = true;
          missSel.addEventListener("change", () => {
            if (!missSel.value) return;
            selectedVehicleId = missSel.value;
            userPickedVehicle = true;
            syncSelectedVehicleTrack(selectedVehicleId);
            renderAll();
          });
        }
      }

      if ($("#histVehicle")) populateHistVehicleSelect();
    }

    // Rendu des alertes récentes
    function renderAlerts() {
      if ($("#navAlertCount")) {
        $("#navAlertCount").textContent = String(alertsList.length);
        $("#navAlertCount").hidden = alertsList.length === 0;
        $("#navAlertCount").style.display = alertsList.length > 0 ? "" : "none";
      }
      if ($("#topbarAlertDot")) {
        $("#topbarAlertDot").hidden = alertsList.length === 0;
        $("#topbarAlertDot").style.display = alertsList.length > 0 ? "block" : "none";
      }

      // Tableau de bord
      const dashContainer = $("#dashAlertsList");
      if (dashContainer) {
        dashContainer.innerHTML = alertsList.length ? alertsList.slice(0, 3).map((a) => `
          <div class="alert-row">
            <span class="alert-symbol">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.268 21a2 2 0 0 0 3.464 0"></path><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"></path></svg>
            </span>
            <div class="alert-detail">
              <strong>${esc(a.lieu)} · ${fmtTime(a.horodatage)}</strong>
              <p>${esc(a.nom)} · Excès : +${int(a.vitesse - a.limite)} km/h</p>
            </div>
            <span class="alert-speed">${int(a.vitesse)} km/h</span>
          </div>
        `).join("") : `<div style="padding:18px 12px;text-align:center;color:var(--muted-foreground);font-size:13px;">Aucune alerte de vitesse enregistrée.</div>`;
      }

      // Vue complète Journal des alertes
      const fullTable = $("#alertsTableRows");
      if (fullTable) {
        fullTable.innerHTML = alertsList.length ? alertsList.map((a) => `
          <tr>
            <td><strong>${fmtTimeSec(a.horodatage)}</strong></td>
            <td><strong>${esc(a.nom)}</strong> (${esc(a.vehicule_id)})</td>
            <td>${esc(a.chauffeur || "—")}</td>
            <td><span class="alert-speed">${int(a.vitesse)} km/h</span></td>
            <td>${int(a.limite)} km/h</td>
            <td>${esc(a.lieu)}</td>
            <td>${esc(a.mode || "Direct 4G")} (${fmtLatency(a.latence || 0)})</td>
          </tr>
        `).join("") : `<tr><td colspan="7" style="text-align:center;padding:24px;color:var(--muted-foreground);">Aucune alerte de vitesse enregistrée.</td></tr>`;
      }
    }

    // Rendu de la vue Missions (inclut tous les boîtiers enregistrés et les missions en cours)
    function renderMissions() {
      const tbody = $("#missionsTableRows");
      if (!tbody) return;
      const liveMissions = fleetVehicles
        .filter(v => !v.is_demo)
        .map(v => ({
          vehicule: `${v.nom} (${v.id})`,
          distance: `${fmtDec(v.distance_mission || 0, 3)} km`,
          odometre: v.odometre_total ? `${fmtDec(v.odometre_total, 2)} km` : `Vmax ${fmtDec(v.vitesse_max_jour || v.vitesse || 0, 1)} km/h`,
          statut: v.etat === "online" ? "En cours" : v.etat === "stopped" ? "À l’arrêt" : "Hors ligne",
          pill: v.etat === "online" ? "online" : v.etat === "stopped" ? "stopped" : "offline",
          date: v.last_seen ? fmtTimeSec(v.last_seen) : "En attente trame"
        }));

      const allMissions = serverReachable
        ? liveMissions
        : liveMissions.concat(DEFAULT_MISSIONS.map(m => Object.assign({ pill: "online" }, m)));
      tbody.innerHTML = allMissions.length ? allMissions.map(m => `
        <tr>
          <td><strong>${esc(m.vehicule)}</strong></td>
          <td>${esc(m.distance)}</td>
          <td>${esc(m.odometre)}</td>
          <td><span class="status-pill ${m.pill}"><i class="dot"></i>${esc(m.statut)}</span></td>
          <td>${esc(m.date)}</td>
        </tr>
      `).join("") : `<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--muted-foreground);">Aucun boîtier enregistré.</td></tr>`;
    }

    // Graphique Canvas d'évolution de vitesse (Tableau de bord)
    function drawSpeedTrend() {
      const canvas = document.getElementById("speedTrendCanvas");
      if (!canvas) return;

      const rect = canvas.getBoundingClientRect();
      const width = rect.width || 500;
      const height = rect.height || 210;
      const dpr = window.devicePixelRatio || 1;

      canvas.width = width * dpr;
      canvas.height = height * dpr;

      const ctx = canvas.getContext("2d");
      ctx.scale(dpr, dpr);

      const selVeh = fleetVehicles.find(v => v.id === selectedVehicleId) || fleetVehicles[0];
      const activeLimit = (selVeh && selVeh.vitesse_max_kmh) ? Number(selVeh.vitesse_max_kmh) : Number(speedLimit || 50);
      if ($("#chartThresholdLabel")) {
        $("#chartThresholdLabel").textContent = `Seuil (${int(activeLimit)} km/h)`;
      }
      if ($("#dashSpeedChartSubtitle")) {
        $("#dashSpeedChartSubtitle").textContent = selVeh
          ? `${selVeh.nom} (${selVeh.id}) · Vitesse mesurée en km/h`
          : "Aujourd'hui · Vitesse mesurée en km/h";
      }

      // Utilise uniquement la trace réelle du boîtier (zéro courbe de démonstration codée en dur)
      let hours = ["Début", "Maintenant"];
      let canSpeeds = [0, selVeh ? Number(selVeh.vitesse || 0) : 0];
      let gnssSpeeds = [0, selVeh && selVeh.vitesse_gnss != null ? Number(selVeh.vitesse_gnss) : Number(selVeh ? selVeh.vitesse || 0 : 0)];

      if (liveTrackSeries && liveTrackSeries.length >= 2) {
        const recent = liveTrackSeries.slice(-12);
        hours = recent.map(p => fmtTimeSec(p.t));
        canSpeeds = recent.map(p => Number(p.can != null ? p.can : 0));
        gnssSpeeds = recent.map(p => Number(p.gnss != null ? p.gnss : p.can || 0));
      } else if (liveTrackSeries && liveTrackSeries.length === 1) {
        const p = liveTrackSeries[0];
        hours = [fmtTimeSec(p.t), "Maintenant"];
        canSpeeds = [0, Number(p.can != null ? p.can : 0)];
        gnssSpeeds = [0, Number(p.gnss != null ? p.gnss : p.can || 0)];
      }

      const peakSpeed = Math.max(80, activeLimit + 20, ...canSpeeds, ...gnssSpeeds);
      const maxPlotSpeed = Math.ceil(peakSpeed / 20) * 20;

      const padLeft = 40;
      const padRight = 20;
      const padTop = 20;
      const padBottom = 30;

      const plotW = width - padLeft - padRight;
      const plotH = height - padTop - padBottom;

      ctx.clearRect(0, 0, width, height);

      // Grille horizontale
      ctx.strokeStyle = "#e2e8e5";
      ctx.lineWidth = 1;
      ctx.fillStyle = "#64748b";
      ctx.font = "11px var(--font-sans)";
      ctx.textAlign = "right";

      const gridSteps = [0, Math.round(maxPlotSpeed * 0.25), Math.round(maxPlotSpeed * 0.5), Math.round(maxPlotSpeed * 0.75), maxPlotSpeed];
      gridSteps.forEach((val) => {
        const y = padTop + plotH - (val / maxPlotSpeed) * plotH;
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();
        ctx.fillText(val, padLeft - 8, y + 4);
      });

      // Ligne orange pré-alerte (-5 km/h) et ligne rouge seuil officiel
      const preLimit = Math.max(0, activeLimit - 5);
      const preLimitY = padTop + plotH - (preLimit / maxPlotSpeed) * plotH;
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(padLeft, preLimitY);
      ctx.lineTo(width - padRight, preLimitY);
      ctx.stroke();
      ctx.restore();

      const limitY = padTop + plotH - (activeLimit / maxPlotSpeed) * plotH;
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = "#ef4444";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, limitY);
      ctx.lineTo(width - padRight, limitY);
      ctx.stroke();
      ctx.restore();

      const denom = Math.max(1, hours.length - 1);

      // Tracé courbe GNSS (bleu)
      ctx.strokeStyle = "#0284c7";
      ctx.lineWidth = 2.5;
      ctx.lineJoin = "round";
      ctx.beginPath();
      gnssSpeeds.forEach((v, idx) => {
        const x = padLeft + (idx / denom) * plotW;
        const y = padTop + plotH - (v / maxPlotSpeed) * plotH;
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      // Tracé courbe CAN coloré par segment (Vert <= 45, Orange 45.1..50, Rouge > 50)
      ctx.lineWidth = 2.5;
      ctx.lineJoin = "round";
      for (let idx = 0; idx < canSpeeds.length - 1; idx++) {
        const v1 = canSpeeds[idx];
        const v2 = canSpeeds[idx + 1];
        const segZone = getSpeedZone(Math.max(v1, v2), activeLimit);
        const x1 = padLeft + (idx / denom) * plotW;
        const y1 = padTop + plotH - (v1 / maxPlotSpeed) * plotH;
        const x2 = padLeft + ((idx + 1) / denom) * plotW;
        const y2 = padTop + plotH - (v2 / maxPlotSpeed) * plotH;
        ctx.strokeStyle = segZone.color;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }

      // Points d'inflexion CAN (Vert / Orange / Rouge)
      canSpeeds.forEach((v, idx) => {
        const ptZone = getSpeedZone(v, activeLimit);
        const x = padLeft + (idx / denom) * plotW;
        const y = padTop + plotH - (v / maxPlotSpeed) * plotH;
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = ptZone.color;
        ctx.lineWidth = 2;
        ctx.stroke();
      });

      // Libellés des heures sur l'axe X (évite le chevauchement si > 7 points)
      ctx.fillStyle = "#64748b";
      ctx.textAlign = "center";
      const stepLabel = hours.length > 7 ? Math.ceil(hours.length / 6) : 1;
      hours.forEach((h, idx) => {
        if (idx % stepLabel !== 0 && idx !== hours.length - 1) return;
        const x = padLeft + (idx / denom) * plotW;
        ctx.fillText(h, x, height - 8);
      });
    }

    window.addEventListener("resize", () => {
      drawSpeedTrend();
    });

    /* ---------------- 6. Historique des Trajets ---------------- */
    let histMap = null;
    let histLayer = null;

    function populateHistVehicleSelect() {
      const sel = $("#histVehicle");
      if (!sel) return;
      const prev = sel.value;
      const sig = fleetVehicles.map(v => `${v.id}:${v.nom}`).join("|");
      if (sel.dataset.sig !== sig) {
        sel.dataset.sig = sig;
        sel.innerHTML = fleetVehicles.map(v => `<option value="${esc(v.id)}">${esc(v.nom)} · ${esc(v.immatriculation || v.plaque || "")}</option>`).join("");
        if (prev && fleetVehicles.some(v => v.id === prev)) {
          sel.value = prev;
        } else if (selectedVehicleId && fleetVehicles.some(v => v.id === selectedVehicleId)) {
          sel.value = selectedVehicleId;
        }
      }
    }

    async function initHistory() {
      if (!histMap) {
        histMap = createLeafletMap("histMap");
        if (histMap) histLayer = L.layerGroup().addTo(histMap);
      } else {
        setTimeout(() => histMap.invalidateSize(), 150);
      }

      populateHistVehicleSelect();

      const dInput = $("#histDate");
      if (dInput && !dInput.value) {
        dInput.value = todayISO();
      }

      loadHistTrack();
    }

    function inTimeRange(epochMs, startTimeStr, endTimeStr) {
      if (!startTimeStr && !endTimeStr) return true;
      if (epochMs == null || isNaN(epochMs)) return false;
      const d = new Date(epochMs);
      const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      if (startTimeStr && hhmm < startTimeStr) return false;
      if (endTimeStr && hhmm > endTimeStr) return false;
      return true;
    }

    async function loadHistTrack() {
      const vid = $("#histVehicle") ? $("#histVehicle").value : selectedVehicleId;
      if (!vid || !histMap) return;

      if (histLayer) histLayer.clearLayers();
      const vehObj = fleetVehicles.find(v => v.id === vid);
      const vehLimit = (vehObj && vehObj.vitesse_max_kmh) ? Number(vehObj.vitesse_max_kmh) : Number(speedLimit || 50);
      const filterMode = $("#histFilter") ? $("#histFilter").value : "all";
      const histDate = $("#histDate") ? $("#histDate").value : todayISO();
      const startTime = $("#historyStartTime") ? $("#historyStartTime").value : "";
      const endTime = $("#historyEndTime") ? $("#historyEndTime").value : "";

      let track = [];
      let infractions = [];
      try {
        if (Api && Api.getTrack) {
          track = await Api.getTrack(vid, histDate, startTime, endTime) || [];
          infractions = await Api.getInfractions(vid, histDate, startTime, endTime) || [];
        }
      } catch (e) { /* fallback demo */ }

      track = (track || []).filter(p => inTimeRange(p.t != null ? p.t : p.tr, startTime, endTime));
      infractions = (infractions || []).filter(inf => inTimeRange(inf.t != null ? inf.t : inf.tr, startTime, endTime));

      const histNote = $("#histNote");
      if (histNote) {
        if (track.length === 0) {
          histNote.textContent = "Aucun trajet enregistré pour ce véhicule pour le moment.";
          histNote.hidden = false;
        } else {
          histNote.hidden = true;
        }
      }

      const validTrackPts = track.filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lng));
      if (validTrackPts.length > 0 && histLayer) {
        // Ne conserver que le segment cohérent le plus récent (coupe tout saut > 5 km en < 60 s)
        let segStartIdx = 0;
        for (let i = 0; i < validTrackPts.length - 1; i++) {
          const p1 = validTrackPts[i];
          const p2 = validTrackPts[i + 1];
          const jumpKm = haversineMeters(p1.lat, p1.lng, p2.lat, p2.lng) / 1000;
          const dtSec = (p1.t != null && p2.t != null) ? Math.abs(p2.t - p1.t) / 1000 : 0;
          if (p2.segment_reset || (jumpKm > 5 && dtSec < 60)) {
            segStartIdx = i + 1;
          }
        }
        const segmentPts = validTrackPts.slice(segStartIdx);
        const pts = segmentPts.map(p => [p.lat, p.lng]);
        const origin = pts[0];
        const hasPhysicalMovement = pts.some(c => Math.abs(c[0] - origin[0]) > 0.00005 || Math.abs(c[1] - origin[1]) > 0.00005);

        if (hasPhysicalMovement) {
          // Tracé fidèle segment par segment (Vert / Orange / Rouge) sans saut aberrant
          for (let i = 0; i < segmentPts.length - 1; i++) {
            const p1 = segmentPts[i];
            const p2 = segmentPts[i + 1];
            const segZone = getSpeedZone(p2.can != null ? p2.can : p1.can, vehLimit, p2.etat_vitesse, p2.overspeed_alarm);
            L.polyline([[p1.lat, p1.lng], [p2.lat, p2.lng]], { color: segZone.color, weight: 5, lineJoin: "round" }).addTo(histLayer);
          }
          L.circleMarker(pts[0], { radius: 7, color: "#ffffff", fillColor: "#10b981", fillOpacity: 1, weight: 3 }).addTo(histLayer);
          const lastPt = segmentPts[segmentPts.length - 1];
          const lastZone = getSpeedZone(lastPt.can, vehLimit, lastPt.etat_vitesse, lastPt.overspeed_alarm);
          L.circleMarker(pts[pts.length - 1], { radius: 7, color: "#ffffff", fillColor: lastZone.color, fillOpacity: 1, weight: 3 }).addTo(histLayer);
          histMap.fitBounds(pts, { padding: [30, 30], maxZoom: 16 });
        } else {
          // Position strictement fixe : aucune fausse polyligne de déplacement
          const lastPt = segmentPts[segmentPts.length - 1];
          const lastZone = getSpeedZone(lastPt.can, vehLimit, lastPt.etat_vitesse, lastPt.overspeed_alarm);
          L.circleMarker(origin, { radius: 9, color: "#ffffff", fillColor: lastZone.color, fillOpacity: 1, weight: 3 })
            .bindPopup(`<strong>${esc(vid)}</strong><br>Position fixe réelle (${int(lastPt.can)} km/h · ${esc(lastZone.label)})`)
            .addTo(histLayer);
          histMap.setView(origin, GEO_ZOOM);
        }

        infractions.forEach(inf => {
          if (inf.lat != null && inf.lng != null) {
            const distFromOriginKm = haversineMeters(origin[0], origin[1], inf.lat, inf.lng) / 1000;
            if (distFromOriginKm <= 50) {
              L.circleMarker([inf.lat, inf.lng], { radius: 8, color: "#ffffff", fillColor: "#ef4444", fillOpacity: 1, weight: 2 })
                .bindPopup(`<strong>${esc(vid)}</strong><br>${int(inf.speed)} km/h (Limite ${int(inf.limit)})`)
                .addTo(histLayer);
            }
          }
        });
      }

      const deferredCount = track.filter(p => p.deferred).length;
      const latencies = infractions.map(i => i.latency).filter(v => v != null && !isNaN(v));
      const avgLat = latencies.length ? fmtLatency(latencies.reduce((a, b) => a + b, 0) / latencies.length) : "—";
      const maxLat = latencies.length ? fmtLatency(Math.max(...latencies)) : "—";

      if ($("#statCount")) $("#statCount").textContent = `${track.length} pts / ${infractions.length} excès`;
      if ($("#statAvg")) $("#statAvg").textContent = avgLat;
      if ($("#statMax")) $("#statMax").textContent = maxLat;
      if ($("#statDeferred")) $("#statDeferred").textContent = `${deferredCount} (${deferredCount > 0 ? "SD différé" : "4G Direct"})`;

      const displayRows = (filterMode === "infractions"
        ? infractions.map(inf => ({
            t: inf.t,
            tr: inf.tr || inf.t,
            can: inf.speed,
            gnss: inf.speed,
            cumul_km: null,
            vmax_jour_kmh: inf.speed,
            odometre_total: null,
            etat_vitesse: "SURVITESSE",
            overspeed_alarm: true,
            lat: inf.lat,
            lng: inf.lng,
            limit: inf.limit || vehLimit,
            deferred: inf.deferred,
            latency: inf.latency
          }))
        : track.map(p => ({
            t: p.t,
            tr: p.tr || p.t,
            can: p.can,
            gnss: p.gnss,
            cumul_km: p.cumul_km,
            vmax_jour_kmh: p.vmax_jour_kmh,
            odometre_total: p.odometre_total,
            etat_vitesse: p.etat_vitesse,
            overspeed_alarm: p.overspeed_alarm,
            lat: p.lat,
            lng: p.lng,
            limit: vehLimit,
            deferred: p.deferred,
            latency: (p.t && p.tr) ? Math.max(0, new Date(p.tr).getTime() - new Date(p.t).getTime()) : null
          }))
      ).sort((a, b) => (a.t || a.tr || 0) - (b.t || b.tr || 0));

      latestExportHistory = {
        vehicle_id: vid,
        date: histDate,
        start_time: startTime || null,
        end_time: endTime || null,
        points: displayRows.map((p) => {
          const spd = p.can != null ? p.can : 0;
          const ptZone = getSpeedZone(spd, p.limit || vehLimit, p.etat_vitesse, p.overspeed_alarm);
          const coordText = (p.lat != null && p.lng != null) ? `${Number(p.lat).toFixed(5)}, ${Number(p.lng).toFixed(5)}` : "En attente";
          return {
            heure: fmtTimeSec(p.t),
            vitesse_hall_kmh: Number(fmtDec(spd, 1).replace(",", ".")),
            vitesse_gnss_kmh: p.gnss != null ? Number(fmtDec(p.gnss, 1).replace(",", ".")) : null,
            cumul_mission_km: p.cumul_km != null ? Number(fmtDec(p.cumul_km, 3).replace(",", ".")) : 0,
            vmax_jour_kmh: p.vmax_jour_kmh != null ? Number(fmtDec(p.vmax_jour_kmh, 1).replace(",", ".")) : Number(fmtDec(spd, 1).replace(",", ".")),
            odometre_km: p.odometre_total != null ? Number(fmtDec(p.odometre_total, 3).replace(",", ".")) : (p.cumul_km != null ? Number(fmtDec(p.cumul_km, 3).replace(",", ".")) : 0),
            zone_etat: ptZone.key,
            source: p.deferred ? "SD Différé" : "4G Direct",
            coordonnees_gps: coordText,
            latitude: p.lat,
            longitude: p.lng,
            differe: !!p.deferred
          };
        })
      };

      const tbody = $("#histRows");
      if (tbody) {
        if (!displayRows.length) {
          tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;padding:30px;color:var(--muted-foreground);">Aucun relevé disponible pour ce filtre.</td></tr>`;
          return;
        }
        tbody.innerHTML = displayRows.map((p, idx) => {
          const spd = p.can != null ? p.can : 0;
          const ptZone = getSpeedZone(spd, p.limit || vehLimit, p.etat_vitesse, p.overspeed_alarm);
          const zonePillClass = ptZone.key === "SURVITESSE" ? "danger" : ptZone.key === "PRE_ALERTE" ? "prealert" : "online";
          const zoneLabel = ptZone.key === "SURVITESSE" ? "SURVITESSE" : ptZone.key === "PRE_ALERTE" ? "PRE_ALERTE" : "NORMAL";
          const coordText = (p.lat != null && p.lng != null) ? `${Number(p.lat).toFixed(5)}, ${Number(p.lng).toFixed(5)}` : "En attente";
          return `
            <tr data-hidx="${idx}" style="cursor:pointer;">
              <td><strong>${fmtTimeSec(p.t)}</strong></td>
              <td><strong>${fmtDec(spd, 1)} km/h</strong></td>
              <td>${p.gnss != null ? `${fmtDec(p.gnss, 1)} km/h` : "—"}</td>
              <td>${p.cumul_km != null ? `${fmtDec(p.cumul_km, 3)} km` : "—"}</td>
              <td>${p.vmax_jour_kmh != null ? `${fmtDec(p.vmax_jour_kmh, 1)} km/h` : `${fmtDec(spd, 1)} km/h`}</td>
              <td>${p.odometre_total != null ? `${fmtDec(p.odometre_total, 3)} km` : (p.cumul_km != null ? `${fmtDec(p.cumul_km, 3)} km` : "—")}</td>
              <td><span class="status-pill ${zonePillClass}"><i class="dot"></i>${zoneLabel}</span></td>
              <td>${p.deferred ? '<span class="status-pill prealert">SD Différé</span>' : '<span class="status-pill online">4G Direct</span>'}</td>
              <td>${esc(coordText)}</td>
            </tr>
          `;
        }).join("");

        $$("tr[data-hidx]", tbody).forEach(tr => {
          tr.addEventListener("click", () => {
            const pt = displayRows[Number(tr.dataset.hidx)];
            if (!pt) return;
            const insp = $("#histInspectorBar");
            if (insp) {
              insp.style.display = "flex";
              if ($("#inspTime")) $("#inspTime").textContent = fmtTimeSec(pt.t);
              if ($("#inspCoords")) $("#inspCoords").textContent = (pt.lat != null && pt.lng != null) ? `${pt.lat.toFixed(5)}, ${pt.lng.toFixed(5)}` : "—";
              if ($("#inspSpeed")) $("#inspSpeed").textContent = `${int(pt.can)} km/h`;
              if ($("#inspMode")) $("#inspMode").textContent = pt.deferred ? "Différé (Micro-SD)" : "Temps réel (4G/MQTT)";
            }
            if (histMap && pt.lat != null && pt.lng != null) {
              histMap.flyTo([pt.lat, pt.lng], 16, { duration: 0.5 });
            }
          });
        });
      }
    }

    if ($("#histVehicle")) $("#histVehicle").addEventListener("change", loadHistTrack);
    if ($("#histDate")) $("#histDate").addEventListener("change", loadHistTrack);
    if ($("#historyStartTime")) {
      $("#historyStartTime").addEventListener("change", loadHistTrack);
      $("#historyStartTime").addEventListener("input", loadHistTrack);
    }
    if ($("#historyEndTime")) {
      $("#historyEndTime").addEventListener("change", loadHistTrack);
      $("#historyEndTime").addEventListener("input", loadHistTrack);
    }
    if ($("#histFilter")) $("#histFilter").addEventListener("change", loadHistTrack);

    /* ---------------- 7. Utilisateurs (Admin) ---------------- */
    let appUsersCache = [];
    let appEditingUserId = null;

    function renderAppUsersTable() {
      const tbody = $("#userRows");
      if (!tbody) return;
      if (!appUsersCache.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="empty">Aucun utilisateur.</td></tr>';
        return;
      }
      tbody.innerHTML = appUsersCache.map(u => {
        const uid = u.id || u.username;
        const isSelfUser = String(u.username || "").toLowerCase() === String(user.username || "").toLowerCase();
        const isEditing = appEditingUserId === uid;
        const activeVal = (u.active ?? u.actif) !== false;
        if (isEditing) {
          const lock = isSelfUser ? " disabled" : "";
          return `
            <tr data-user-id="${esc(uid)}">
              <td><strong>${esc(u.username)}</strong></td>
              <td><input type="email" class="field" data-edit-field="email" value="${esc(u.email || "")}" placeholder="email@domaine" style="height:32px;font-size:12.5px;"></td>
              <td>
                <select class="cell-select" data-edit-field="role"${lock}>
                  <option value="operateur"${u.role !== "admin" ? " selected" : ""}>Exploitant</option>
                  <option value="admin"${u.role === "admin" ? " selected" : ""}>Administrateur</option>
                </select>
              </td>
              <td>
                <label class="switch"><input type="checkbox" data-edit-field="active"${activeVal ? " checked" : ""}${lock}><span></span></label>
                <span class="state-text">${activeVal ? "Actif" : "Désactivé"}</span>
              </td>
              <td style="text-align:right;">
                <span class="actions" style="display:inline-flex;gap:6px;justify-content:flex-end;">
                  <button type="button" class="btn-action btn-primary" data-user-act="save" style="height:28px;padding:0 10px;font-size:11.5px;">Enregistrer</button>
                  <button type="button" class="btn-action" data-user-act="cancel" style="height:28px;padding:0 10px;font-size:11.5px;">Annuler</button>
                </span>
              </td>
            </tr>
          `;
        }
        return `
          <tr data-user-id="${esc(uid)}">
            <td><strong>${esc(u.username)}</strong></td>
            <td>${esc(u.email || "—")}</td>
            <td><span class="status-pill ${u.role === "admin" ? "online" : "stopped"}">${u.role === "admin" ? "Administrateur" : "Exploitant"}</span></td>
            <td><span class="status-pill ${activeVal ? "online" : "offline"}">${activeVal ? "Actif" : "Désactivé"}</span></td>
            <td style="text-align:right;">
              <button type="button" class="btn-action" data-user-act="manage" style="height:28px;padding:0 10px;font-size:11.5px;">Gérer</button>
            </td>
          </tr>
        `;
      }).join("");
    }

    async function loadUsersTable() {
      const tbody = $("#userRows");
      if (!tbody) return;
      try {
        appUsersCache = (Api && Api.listUsers) ? await Api.listUsers() : [];
      } catch (e) {
        appUsersCache = [];
      }
      renderAppUsersTable();
    }

    if ($("#userRows")) {
      $("#userRows").addEventListener("change", (e) => {
        const chk = e.target.closest('input[data-edit-field="active"]');
        if (!chk) return;
        const lbl = chk.closest("td") && chk.closest("td").querySelector(".state-text");
        if (lbl) lbl.textContent = chk.checked ? "Actif" : "Désactivé";
      });
      $("#userRows").addEventListener("click", async (e) => {
        const btn = e.target.closest("[data-user-act]");
        if (!btn) return;
        const tr = btn.closest("tr");
        const uid = tr && tr.dataset.userId;
        const act = btn.dataset.userAct;
        if (act === "manage") {
          appEditingUserId = uid;
          renderAppUsersTable();
        } else if (act === "cancel") {
          appEditingUserId = null;
          renderAppUsersTable();
        } else if (act === "save") {
          const emailEl = tr.querySelector('[data-edit-field="email"]');
          const roleEl = tr.querySelector('[data-edit-field="role"]');
          const actEl = tr.querySelector('[data-edit-field="active"]');
          const patch = { email: emailEl ? emailEl.value.trim() : "" };
          if (roleEl && !roleEl.disabled) patch.role = roleEl.value;
          if (actEl && !actEl.disabled) patch.active = actEl.checked;
          try {
            await Api.updateUser(uid, patch);
            appEditingUserId = null;
            toast("Modifications enregistrées.");
            await loadUsersTable();
          } catch (err) {
            toast("Erreur : " + err.message);
          }
        }
      });
    }

    if ($("#addUser")) {
      $("#addUser").addEventListener("click", () => {
        const dlg = $("#userDialog");
        if (dlg) dlg.showModal();
      });
    }

    if ($("#userForm")) {
      $("#userForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await Api.createUser({
            username: $("#uName").value.trim(),
            email: $("#uEmail").value.trim(),
            password: $("#uPass").value,
            role: $("#uRole").value
          });
          $("#userDialog").close();
          $("#userForm").reset();
          toast("Utilisateur créé avec succès.");
          loadUsersTable();
        } catch (err) {
          toast("Erreur : " + err.message);
        }
      });
    }

    $$("dialog [data-close]").forEach(btn => {
      btn.addEventListener("click", () => btn.closest("dialog").close());
    });

    /* ---------------- 8. Missions, Flotte & Paramètres ---------------- */
    async function loadSettingsForm() {
      try {
        if (!Api || !Api.getSettings) return;
        const s = await Api.getSettings();
        speedLimit = s.limit || 50;
        if ($("#setTelemInterval")) $("#setTelemInterval").value = s.telemInterval ?? 30;
        if ($("#setSdInterval")) $("#setSdInterval").value = s.sdInterval ?? 5;
        if ($("#setStopSleep")) $("#setStopSleep").value = s.stopSleep ?? 60;
        if ($("#setFraudDiffPct")) $("#setFraudDiffPct").value = s.fraudDiffPct ?? 20;
        if ($("#setRefresh")) $("#setRefresh").value = s.refresh;
        if ($("#setOffline")) $("#setOffline").value = s.offline;
        if ($("#setMqttBroker")) $("#setMqttBroker").value = s.mqttBroker || "broker.hivemq.com";
        if ($("#setMqttPort")) $("#setMqttPort").value = s.mqttPort || 1883;
        if ($("#setMqttTopicPrefix")) $("#setMqttTopicPrefix").value = s.mqttTopicPrefix || "bajaj";
      } catch (e) {}
    }

    if ($("#saveSettingsBtn")) {
      $("#saveSettingsBtn").addEventListener("click", async () => {
        try {
          await Api.saveSettings({
            telemInterval: Number(($("#setTelemInterval") && $("#setTelemInterval").value) || 30),
            sdInterval: Number(($("#setSdInterval") && $("#setSdInterval").value) || 5),
            stopSleep: Number(($("#setStopSleep") && $("#setStopSleep").value) || 60),
            fraudDiffPct: Number(($("#setFraudDiffPct") && $("#setFraudDiffPct").value) || 20),
            refresh: Number(($("#setRefresh") && $("#setRefresh").value) || 1),
            offline: Number(($("#setOffline") && $("#setOffline").value) || 35),
            mqttBroker: ($("#setMqttBroker") && $("#setMqttBroker").value.trim()) || "broker.hivemq.com",
            mqttPort: Number(($("#setMqttPort") && $("#setMqttPort").value) || 1883),
            mqttTopicPrefix: ($("#setMqttTopicPrefix") && $("#setMqttTopicPrefix").value.trim()) || "bajaj"
          });
          toast("Paramètres enregistrés et transmis aux boîtiers.");
          renderAll();
          drawSpeedTrend();
        } catch (err) {
          toast("Erreur sauvegarde : " + err.message);
        }
      });
    }

    function updateRegPhysicsPreview() {
      const box = $("#regPhysicsPreview span");
      if (!box) return;
      const diamMm = Math.max(50, Number(($("#regWheelDiam") && $("#regWheelDiam").value) || 410));
      const magnets = Math.max(1, Math.round(Number(($("#regMagnets") && $("#regMagnets").value) || 4)));
      const vmax = Math.max(5, Number(($("#regSpeedLimit") && $("#regSpeedLimit").value) || 50));
      const pM = Math.PI * (diamMm / 1000.0);
      const d0 = pM / magnets;
      const fact = 3.6 * d0;
      const pre = Math.max(0, vmax - 5);
      box.textContent = `P = ${pM.toFixed(3).replace(".", ",")} m · d₀ = ${d0.toFixed(3).replace(".", ",")} m · Facteur = ${fact.toFixed(3).replace(".", ",")} · Pré-alerte : ${pre} km/h · Critique : ${vmax} km/h`;
    }

    ["#regWheelDiam", "#regMagnets", "#regSpeedLimit"].forEach((sel) => {
      const el = $(sel);
      if (el) el.addEventListener("input", updateRegPhysicsPreview);
    });

    if ($("#addVehicleBtn")) {
      $("#addVehicleBtn").addEventListener("click", () => {
        updateRegPhysicsPreview();
        const dlg = $("#vehicleDialog");
        if (dlg) dlg.showModal();
      });
    }

    if ($("#vehicleForm")) {
      $("#vehicleForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const devId = $("#regDeviceId").value.trim();
        if (!devId) return;
        try {
          const created = await Api.registerVehicle({
            device_id: devId,
            id_boitier: devId,
            numero_sim: ($("#regSimNumber") && $("#regSimNumber").value.trim()) || "",
            plate: $("#regPlate").value.trim(),
            driver: $("#regDriver").value.trim(),
            diametre_pneu_mm: Number(($("#regWheelDiam") && $("#regWheelDiam").value) || 410),
            nb_aimants: Number(($("#regMagnets") && $("#regMagnets").value) || 4),
            speed_limit: Number($("#regSpeedLimit").value || 50),
            status: "offline"
          }, "prod");
          $("#vehicleDialog").close();
          $("#vehicleForm").reset();
          if ($("#regWheelDiam")) $("#regWheelDiam").value = "410";
          if ($("#regMagnets")) $("#regMagnets").value = "4";
          if ($("#regSpeedLimit")) $("#regSpeedLimit").value = "50";
          updateRegPhysicsPreview();
          selectedVehicleId = created.id || devId;
          userPickedVehicle = true;
          const syncTxt = created.config_sync_status === "synced" ? "Synchronisé" : "En attente du boîtier";
          toast(`Boîtier ${selectedVehicleId} enregistré · Config MQTT (${syncTxt}).`);
          await pollLiveFleet();
        } catch (err) {
          toast("Erreur enregistrement : " + err.message);
        }
      });
    }

    if ($("#resetMissionBtn")) {
      $("#resetMissionBtn").addEventListener("click", async () => {
        const targetId = ($("#missionVehicleSelect") && $("#missionVehicleSelect").value) || selectedVehicleId || "BAJAJ-OBU-01";
        try {
          const res = await Api.resetMission(targetId);
          toast(res.sent
            ? `Ordre RESET MISSION envoyé à ${targetId} (${res.topic || "MQTT"}) !`
            : `Ordre enregistré pour ${targetId} (MQTT en attente).`);
        } catch (err) {
          toast("Erreur reset mission : " + err.message);
        }
      });
    }

    if ($("#addMissionBtn")) {
      $("#addMissionBtn").addEventListener("click", () => {
        if ($("#resetMissionBtn")) $("#resetMissionBtn").click();
      });
    }

    if ($("#topbarAlertBtn")) {
      $("#topbarAlertBtn").addEventListener("click", () => switchView("alerts"));
    }

    ["#dashExportBtn", "#mapExportBtn", "#fleetExportBtn", "#tripsExportBtn", "#alertsExportBtn"].forEach(btnId => {
      const btn = $(btnId);
      if (!btn) return;
      btn.addEventListener("click", async () => {
        const expVid = ($("#histVehicle") && $("#histVehicle").value) || selectedVehicleId || (fleetVehicles[0] && fleetVehicles[0].id);
        const expDate = ($("#histDate") && $("#histDate").value) || todayISO();
        const expStart = ($("#historyStartTime") && $("#historyStartTime").value) || "";
        const expEnd = ($("#historyEndTime") && $("#historyEndTime").value) || "";
        let historyPoints = latestExportHistory.points || [];
        if (expVid && Api && Api.getTrack && (!latestExportHistory.points.length || latestExportHistory.vehicle_id !== expVid || latestExportHistory.date !== expDate || (latestExportHistory.start_time || "") !== expStart || (latestExportHistory.end_time || "") !== expEnd)) {
          try {
            const rawTrack = await Api.getTrack(expVid, expDate, expStart, expEnd);
            const vObj = fleetVehicles.find(v => v.id === expVid);
            const lim = (vObj && vObj.vitesse_max_kmh) ? Number(vObj.vitesse_max_kmh) : Number(speedLimit || 50);
            historyPoints = (rawTrack || [])
              .filter(p => inTimeRange(p.t != null ? p.t : p.tr, expStart, expEnd))
              .slice()
              .sort((a, b) => (a.t || a.tr || 0) - (b.t || b.tr || 0))
              .map((p) => {
                const spd = p.can != null ? p.can : 0;
                const z = getSpeedZone(spd, lim, p.etat_vitesse, p.overspeed_alarm);
                return {
                  heure: fmtTimeSec(p.t),
                  vitesse_hall_kmh: Number(Number(spd).toFixed(1)),
                  vitesse_gnss_kmh: p.gnss != null ? Number(Number(p.gnss).toFixed(1)) : null,
                  cumul_mission_km: p.cumul_km != null ? Number(Number(p.cumul_km).toFixed(3)) : 0,
                  vmax_jour_kmh: p.vmax_jour_kmh != null ? Number(Number(p.vmax_jour_kmh).toFixed(1)) : Number(Number(spd).toFixed(1)),
                  odometre_km: p.odometre_total != null ? Number(Number(p.odometre_total).toFixed(3)) : (p.cumul_km != null ? Number(Number(p.cumul_km).toFixed(3)) : 0),
                  zone_etat: z.key,
                  source: p.deferred ? "SD Différé" : "4G Direct",
                  coordonnees_gps: (p.lat != null && p.lng != null) ? `${Number(p.lat).toFixed(5)}, ${Number(p.lng).toFixed(5)}` : "En attente",
                  latitude: p.lat,
                  longitude: p.lng,
                  differe: !!p.deferred
                };
              });
          } catch (e) {}
        }
        const data = {
          exported_at: new Date().toISOString(),
          vehicles: fleetVehicles,
          alerts: alertsList,
          history_track: {
            vehicle_id: expVid,
            date: expDate,
            start_time: expStart || null,
            end_time: expEnd || null,
            total_points: historyPoints.length,
            deferred_points: historyPoints.filter(p => p.differe).length,
            points: historyPoints
          }
        };
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `obu-monitor-export-${expDate}.json`;
        a.click();
        URL.revokeObjectURL(url);
        toast(`Export téléchargé (${historyPoints.length} points d'historique inclus).`);
      });
    });

    function toast(msg) {
      const t = $("#toast");
      if (!t) return;
      t.textContent = msg;
      t.style.display = "block";
      setTimeout(() => { t.style.display = "none"; }, 3000);
    }

    /* ---------------- 9. Polling Temps Réel de l'API ---------------- */
    function updateConnectionUI(simStatus, hasAnyLive) {
      const dot = $("#sidebarConnDot");
      const title = $("#sidebarConnTitle");
      const text = $("#sidebarConnText");
      const pill = $("#topbarPill");
      const pillText = $("#topbarPillText");
      const footer = $("#footerNotice");
      const connEl = $("#connState");

      if (hasAnyLive) {
        if (dot) dot.className = "dot text-success";
        if (title) title.textContent = "Télémétrie en direct";
        const activeHw = fleetVehicles.find(v => v.gps_hardware);
        const geoMode = activeHw ? "GPS NEO-6M" : (userGeo.lat != null ? "Position réelle Web" : "En attente GPS");
        if (text) text.textContent = `${(simStatus && simStatus.mqtt_connected) ? "Broker MQTT" : "Liaison Série"} · ${geoMode}`;
        if (pill) pill.className = "status-pill online";
        if (pillText) pillText.textContent = "En direct · Boîtier OBU";
        if (footer && simStatus && simStatus.last_telemetry_at) {
          footer.textContent = `Connecté · Dernière trame reçue à ${fmtTimeSec(simStatus.last_telemetry_at)}`;
        }
        if (connEl) { connEl.dataset.state = "live"; connEl.textContent = "En direct"; }
      } else if (simStatus && (simStatus.connected || simStatus.mqtt_connected)) {
        if (dot) dot.className = "dot text-warning";
        if (title) title.textContent = "Système prêt";
        if (text) text.textContent = `En attente boîtier (${registeredVehicles.length} enregistré${registeredVehicles.length > 1 ? "s" : ""})…`;
        if (pill) pill.className = "status-pill online";
        if (pillText) pillText.textContent = "Système prêt · En attente boîtier";
        if (footer) footer.textContent = "Serveur actif · En attente de la première trame du boîtier OBU";
        if (connEl) { connEl.dataset.state = "wait"; connEl.textContent = "En attente…"; }
      } else {
        if (dot) dot.className = "dot text-warning";
        if (title) title.textContent = "Système prêt";
        if (text) text.textContent = userGeo.lat != null ? `Position : ${formatCoords(userGeo.lat, userGeo.lng)}` : "En attente boîtier · Géolocalisation…";
        if (pill) pill.className = "status-pill online";
        if (pillText) pillText.textContent = "Système prêt · En attente boîtier";
        if (footer) footer.textContent = "Serveur en attente de connexion MQTT / Boîtier OBU";
      }
    }

    let pollInFlight = false;
    async function pollLiveFleet() {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        if (!Api || !Api.getLive) return;
        const [vehRes, liveRes, simRes, infRes] = await Promise.all([
          Api.getVehicles ? Api.getVehicles().catch(() => null) : Promise.resolve(null),
          Api.getLive().catch(() => []),
          Api.getSimulationStatus ? Api.getSimulationStatus().catch(() => null) : Promise.resolve(null),
          Api.getInfractions ? Api.getInfractions().catch(() => []) : Promise.resolve([])
        ]);

        if (simRes) currentSimStatus = simRes;
        serverReachable = Array.isArray(vehRes);
        if (serverReachable) {
          registeredVehicles = vehRes;
          if (registeredVehicles.length === 0) {
            purgeStaleFleetCache();
          }
        }

        const liveById = new Map();
        (liveRes || []).forEach(lv => {
          if (lv && lv.id) liveById.set(lv.id, lv);
        });

        const offlineMs = (C.OFFLINE_AFTER_S || 35) * 1000;
        const nowMs = Date.now();
        let hasAnyLive = false;

        const mergedReal = registeredVehicles.map(rv => {
          const lv = liveById.get(rv.id);
          const spd = lv ? (lv.can != null ? lv.can : lv.gnss != null ? lv.gnss : 0) : 0;
          const isRecent = lv && lv.t ? ((nowMs - lv.t) <= offlineMs) : !!lv;
          if (lv && isRecent) hasAnyLive = true;
          const etat = !lv ? "offline" : !isRecent ? "offline" : (spd < 1 ? "stopped" : "online");

          // Priorité absolue aux coordonnées réelles du module NEO-6M si non nulles
          const hasHwGps = !!(lv && lv.gps_hardware && lv.lat != null && lv.lng != null);
          let lat = null;
          let lng = null;
          let gpsSource = "none";

          if (hasHwGps) {
            lat = lv.lat;
            lng = lv.lng;
            gpsSource = "hardware";
            if (!mapCenteredOnHw) {
              mapCenteredOnHw = true;
              if (dashMap) dashMap.setView([lat, lng], GEO_ZOOM, { animate: true });
              if (liveMap) liveMap.setView([lat, lng], GEO_ZOOM, { animate: true });
            }
          } else if (userGeo.lat != null && userGeo.lng != null) {
            lat = userGeo.lat;
            lng = userGeo.lng;
            gpsSource = "browser";
            if (lv && (lv.lat == null || lv.lng == null)) {
              pushBrowserLocationToServer(userGeo.lat, userGeo.lng, false);
            }
          } else if (lv && lv.lat != null && lv.lng != null) {
            lat = lv.lat;
            lng = lv.lng;
            gpsSource = lv.gps_source || "browser";
          }

          return {
            id: rv.id,
            id_boitier: rv.id_boitier || rv.imei || rv.id,
            numero_sim: rv.numero_sim || "",
            diametre_pneu_mm: rv.diametre_pneu_mm || 410,
            nb_aimants: rv.nb_aimants || 4,
            vitesse_prealerte_kmh: rv.vitesse_prealerte_kmh != null ? rv.vitesse_prealerte_kmh : Math.max(0, (rv.maxSpeed != null ? rv.maxSpeed : speedLimit) - 5),
            config_sync_status: (lv && lv.config_sync_status) || rv.config_sync_status || "pending",
            nom: (lv && lv.name) || rv.name || rv.id,
            immatriculation: (lv && lv.plate) || rv.plate || "—",
            plaque: rv.plate || "",
            chauffeur: rv.driver || "Boîtier OBU",
            ville: null,
            latitude: lat,
            longitude: lng,
            gps_source: gpsSource,
            gps_hardware: hasHwGps,
            vitesse: spd,
            vitesse_can: lv && lv.can != null ? lv.can : spd,
            vitesse_gnss: lv && lv.gnss != null ? lv.gnss : null,
            vitesse_max_kmh: (lv && lv.limit != null) ? lv.limit : (rv.maxSpeed != null ? rv.maxSpeed : speedLimit),
            etat_vitesse: lv && lv.etat_vitesse ? lv.etat_vitesse : null,
            pre_alerte: !!(lv && lv.pre_alerte),
            overspeed_alarm: !!(lv && lv.overspeed_alarm),
            distance_mission: lv && lv.cumul_km != null ? lv.cumul_km : (lv && lv.distance_km != null ? lv.distance_km : 0),
            odometre_total: lv && lv.odometre_total != null ? lv.odometre_total : 0,
            vitesse_max_jour: lv && lv.vmax_jour_kmh != null ? lv.vmax_jour_kmh : spd,
            etat,
            hasLive: !!lv,
            last_seen: lv ? lv.t : null,
            is_demo: false
          };
        });

        // Ajoute d'éventuels véhicules live non présents dans registeredVehicles
        liveById.forEach((lv, id) => {
          if (!mergedReal.some(v => v.id === id)) {
            hasAnyLive = true;
            const spd = lv.can != null ? lv.can : (lv.gnss != null ? lv.gnss : 0);
            const hasHwGps = !!(lv.gps_hardware && lv.lat != null && lv.lng != null);
            const lat = hasHwGps ? lv.lat : (userGeo.lat != null ? userGeo.lat : lv.lat);
            const lng = hasHwGps ? lv.lng : (userGeo.lng != null ? userGeo.lng : lv.lng);
            mergedReal.push({
              id,
              nom: lv.name || id,
              immatriculation: lv.plate || "—",
              chauffeur: "Boîtier OBU",
              ville: null,
              latitude: lat != null ? lat : null,
              longitude: lng != null ? lng : null,
              gps_source: hasHwGps ? "hardware" : (lat != null ? "browser" : "none"),
              gps_hardware: hasHwGps,
              vitesse: spd,
              vitesse_can: lv.can != null ? lv.can : spd,
              vitesse_gnss: lv.gnss != null ? lv.gnss : null,
              vitesse_max_kmh: lv.limit != null ? lv.limit : speedLimit,
              etat_vitesse: lv.etat_vitesse || null,
              pre_alerte: !!lv.pre_alerte,
              overspeed_alarm: !!lv.overspeed_alarm,
              distance_mission: lv.cumul_km != null ? lv.cumul_km : (lv.distance_km || 0),
              odometre_total: lv.odometre_total != null ? lv.odometre_total : 0,
              vitesse_max_jour: lv.vmax_jour_kmh != null ? lv.vmax_jour_kmh : spd,
              etat: spd < 1 ? "stopped" : "online",
              hasLive: true,
              last_seen: lv.t,
              is_demo: false
            });
          }
        });

        // Lorsque le serveur répond, n'afficher que la flotte réelle ; fallback démo uniquement hors-ligne
        if (serverReachable) {
          fleetVehicles = mergedReal;
        } else {
          const realIds = new Set(mergedReal.map(v => v.id));
          fleetVehicles = mergedReal.concat(DEFAULT_BAJAJ_FLEET.filter(d => !realIds.has(d.id)));
        }

        if (!fleetVehicles.some(v => v.id === selectedVehicleId)) {
          selectedVehicleId = fleetVehicles.length > 0 ? fleetVehicles[0].id : null;
        }

        // Sélectionne automatiquement le premier véhicule actif dès réception de sa première trame
        if (hasAnyLive && !autoSelectedLiveOnce && !userPickedVehicle) {
          const firstLive = mergedReal.find(v => v.hasLive);
          if (firstLive) {
            selectedVehicleId = firstLive.id;
            autoSelectedLiveOnce = true;
            if (dashMap && firstLive.latitude != null && firstLive.longitude != null) {
              dashMap.setView([firstLive.latitude, firstLive.longitude], GEO_ZOOM, { animate: true });
            }
          }
        }

        // Fusion des infractions réelles du serveur
        if (Array.isArray(infRes) && infRes.length > 0) {
          const realAlerts = infRes.slice().reverse().map((inf, idx) => {
            const vObj = fleetVehicles.find(v => v.id === inf.vehicle);
            const infLat = inf.lat != null ? inf.lat : (vObj ? vObj.latitude : userGeo.lat);
            const infLng = inf.lng != null ? inf.lng : (vObj ? vObj.longitude : userGeo.lng);
            const coordLabel = (infLat != null && infLng != null)
              ? `${Number(infLat).toFixed(4)}, ${Number(infLng).toFixed(4)} (${inf.gps_source === "hardware" ? "GPS NEO-6M" : "Position Web"})`
              : "Position en attente";
            return {
              id: `srv-${inf.id || idx}`,
              vehicule_id: inf.vehicle,
              nom: vObj ? vObj.nom : inf.vehicle,
              chauffeur: vObj ? vObj.chauffeur : "Boîtier OBU",
              horodatage: inf.t || Date.now(),
              vitesse: inf.speed || 0,
              limite: inf.limit || speedLimit,
              lieu: coordLabel,
              latitude: infLat,
              longitude: infLng,
              latence: inf.latency || 0,
              mode: inf.deferred ? "Différé · SD" : "Direct MQTT/4G"
            };
          });
          alertsList = serverReachable ? realAlerts : realAlerts.concat(DEFAULT_ALERTS);
        } else {
          alertsList = serverReachable ? [] : [...DEFAULT_ALERTS];
        }

        // Met à jour la courbe de vitesse et l'onglet Historique (y compris rattrapage Différé /history)
        const trackTarget = fleetVehicles.find(v => v.id === selectedVehicleId) || mergedReal.find(v => v.hasLive);
        if (trackTarget && Api.getTrack) {
          const pts = await Api.getTrack(trackTarget.id, todayISO()).catch(() => []);
          liveTrackSeries = Array.isArray(pts) ? pts : [];
        } else {
          liveTrackSeries = [];
        }
        const tripsView = $("#view-trips");
        if (tripsView && tripsView.classList.contains("is-active") && Api.getTrack) {
          const curHistId = $("#histVehicle") ? $("#histVehicle").value : (trackTarget && trackTarget.id);
          if (curHistId) {
            const hDate = $("#histDate") ? $("#histDate").value : todayISO();
            const hStart = $("#historyStartTime") ? $("#historyStartTime").value : "";
            const hEnd = $("#historyEndTime") ? $("#historyEndTime").value : "";
            const hPtsRaw = (trackTarget && curHistId === trackTarget.id && !hStart && !hEnd && hDate === todayISO())
              ? liveTrackSeries
              : await Api.getTrack(curHistId, hDate, hStart, hEnd).catch(() => []);
            const hPts = (hPtsRaw || []).filter(p => inTimeRange(p.t != null ? p.t : p.tr, hStart, hEnd));
            const defCount = hPts.filter(p => p.deferred).length;
            const sig = `${curHistId}:${hDate}:${hStart}:${hEnd}:${hPts.length}:${defCount}`;
            if (window.__lastTripsSig !== sig) {
              window.__lastTripsSig = sig;
              loadHistTrack();
            }
          }
        }

        updateConnectionUI(currentSimStatus, hasAnyLive);
        updateLocationLabels();
        populateMapVehicleSelect();
      } catch (e) {
        // Mode démonstration autonome si serveur injoignable
      } finally {
        pollInFlight = false;
      }

      renderAll();
      drawSpeedTrend();
    }

    function renderAll() {
      renderKPIs();
      renderDashVehicleList();
      renderFleetCards();
      renderAlerts();
      renderMissions();
      updateMapMarkers();
      updateMapSelectedVehicle();
      updateLocationLabels();
    }

    // Premier rendu immédiat + géolocalisation navigateur + synchronisation serveur
    initGeolocation();
    populateMapVehicleSelect();
    loadSettingsForm();
    renderAll();
    drawSpeedTrend();
    pollLiveFleet();

    // Boucle de rafraîchissement temps réel (500 ms par défaut)
    const pollInterval = Math.max(C.LIVE_POLL_MS || 500, 500);
    setInterval(pollLiveFleet, pollInterval);
  }
})();
