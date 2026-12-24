/* =========================================================
   Comité d'accueil — Validation des billets (Noël à Aboisso)
   Scan QR en direct + recherche instantanée + anti-doublon
   ========================================================= */
(() => {
  const TOKEN_KEY = "elw_comite_token_v1";
  const USER_KEY = "elw_comite_user_v1";
  const CACHE_KEY = "elw_comite_cache_v1";
  const QUEUE_KEY = "elw_comite_queue_v1";
  const $ = (s) => document.querySelector(s);

  let TOKEN = localStorage.getItem(TOKEN_KEY) || "";
  let CURRENT_USER = (() => {
    try { return JSON.parse(localStorage.getItem(USER_KEY) || "null"); } catch { return null; }
  })();
  let SERVER_TICKETS = [];
  let TICKETS = [];
  let STATS = { totalTickets: 0, checkedInTickets: 0, expectedPeople: 0, checkedInPeople: 0, goal: 520 };
  let OFFLINE_QUEUE = [];
  let isSyncing = false;
  let lastSyncAt = "";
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

  /* --- Persistance locale (cache des billets + file d'attente hors-ligne) --- */
  function loadQueueFromStorage() {
    try {
      const raw = JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }

  function saveQueueToStorage() {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(OFFLINE_QUEUE));
    } catch { /* quota plein */ }
  }

  function loadCacheFromStorage() {
    try {
      const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      if (raw && Array.isArray(raw.tickets)) return raw;
    } catch { /* corrompu */ }
    return null;
  }

  function saveCacheToStorage(tickets, stats) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        tickets,
        stats,
        savedAt: new Date().toISOString(),
      }));
    } catch { /* quota plein */ }
  }

  function makeLocalTempNum(nom, tel) {
    const cleanWord = normSearch(nom || "INVITE")
      .replace(/[^a-z0-9\s]/g, "")
      .trim()
      .split(/\s+/)[0] || "INVITE";
    const prefix = cleanWord.slice(0, 8).toUpperCase();
    const digits = String(tel || "").replace(/\D/g, "");
    const last4 = digits.length >= 4 ? digits.slice(-4) : "0000";
    const hlIdx = OFFLINE_QUEUE.filter((o) => o.type === "register").length + 1;
    return `${prefix}-${last4}-HL${String(hlIdx).padStart(2, "0")}`;
  }

  function findTicketInList(list, { id, num }) {
    if (id !== undefined && id !== null && String(id) !== "") {
      const byId = list.find((t) => String(t.id) === String(id));
      if (byId) return byId;
    }
    const cleanNum = String(num || "").trim().toUpperCase();
    if (!cleanNum) return null;
    const exact = list.find((t) => String(t.num || "").toUpperCase() === cleanNum);
    if (exact) return exact;
    if (/^\d{1,5}$/.test(cleanNum)) {
      const suffix = `-${String(parseInt(cleanNum, 10)).padStart(3, "0")}`;
      return list.find((t) => String(t.num || "").toUpperCase().endsWith(suffix)) || null;
    }
    return null;
  }

  function rebuildMergedTickets() {
    const merged = SERVER_TICKETS.map((t) => ({ ...t, pendingSync: false }));

    for (const op of OFFLINE_QUEUE) {
      if (op.type === "register" && op.payload) {
        const p = op.payload;
        merged.push({
          id: op.localId,
          num: op.tempNum,
          nom: p.nom,
          tel: p.tel || "",
          statut: p.statut || "ami",
          branche: p.branche || "",
          localite: p.domicile || "",
          invited_by: p.invited_by || "",
          people: p.people || 1,
          children: 0,
          note: p.invited_by
            ? `Inscrit hors-ligne — Invité par : ${p.invited_by}`
            : "Inscrit hors-ligne (en attente de synchro)",
          invites: [],
          checked_in: !!p.check_in_now,
          checked_in_at: p.check_in_now ? op.queuedAt : null,
          pendingSync: true,
        });
      } else if (op.type === "checkin") {
        const target = findTicketInList(merged, { id: op.id, num: op.num });
        if (target) {
          target.checked_in = !!op.checked_in;
          target.checked_in_at = op.checked_in ? op.queuedAt : null;
          target.pendingSync = true;
        }
      }
    }

    TICKETS = merged;
    const checked = TICKETS.filter((t) => t.checked_in);
    STATS = {
      ...STATS,
      totalTickets: TICKETS.length,
      checkedInTickets: checked.length,
      expectedPeople: TICKETS.reduce((s, t) => s + (t.people || 1), 0),
      checkedInPeople: checked.reduce((s, t) => s + (t.people || 1), 0),
    };
  }

  function updateOfflineBar() {
    const bar = $("#offline-bar");
    const title = $("#ob-title");
    const sub = $("#ob-sub");
    const syncBtn = $("#btn-sync-now");
    if (!bar) return;

    const offline = !navigator.onLine;
    const pending = OFFLINE_QUEUE.length;

    if (!offline && pending === 0) {
      bar.classList.add("hidden");
      bar.classList.remove("is-syncing");
      return;
    }

    bar.classList.remove("hidden");
    if (isSyncing) {
      bar.classList.add("is-syncing");
      if (title) title.textContent = `☁️ Synchronisation en cours (${pending} action${pending > 1 ? "s" : ""})…`;
      if (sub) sub.textContent = "Envoi des pointages et inscriptions enregistrés hors-ligne vers le serveur.";
      syncBtn?.classList.add("hidden");
    } else if (offline) {
      bar.classList.remove("is-syncing");
      if (title) {
        title.textContent = pending > 0
          ? `📡 Mode hors-ligne — ${pending} action${pending > 1 ? "s" : ""} en attente`
          : "📡 Mode hors-ligne actif";
      }
      if (sub) {
        sub.textContent = "Pointages et inscriptions fonctionnent normalement et seront synchronisés automatiquement dès le retour d'Internet.";
      }
      syncBtn?.classList.add("hidden");
    } else {
      bar.classList.add("is-syncing");
      if (title) title.textContent = `☁️ ${pending} action${pending > 1 ? "s" : ""} hors-ligne prête${pending > 1 ? "s" : ""} à synchroniser`;
      if (sub) sub.textContent = "Connexion rétablie — cliquez pour envoyer immédiatement si la synchro ne démarre pas.";
      if (syncBtn) {
        syncBtn.textContent = `☁️ Synchroniser (${pending})`;
        syncBtn.classList.remove("hidden");
      }
    }
  }

  function applyLocalStateAndRender() {
    rebuildMergedTickets();
    refreshInvitantDatalist();
    renderStats();
    renderList();
    updateOfflineBar();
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
    const ctrl = new AbortController();
    const timeoutMs = opts.timeoutMs || 7000;
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...opts, headers, cache: "no-store", signal: ctrl.signal });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 && TOKEN) {
        logout("Votre session comité a expiré. Veuillez vous reconnecter.");
        const err = new Error("Session expirée");
        err.isAuthError = true;
        throw err;
      }
      return { status: res.status, data };
    } finally {
      clearTimeout(timer);
    }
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

  function setCurrentUser(user) {
    CURRENT_USER = user && (user.nom || user.email) ? user : null;
    try {
      if (CURRENT_USER) localStorage.setItem(USER_KEY, JSON.stringify(CURRENT_USER));
      else localStorage.removeItem(USER_KEY);
    } catch { /* ignore */ }
    renderAgentHeader();
  }

  function renderAgentHeader() {
    const sub = $("#tb-sub");
    const avatar = $("#tb-avatar");
    if (CURRENT_USER && CURRENT_USER.email) {
      if (sub) sub.textContent = `👤 ${CURRENT_USER.nom || CURRENT_USER.email}`;
      if (avatar && CURRENT_USER.picture) avatar.src = CURRENT_USER.picture;
    } else {
      if (sub) sub.textContent = "Noël à Aboisso · 24/12/2026";
      if (avatar) avatar.src = "/assets/icon-accueil-192.png";
    }
  }

  function showApp() {
    $("#comite-login")?.classList.add("hidden");
    $("#comite-app")?.classList.remove("hidden");
    renderAgentHeader();
    OFFLINE_QUEUE = loadQueueFromStorage();
    const cached = loadCacheFromStorage();
    if (cached) {
      SERVER_TICKETS = cached.tickets || [];
      STATS = cached.stats || STATS;
      lastSyncAt = cached.savedAt || "";
      applyLocalStateAndRender();
      if ($("#st-updated") && lastSyncAt) {
        $("#st-updated").textContent = navigator.onLine
          ? `Cache de ${fmtHour(lastSyncAt)}…`
          : `Hors-ligne · cache ${fmtHour(lastSyncAt)}`;
      }
    } else {
      updateOfflineBar();
    }
    if (navigator.onLine) {
      syncOfflineQueue({ silent: true }).then(() => loadList());
    }
    if (!refreshTimer) {
      refreshTimer = setInterval(async () => {
        if (!navigator.onLine) {
          updateOfflineBar();
          return;
        }
        if (OFFLINE_QUEUE.length > 0) {
          await syncOfflineQueue({ silent: true });
        }
        loadList(true);
      }, 20000);
    }
  }

  function logout(msg = "") {
    if (OFFLINE_QUEUE.length > 0 && !msg) {
      const ok = confirm(
        `Attention : ${OFFLINE_QUEUE.length} action(s) hors-ligne ne sont pas encore synchronisées. Elles resteront sauvegardées sur cet appareil, mais la déconnexion empêchera leur envoi jusqu'à la reconnexion. Continuer ?`
      );
      if (!ok) return;
    }
    TOKEN = "";
    localStorage.removeItem(TOKEN_KEY);
    setCurrentUser(null);
    showLogin(msg);
  }

  /* --- Synchronisation automatique de la file hors-ligne --- */
  async function syncOfflineQueue({ silent = false } = {}) {
    if (isSyncing || !TOKEN || !navigator.onLine || OFFLINE_QUEUE.length === 0) {
      updateOfflineBar();
      return { synced: 0, remaining: OFFLINE_QUEUE.length };
    }

    isSyncing = true;
    updateOfflineBar();
    let synced = 0;
    let skipped = 0;

    try {
      while (OFFLINE_QUEUE.length > 0 && navigator.onLine) {
        const op = OFFLINE_QUEUE[0];
        let res;
        if (op.type === "register") {
          res = await api("/api/comite/register", {
            method: "POST",
            body: JSON.stringify(op.payload),
          });
        } else if (op.type === "checkin") {
          res = await api("/api/comite/checkin", {
            method: "POST",
            body: JSON.stringify({ id: op.id, num: op.num, checked_in: op.checked_in }),
          });
        } else {
          OFFLINE_QUEUE.shift();
          saveQueueToStorage();
          continue;
        }

        if (res.status === 200 && res.data && res.data.ok) {
          OFFLINE_QUEUE.shift();
          saveQueueToStorage();
          synced += 1;
        } else if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429) {
          /* Erreur définitive (ex. code inexistant) : on retire pour ne pas bloquer la file */
          OFFLINE_QUEUE.shift();
          saveQueueToStorage();
          skipped += 1;
        } else {
          /* Erreur serveur temporaire (5xx / 429) : on réessaiera plus tard */
          break;
        }
      }
    } catch (err) {
      if (err && err.isAuthError) return { synced, remaining: OFFLINE_QUEUE.length };
      /* Coupure réseau pendant la synchro : le reste est préservé dans OFFLINE_QUEUE */
    } finally {
      isSyncing = false;
      applyLocalStateAndRender();
    }

    if (synced > 0) {
      await loadList(true);
      if (!silent || OFFLINE_QUEUE.length === 0) {
        playFeedback("ok");
        const skipTxt = skipped > 0 ? ` (${skipped} code(s) ignoré(s))` : "";
        showBanner(
          "ok",
          `☁️ Synchronisation réussie (${synced} action${synced > 1 ? "s" : ""})`,
          `Tous les pointages et inscriptions hors-ligne ont été enregistrés sur le serveur${skipTxt}.`
        );
      }
    }
    return { synced, remaining: OFFLINE_QUEUE.length };
  }

  window.addEventListener("online", () => {
    updateOfflineBar();
    if (TOKEN) {
      syncOfflineQueue({ silent: false }).then(() => loadList(true));
    }
  });
  window.addEventListener("offline", () => {
    updateOfflineBar();
    if ($("#st-updated") && lastSyncAt) {
      $("#st-updated").textContent = `Hors-ligne · cache ${fmtHour(lastSyncAt)}`;
    }
  });

  $("#btn-sync-now")?.addEventListener("click", () => syncOfflineQueue({ silent: false }));

  /* --- Connexion / Inscription officielle Google (Gmail) --- */
  let pendingGoogleCredential = "";

  function resetGoogleCodeStep() {
    pendingGoogleCredential = "";
    $("#google-code-form")?.classList.add("hidden");
    $("#google-auth-wrap")?.classList.remove("hidden");
    $("#google-divider")?.classList.remove("hidden");
    $("#login-form")?.classList.remove("hidden");
    const err = $("#g-code-err");
    if (err) { err.textContent = ""; err.classList.add("hidden"); }
    if ($("#g-comite-code")) $("#g-comite-code").value = "";
  }

  async function submitGoogleCredential(credential, code = "") {
    const loginErr = $("#login-err");
    const codeErr = $("#g-code-err");
    const codeBtn = $("#g-code-submit");
    if (loginErr) loginErr.classList.add("hidden");
    if (codeErr) codeErr.classList.add("hidden");
    if (codeBtn && code) {
      codeBtn.disabled = true;
      codeBtn.textContent = "⏳ Activation…";
    }
    try {
      const res = await fetch("/api/comite/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential, code }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.ok && data.token) {
        pendingGoogleCredential = "";
        TOKEN = data.token;
        localStorage.setItem(TOKEN_KEY, TOKEN);
        setCurrentUser(data.user || null);
        resetGoogleCodeStep();
        showApp();
        if (data.isNew && data.user) {
          playFeedback("ok");
          showBanner(
            "ok",
            `🎉 Bienvenue dans le comité, ${data.user.nom} !`,
            `Votre compte Gmail (${data.user.email}) est activé : vos prochaines connexions se feront en 1 clic sans ressaisir le code.`
          );
        }
        return;
      }

      if (data.needsCode) {
        pendingGoogleCredential = credential;
        if (data.profile) {
          if ($("#g-prof-name")) $("#g-prof-name").textContent = data.profile.nom || "Agent d'accueil";
          if ($("#g-prof-email")) $("#g-prof-email").textContent = data.profile.email || "";
          if ($("#g-prof-pic")) {
            $("#g-prof-pic").src = data.profile.picture || "/assets/icon-accueil-192.png";
          }
        }
        $("#google-auth-wrap")?.classList.add("hidden");
        $("#google-divider")?.classList.add("hidden");
        $("#login-form")?.classList.add("hidden");
        $("#google-code-form")?.classList.remove("hidden");
        if (data.error && codeErr) {
          codeErr.textContent = data.error;
          codeErr.classList.remove("hidden");
        }
        $("#g-comite-code")?.focus();
        return;
      }

      const msg = data.error || "Impossible de se connecter avec Google.";
      if (code && codeErr) {
        codeErr.textContent = msg;
        codeErr.classList.remove("hidden");
      } else if (loginErr) {
        loginErr.textContent = msg;
        loginErr.classList.remove("hidden");
      }
    } catch {
      const msg = "Connexion Internet requise pour la connexion avec Google.";
      if (code && codeErr) {
        codeErr.textContent = msg;
        codeErr.classList.remove("hidden");
      } else if (loginErr) {
        loginErr.textContent = msg;
        loginErr.classList.remove("hidden");
      }
    } finally {
      if (codeBtn) {
        codeBtn.disabled = false;
        codeBtn.textContent = "✅ Activer mon compte comité";
      }
    }
  }

  $("#google-code-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = ($("#g-comite-code")?.value || "").trim();
    if (!code || !pendingGoogleCredential) return;
    await submitGoogleCredential(pendingGoogleCredential, code);
  });

  $("#g-code-cancel")?.addEventListener("click", () => {
    resetGoogleCodeStep();
  });

  async function initGoogleSignIn() {
    if (!navigator.onLine) return;
    try {
      const res = await fetch("/api/comite/config", { cache: "no-store" });
      const cfg = await res.json().catch(() => ({}));
      if (!res.ok || !cfg.googleEnabled || !cfg.googleClientId) return;

      const wrap = $("#google-auth-wrap");
      const divider = $("#google-divider");
      const slot = $("#google-btn-slot");
      if (!wrap || !slot) return;

      const renderGsi = () => {
        if (!window.google || !window.google.accounts || !window.google.accounts.id) return false;
        window.google.accounts.id.initialize({
          client_id: cfg.googleClientId,
          callback: (resp) => {
            if (resp && resp.credential) {
              submitGoogleCredential(resp.credential);
            }
          },
          ux_mode: "popup",
          context: "signin",
        });
        slot.innerHTML = "";
        window.google.accounts.id.renderButton(slot, {
          type: "standard",
          theme: "outline",
          size: "large",
          text: "continue_with",
          shape: "pill",
          logo_alignment: "left",
          width: Math.min(340, Math.max(240, (slot.parentElement?.clientWidth || 320))),
          locale: "fr",
        });
        wrap.classList.remove("hidden");
        divider?.classList.remove("hidden");
        return true;
      };

      if (!renderGsi()) {
        let tries = 0;
        const t = setInterval(() => {
          tries += 1;
          if (renderGsi() || tries >= 30) clearInterval(t);
        }, 250);
      }
    } catch { /* hors-ligne ou Google indisponible : formulaire code reste actif */ }
  }

  /* --- Connexion Comité (code classique) --- */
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
        setCurrentUser(data.user || null);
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
        err.textContent = "Connexion Internet requise pour la première identification du téléphone.";
        err.classList.remove("hidden");
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "🔓 Accéder à la validation"; }
    }
  });

  $("#btn-logout")?.addEventListener("click", () => logout());
  $("#btn-refresh")?.addEventListener("click", async () => {
    if (OFFLINE_QUEUE.length > 0 && navigator.onLine) {
      await syncOfflineQueue({ silent: false });
    }
    loadList();
  });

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
    if (!navigator.onLine) {
      applyLocalStateAndRender();
      if ($("#st-updated")) {
        $("#st-updated").textContent = lastSyncAt ? `Hors-ligne · cache ${fmtHour(lastSyncAt)}` : "Hors-ligne";
      }
      return;
    }
    if (btn && !silent) btn.textContent = "⏳";
    try {
      const { status, data } = await api("/api/comite/list");
      if (status === 200 && data.ok) {
        SERVER_TICKETS = data.tickets || [];
        STATS = data.stats || STATS;
        if (data.user && data.user.email) setCurrentUser(data.user);
        lastSyncAt = new Date().toISOString();
        saveCacheToStorage(SERVER_TICKETS, STATS);
        applyLocalStateAndRender();
        if ($("#st-updated")) $("#st-updated").textContent = `Mis à jour à ${fmtHour(lastSyncAt)}`;
      }
    } catch {
      applyLocalStateAndRender();
      if ($("#st-updated")) {
        $("#st-updated").textContent = lastSyncAt ? `Hors-ligne · cache ${fmtHour(lastSyncAt)}` : "Hors-ligne";
      }
    } finally {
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

      const syncPill = t.pendingSync
        ? `<span class="sync-pill" title="En attente de synchronisation serveur">📡 Hors-ligne</span>`
        : "";
      const byTxt = t.checked_in_by ? ` · ${t.checked_in_by}` : "";
      const actionHtml = t.checked_in
        ? `<span class="checked-badge">✅ En salle · ${esc(fmtHour(t.checked_in_at))}${esc(byTxt)}</span>
           <button type="button" class="btn btn-soft btn-sm" data-undo-id="${t.id}">↩️ Annuler</button>`
        : `<button type="button" class="btn btn-green btn-md btn-wide" data-validate-id="${t.id}">✅ Valider l'entrée (${t.people} pers.)</button>`;

      card.innerHTML = `
        <div class="tc-top">
          <div>
            <span class="tc-code">N° ${esc(t.num)}</span>${syncPill}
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

  /* --- Pointage local hors-ligne (avec détection anti-doublon et mise en file) --- */
  function handleOfflineCheckin({ id, num, checked_in = true }) {
    const nowIso = new Date().toISOString();
    const target = findTicketInList(TICKETS, { id, num });

    /* Cas 1 : billet créé hors-ligne pas encore envoyé au serveur */
    if (target && String(target.id).startsWith("offline-")) {
      const regOp = OFFLINE_QUEUE.find((o) => o.type === "register" && o.localId === target.id);
      if (regOp && regOp.payload) {
        if (checked_in && regOp.payload.check_in_now) {
          playFeedback("warn");
          showBanner(
            "warn",
            `⚠️ BILLET DÉJÀ VALIDÉ !`,
            `${target.nom} (N° ${target.num}) est déjà validé en salle (en attente de synchro).`
          );
          return;
        }
        regOp.payload.check_in_now = !!checked_in;
        saveQueueToStorage();
        applyLocalStateAndRender();
        playFeedback(checked_in ? "ok" : "warn");
        showBanner(
          checked_in ? "ok" : "warn",
          checked_in ? `✅ ENTRÉE VALIDÉE (HORS-LIGNE) — ${target.nom}` : `↩️ Validation annulée (hors-ligne) — ${target.nom}`,
          `Billet provisoire ${target.num} · sera synchronisé automatiquement dès le retour d'Internet.`
        );
        return;
      }
    }

    /* Cas 2 : billet connu dans le cache local */
    if (target) {
      if (checked_in && target.checked_in) {
        playFeedback("warn");
        const h = fmtHour(target.checked_in_at);
        showBanner(
          "warn",
          `⚠️ BILLET DÉJÀ VALIDÉ ${h ? `à ${h}` : ""} !`,
          `${target.nom} (N° ${target.num}) · ${target.people || 1} personne(s). Vérifiez qu'il ne s'agit pas d'un doublon.`
        );
        return;
      }

      /* Déduplication si une action hors-ligne existait déjà pour le même billet */
      OFFLINE_QUEUE = OFFLINE_QUEUE.filter(
        (o) => !(o.type === "checkin" && String(o.id) === String(target.id))
      );
      OFFLINE_QUEUE.push({
        opId: `chk-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: "checkin",
        id: target.id,
        num: target.num,
        checked_in: !!checked_in,
        queuedAt: nowIso,
      });
      saveQueueToStorage();
      applyLocalStateAndRender();

      const companions = (target.invites || []).map((i) => i.nom).filter(Boolean).join(", ");
      const compTxt = companions ? ` · Invité(s) : ${companions}` : "";
      playFeedback(checked_in ? "ok" : "warn");
      showBanner(
        checked_in ? "ok" : "warn",
        checked_in
          ? `✅ ENTRÉE VALIDÉE (HORS-LIGNE) — ${target.nom}`
          : `↩️ Validation annulée (hors-ligne) — ${target.nom}`,
        `Billet N° ${target.num} · ${target.people || 1} personne(s)${compTxt} · Sauvegardé sur le téléphone (synchro auto dès retour réseau).`
      );
      return;
    }

    /* Cas 3 : code scanné hors-ligne absent du cache (ex. inscrit juste avant la coupure) */
    if (num && checked_in) {
      OFFLINE_QUEUE.push({
        opId: `chk-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: "checkin",
        id: null,
        num: String(num).toUpperCase(),
        checked_in: true,
        queuedAt: nowIso,
      });
      saveQueueToStorage();
      applyLocalStateAndRender();
      playFeedback("warn");
      showBanner(
        "warn",
        `📡 BILLET N° ${String(num).toUpperCase()} ENREGISTRÉ HORS-LIGNE`,
        "Ce numéro ne figurait pas encore dans le cache local : il sera vérifié et validé automatiquement dès le retour d'Internet."
      );
      return;
    }

    playFeedback("err");
    showBanner("err", "❌ Billet introuvable hors-ligne", "Ce participant n'est pas dans la liste en cache. Utilisez « ➕ Inscrire sur place ».");
  }

  /* --- Validation / Annulation d'un billet --- */
  async function performCheckin({ id, num, checked_in = true }) {
    /* Billet créé hors-ligne pas encore synchronisé, ou téléphone hors-ligne -> traitement local immédiat */
    if (!navigator.onLine || (id && String(id).startsWith("offline-"))) {
      handleOfflineCheckin({ id, num, checked_in });
      return;
    }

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
    } catch (err) {
      if (err && err.isAuthError) return;
      /* Coupure réseau ou délai dépassé -> bascule fluide en mode hors-ligne sans perte */
      handleOfflineCheckin({ id, num, checked_in });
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

  function handleOfflineRegister(payload) {
    const nowIso = new Date().toISOString();
    const localId = `offline-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const tempNum = makeLocalTempNum(payload.nom, payload.tel);
    OFFLINE_QUEUE.push({
      opId: `reg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type: "register",
      localId,
      tempNum,
      payload,
      queuedAt: nowIso,
    });
    saveQueueToStorage();
    applyLocalStateAndRender();

    closeWalkinModal();
    if (qInput && qInput.value.trim()) {
      qInput.value = "";
      clearBtn?.classList.add("hidden");
    }

    playFeedback("ok");
    const invTxt = payload.invited_by ? ` · Invité par : ${payload.invited_by}` : "";
    const locTxt = payload.domicile ? ` · Domicile : ${payload.domicile}` : "";
    showBanner(
      "ok",
      payload.check_in_now
        ? `✅ INSCRIT ET VALIDÉ (HORS-LIGNE) — ${payload.nom}`
        : `✅ PARTICIPANT INSCRIT (HORS-LIGNE) — ${payload.nom}`,
      `Billet provisoire ${tempNum} · ${payload.people || 1} personne(s)${locTxt}${invTxt} · Synchronisation auto dès le retour d'Internet.`
    );
  }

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

    const payload = {
      nom,
      tel,
      domicile,
      invited_by,
      statut: wkStatut,
      branche,
      people,
      check_in_now,
    };

    /* Si le téléphone est déjà hors-ligne -> sauvegarde locale immédiate sans attendre */
    if (!navigator.onLine) {
      handleOfflineRegister(payload);
      return;
    }

    if (wkSubmit) {
      wkSubmit.disabled = true;
      wkSubmit.textContent = "⏳ Enregistrement…";
    }

    try {
      const { status, data } = await api("/api/comite/register", {
        method: "POST",
        body: JSON.stringify(payload),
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
    } catch (err) {
      if (err && err.isAuthError) return;
      /* Coupure réseau pendant l'envoi -> bascule automatique hors-ligne sans perdre la saisie */
      handleOfflineRegister(payload);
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
  initGoogleSignIn();

  /* Démarrage */
  if (TOKEN) showApp();
  else showLogin();
})();
