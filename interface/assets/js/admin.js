/* ==========================================================
   Administration & Banc de Test Isolé (Vigie / OBU Monitor)
   ========================================================== */
(function () {
  "use strict";

  const C = window.APP_CONFIG || {};
  const Api = window.Api;
  const Session = window.Session;
  const me = Session.user;

  if (!Session.token) { location.replace("./login.html"); return; }
  if (!me || me.role !== "admin") { location.replace("./app.html"); return; }

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad = (n) => String(n).padStart(2, "0");
  const int = (n) => (n == null || isNaN(n) ? "—" : String(Math.round(n)));
  const fmtDec = (n, d = 1) => (n == null || isNaN(n) ? "—" : Number(n).toFixed(d).replace(".", ","));
  const fmtTimeSec = (t) => t ? new Date(t).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—";
  const todayISO = () => {
    const d = new Date();
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  };

  $("#userName").textContent = me.username || "";
  $("#logout").addEventListener("click", () => { Session.clear(); location.href = "./login.html"; });

  /* ---------- Utilitaires ---------- */
  let toastTimer = null;
  function toast(text, kind) {
    const t = $("#toast");
    t.textContent = text;
    t.dataset.kind = kind || "ok";
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3400);
  }

  function onApiError(e) {
    if (e && e.status === 401) { Session.clear(); location.replace("./login.html"); return true; }
    if (e && e.status === 403 && /admin/i.test(e.message || "")) { location.replace("./app.html"); return true; }
    return false;
  }

  function confirmAction(title, text, okLabel) {
    return new Promise((resolve) => {
      const dlg = $("#confirmDialog");
      $("#confirmTitle").textContent = title;
      $("#confirmText").textContent = text;
      $("#confirmOk").textContent = okLabel || "Confirmer";
      dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true });
      dlg.returnValue = "cancel";
      dlg.showModal();
    });
  }

  function dialogMessage(form, text) {
    const el = $("[data-msg]", form);
    if (el) el.textContent = text || "";
  }

  $$("dialog [data-close]").forEach((b) => b.addEventListener("click", () => b.closest("dialog").close()));

  const isSelf = (u) => String(u.username).toLowerCase() === String(me.username).toLowerCase();

  /* ==========================================================
     1. Utilisateurs & Validation Réinitialisation Mot de Passe
     ========================================================== */
  let users = [];
  let resetRequests = [];
  let editingUserId = null;

  function renderUsers() {
    if (!users.length) {
      $("#userRows").innerHTML = '<tr><td colspan="5" class="empty">Aucun utilisateur.</td></tr>';
      return;
    }
    $("#userRows").innerHTML = users.map((u) => {
      const self = isSelf(u);
      const lock = self ? ' disabled title="Vous ne pouvez pas modifier votre propre rôle ou désactiver votre propre compte"' : "";
      const isEditing = editingUserId === u.id;
      if (isEditing) {
        return '<tr data-id="' + esc(u.id) + '">' +
          "<td><strong>" + esc(u.username) + "</strong>" + (self ? ' <span class="chip chip--deferred">vous</span>' : "") + "</td>" +
          '<td><input type="email" class="field" data-edit-field="email" value="' + esc(u.email || "") + '" placeholder="email@domaine" style="height:32px;font-size:12.5px;"></td>' +
          '<td><select class="cell-select" data-edit-field="role" aria-label="Rôle de ' + esc(u.username) + '"' + lock + ">" +
            '<option value="operateur"' + (u.role !== "admin" ? " selected" : "") + ">Exploitant</option>" +
            '<option value="admin"' + (u.role === "admin" ? " selected" : "") + ">Administrateur</option></select></td>" +
          '<td><label class="switch"><input type="checkbox" data-edit-field="active" aria-label="Compte de ' + esc(u.username) + ' actif"' + (u.active ? " checked" : "") + lock + "><span></span></label>" +
            '<span class="state-text">' + (u.active ? "Actif" : "Désactivé") + "</span></td>" +
          '<td class="r"><span class="actions">' +
            '<button class="btn-action btn-primary" type="button" data-act="save-user" style="height:28px;padding:0 10px;font-size:11.5px;">Enregistrer</button>' +
            '<button class="btn-action" type="button" data-act="cancel-user" style="height:28px;padding:0 10px;font-size:11.5px;">Annuler</button>' +
          "</span></td></tr>";
      }
      return '<tr data-id="' + esc(u.id) + '">' +
        "<td><strong>" + esc(u.username) + "</strong>" + (self ? ' <span class="chip chip--deferred">vous</span>' : "") + "</td>" +
        "<td>" + esc(u.email || "—") + "</td>" +
        '<td><span class="status-pill ' + (u.role === "admin" ? "online" : "stopped") + '">' + (u.role === "admin" ? "Administrateur" : "Exploitant") + "</span></td>" +
        '<td><span class="status-pill ' + (u.active ? "online" : "offline") + '">' + (u.active ? "Actif" : "Désactivé") + "</span></td>" +
        '<td class="r"><span class="actions">' +
          '<button class="btn-action" type="button" data-act="manage" style="height:28px;padding:0 10px;font-size:11.5px;">Gérer</button>' +
          '<button class="btn btn--ghost btn--small btn--danger" type="button" data-act="delete"' + lock + ">Supprimer</button></span></td></tr>";
    }).join("");
  }

  function renderResetRequests() {
    const tbody = $("#resetRequestRows");
    if (!tbody) return;
    if (!resetRequests.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="empty">Aucune demande de réinitialisation en attente.</td></tr>';
      return;
    }
    tbody.innerHTML = resetRequests.map((r) => {
      const isApp = r.status === "APPROVED";
      const badge = isApp
        ? '<span class="status-pill online">Validée (en cours)</span>'
        : '<span class="status-pill prealert">En attente</span>';
      const dt = r.created_at ? new Date(r.created_at).toLocaleString("fr-FR") : "—";
      const actions = isApp
        ? '<span class="muted">Autorisée</span>'
        : '<span class="actions">' +
            '<button class="btn btn--small" type="button" data-reset-act="approve" style="background:var(--primary);color:#fff;">Valider</button>' +
            '<button class="btn btn--ghost btn--small btn--danger" type="button" data-reset-act="reject">Refuser</button>' +
          "</span>";
      return '<tr data-token="' + esc(r.token) + '">' +
        "<td><strong>" + esc(r.username) + "</strong>" + (r.user_email ? '<span class="sub">' + esc(r.user_email) + "</span>" : "") + "</td>" +
        "<td>" + esc(dt) + "</td>" +
        "<td>" + badge + "</td>" +
        '<td class="r">' + actions + "</td></tr>";
    }).join("");
  }

  async function loadResetRequests() {
    try {
      if (!Api.listResetRequests) return;
      resetRequests = await Api.listResetRequests();
      renderResetRequests();
    } catch (e) { /* ignore */ }
  }

  async function updateSidebarAlertBadge() {
    try {
      if (!$("#navAlertCount") || !Api.getInfractions) return;
      const list = await Api.getInfractions(null, todayISO(), null, null, "prod");
      $("#navAlertCount").textContent = String((list || []).length);
    } catch (e) { /* ignore */ }
  }

  async function loadUsers() {
    try {
      users = await Api.listUsers();
      renderUsers();
      loadResetRequests();
      updateSidebarAlertBadge();
    } catch (e) {
      if (onApiError(e)) return;
      $("#userRows").innerHTML = '<tr><td colspan="5" class="empty">Impossible de charger les utilisateurs : ' + esc(e.message) + "</td></tr>";
    }
  }

  if ($("#refreshResetsBtn")) {
    $("#refreshResetsBtn").addEventListener("click", loadResetRequests);
  }

  if ($("#resetRequestRows")) {
    $("#resetRequestRows").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-reset-act]");
      if (!btn) return;
      const tok = btn.closest("tr").dataset.token;
      try {
        if (btn.dataset.resetAct === "approve") {
          await Api.approveResetRequest(tok);
          toast("Demande validée : l'utilisateur peut choisir son nouveau mot de passe.");
        } else {
          await Api.rejectResetRequest(tok);
          toast("Demande refusée.");
        }
        loadResetRequests();
      } catch (err) {
        toast("Erreur : " + err.message, "error");
      }
    });
  }

  $("#userRows").addEventListener("change", (e) => {
    const chk = e.target.closest('input[data-edit-field="active"]');
    if (!chk) return;
    const lbl = chk.closest("td") && chk.closest("td").querySelector(".state-text");
    if (lbl) lbl.textContent = chk.checked ? "Actif" : "Désactivé";
  });

  $("#userRows").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const tr = btn.closest("tr");
    const id = tr.dataset.id;
    const u = users.find((x) => x.id === id);
    const act = btn.dataset.act;
    if (act === "manage") {
      editingUserId = id;
      renderUsers();
      return;
    }
    if (act === "cancel-user") {
      editingUserId = null;
      renderUsers();
      return;
    }
    if (act === "save-user") {
      const emailEl = tr.querySelector('[data-edit-field="email"]');
      const roleEl = tr.querySelector('[data-edit-field="role"]');
      const actEl = tr.querySelector('[data-edit-field="active"]');
      const newEmail = emailEl ? emailEl.value.trim() : "";
      const patch = { email: newEmail };
      if (roleEl && !roleEl.disabled) patch.role = roleEl.value;
      if (actEl && !actEl.disabled) patch.active = actEl.checked;
      try {
        await Api.updateUser(id, patch);
        if (isSelf(u) && Session.user) {
          Session.save(Session.token, Object.assign({}, Session.user, { email: newEmail }));
        }
        editingUserId = null;
        toast("Modifications enregistrées.");
        await loadUsers();
      } catch (err) {
        if (onApiError(err)) return;
        toast(err.message, "error");
      }
      return;
    }
    if (act !== "delete") return;
    if (!await confirmAction("Supprimer " + u.username + " ?", "Ce compte ne pourra plus se connecter. Cette action est définitive.", "Supprimer")) return;
    try {
      await Api.deleteUser(id);
      toast("Utilisateur supprimé.");
    } catch (err) {
      if (onApiError(err)) return;
      toast(err.message, "error");
    }
    loadUsers();
  });

  if ($("#emailForm")) {
    $("#emailForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!$("#emailForm").checkValidity()) { $("#emailForm").reportValidity(); return; }
      const newEmail = $("#editEmailInput").value.trim();
      try {
        await Api.updateUser(editingEmailUserId, { email: newEmail });
        if (isSelf({ username: editingEmailUserId }) && Session.user) {
          Session.save(Session.token, Object.assign({}, Session.user, { email: newEmail }));
        }
        $("#emailDialog").close();
        toast("Adresse e-mail mise à jour.");
        loadUsers();
      } catch (err) {
        if (onApiError(err)) return;
        dialogMessage($("#emailForm"), err.message);
      }
    });
  }

  const userDialog = $("#userDialog");
  const userForm = $("#userForm");
  $("#addUser").addEventListener("click", () => {
    userForm.reset();
    dialogMessage(userForm, "");
    userDialog.showModal();
    $("#nuName").focus();
  });
  userForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!userForm.checkValidity()) { userForm.reportValidity(); return; }
    const d = new FormData(userForm);
    try {
      await Api.createUser({ username: d.get("username").trim(), email: d.get("email").trim(), password: d.get("password"), role: d.get("role") });
      userDialog.close();
      toast("Utilisateur ajouté.");
      loadUsers();
    } catch (err) {
      if (onApiError(err)) return;
      dialogMessage(userForm, err.message);
    }
  });

  /* ==========================================================
     2. Véhicules Production (Paramètres physiques & Sync MQTT)
     ========================================================== */
  let vehicles = [];
  let defaultLimit = null;
  let editingVehicle = null;

  function renderVehicles() {
    if (!vehicles.length) {
      $("#vehicleRows").innerHTML = '<tr><td colspan="6" class="empty">Aucun véhicule de production. Ajoutez le premier pour recevoir ses positions.</td></tr>';
      return;
    }
    $("#vehicleRows").innerHTML = vehicles.map((v) => {
      const vmax = v.maxSpeed != null ? v.maxSpeed : (defaultLimit != null ? defaultLimit : 50);
      const vpre = v.preAlertSpeed != null ? v.preAlertSpeed : Math.max(0, vmax - 5);
      const thresholds = "<strong>" + esc(vpre) + "</strong> / <strong>" + esc(vmax) + "</strong> km/h";
      const simTag = v.numero_sim ? '<span class="sub">SIM : ' + esc(v.numero_sim) + "</span>" : '<span class="sub">SIM non renseignée</span>';
      const wheelTag = '<span class="sub">Pneu ' + esc(v.diametre_pneu_mm || 410) + " mm · N=" + esc(v.nb_aimants || 4) + "</span>";
      const isSynced = v.config_sync_status === "synced";
      const syncPill = isSynced
        ? '<span class="status-pill online" style="margin-left:6px;">Synchronisé</span>'
        : '<span class="status-pill prealert" style="margin-left:6px;">En attente du boîtier</span>';
      const imeiBadge = (v.id_boitier || v.imei)
        ? '<code style="background:var(--info-soft);color:var(--info-ink);padding:3px 8px;border-radius:0;font-weight:600;font-size:12px;">' + esc(v.id_boitier || v.imei) + "</code>" + syncPill
        : '<span style="color:var(--destructive);font-size:12px;">Non appairé</span>';
      return '<tr data-id="' + esc(v.id) + '">' +
        "<td><strong>" + esc(v.name) + '</strong><span class="sub">' + esc(v.id) + "</span>" + wheelTag + "</td>" +
        "<td>" + (v.plate ? esc(v.plate) : '<span class="muted">—</span>') + simTag + "</td>" +
        "<td>" + (v.driver ? esc(v.driver) : '<span class="muted">—</span>') + "</td>" +
        '<td class="r">' + thresholds + "</td>" +
        "<td>" + imeiBadge + "</td>" +
        '<td class="r"><span class="actions">' +
          '<button class="btn btn--small" type="button" data-act="sync" title="Synchroniser la configuration vers le boîtier">Sync</button>' +
          '<button class="btn btn--ghost btn--small" type="button" data-act="edit">Modifier</button>' +
          '<button class="btn btn--ghost btn--small btn--danger" type="button" data-act="delete">Supprimer</button></span></td></tr>';
    }).join("");
  }

  async function loadVehicles() {
    try {
      const res = await Promise.all([Api.getVehicles("prod"), Api.getSettings("prod").catch(() => null)]);
      vehicles = res[0];
      defaultLimit = res[1] ? res[1].limit : null;
      renderVehicles();
    } catch (e) {
      if (onApiError(e)) return;
      $("#vehicleRows").innerHTML = '<tr><td colspan="6" class="empty">Impossible de charger les véhicules : ' + esc(e.message) + "</td></tr>";
    }
  }

  function showKey(key) {
    $("#keyValue").textContent = key;
    $("#keyDialog").showModal();
  }
  $("#copyKey").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("#keyValue").textContent);
      toast("Clé copiée.");
    } catch (e) {
      toast("Copie impossible : sélectionnez la clé et copiez-la à la main.", "error");
    }
  });

  const vehicleDialog = $("#vehicleDialog");
  const vehicleForm = $("#vehicleForm");

  function updateAdminPhysicsPreview() {
    const box = $("#vPhysicsPreview span");
    if (!box) return;
    const diamMm = Math.max(50, Number(($("#vWheelDiam") && $("#vWheelDiam").value) || 410));
    const magnets = Math.max(1, Math.round(Number(($("#vMagnets") && $("#vMagnets").value) || 4)));
    const vmax = Math.max(5, Number(($("#vMax") && $("#vMax").value) || defaultLimit || 50));
    const pM = Math.PI * (diamMm / 1000.0);
    const d0 = pM / magnets;
    const fact = 3.6 * d0;
    const pre = Math.max(0, vmax - 5);
    box.textContent = "P = " + pM.toFixed(3).replace(".", ",") + " m · d₀ = " + d0.toFixed(3).replace(".", ",") + " m · Facteur = " + fact.toFixed(3).replace(".", ",") + " · Pré-alerte : " + pre + " km/h · Critique : " + vmax + " km/h";
  }
  ["#vWheelDiam", "#vMagnets", "#vMax"].forEach((sel) => {
    const el = $(sel);
    if (el) el.addEventListener("input", updateAdminPhysicsPreview);
  });

  function openVehicleDialog(v) {
    editingVehicle = v || null;
    vehicleForm.reset();
    dialogMessage(vehicleForm, "");
    $("#vehicleDialogTitle").textContent = v ? "Modifier le véhicule" : "Ajouter un véhicule";
    $("#vId").value = v ? v.id : "";
    $("#vId").disabled = !!v;
    $("#vImei").value = v ? (v.id_boitier || v.imei || "") : "";
    if ($("#vSimNumber")) $("#vSimNumber").value = v ? (v.numero_sim || "") : "";
    $("#vName").value = v ? v.name : "";
    $("#vPlate").value = v ? v.plate : "";
    $("#vDriver").value = v ? v.driver : "";
    if ($("#vWheelDiam")) $("#vWheelDiam").value = v && v.diametre_pneu_mm ? v.diametre_pneu_mm : 410;
    if ($("#vMagnets")) $("#vMagnets").value = v && v.nb_aimants ? v.nb_aimants : 4;
    $("#vMax").value = v && v.maxSpeed != null ? v.maxSpeed : "";
    $("#vMax").placeholder = defaultLimit != null ? "Par défaut : " + defaultLimit : "50";
    updateAdminPhysicsPreview();
    vehicleDialog.showModal();
    (v ? $("#vImei") : $("#vId")).focus();
  }

  $("#addVehicle").addEventListener("click", () => openVehicleDialog(null));

  vehicleForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!vehicleForm.checkValidity()) { vehicleForm.reportValidity(); return; }
    const maxRaw = $("#vMax").value.trim();
    const vid = $("#vId").value.trim();
    const imei = $("#vImei").value.trim();
    const data = {
      name: $("#vName").value.trim(),
      plate: $("#vPlate").value.trim(),
      driver: $("#vDriver").value.trim(),
      id_boitier: imei,
      imei: imei,
      numero_sim: ($("#vSimNumber") && $("#vSimNumber").value.trim()) || "",
      diametre_pneu_mm: Number(($("#vWheelDiam") && $("#vWheelDiam").value) || 410),
      nb_aimants: Number(($("#vMagnets") && $("#vMagnets").value) || 4),
      maxSpeed: maxRaw === "" ? null : Number(maxRaw)
    };
    try {
      if (editingVehicle) {
        const upd = await Api.updateVehicle(editingVehicle.id, data, "prod");
        vehicleDialog.close();
        toast("Véhicule mis à jour · Config MQTT (" + (upd.config_sync_status === "synced" ? "Synchronisé" : "En attente du boîtier") + ").");
      } else {
        const created = await Api.createVehicle(Object.assign({ id: vid }, data), "prod");
        vehicleDialog.close();
        toast("Véhicule ajouté · Config MQTT (" + (created.config_sync_status === "synced" ? "Synchronisé" : "En attente du boîtier") + ").");
      }
      loadVehicles();
    } catch (err) {
      if (onApiError(err)) return;
      dialogMessage(vehicleForm, err.message);
    }
  });

  $("#vehicleRows").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const id = btn.closest("tr").dataset.id;
    const v = vehicles.find((x) => x.id === id);
    try {
      if (btn.dataset.act === "sync") {
        const res = await Api.syncVehicleConfig(id, "prod");
        toast(res.config_sync_status === "synced"
          ? "Configuration synchronisée avec " + id + "."
          : "Configuration mise en file d'attente pour " + id + " (" + (res.config_sync ? res.config_sync.topic : "MQTT") + ").");
        loadVehicles();
      } else if (btn.dataset.act === "edit") {
        openVehicleDialog(v);
      } else if (btn.dataset.act === "key") {
        if (!await confirmAction("Régénérer la clé de " + v.name + " ?", "L'ancienne clé cesse de fonctionner.", "Régénérer")) return;
        const res = await Api.regenerateKey(id, "prod");
        if (res.key) showKey(res.key);
      } else if (btn.dataset.act === "delete") {
        if (!await confirmAction("Supprimer " + v.name + " ?", "Le véhicule disparaît de la supervision.", "Supprimer")) return;
        await Api.deleteVehicle(id, "prod");
        toast("Véhicule supprimé.");
        loadVehicles();
      }
    } catch (err) {
      if (onApiError(err)) return;
      toast(err.message, "error");
    }
  });

  /* ==========================================================
     3. Paramètres Production
     ========================================================== */
  const settingsForm = $("#settingsForm");

  async function loadSettings() {
    try {
      const s = await Api.getSettings("prod");
      if ($("#setTelemInterval")) $("#setTelemInterval").value = s.telemInterval ?? 30;
      if ($("#setSdInterval")) $("#setSdInterval").value = s.sdInterval ?? 5;
      if ($("#setStopSleep")) $("#setStopSleep").value = s.stopSleep ?? 60;
      if ($("#setFraudDiffPct")) $("#setFraudDiffPct").value = s.fraudDiffPct ?? 20;
      if ($("#setRefresh")) $("#setRefresh").value = s.refresh;
      if ($("#setOffline")) $("#setOffline").value = s.offline;
      if ($("#setMqttBroker")) $("#setMqttBroker").value = s.mqttBroker || "broker.hivemq.com";
      if ($("#setMqttPort")) $("#setMqttPort").value = s.mqttPort || 1883;
      if ($("#setMqttTopicPrefix")) $("#setMqttTopicPrefix").value = s.mqttTopicPrefix || "bajaj";
    } catch (e) {
      if (onApiError(e)) return;
      $("[data-msg]", settingsForm).textContent = "Impossible de charger les paramètres : " + e.message;
    }
  }

  settingsForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("[data-msg]", settingsForm);
    msg.textContent = "";
    if (!settingsForm.checkValidity()) { settingsForm.reportValidity(); return; }
    try {
      await Api.saveSettings({
        telemInterval: Number(($("#setTelemInterval") && $("#setTelemInterval").value) || 30),
        sdInterval: Number(($("#setSdInterval") && $("#setSdInterval").value) || 5),
        stopSleep: Number(($("#setStopSleep") && $("#setStopSleep").value) || 60),
        fraudDiffPct: Number(($("#setFraudDiffPct") && $("#setFraudDiffPct").value) || 20),
        refresh: Number($("#setRefresh").value),
        offline: Number($("#setOffline").value),
        mqttBroker: ($("#setMqttBroker") && $("#setMqttBroker").value.trim()) || "broker.hivemq.com",
        mqttPort: Number(($("#setMqttPort") && $("#setMqttPort").value) || 1883),
        mqttTopicPrefix: ($("#setMqttTopicPrefix") && $("#setMqttTopicPrefix").value.trim()) || "bajaj"
      }, "prod");
      toast("Paramètres enregistrés et poussés aux boîtiers de production.");
    } catch (err) {
      if (onApiError(err)) return;
      msg.textContent = err.message;
    }
  });

  /* ==========================================================
     4. Banc de Test & Diagnostic (Contexte Simulation mode="sim")
     ========================================================== */
  let simVehicles = [];
  let simLiveList = [];
  let simInfractions = [];
  let simSettings = { limit: 50, tolerance: 0, reference: "can", refresh: 1, offline: 35 };
  let simSelectedId = null;
  let simUserGeo = { lat: null, lng: null, lastSentAt: 0, lastLat: null, lastLng: null };
  let simGeoStarted = false;
  let simLiveMap = null;
  let simHistMap = null;
  let simLiveMarkers = new Map();
  let simHistLayers = [];
  let activeDiagSub = "fleet";
  let simPollTimer = null;

  const simSpeedZone = (spd, limit, rawEtat, overspeed) => {
    const v = Number(spd || 0);
    const lim = Number(limit || simSettings.limit || 50);
    const pre = Math.max(0, lim - 5);
    const etat = String(rawEtat || "").toUpperCase();
    if (etat === "SURVITESSE" || overspeed || v > lim) return { key: "SURVITESSE", color: "#ef4444", pill: "danger", label: "Survitesse" };
    if (etat === "PRE_ALERTE" || v > pre) return { key: "PRE_ALERTE", color: "#f59e0b", pill: "prealert", label: "Pré-alerte : proche limite" };
    return { key: "NORMAL", color: "#10b981", pill: "online", label: "Normal" };
  };

  function haversineM(lat1, lon1, lat2, lon2) {
    const R = 6371000, k = Math.PI / 180;
    const dLat = (lat2 - lat1) * k, dLon = (lon2 - lon1) * k;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * k) * Math.cos(lat2 * k) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }

  function initSimGeolocation() {
    if (simGeoStarted || !navigator.geolocation) return;
    simGeoStarted = true;
    navigator.geolocation.watchPosition((pos) => {
      const lat = pos.coords.latitude, lng = pos.coords.longitude;
      const dist = simUserGeo.lastLat != null ? haversineM(simUserGeo.lastLat, simUserGeo.lastLng, lat, lng) : Infinity;
      if (dist > 15 || simUserGeo.lat == null) {
        simUserGeo.lat = lat;
        simUserGeo.lng = lng;
        simUserGeo.lastLat = lat;
        simUserGeo.lastLng = lng;
        Api.sendSimulationLocation(lat, lng, null, "sim").catch(() => {});
        if (simLiveMap && !simSelectedId) simLiveMap.setView([lat, lng], 15);
      }
    }, () => {}, { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 });
  }

  function switchDiagSub(sub) {
    activeDiagSub = sub;
    $$("[data-diag-sub]").forEach((btn) => {
      const on = btn.dataset.diagSub === sub;
      btn.classList.toggle("btn-primary", on);
      btn.setAttribute("aria-selected", String(on));
    });
    $$(".diag-subpanel").forEach((p) => { p.hidden = (p.id !== "diagSub-" + sub); });
    if (sub === "map") {
      ensureSimLiveMap();
      setTimeout(() => { if (simLiveMap) simLiveMap.invalidateSize(); renderSimLiveMap(); }, 60);
    } else if (sub === "history") {
      ensureSimHistMap();
      setTimeout(() => { if (simHistMap) simHistMap.invalidateSize(); refreshSimHistory(); }, 60);
    } else if (sub === "alerts") {
      renderSimAlerts();
    }
  }

  $$("[data-diag-sub]").forEach((btn) => {
    btn.addEventListener("click", () => switchDiagSub(btn.dataset.diagSub));
  });

  function renderSimFleetCards() {
    const grid = $("#simFleetCards");
    if (!grid) return;
    const countEl = $("#simFleetCount");
    if (countEl) countEl.textContent = simLiveList.length + " boîtier" + (simLiveList.length > 1 ? "s" : "") + " de test enregistré" + (simLiveList.length > 1 ? "s" : "");

    if (!simLiveList.length) {
      grid.innerHTML = '<div class="notice-box is-info"><span>Aucun boîtier de test enregistré. Cliquez sur « Enregistrer une flotte de test ».</span></div>';
      return;
    }
    grid.innerHTML = simLiveList.map((v) => {
      const z = simSpeedZone(v.vitesse, v.vitesse_max_kmh, v.etat_vitesse, v.overspeed_alarm);
      const stLbl = v.etat === "offline" ? "Hors ligne" : (z.key === "NORMAL" ? (v.etat === "stopped" ? "À l'arrêt" : "En ligne") : z.label);
      const stCls = v.etat === "offline" ? "offline" : z.pill;
      return '<article class="vehicle-card">' +
        '<div class="card-head">' +
          '<span class="vehicle-symbol"><svg class="ico" aria-hidden="true"><use href="#i-flask"/></svg></span>' +
          '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">' +
            '<span class="status-pill ' + stCls + '"><i class="dot"></i>' + esc(stLbl) + "</span>" +
            (v.anomalie_capteur ? '<span class="status-pill danger">Anomalie Capteur</span>' : "") +
            '<button type="button" class="btn-action" data-sim-del="' + esc(v.id) + '" style="height:24px;padding:0 8px;font-size:11px;color:var(--destructive);">Supprimer</button>' +
          "</div>" +
        "</div>" +
        "<h2>" + esc(v.nom) + "</h2>" +
        '<p class="muted" style="font-size:12px;">' + esc(v.id) + " · " + esc(v.plaque || "—") + (v.numero_sim ? " · SIM " + esc(v.numero_sim) : "") + " · Pneu " + esc(v.diametre_pneu_mm || 410) + " mm</p>" +
        "<dl>" +
          "<div><dt>Hall / GPS</dt><dd style=\"color:" + (v.etat === "offline" ? "inherit" : z.color) + ';">' + fmtDec(v.vitesse, 1) + " / " + (v.vitesse_gnss != null ? fmtDec(v.vitesse_gnss, 1) : "—") + " km/h</dd></div>" +
          "<div><dt>État vitesse</dt><dd>" + esc(v.etat_vitesse || z.key) + " (" + int(Math.max(0, (v.vitesse_max_kmh || 50) - 5)) + "/" + int(v.vitesse_max_kmh || 50) + ")</dd></div>" +
          "<div><dt>Cumul Mission</dt><dd>" + fmtDec(v.distance_mission || 0, 3) + " km</dd></div>" +
          "<div><dt>Vmax / Odomètre</dt><dd>" + fmtDec(v.vitesse_max_jour || 0, 1) + " km/h · " + fmtDec(v.odometre_total || 0, 2) + " km</dd></div>" +
        "</dl>" +
        '<div class="card-foot">' +
          '<span class="muted">' + (v.latitude != null ? (Number(v.latitude).toFixed(4) + ", " + Number(v.longitude).toFixed(4)) : "GPS en attente") + "</span>" +
          '<a href="#" data-sim-loc="' + esc(v.id) + '">Voir sur carte →</a>' +
        "</div></article>";
    }).join("");

    $$("[data-sim-del]", grid).forEach((btn) => {
      btn.addEventListener("click", async () => {
        const vid = btn.dataset.simDel;
        if (!await confirmAction("Supprimer " + vid + " ?", "Ce véhicule de test sera retiré du banc.", "Supprimer")) return;
        await Api.removeVehicle(vid, "sim");
        toast("Boîtier de test " + vid + " supprimé.");
        loadDiagnostic();
      });
    });
    $$("[data-sim-loc]", grid).forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        simSelectedId = a.dataset.simLoc;
        switchDiagSub("map");
      });
    });
  }

  function ensureSimLiveMap() {
    if (simLiveMap || !window.L || !$("#simLiveMap")) return;
    simLiveMap = L.map("simLiveMap", { zoomControl: true }).setView([simUserGeo.lat || 0, simUserGeo.lng || 0], simUserGeo.lat ? 15 : 2);
    L.tileLayer(C.TILE_URL || "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(simLiveMap);
  }

  function renderSimLiveMap() {
    const listEl = $("#simMapVehicleList");
    if ($("#simMapListCount")) $("#simMapListCount").textContent = simLiveList.length + " véhicule" + (simLiveList.length > 1 ? "s" : "");
    if (listEl) {
      listEl.innerHTML = simLiveList.map((v) => {
        const z = simSpeedZone(v.vitesse, v.vitesse_max_kmh, v.etat_vitesse, v.overspeed_alarm);
        const selCls = v.id === simSelectedId ? " selected" : "";
        return '<div class="vehicle-row' + selCls + '" data-sim-row="' + esc(v.id) + '">' +
          '<span class="vehicle-symbol"><svg class="ico" aria-hidden="true"><use href="#i-flask"/></svg></span>' +
          '<div class="vehicle-meta"><div class="vehicle-name">' + esc(v.nom) + '</div><div class="vehicle-id">' + esc(v.id) + "</div></div>" +
          '<div class="vehicle-speed" style="color:' + (v.etat === "offline" ? "inherit" : z.color) + ';">' + (v.etat === "offline" && !v.hasLive ? "—" : int(v.vitesse)) + " <span>km/h</span></div></div>";
      }).join("");
      $$("[data-sim-row]", listEl).forEach((r) => {
        r.addEventListener("click", () => {
          simSelectedId = r.dataset.simRow;
          const t = simLiveList.find((x) => x.id === simSelectedId);
          if (t && simLiveMap && t.latitude != null) simLiveMap.flyTo([t.latitude, t.longitude], 17, { duration: 0.4 });
          renderSimLiveMap();
        });
      });
    }

    const sel = simLiveList.find((x) => x.id === simSelectedId) || simLiveList[0] || null;
    if (sel) {
      simSelectedId = sel.id;
      const z = simSpeedZone(sel.vitesse, sel.vitesse_max_kmh, sel.etat_vitesse, sel.overspeed_alarm);
      if ($("#simBarVehName")) $("#simBarVehName").textContent = sel.nom;
      if ($("#simBarVehId")) $("#simBarVehId").textContent = "ID : " + sel.id;
      if ($("#simBarVehStatus")) {
        $("#simBarVehStatus").className = "status-pill " + (sel.etat === "offline" ? "offline" : z.pill);
        $("#simBarVehStatus").innerHTML = '<i class="dot"></i>' + (sel.etat === "offline" ? "Hors ligne" : z.label);
      }
      if ($("#simBarVehSpeed")) { $("#simBarVehSpeed").textContent = "Hall : " + fmtDec(sel.vitesse, 1) + " km/h"; $("#simBarVehSpeed").style.color = z.color; }
      if ($("#simBarVehGnss")) $("#simBarVehGnss").textContent = "GPS : " + (sel.vitesse_gnss != null ? fmtDec(sel.vitesse_gnss, 1) + " km/h" : "—");
      if ($("#simBarVehMission")) $("#simBarVehMission").textContent = "Mission : " + fmtDec(sel.distance_mission || 0, 3) + " km";
      if ($("#simBarVehVmax")) $("#simBarVehVmax").textContent = "Vmax : " + fmtDec(sel.vitesse_max_jour || 0, 1) + " km/h";
      if ($("#simBarVehOdo")) $("#simBarVehOdo").textContent = "Odo : " + fmtDec(sel.odometre_total || 0, 2) + " km";
      if ($("#simBarVehUpdated")) $("#simBarVehUpdated").textContent = "MàJ : " + (sel.last_seen ? fmtTimeSec(sel.last_seen) : "En attente");
      if ($("#simMapLocationLabel")) {
        $("#simMapLocationLabel").textContent = sel.latitude != null ? (Number(sel.latitude).toFixed(5) + ", " + Number(sel.longitude).toFixed(5)) : "Position simulation en attente…";
      }
    }

    if (!simLiveMap || !window.L) return;
    const seenIds = new Set();
    simLiveList.forEach((v) => {
      if (v.latitude == null || v.longitude == null) return;
      seenIds.add(v.id);
      const z = simSpeedZone(v.vitesse, v.vitesse_max_kmh, v.etat_vitesse, v.overspeed_alarm);
      const cls = v.etat === "offline" ? "offline" : (z.key === "SURVITESSE" ? "danger blink-alert" : (z.key === "PRE_ALERTE" ? "prealert" : ""));
      const html = '<div class="map-marker ' + cls + '"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/></svg><span class="map-marker-label">' + esc(v.nom) + " · " + int(v.vitesse) + " km/h</span></div>";
      const icon = L.divIcon({ className: "marker-shell", html, iconSize: [34, 34], iconAnchor: [17, 17] });
      if (simLiveMarkers.has(v.id)) {
        const m = simLiveMarkers.get(v.id);
        m.setLatLng([v.latitude, v.longitude]);
        m.setIcon(icon);
      } else {
        const m = L.marker([v.latitude, v.longitude], { icon }).addTo(simLiveMap);
        m.on("click", () => { simSelectedId = v.id; renderSimLiveMap(); });
        simLiveMarkers.set(v.id, m);
      }
    });
    simLiveMarkers.forEach((m, id) => {
      if (!seenIds.has(id)) { simLiveMap.removeLayer(m); simLiveMarkers.delete(id); }
    });
  }

  function ensureSimHistMap() {
    if (simHistMap || !window.L || !$("#simHistMap")) return;
    simHistMap = L.map("simHistMap", { zoomControl: true }).setView([simUserGeo.lat || 0, simUserGeo.lng || 0], simUserGeo.lat ? 14 : 2);
    L.tileLayer(C.TILE_URL || "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(simHistMap);
  }

  async function refreshSimHistory() {
    const vid = ($("#simHistVehicle") && $("#simHistVehicle").value) || simSelectedId || (simVehicles[0] && simVehicles[0].id);
    const dateVal = ($("#simHistDate") && $("#simHistDate").value) || todayISO();
    const startT = ($("#simHistoryStartTime") && $("#simHistoryStartTime").value) || "";
    const endT = ($("#simHistoryEndTime") && $("#simHistoryEndTime").value) || "";
    const filterMode = ($("#simHistFilter") && $("#simHistFilter").value) || "all";
    if (!vid) return;

    try {
      const [pts, infs] = await Promise.all([
        Api.getTrack(vid, dateVal, startT, endT, "sim"),
        Api.getInfractions(vid, dateVal, startT, endT, "sim")
      ]);
      const vObj = simVehicles.find((x) => x.id === vid);
      const lim = (vObj && vObj.maxSpeed) || simSettings.limit || 50;
      const rows = (filterMode === "infractions"
        ? pts.filter((p) => simSpeedZone(p.can, lim, p.etat_vitesse, p.overspeed_alarm).key === "SURVITESSE")
        : pts);

      const deferredCount = rows.filter((p) => p.deferred).length;
      const lats = infs.map((i) => i.latency).filter((x) => x != null && !isNaN(x));
      if ($("#simStatCount")) $("#simStatCount").textContent = rows.length + " pts / " + infs.length + " inf.";
      if ($("#simStatAvg")) $("#simStatAvg").textContent = lats.length ? Math.round(lats.reduce((a, b) => a + b, 0) / lats.length) + " ms" : "—";
      if ($("#simStatMax")) $("#simStatMax").textContent = lats.length ? Math.round(Math.max(...lats)) + " ms" : "—";
      if ($("#simStatDeferred")) $("#simStatDeferred").textContent = String(deferredCount);

      if ($("#simHistRows")) {
        $("#simHistRows").innerHTML = !rows.length
          ? '<tr><td colspan="9" class="empty">Aucun point de simulation pour ces filtres.</td></tr>'
          : rows.slice().reverse().map((p) => {
              const z = simSpeedZone(p.can, lim, p.etat_vitesse, p.overspeed_alarm);
              return "<tr>" +
                "<td>" + esc(fmtTimeSec(p.t || p.tr)) + "</td>" +
                '<td><strong style="color:' + z.color + ';">' + fmtDec(p.can, 1) + " km/h</strong></td>" +
                "<td>" + (p.gnss != null ? fmtDec(p.gnss, 1) + " km/h" : "—") + "</td>" +
                "<td>" + fmtDec(p.cumul_km || 0, 3) + " km</td>" +
                "<td>" + fmtDec(p.vmax_jour_kmh != null ? p.vmax_jour_kmh : p.can, 1) + " km/h</td>" +
                "<td>" + fmtDec(p.odometre_total || 0, 3) + " km</td>" +
                '<td><span class="status-pill ' + z.pill + '">' + esc(z.label) + "</span></td>" +
                "<td>" + (p.deferred ? '<span class="chip chip--deferred">SD Différé</span>' : '<span class="status-pill online">4G Direct</span>') + "</td>" +
                "<td>" + (p.lat != null ? (Number(p.lat).toFixed(5) + ", " + Number(p.lng).toFixed(5)) : "—") + "</td></tr>";
            }).join("");
      }

      if (simHistMap && window.L) {
        simHistLayers.forEach((l) => simHistMap.removeLayer(l));
        simHistLayers = [];
        const withCoords = rows.filter((p) => p.lat != null && p.lng != null);
        if (withCoords.length) {
          for (let i = 1; i < withCoords.length; i++) {
            const p1 = withCoords[i - 1], p2 = withCoords[i];
            if (p2.segment_reset || haversineM(p1.lat, p1.lng, p2.lat, p2.lng) > 5000) continue;
            const z = simSpeedZone(p2.can, lim, p2.etat_vitesse, p2.overspeed_alarm);
            simHistLayers.push(L.polyline([[p1.lat, p1.lng], [p2.lat, p2.lng]], { color: z.color, weight: 4 }).addTo(simHistMap));
          }
          const last = withCoords[withCoords.length - 1];
          simHistLayers.push(L.circleMarker([last.lat, last.lng], { radius: 7, color: "#10b981", fillOpacity: 0.9 }).addTo(simHistMap));
          simHistMap.setView([last.lat, last.lng], 15);
        }
      }
    } catch (e) { /* ignore */ }
  }

  ["#simHistVehicle", "#simHistDate", "#simHistoryStartTime", "#simHistoryEndTime", "#simHistFilter"].forEach((sel) => {
    const el = $(sel);
    if (el) el.addEventListener("change", refreshSimHistory);
  });

  function renderSimAlerts() {
    if ($("#simNavAlertCount")) $("#simNavAlertCount").textContent = String(simInfractions.length);
    const tbody = $("#simAlertsRows");
    if (!tbody) return;
    if (!simInfractions.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty">Aucune alerte enregistrée en simulation.</td></tr>';
      return;
    }
    tbody.innerHTML = simInfractions.slice().reverse().map((inf) =>
      "<tr>" +
        "<td>" + esc(fmtTimeSec(inf.t || inf.tr)) + "</td>" +
        "<td><strong>" + esc(inf.vehicle) + "</strong></td>" +
        '<td><strong style="color:#ef4444;">' + fmtDec(inf.speed, 1) + " km/h</strong></td>" +
        "<td>" + fmtDec(inf.limit, 1) + " km/h</td>" +
        "<td>" + (inf.lat != null ? (Number(inf.lat).toFixed(4) + ", " + Number(inf.lng).toFixed(4)) : "En attente") + "</td>" +
        "<td>" + (inf.deferred ? "Différé · SD" : "Direct MQTT") + (inf.latency != null ? (" · " + inf.latency + " ms") : "") + "</td></tr>"
    ).join("");
  }

  async function loadDiagnostic() {
    try {
      initSimGeolocation();
      const [simStatus, list, liveList, settingsRes, infRes, framesRes] = await Promise.all([
        Api.getSimulationStatus ? Api.getSimulationStatus().catch(() => null) : Promise.resolve(null),
        Api.getVehicles("sim").catch(() => []),
        Api.getLive("sim").catch(() => []),
        Api.getSettings("sim").catch(() => simSettings),
        Api.getInfractions(null, null, null, null, "sim").catch(() => []),
        Api.getSimulationFrames ? Api.getSimulationFrames(40).catch(() => ({ frames: [] })) : Promise.resolve({ frames: [] })
      ]);

      simVehicles = list;
      simSettings = settingsRes || simSettings;
      simInfractions = infRes || [];
      const liveById = new Map((liveList || []).map((x) => [x.id, x]));
      const nowMs = Date.now();
      const offMs = (simSettings.offline || 35) * 1000;

      simLiveList = (simVehicles || []).map((rv) => {
        const lv = liveById.get(rv.id);
        const spd = lv ? (lv.can != null ? lv.can : lv.gnss || 0) : 0;
        const recent = lv && lv.t ? ((nowMs - lv.t) <= offMs) : !!lv;
        const etat = !lv ? "offline" : !recent ? "offline" : (spd < 1 ? "stopped" : "online");
        return {
          id: rv.id, nom: (lv && lv.name) || rv.name || rv.id, plaque: rv.plate || "", chauffeur: rv.driver || "Banc Wokwi",
          numero_sim: rv.numero_sim || "",
          diametre_pneu_mm: rv.diametre_pneu_mm || 410, nb_aimants: rv.nb_aimants || 4,
          vitesse_max_kmh: (lv && lv.limit != null) ? lv.limit : (rv.maxSpeed || simSettings.limit || 50),
          vitesse: spd, vitesse_gnss: lv ? lv.gnss : null,
          etat_vitesse: lv && lv.etat_vitesse, pre_alerte: !!(lv && lv.pre_alerte), overspeed_alarm: !!(lv && lv.overspeed_alarm),
          anomalie_capteur: !!(lv && lv.anomalie_capteur),
          distance_mission: (lv && lv.cumul_km) || 0, odometre_total: (lv && lv.odometre_total) || 0,
          vitesse_max_jour: (lv && lv.vmax_jour_kmh) || spd,
          latitude: (lv && lv.lat != null) ? lv.lat : simUserGeo.lat,
          longitude: (lv && lv.lng != null) ? lv.lng : simUserGeo.lng,
          etat, hasLive: !!lv, last_seen: lv ? lv.t : null
        };
      });

      const populateSel = (sel) => {
        if (!sel) return;
        const cur = sel.value;
        sel.innerHTML = simVehicles.map((v) => '<option value="' + esc(v.id) + '">' + esc(v.name || v.id) + " (" + esc(v.id) + ")</option>").join("");
        if (cur && simVehicles.some((v) => v.id === cur)) sel.value = cur;
      };
      populateSel($("#diagVehicleSelect"));
      populateSel($("#simHistVehicle"));
      if ($("#simHistDate") && !$("#simHistDate").value) $("#simHistDate").value = todayISO();

      if ($("#simMessage") && simStatus) {
        const mqttLbl = simStatus.mqtt_connected
          ? "MQTT connecté · " + (simStatus.mqtt_broker || "broker")
          : "MQTT en reconnexion (" + (simStatus.mqtt_broker || "broker") + ")";
        $("#simMessage").textContent = mqttLbl + " · " + simVehicles.length + " boîtier" + (simVehicles.length > 1 ? "s" : "") + " de test";
      }
      if ($("#simTopPillText")) {
        const anyOn = simLiveList.some((v) => v.etat !== "offline");
        $("#simTopPillText").textContent = anyOn ? "Simulation active" : "Banc de test prêt";
      }

      const frames = (framesRes && framesRes.frames) || [];
      if ($("#simRawCountBadge")) {
        $("#simRawCountBadge").textContent = frames.length + " trame" + (frames.length > 1 ? "s" : "");
        $("#simRawCountBadge").className = frames.length ? "status-pill online" : "status-pill offline";
      }
      if ($("#simRawMqttConsole")) {
        $("#simRawMqttConsole").textContent = !frames.length
          ? "En attente de trames JSON depuis Wokwi (telemetry / history)…"
          : frames.map((fr) => {
              const hhmmss = fr.received_at ? new Date(fr.received_at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "--:--:--";
              return "[" + hhmmss + "] [" + String(fr.kind || "telemetry").toUpperCase() + "] " + (fr.topic || "") + "\n" + JSON.stringify(fr.payload);
            }).join("\n\n");
      }

      renderSimFleetCards();
      renderSimAlerts();
      if (activeDiagSub === "map") renderSimLiveMap();
      if (activeDiagSub === "history") refreshSimHistory();
      updateSidebarAlertBadge();
    } catch (e) {
      if (onApiError(e)) return;
    }
  }

  if ($("#simAddVehicleBtn")) {
    $("#simAddVehicleBtn").addEventListener("click", () => {
      $("#simVehicleForm").reset();
      dialogMessage($("#simVehicleForm"), "");
      $("#simVehicleDialog").showModal();
      $("#svDeviceId").focus();
    });
  }
  if ($("#simVehicleForm")) {
    $("#simVehicleForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!$("#simVehicleForm").checkValidity()) { $("#simVehicleForm").reportValidity(); return; }
      const devId = $("#svDeviceId").value.trim();
      try {
        await Api.registerVehicle({
          device_id: devId,
          id_boitier: devId,
          numero_sim: ($("#svSimNumber") && $("#svSimNumber").value.trim()) || "",
          name: $("#svName").value.trim() || ("Test " + devId),
          plate: $("#svPlate").value.trim(),
          driver: $("#svDriver").value.trim() || "Banc Wokwi",
          diametre_pneu_mm: Number($("#svWheelDiam").value || 410),
          nb_aimants: Number($("#svMagnets").value || 4),
          speed_limit: Number($("#svMax").value || 50)
        }, "sim");
        $("#simVehicleDialog").close();
        simSelectedId = devId;
        toast("Boîtier de test " + devId + " enregistré.");
        loadDiagnostic();
      } catch (err) {
        dialogMessage($("#simVehicleForm"), err.message);
      }
    });
  }

  if ($("#diagResetMission")) {
    $("#diagResetMission").addEventListener("click", async () => {
      const targetId = ($("#diagVehicleSelect") && $("#diagVehicleSelect").value) || "BAJAJ-SIM-01";
      try {
        const res = await Api.resetMission(targetId, "sim");
        toast(res.sent
          ? "Ordre RESET MISSION envoyé à " + targetId + " (" + (res.topic || "MQTT") + ")."
          : "Ordre enregistré pour " + targetId + " (MQTT en attente).");
      } catch (err) {
        toast("Erreur reset mission : " + err.message, "error");
      }
    });
  }

  if ($("#simClearDataBtn")) {
    $("#simClearDataBtn").addEventListener("click", async () => {
      if (!await confirmAction("Vider les données de test ?", "Seuls l'historique, les positions, la console et les alertes de test seront effacés.", "Vider")) return;
      try {
        await Api.clearSimulationData();
        toast("Données de test vidées (production intacte).");
        loadDiagnostic();
      } catch (err) {
        toast("Erreur : " + err.message, "error");
      }
    });
  }

  function downloadJson(filename, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  if ($("#simTripsExportBtn")) {
    $("#simTripsExportBtn").addEventListener("click", async () => {
      const vid = ($("#simHistVehicle") && $("#simHistVehicle").value) || simSelectedId || "BAJAJ-SIM-01";
      const dt = ($("#simHistDate") && $("#simHistDate").value) || todayISO();
      const sT = ($("#simHistoryStartTime") && $("#simHistoryStartTime").value) || "";
      const eT = ($("#simHistoryEndTime") && $("#simHistoryEndTime").value) || "";
      const pts = await Api.getTrack(vid, dt, sT, eT, "sim").catch(() => []);
      downloadJson("obu-simulation-history-" + vid + "-" + dt + ".json", { mode: "sim", vehicle_id: vid, date: dt, total: pts.length, points: pts });
      toast("Historique simulation exporté (" + pts.length + " points).");
    });
  }
  if ($("#simAlertsExportBtn")) {
    $("#simAlertsExportBtn").addEventListener("click", () => {
      downloadJson("obu-simulation-alerts-" + todayISO() + ".json", { mode: "sim", alerts: simInfractions });
      toast("Journal des alertes de simulation exporté (" + simInfractions.length + ").");
    });
  }

  /* ==========================================================
     5. Onglets principaux
     ========================================================== */
  const tabs = [
    { key: "users", btn: $("#tab-users"), panel: $("#panel-users"), load: loadUsers },
    { key: "vehicles", btn: $("#tab-vehicles"), panel: $("#panel-vehicles"), load: loadVehicles },
    { key: "settings", btn: $("#tab-settings"), panel: $("#panel-settings"), load: loadSettings },
    { key: "diagnostic", btn: $("#tab-diagnostic"), panel: $("#panel-diagnostic"), load: loadDiagnostic }
  ];

  function showTab(index, focus) {
    tabs.forEach((t, i) => {
      const on = i === index;
      t.btn.classList.toggle("active", on);
      t.btn.setAttribute("aria-selected", String(on));
      t.btn.tabIndex = on ? 0 : -1;
      t.panel.hidden = !on;
    });
    const t = tabs[index];
    if (focus) t.btn.focus();
    t.load();
    if (simPollTimer) { clearInterval(simPollTimer); simPollTimer = null; }
    if (t.key === "diagnostic") {
      simPollTimer = setInterval(() => {
        if (!t.panel.hidden) loadDiagnostic();
      }, Math.max(C.LIVE_POLL_MS || 500, 500));
    }
  }

  tabs.forEach((t, i) => {
    t.btn.addEventListener("click", () => showTab(i));
    t.btn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") { e.preventDefault(); showTab((i + 1) % tabs.length, true); }
      if (e.key === "ArrowLeft") { e.preventDefault(); showTab((i + tabs.length - 1) % tabs.length, true); }
    });
  });

  const initialHash = (location.hash || "").replace(/^#/, "");
  const initialIdx = tabs.findIndex((t) => t.key === initialHash);
  showTab(initialIdx >= 0 ? initialIdx : 0);
})();
