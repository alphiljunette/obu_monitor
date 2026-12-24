/* ==========================================================
   Page de connexion
   ========================================================== */
(function () {
  "use strict";

  if (window.Session.token) { location.replace("./app.html"); return; }

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const card = $("#conteneur");
  const signInPane = $("#signInPane");
  const recoverPane = $("#recoverPane");
  const forgotForm = $("#forgotPasswordForm");
  const waitForm = $("#waitApprovalForm");
  const resetForm = $("#resetPasswordForm");
  let approvalPollTimer = null;

  function stopApprovalPolling() {
    if (approvalPollTimer) {
      clearInterval(approvalPollTimer);
      approvalPollTimer = null;
    }
  }

  /* ---------- Bascule connexion <-> récupération du mot de passe ---------- */
  // view : "login" | "forgot" | "wait" | "reset"
  function show(view) {
    const recover = view !== "login";
    forgotForm.hidden = view !== "forgot";
    if (waitForm) waitForm.hidden = view !== "wait";
    resetForm.hidden = view !== "reset";
    card.classList.toggle("active", recover);
    recoverPane.inert = !recover;
    signInPane.inert = recover;
    if (view !== "wait") stopApprovalPolling();
    clearMessages();
  }
  $("#forgotPasswordLink").addEventListener("click", (e) => { e.preventDefault(); show("forgot"); });
  $$("[data-back]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); stopApprovalPolling(); show("login"); }));

  /* ---------- Afficher / masquer le mot de passe ---------- */
  $$(".toggle-password").forEach((btn) => btn.addEventListener("click", () => {
    const input = btn.parentElement.querySelector("input");
    const visible = input.type === "password";
    input.type = visible ? "text" : "password";
    btn.classList.toggle("is-visible", visible);
    btn.setAttribute("aria-label", visible ? "Masquer le mot de passe" : "Afficher le mot de passe");
  }));

  /* ---------- Messages et envoi ---------- */
  function message(form, text, ok) {
    const box = $("[data-msg]", form);
    box.textContent = text || "";
    box.classList.toggle("is-ok", !!ok);
  }
  function clearMessages() { $$("[data-msg]").forEach((b) => { b.textContent = ""; }); }

  function handle(form, action) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!form.checkValidity()) { form.reportValidity(); return; }
      const submit = $("button[type=submit]", form);
      submit.disabled = true;
      message(form, "");
      try {
        await action(new FormData(form));
      } catch (err) {
        message(form, err.message || "Une erreur est survenue.");
      } finally {
        submit.disabled = false;
      }
    });
  }

  handle($("#signInForm"), async (d) => {
    const res = await window.Api.login(d.get("username").trim(), d.get("password"));
    window.Session.save(res.token, res.user);
    location.href = "./app.html";
  });

  function startApprovalPolling(token, username, meta) {
    stopApprovalPolling();
    if ($("#waitApprovalLead")) {
      $("#waitApprovalLead").textContent = "Demande envoyée à l'administrateur pour « " + username + " ».";
    }
    if ($("#waitApprovalStatus")) {
      $("#waitApprovalStatus").textContent = "En attente de validation administrateur…";
    }
    if (meta && meta.email_sent_via_smtp === false) {
      const detail = meta.email_error ? (" (" + meta.email_error + ")") : "";
      message(
        waitForm,
        "Attention : l'e-mail n'a pas pu être envoyé automatiquement" + detail + ". L'administrateur peut toutefois valider la demande depuis Utilisateurs dans la console Admin.",
        false
      );
    } else {
      message(waitForm, "", true);
    }
    const checkStatus = async () => {
      try {
        const res = await window.Api.getResetStatus(token);
        if (res.status === "APPROVED") {
          stopApprovalPolling();
          $("input[name=token]", resetForm).value = token;
          show("reset");
          message(resetForm, "Identité validée par l'administrateur. Choisissez votre nouveau mot de passe.", true);
        } else if (res.status === "REJECTED") {
          stopApprovalPolling();
          message(waitForm, "La demande a été refusée par l'administrateur.", false);
          if ($("#waitApprovalStatus")) $("#waitApprovalStatus").textContent = "Demande refusée.";
        } else if (res.status === "EXPIRED" || res.status === "USED" || res.status === "INVALID") {
          stopApprovalPolling();
          message(waitForm, "Cette demande a expiré ou n'est plus valide. Veuillez réessayer.", false);
          if ($("#waitApprovalStatus")) $("#waitApprovalStatus").textContent = "Demande expirée.";
        } else if ($("#waitApprovalStatus") && res.expires_in_s != null) {
          const min = Math.floor(res.expires_in_s / 60);
          const sec = String(res.expires_in_s % 60).padStart(2, "0");
          $("#waitApprovalStatus").textContent = "En attente de confirmation e-mail (" + min + ":" + sec + ")…";
        }
      } catch (err) {
        if (err && err.status === 404) {
          stopApprovalPolling();
          message(waitForm, "Demande introuvable ou expirée.", false);
        }
      }
    };
    checkStatus();
    approvalPollTimer = setInterval(checkStatus, 2000);
  }

  handle(forgotForm, async (d) => {
    const uname = d.get("targetUsername").trim();
    const res = await window.Api.forgotPassword(uname);
    if (res && (res.token || res.demoToken)) {
      const tok = res.token || res.demoToken;
      show("wait");
      startApprovalPolling(tok, res.username || uname, res);
    } else {
      message(forgotForm, "Demande envoyée à l'administrateur.", true);
    }
  });

  handle(resetForm, async (d) => {
    const pwd = d.get("password");
    const confirmPwd = d.get("confirm_password");
    if (confirmPwd !== null && pwd !== confirmPwd) {
      message(resetForm, "Les deux mots de passe ne correspondent pas.", false);
      return;
    }
    await window.Api.resetPassword(d.get("token"), pwd, confirmPwd);
    message(resetForm, "Mot de passe modifié. Redirection…", true);
    setTimeout(() => {
      show("login");
      message($("#signInForm"), "Mot de passe modifié. Connectez-vous.", true);
    }, 1100);
  });

  // Lien reçu : login.html?token=...
  const urlToken = new URLSearchParams(location.search).get("token");
  if (urlToken) {
    if (window.Api && window.Api.getResetStatus) {
      window.Api.getResetStatus(urlToken).then((st) => {
        if (st.status === "APPROVED") {
          $("input[name=token]", resetForm).value = urlToken;
          show("reset");
        } else {
          show("wait");
          startApprovalPolling(urlToken, st.username || "");
        }
      }).catch(() => {
        $("input[name=token]", resetForm).value = urlToken;
        show("reset");
      });
    } else {
      $("input[name=token]", resetForm).value = urlToken;
      show("reset");
    }
  }

  /* ---------- Diaporama du fond ---------- */
  const slides = $$(".slide", $("#mainSlider"));
  const dots = document.createElement("div");
  dots.className = "scene-dots";
  $("#mainSlider").appendChild(dots);
  let current = 0, timer = null;

  slides.forEach((_, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("aria-label", "Illustration " + (i + 1));
    b.addEventListener("click", () => { go(i); start(); });
    dots.appendChild(b);
  });

  function go(i) {
    current = (i + slides.length) % slides.length;
    slides.forEach((s, k) => s.classList.toggle("is-active", k === current));
    $$("button", dots).forEach((b, k) => b.classList.toggle("is-active", k === current));
  }
  function start() {
    clearInterval(timer);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    timer = setInterval(() => go(current + 1), 6500);
  }
  go(0);
  start();
})();
