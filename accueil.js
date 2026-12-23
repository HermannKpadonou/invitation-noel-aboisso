/* =========================================================
   Comité d'accueil — Validation des billets (Noël à Aboisso)
   Scan QR en direct + recherche instantanée + anti-doublon
   ========================================================= */
(() => {
  const TOKEN_KEY = "elw_comite_token_v1";
  const $ = (s) => document.querySelector(s);

  let TOKEN = localStorage.getItem(TOKEN_KEY) || "";
  let TICKETS = [];
  let STATS = { totalTickets: 0, checkedInTickets: 0, expectedPeople: 0, checkedInPeople: 0, goal: 520 };
  let activeTab = "pending";
  let qrStream = null;
  let qrActive = false;
  let lastScannedCode = "";
  let lastScannedAt = 0;
  let refreshTimer = null;

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function normSearch(str) {
    return String(str || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  function fmtHour(iso) {
    if (!iso) return "";
    try {
      return new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    } catch {
      return "";
    }
  }

  /* Son doux de confirmation (Web Audio API — fonctionne sans fichier MP3) */
  function playFeedback(type) {
    try {
      if (navigator.vibrate) {
        navigator.vibrate(type === "ok" ? 80 : type === "warn" ? [70, 50, 70] : [140, 60, 140]);
      }
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      const now = ctx.currentTime;
      if (type === "ok") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(660, now);
        osc.frequency.setValueAtTime(880, now + 0.08);
        gain.gain.setValueAtTime(0.14, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
        osc.start(now);
        osc.stop(now + 0.25);
      } else if (type === "warn") {
        osc.type = "triangle";
        osc.frequency.setValueAtTime(440, now);
        osc.frequency.setValueAtTime(380, now + 0.12);
        gain.gain.setValueAtTime(0.16, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
        osc.start(now);
        osc.stop(now + 0.3);
      } else {
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(220, now);
        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
        osc.start(now);
        osc.stop(now + 0.28);
      }
      setTimeout(() => ctx.close().catch(() => {}), 450);
    } catch { /* audio bloqué par le navigateur */ }
  }

  async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
    if (opts.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    const res = await fetch(url, { ...opts, headers, cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && TOKEN) {
      logout("Votre session comité a expiré. Veuillez vous reconnecter.");
      throw new Error("Session expirée");
    }
    return { status: res.status, data };
  }

  function showBanner(kind, title, details) {
    const el = $("#scan-banner");
    if (!el) return;
    el.className = `scan-banner ${kind}`;
    el.innerHTML = `<strong>${esc(title)}</strong><p>${esc(details)}</p>`;
    el.classList.remove("hidden");
  }

  function showLogin(errMsg = "") {
    stopQrScanner();
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    $("#comite-app")?.classList.add("hidden");
    $("#comite-login")?.classList.remove("hidden");
    const err = $("#login-err");
    if (err) {
      err.textContent = errMsg;
      err.classList.toggle("hidden", !errMsg);
    }
    $("#comite-pass")?.focus();
  }

  function showApp() {
    $("#comite-login")?.classList.add("hidden");
    $("#comite-app")?.classList.remove("hidden");
    loadList();
    if (!refreshTimer) {
      refreshTimer = setInterval(() => loadList(true), 20000);
    }
  }

  function logout(msg = "") {
    TOKEN = "";
    localStorage.removeItem(TOKEN_KEY);
    showLogin(msg);
  }

  /* --- Connexion Comité --- */
  $("#login-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pwd = ($("#comite-pass")?.value || "").trim();
    const err = $("#login-err");
    const btn = $("#login-btn");
    if (!pwd) return;
    if (err) err.classList.add("hidden");
    if (btn) { btn.disabled = true; btn.textContent = "⏳ Vérification…"; }
    try {
      const res = await fetch("/api/comite/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pwd }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok && data.token) {
        TOKEN = data.token;
        localStorage.setItem(TOKEN_KEY, TOKEN);
        $("#comite-pass").value = "";
        showApp();
      } else {
        if (err) {
          err.textContent = data.error || "Code d'accès incorrect";
          err.classList.remove("hidden");
        }
      }
    } catch {
      if (err) {
        err.textContent = "Impossible de joindre le serveur. Vérifiez votre connexion Internet.";
        err.classList.remove("hidden");
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "🔓 Accéder à la validation"; }
    }
  });

  $("#btn-logout")?.addEventListener("click", () => logout());
  $("#btn-refresh")?.addEventListener("click", () => loadList());

  /* --- Chargement de la liste des billets --- */
  function refreshInvitantDatalist() {
    const dl = $("#wk-invitant-list");
    if (!dl) return;
    const names = Array.from(new Set(TICKETS.map((t) => (t.nom || "").trim()).filter(Boolean)))
      .sort((a, b) => a.localeCompare(b, "fr"));
    dl.innerHTML = names.map((n) => `<option value="${esc(n)}"></option>`).join("");
  }

  async function loadList(silent = false) {
    const btn = $("#btn-refresh");
    if (btn && !silent) btn.textContent = "⏳";
    try {
      const { status, data } = await api("/api/comite/list");
      if (status === 200 && data.ok) {
        TICKETS = data.tickets || [];
        STATS = data.stats || STATS;
        refreshInvitantDatalist();
        renderStats();
        renderList();
        const nowStr = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
        if ($("#st-updated")) $("#st-updated").textContent = `Mis à jour à ${nowStr}`;
      }
    } catch { /* géré */ }
    finally {
      if (btn && !silent) btn.textContent = "🔄";
    }
  }

  function renderStats() {
    const { checkedInPeople, expectedPeople, checkedInTickets, totalTickets } = STATS;
    if ($("#st-people")) $("#st-people").textContent = String(checkedInPeople || 0);
    if ($("#st-people-sub")) $("#st-people-sub").textContent = `sur ${expectedPeople || 0} attendues`;
    if ($("#st-tickets")) $("#st-tickets").textContent = String(checkedInTickets || 0);
    if ($("#st-tickets-sub")) $("#st-tickets-sub").textContent = `sur ${totalTickets || 0} billets`;
    if ($("#live-pill")) $("#live-pill").textContent = `✅ ${checkedInPeople || 0} en salle`;

    const pct = expectedPeople > 0 ? Math.min(100, Math.round((checkedInPeople / expectedPeople) * 100)) : 0;
    if ($("#prog-bar")) $("#prog-bar").style.width = `${pct}%`;
    if ($("#st-percent")) $("#st-percent").textContent = `${pct} % des participants arrivés`;

    const pendingCount = TICKETS.filter((t) => !t.checked_in).length;
    const checkedCount = TICKETS.filter((t) => t.checked_in).length;
    if ($("#cnt-pending")) $("#cnt-pending").textContent = String(pendingCount);
    if ($("#cnt-checked")) $("#cnt-checked").textContent = String(checkedCount);
    if ($("#cnt-all")) $("#cnt-all").textContent = String(TICKETS.length);
  }

  function renderList() {
    const container = $("#ticket-list");
    const empty = $("#empty-state");
    if (!container) return;

    const rawQ = ($("#q-input")?.value || "").trim();
    const q = normSearch(rawQ);
    const branch = $("#branch-filter")?.value || "";

    let list = TICKETS.filter((t) => {
      if (activeTab === "pending" && t.checked_in) return false;
      if (activeTab === "checked" && !t.checked_in) return false;
      if (branch === "__ami__" && t.statut !== "ami") return false;
      if (branch && branch !== "__ami__" && t.branche !== branch) return false;
      if (q) {
        const invText = (t.invites || []).map((i) => `${i.nom} ${i.tel}`).join(" ");
        const hay = normSearch(`${t.num} ${t.nom} ${t.tel} ${t.branche} ${t.localite} ${t.invited_by || ""} ${invText}`);
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (activeTab === "checked") {
      list = list.slice().sort((a, b) => new Date(b.checked_in_at || 0) - new Date(a.checked_in_at || 0));
    } else {
      list = list.slice().sort((a, b) => (a.nom || "").localeCompare(b.nom || "", "fr"));
    }

    container.innerHTML = "";
    if (!list.length) {
      const emptyText = $("#empty-text");
      const emptyBtn = $("#btn-empty-walkin");
      if (rawQ) {
        if (emptyText) emptyText.textContent = `Aucun billet trouvé pour « ${rawQ} ».`;
        if (emptyBtn) {
          emptyBtn.textContent = `➕ Inscrire « ${rawQ} » sur place`;
          emptyBtn.classList.remove("hidden");
        }
      } else {
        if (emptyText) emptyText.textContent = "Aucun billet ne correspond à ce filtre.";
        emptyBtn?.classList.add("hidden");
      }
      empty?.classList.remove("hidden");
      return;
    }
    empty?.classList.add("hidden");

    const frag = document.createDocumentFragment();
    list.forEach((t) => {
      const card = document.createElement("article");
      card.className = `ticket-card${t.checked_in ? " is-checked" : ""}`;

      const branchLabel = t.statut === "ami" ? "🤝 Ami / Visiteur" : (t.branche || "Membre");
      const childTxt = t.children > 0 ? ` · dont ${t.children} enf.` : "";
      const invitedByHtml = t.invited_by
        ? `<div class="tc-invitedby"><strong>👤 Invité(e) par :</strong> ${esc(t.invited_by)}</div>`
        : "";
      const invHtml = (t.invites || []).length
        ? `<div class="tc-invites"><strong>🤝 Invité(s) :</strong> ${t.invites.map((i) => `${esc(i.nom)}${i.tel ? ` (${esc(i.tel)})` : ""}`).join(" · ")}</div>`
        : "";
      const noteHtml = t.note ? `<div class="tc-note">💬 ${esc(t.note)}</div>` : "";

      const actionHtml = t.checked_in
        ? `<span class="checked-badge">✅ En salle · ${esc(fmtHour(t.checked_in_at))}</span>
           <button type="button" class="btn btn-soft btn-sm" data-undo-id="${t.id}">↩️ Annuler</button>`
        : `<button type="button" class="btn btn-green btn-md btn-wide" data-validate-id="${t.id}">✅ Valider l'entrée (${t.people} pers.)</button>`;

      card.innerHTML = `
        <div class="tc-top">
          <div>
            <span class="tc-code">N° ${esc(t.num)}</span>
            <h3 class="tc-name">${esc(t.nom)}</h3>
          </div>
          <span class="tc-people">${t.people} pers.${esc(childTxt)}</span>
        </div>
        <div class="tc-meta">
          <span>⛪ ${esc(branchLabel)}</span>
          ${t.tel ? `<span>📞 ${esc(t.tel)}</span>` : ""}
          ${t.localite ? `<span>📍 ${esc(t.localite)}</span>` : ""}
        </div>
        ${invitedByHtml}
        ${invHtml}
        ${noteHtml}
        <div class="tc-actions">${actionHtml}</div>
      `;
      frag.appendChild(card);
    });
    container.appendChild(frag);
  }

  /* --- Validation / Annulation d'un billet --- */
  async function performCheckin({ id, num, checked_in = true }) {
    try {
      const { status, data } = await api("/api/comite/checkin", {
        method: "POST",
        body: JSON.stringify({ id, num, checked_in }),
      });

      if (status !== 200 || !data.ok) {
        playFeedback("err");
        showBanner("err", "❌ Billet introuvable ou invalide", data.error || "Vérifiez le numéro ou recherchez par nom ci-dessous.");
        return;
      }

      const e = data.entry;
      const companions = [e.ami_nom, e.inactif_nom].filter(Boolean).join(", ");
      const compTxt = companions ? ` · Invité(s) : ${companions}` : "";

      if (data.alreadyCheckedIn) {
        playFeedback("warn");
        const h = fmtHour(data.previousCheckedInAt || e.checked_in_at);
        showBanner(
          "warn",
          `⚠️ BILLET DÉJÀ VALIDÉ ${h ? `à ${h}` : ""} !`,
          `${e.nom} (N° ${e.num}) · ${e.people || 1} personne(s)${compTxt}. Vérifiez qu'il ne s'agit pas d'un doublon.`
        );
      } else if (checked_in) {
        playFeedback("ok");
        showBanner(
          "ok",
          `✅ ENTRÉE VALIDÉE — ${e.nom}`,
          `Billet N° ${e.num} · ${e.people || 1} personne(s)${e.children ? ` (dont ${e.children} enf.)` : ""} · ${e.branche || "Visiteur"}${compTxt}`
        );
      } else {
        showBanner("warn", `↩️ Validation annulée — ${e.nom}`, `Le billet N° ${e.num} est repassé en attente.`);
      }

      await loadList(true);
    } catch {
      playFeedback("err");
      showBanner("err", "❌ Erreur réseau", "Impossible de joindre le serveur. Réessayez dans un instant.");
    }
  }

  /* Clic sur Valider / Annuler dans la liste */
  $("#ticket-list")?.addEventListener("click", (e) => {
    const valBtn = e.target.closest("[data-validate-id]");
    if (valBtn) {
      valBtn.disabled = true;
      valBtn.textContent = "⏳ Validation…";
      performCheckin({ id: valBtn.dataset.validateId, checked_in: true });
      return;
    }
    const undoBtn = e.target.closest("[data-undo-id]");
    if (undoBtn) {
      if (!confirm("Annuler la validation d'entrée de ce billet ?")) return;
      undoBtn.disabled = true;
      performCheckin({ id: undoBtn.dataset.undoId, checked_in: false });
    }
  });

  /* --- Extraction du N° de billet depuis un QR Code ou une saisie --- */
  function extractTicketNum(raw) {
    const txt = decodeURIComponent(String(raw || "").trim());
    const hashMatch = txt.match(/#billet-([^&\s#]+)/i);
    if (hashMatch) return hashMatch[1].split("--")[0].toUpperCase();
    const codeMatch = txt.match(/([A-Z0-9]{2,}-\d{4}-\d{1,5})/i);
    if (codeMatch) return codeMatch[1].toUpperCase();
    const digitsMatch = txt.match(/^\d{1,5}$/);
    if (digitsMatch) return digitsMatch[0];
    return txt.toUpperCase();
  }

  /* Formulaire saisie / recherche */
  const qInput = $("#q-input");
  const clearBtn = $("#btn-clear-q");

  qInput?.addEventListener("input", () => {
    clearBtn?.classList.toggle("hidden", !qInput.value.trim());
    renderList();
  });

  clearBtn?.addEventListener("click", () => {
    if (!qInput) return;
    qInput.value = "";
    clearBtn.classList.add("hidden");
    renderList();
    qInput.focus();
  });

  $("#code-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const raw = (qInput?.value || "").trim();
    if (!raw) return;

    /* Si la saisie ressemble à un N° de billet (ex. KOUAME-3456-001 ou 001), on valide directement */
    const looksLikeCode = /#billet-|[A-Z0-9]{2,}-\d{4}-\d{1,5}|^\d{1,5}$/i.test(raw);
    if (looksLikeCode) {
      const num = extractTicketNum(raw);
      await performCheckin({ num, checked_in: true });
      qInput.value = "";
      clearBtn?.classList.add("hidden");
      renderList();
      return;
    }

    /* Sinon, si la recherche correspond exactement à 1 seul billet en attente, on propose de le valider */
    const q = normSearch(raw);
    const matches = TICKETS.filter((t) => {
      const invText = (t.invites || []).map((i) => `${i.nom} ${i.tel}`).join(" ");
      return normSearch(`${t.num} ${t.nom} ${t.tel} ${invText}`).includes(q);
    });
    if (matches.length === 1) {
      await performCheckin({ id: matches[0].id, checked_in: true });
      qInput.value = "";
      clearBtn?.classList.add("hidden");
      renderList();
    } else {
      renderList();
    }
  });

  /* Onglets & filtre branche */
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab || "pending";
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderList();
    });
  });
  $("#branch-filter")?.addEventListener("change", renderList);

  /* --- Scanner QR Code Caméra en direct --- */
  function stopQrScanner() {
    qrActive = false;
    if (qrStream) {
      qrStream.getTracks().forEach((t) => t.stop());
      qrStream = null;
    }
    $("#qr-box")?.classList.add("hidden");
    const btn = $("#btn-scan-qr");
    if (btn) btn.textContent = "📷 Scanner un QR Code";
  }

  async function startQrScanner() {
    const box = $("#qr-box");
    const video = $("#qr-video");
    const status = $("#qr-status");
    if (!box || !video) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showBanner("warn", "📷 Caméra indisponible", "Saisissez directement les 3 derniers chiffres du billet ou le nom du participant ci-dessous.");
      qInput?.focus();
      return;
    }

    try {
      qrStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      video.srcObject = qrStream;
      await video.play();
      box.classList.remove("hidden");
      qrActive = true;
      if ($("#btn-scan-qr")) $("#btn-scan-qr").textContent = "⏹️ Arrêter le scanner";

      if ("BarcodeDetector" in window) {
        const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
        if (status) status.textContent = "📷 Caméra prête — présentez un QR Code…";

        const loop = async () => {
          if (!qrActive) return;
          try {
            const codes = await detector.detect(video);
            if (codes && codes.length > 0) {
              const num = extractTicketNum(codes[0].rawValue || "");
              const now = Date.now();
              if (num && (num !== lastScannedCode || now - lastScannedAt > 3000)) {
                lastScannedCode = num;
                lastScannedAt = now;
                if (status) status.textContent = `⏳ Vérification du billet ${num}…`;
                await performCheckin({ num, checked_in: true });
                if (status && qrActive) status.textContent = "📷 Prêt pour le billet suivant…";
              }
            }
          } catch { /* frame non décodable */ }
          if (qrActive) requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
      } else {
        if (status) {
          status.textContent = "ℹ️ Scan auto non supporté sur ce navigateur (ex. Safari iOS). Tapez simplement les 3 chiffres du billet ou le nom ci-dessous.";
        }
        qInput?.focus();
      }
    } catch {
      stopQrScanner();
      showBanner("warn", "📷 Accès caméra refusé", "Autorisez la caméra dans le navigateur ou tapez le numéro / nom du participant ci-dessous.");
      qInput?.focus();
    }
  }

  $("#btn-scan-qr")?.addEventListener("click", () => {
    if (qrActive) stopQrScanner();
    else startQrScanner();
  });
  $("#btn-stop-qr")?.addEventListener("click", stopQrScanner);

  /* --- Inscription rapide sur place (participants non encore enregistrés) --- */
  const wkModal = $("#walkin-modal");
  const wkForm = $("#walkin-form");
  const wkNom = $("#wk-nom");
  const wkTel = $("#wk-tel");
  const wkDomicile = $("#wk-domicile");
  const wkInvitant = $("#wk-invitant");
  const wkPeople = $("#wk-people");
  const wkBranche = $("#wk-branche");
  const wkBranchWrap = $("#wk-branch-wrap");
  const wkCheckinNow = $("#wk-checkin-now");
  const wkErr = $("#wk-err");
  const wkDupWarn = $("#wk-dup-warn");
  const wkSubmit = $("#wk-submit");
  let wkStatut = "ami";

  function updateWalkinSubmitLabel() {
    if (!wkSubmit) return;
    wkSubmit.textContent = wkCheckinNow?.checked
      ? "✅ Enregistrer et valider l'entrée"
      : "💾 Enregistrer le participant";
  }

  function setWalkinStatut(val) {
    wkStatut = val === "membre" ? "membre" : "ami";
    document.querySelectorAll("[data-wk-statut]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.wkStatut === wkStatut);
    });
    wkBranchWrap?.classList.toggle("hidden", wkStatut !== "membre");
  }

  function checkWalkinDuplicateHint() {
    if (!wkDupWarn) return;
    const rawNom = normSearch(wkNom?.value || "").trim();
    const digits = (wkTel?.value || "").replace(/\D/g, "");
    const tail = digits.length >= 8 ? digits.slice(-8) : "";

    let match = null;
    if (tail) {
      match = TICKETS.find((t) => {
        const tDigits = (t.tel || "").replace(/\D/g, "");
        return tDigits.length >= 8 && tDigits.slice(-8) === tail;
      });
    }
    if (!match && rawNom.length >= 4) {
      match = TICKETS.find((t) => normSearch(t.nom) === rawNom);
    }

    if (!match) {
      wkDupWarn.classList.add("hidden");
      wkDupWarn.innerHTML = "";
      return;
    }

    const statusTxt = match.checked_in ? "déjà en salle" : "en attente d'entrée";
    wkDupWarn.innerHTML = `
      <span>⚠️ Un billet existe déjà pour <strong>${esc(match.nom)}</strong> (N° ${esc(match.num)} · ${statusTxt}).</span>
      <button type="button" data-jump-num="${esc(match.num)}">🔎 Voir le billet existant</button>
    `;
    wkDupWarn.classList.remove("hidden");
  }

  function openWalkinModal(prefill = "") {
    stopQrScanner();
    wkForm?.reset();
    if (wkPeople) wkPeople.value = "1";
    if (wkCheckinNow) wkCheckinNow.checked = true;
    setWalkinStatut("ami");
    updateWalkinSubmitLabel();
    if (wkErr) { wkErr.textContent = ""; wkErr.classList.add("hidden"); }
    if (wkDupWarn) { wkDupWarn.innerHTML = ""; wkDupWarn.classList.add("hidden"); }

    const cleaned = String(prefill || "").trim();
    if (cleaned) {
      const onlyDigits = cleaned.replace(/[\s+().-]/g, "");
      if (/^\d{6,}$/.test(onlyDigits)) {
        if (wkTel) wkTel.value = cleaned;
      } else if (wkNom) {
        wkNom.value = cleaned;
      }
    }

    wkModal?.classList.remove("hidden");
    document.body.style.overflow = "hidden";
    setTimeout(() => {
      if (wkNom && !wkNom.value) wkNom.focus();
      else if (wkTel && !wkTel.value) wkTel.focus();
      else wkDomicile?.focus();
    }, 60);
    checkWalkinDuplicateHint();
  }

  function closeWalkinModal() {
    wkModal?.classList.add("hidden");
    document.body.style.overflow = "";
  }

  $("#btn-open-walkin")?.addEventListener("click", () => openWalkinModal());
  $("#btn-empty-walkin")?.addEventListener("click", () => openWalkinModal(qInput?.value || ""));
  $("#btn-close-walkin")?.addEventListener("click", closeWalkinModal);
  $("#wk-cancel")?.addEventListener("click", closeWalkinModal);
  wkModal?.addEventListener("click", (e) => {
    if (e.target === wkModal) closeWalkinModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && wkModal && !wkModal.classList.contains("hidden")) {
      closeWalkinModal();
    }
  });

  document.querySelectorAll("[data-wk-statut]").forEach((btn) => {
    btn.addEventListener("click", () => setWalkinStatut(btn.dataset.wkStatut));
  });

  $("#wk-dec")?.addEventListener("click", () => {
    if (!wkPeople) return;
    const v = Math.max(1, (parseInt(wkPeople.value, 10) || 1) - 1);
    wkPeople.value = String(v);
  });
  $("#wk-inc")?.addEventListener("click", () => {
    if (!wkPeople) return;
    const v = Math.min(20, (parseInt(wkPeople.value, 10) || 1) + 1);
    wkPeople.value = String(v);
  });

  wkCheckinNow?.addEventListener("change", updateWalkinSubmitLabel);
  wkNom?.addEventListener("input", checkWalkinDuplicateHint);
  wkTel?.addEventListener("input", checkWalkinDuplicateHint);

  wkDupWarn?.addEventListener("click", (e) => {
    const jump = e.target.closest("[data-jump-num]");
    if (!jump) return;
    const num = jump.dataset.jumpNum || "";
    closeWalkinModal();
    activeTab = "all";
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === "all"));
    if (qInput) {
      qInput.value = num;
      clearBtn?.classList.remove("hidden");
    }
    renderList();
  });

  wkForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const nom = (wkNom?.value || "").trim();
    const tel = (wkTel?.value || "").trim();
    const domicile = (wkDomicile?.value || "").trim();
    const invited_by = (wkInvitant?.value || "").trim();
    const people = Math.min(Math.max(parseInt(wkPeople?.value, 10) || 1, 1), 20);
    const branche = wkStatut === "membre" ? (wkBranche?.value || "") : "";
    const check_in_now = !!wkCheckinNow?.checked;

    const showWkErr = (msg) => {
      if (!wkErr) return;
      wkErr.textContent = msg;
      wkErr.classList.remove("hidden");
    };
    if (wkErr) wkErr.classList.add("hidden");

    if (nom.length < 2) return showWkErr("Veuillez saisir le nom et prénom du participant.");
    if (tel.replace(/\D/g, "").length < 8) return showWkErr("Veuillez saisir un numéro de téléphone valide (au moins 8 chiffres).");
    if (domicile.length < 2) return showWkErr("Veuillez indiquer le domicile / quartier du participant.");

    if (wkSubmit) {
      wkSubmit.disabled = true;
      wkSubmit.textContent = "⏳ Enregistrement…";
    }

    try {
      const { status, data } = await api("/api/comite/register", {
        method: "POST",
        body: JSON.stringify({
          nom,
          tel,
          domicile,
          invited_by,
          statut: wkStatut,
          branche,
          people,
          check_in_now,
        }),
      });

      if (status !== 200 || !data.ok || !data.entry) {
        playFeedback("err");
        showWkErr(data.error || "Impossible d'enregistrer le participant. Réessayez.");
        return;
      }

      const ent = data.entry;
      closeWalkinModal();
      if (qInput && qInput.value.trim()) {
        qInput.value = "";
        clearBtn?.classList.add("hidden");
      }

      playFeedback("ok");
      const invTxt = ent.invited_by ? ` · Invité par : ${ent.invited_by}` : "";
      const locTxt = ent.localite ? ` · Domicile : ${ent.localite}` : "";
      showBanner(
        "ok",
        check_in_now
          ? `✅ INSCRIT ET VALIDÉ EN SALLE — ${ent.nom}`
          : `✅ PARTICIPANT INSCRIT — ${ent.nom}`,
        `Billet N° ${ent.num} · ${ent.people || 1} personne(s)${locTxt}${invTxt}`
      );

      await loadList(true);
    } catch {
      playFeedback("err");
      showWkErr("Erreur réseau. Vérifiez la connexion Internet puis réessayez.");
    } finally {
      if (wkSubmit) {
        wkSubmit.disabled = false;
        updateWalkinSubmitLabel();
      }
    }
  });

  /* --- Installation PWA (Android 1-clic & guide iPhone Safari) --- */
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  const DISMISS_KEY = "elw_accueil_install_dismissed_v1";
  const isStandalone = () =>
    window.matchMedia?.("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  let deferredInstallPrompt = null;

  const btnInstallLogin = $("#btn-install-login");
  const btnInstallTop = $("#btn-install-top");
  const installBanner = $("#install-banner");
  const btnInstallBanner = $("#btn-install-banner");
  const btnDismissInstall = $("#btn-dismiss-install");
  const igModal = $("#install-guide-modal");
  const igStepsIos = $("#ig-steps-ios");
  const igStepsAndroid = $("#ig-steps-android");
  const ibSub = $("#ib-sub");

  function refreshInstallUI() {
    if (isStandalone()) {
      btnInstallLogin?.classList.add("hidden");
      btnInstallTop?.classList.add("hidden");
      installBanner?.classList.add("hidden");
      return;
    }

    const canShow = !!deferredInstallPrompt || isIOS || /Android/i.test(navigator.userAgent);
    if (!canShow) return;

    if (ibSub) {
      ibSub.textContent = isIOS
        ? "Ajoutez l'icône sur votre écran d'accueil iPhone (Safari)"
        : "Installez l'application en 1 clic pour un accès plein écran";
    }
    btnInstallLogin?.classList.remove("hidden");
    btnInstallTop?.classList.remove("hidden");
    if (!sessionStorage.getItem(DISMISS_KEY)) {
      installBanner?.classList.remove("hidden");
    }
  }

  function openInstallGuide() {
    if (igStepsIos) igStepsIos.classList.toggle("hidden", !isIOS);
    if (igStepsAndroid) igStepsAndroid.classList.toggle("hidden", isIOS);
    igModal?.classList.remove("hidden");
    document.body.style.overflow = "hidden";
  }

  function closeInstallGuide() {
    igModal?.classList.add("hidden");
    document.body.style.overflow = "";
  }

  async function triggerInstall() {
    if (deferredInstallPrompt) {
      try {
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
        if (choice && choice.outcome === "accepted") {
          installBanner?.classList.add("hidden");
          btnInstallLogin?.classList.add("hidden");
          btnInstallTop?.classList.add("hidden");
        }
      } catch {
        openInstallGuide();
      }
      return;
    }
    openInstallGuide();
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    refreshInstallUI();
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    installBanner?.classList.add("hidden");
    btnInstallLogin?.classList.add("hidden");
    btnInstallTop?.classList.add("hidden");
    playFeedback("ok");
    showBanner("ok", "📲 Application installée !", "L'icône « Accueil Noël » est maintenant disponible sur votre écran d'accueil.");
  });

  btnInstallLogin?.addEventListener("click", triggerInstall);
  btnInstallTop?.addEventListener("click", triggerInstall);
  btnInstallBanner?.addEventListener("click", triggerInstall);
  btnDismissInstall?.addEventListener("click", () => {
    sessionStorage.setItem(DISMISS_KEY, "1");
    installBanner?.classList.add("hidden");
  });
  $("#btn-close-install-guide")?.addEventListener("click", closeInstallGuide);
  $("#btn-ok-install-guide")?.addEventListener("click", closeInstallGuide);
  igModal?.addEventListener("click", (e) => {
    if (e.target === igModal) closeInstallGuide();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && igModal && !igModal.classList.contains("hidden")) {
      closeInstallGuide();
    }
  });

  refreshInstallUI();

  /* Démarrage */
  if (TOKEN) showApp();
  else showLogin();
})();
