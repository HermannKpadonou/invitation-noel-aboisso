/* =========================================================
   Back office — logique du tableau de bord & Pointage Jour J
   ========================================================= */
const ELW = window.ELW || {};
const $ = ELW.$ || ((sel, root = document) => root.querySelector(sel));
const normalizePhone = ELW.normalizePhone || function (t) {
  const p = String(t || "").replace(/\D/g, "");
  if (!p) return "";
  if (p.startsWith("225")) return p;
  if (p.startsWith("0")) return "225" + p;
  if (p.length === 8) return "225" + p;
  return p;
};
const escapeHTML = ELW.escapeHTML || function (s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
};
const toast = ELW.toast || function (msg) {
  const t = $("#toast");
  if (!t) return;
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove("show"), 3200);
};
const normKey = ELW.normKey || ((s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, ""));
const playChime = ELW.playChime || (() => {});

/* ---------- Petites icônes (style Lucide) ---------- */
const ICON = {
  dots: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/></svg>`,
  wa: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.6 8.6 0 0 1-3.8-.9L3 21l2-4.9a8.4 8.4 0 1 1 16-4.6Z"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>`,
  users: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`,
};

/* ---------- Authentification ---------- */
const TOKEN_KEY = "noel-admin-token";
let token = sessionStorage.getItem(TOKEN_KEY) || null;

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token) { logout(); throw new Error("Session expirée"); }
  if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
  return data;
}

function showDash() {
  $("#login-screen").classList.add("hidden");
  $("#dash").classList.remove("hidden");
  refresh();
}
function logout() {
  token = null;
  sessionStorage.removeItem(TOKEN_KEY);
  stopQrScanner();
  closeGuestDrawer();
  $("#dash").classList.add("hidden");
  $("#login-screen").classList.remove("hidden");
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pass = $("#l-pass").value;
  try {
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: pass }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      $("#l-error").textContent = data.error || "Mot de passe incorrect 🙏";
      throw new Error();
    }
    token = data.token;
    sessionStorage.setItem(TOKEN_KEY, token);
    $("#l-error").classList.add("hidden");
    $("#l-pass").value = "";
    showDash();
  } catch {
    $("#l-error").classList.remove("hidden");
  }
});
$("#btn-logout").addEventListener("click", logout);

if (token) {
  /* Session déjà active : on vérifie qu'elle est encore valide */
  api("/api/admin/summary").then(showDash).catch(() => logout());
}

/* ---------- Téléchargement CSV authentifié (corrige le 401 sur les liens <a download>) ---------- */
document.querySelectorAll('a[href="/api/admin/export.csv"]').forEach((link) => {
  link.addEventListener("click", async (e) => {
    e.preventDefault();
    if (!token) return toast("⚠️ Session expirée — veuillez vous reconnecter.");
    try {
      const res = await fetch("/api/admin/export.csv", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) { logout(); return; }
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `inscriptions-noel-aboisso-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast("⬇️ Export CSV téléchargé avec succès !");
    } catch {
      toast("😕 Impossible de télécharger le fichier CSV.");
    }
  });
});

/* ---------- État + rendu ---------- */
let STATE = { rsvps: [], guestbook: [], wall: [], invites: [], stats: {} };
let currentTab = "rsvps";
let gbFilter = "all";
let wallFilter = "all";
let autoTimer = null;
let currentDrawerId = null;

function openAdminPhotoModal(photoId) {
  const p = (STATE.wall || []).find((x) => String(x.id) === String(photoId));
  const modal = $("#admin-photo-modal");
  if (!p || !modal) return;
  const slogan = String(p.msg || "").trim() || "J'y serai, et toi ?";
  const isApproved = p.approved !== false;
  $("#apm-img").src = p.photo;
  $("#apm-slogan").textContent = `« ${slogan} »`;
  $("#apm-name").textContent = p.nom || "Participant";
  $("#apm-actions").innerHTML = `
    <button class="btn ${isApproved ? "btn-outline" : "btn-red"} btn-sm" type="button" data-mod-type="photo-wall" data-mod-id="${p.id}" data-mod-val="${isApproved ? "0" : "1"}">
      ${isApproved ? "🙈 Masquer" : "✅ Approuver"}
    </button>
    <button class="btn btn-outline btn-sm" type="button" data-dl-photo="${p.id}">⬇️ Carte encadrée</button>
    <button class="btn btn-outline btn-sm" type="button" data-del-wall="${p.id}" style="color:var(--crimson)">🗑️ Supprimer</button>
  `;
  modal.classList.remove("hidden");
}

function closeAdminPhotoModal() {
  $("#admin-photo-modal")?.classList.add("hidden");
}

function fmtDate(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("fr-FR", {
    day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

/* Récupère toutes les personnes invitées par un inscrit (table invites + colonnes ami_nom/inactif_nom) */
function getGuestsForRsvp(r) {
  const seen = new Set();
  const list = [];
  const pushUnique = (type, nom, tel) => {
    if (!nom) return;
    const key = `${normKey(nom)}|${normalizePhone(tel)}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({
      type: type === "inactif" ? "inactif" : "ami",
      icon: type === "inactif" ? "⛪" : "🤝",
      nom,
      tel: tel || "",
    });
  };
  for (const inv of STATE.invites || []) {
    if (String(inv.rsvp_id) === String(r.id)) {
      pushUnique(inv.type, inv.nom, inv.tel);
    }
  }
  if (r.ami_nom) pushUnique("ami", r.ami_nom, r.ami_tel);
  if (r.inactif_nom) pushUnique("inactif", r.inactif_nom, r.inactif_tel);
  return list;
}

/* ---------- Action de pointage Jour J (Check-in) ---------- */
async function toggleCheckin({ id = null, num = null, checked_in = true, showBanner = false }) {
  try {
    const res = await api("/api/admin/checkin", {
      method: "POST",
      body: JSON.stringify({ id, num, checked_in }),
    });
    const entry = res.entry;
    if (checked_in) playChime("checkin");
    await refresh(true);
    if (showBanner && $("#checkin-result")) {
      const box = $("#checkin-result");
      box.classList.remove("hidden", "err");
      box.innerHTML = `
        <strong>✅ Bienvenue à ${escapeHTML(entry.nom)} (Billet N°${entry.num}) !</strong>
        <span>${entry.people} personne${entry.people > 1 ? "s" : ""} · ${escapeHTML(entry.branche || (entry.statut === "ami" ? "Ami·e / visiteur·se" : "Membre"))}</span>
      `;
    }
    toast(checked_in ? `✅ Arrivée pointée : ${entry.nom} (N°${entry.num})` : `↩️ Pointage annulé pour ${entry.nom}`);
    return entry;
  } catch (err) {
    if (showBanner && $("#checkin-result")) {
      const box = $("#checkin-result");
      box.classList.remove("hidden");
      box.classList.add("err");
      box.innerHTML = `<strong>⚠️ Billet introuvable</strong><span>Aucun inscrit ne correspond à ce numéro de billet.</span>`;
    }
    toast(`⚠️ ${err.message || "Billet introuvable"}`);
    return null;
  }
}

/* ---------- Tiroir latéral (Drawer) pour afficher tous les détails d'un inscrit ---------- */
function openGuestDrawer(rsvpId) {
  const r = (STATE.rsvps || []).find((x) => String(x.id) === String(rsvpId));
  if (!r) {
    closeGuestDrawer();
    return;
  }
  currentDrawerId = String(r.id);
  const guests = getGuestsForRsvp(r);
  const tel = r.tel ? normalizePhone(r.tel) : "";
  const wa = tel ? `https://wa.me/${tel}` : "";
  const lieu = [r.branche, r.localite].filter(Boolean).join(" · ");

  $("#dr-num").textContent = `Billet N°${r.num}`;
  $("#dr-name").textContent = r.nom;

  $("#dr-body").innerHTML = `
    <div class="rsvp-card-pills">
      <span class="pill ${r.statut === "ami" ? "ami" : "membre"}">${r.statut === "ami" ? "Ami·e / visiteur·se" : "Membre"}</span>
      <span class="pill ${r.presence === "present" ? "present" : "absent"}">${r.presence === "present" ? "Présent·e" : "Absent·e"}</span>
      <span class="pill inactif">${r.people} personne${r.people > 1 ? "s" : ""}${r.children > 0 ? ` (dont ${r.children} enf.)` : ""}</span>
      ${r.need_transport ? `<span class="pill inactif">🚌 Transport</span>` : ""}
      ${r.want_more ? `<span class="pill present">📖 Livre de Mormon / Infos</span>` : ""}
      ${r.checked_in ? `<span class="pill checkedin">✅ Arrivé·e (${fmtDate(r.checked_in_at)})</span>` : ""}
    </div>
    <div class="d-item">
      <small>Pointage Jour J (Accueil Mairie d'Aboisso)</small>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:.6rem;margin-top:.2rem">
        <p>${r.checked_in ? `✅ Présence confirmée en salle${r.checked_in_by ? ` · par ${escapeHTML(r.checked_in_by)}` : ""}` : "⏳ En attente d'arrivée"}</p>
        <button class="btn ${r.checked_in ? "btn-outline" : "btn-red"} btn-sm" type="button" data-checkin-id="${r.id}" data-checkin-val="${r.checked_in ? "0" : "1"}">
          ${r.checked_in ? "↩️ Annuler" : "✅ Pointer l'arrivée"}
        </button>
      </div>
      ${r.registered_by ? `<small style="display:block;margin-top:.35rem;color:var(--ink-soft)">Inscrit sur place par : ${escapeHTML(r.registered_by)}</small>` : ""}
    </div>
    <div class="d-item">
      <small>Téléphone / WhatsApp</small>
      <p>${r.tel ? `<a href="tel:${tel}">${escapeHTML(r.tel)}</a>` : "Non renseigné"}</p>
    </div>
    <div class="d-item">
      <small>Branche &amp; Domicile / Localité</small>
      <p>${lieu ? escapeHTML(lieu) : "Non renseigné"}</p>
    </div>
    ${r.invited_by ? `<div class="d-item">
      <small>Personne qui l'a invité(e) (accueil sur place)</small>
      <p>👤 ${escapeHTML(r.invited_by)}</p>
    </div>` : ""}
    <div class="d-item">
      <small>Personnes invitées par ${escapeHTML(r.nom.split(" ")[0])} (${guests.length})</small>
      ${guests.length
        ? `<div class="dr-invite-list">
            ${guests.map((g) => {
              const gTel = g.tel ? normalizePhone(g.tel) : "";
              const gWaMsg = encodeURIComponent(`✦ Un Sauveur est né · Il est le Cadeau ✦\nCher·ère ${g.nom}, ${r.nom} vous a inscrit·e comme son invité·e pour la fête de Noël 🎄 Jeudi 24 décembre 2026 · 10h–15h · Salle des fêtes de la mairie d'Aboisso.`);
              return `<div class="dr-invite-row">
                <div>
                  <strong>${g.icon} ${escapeHTML(g.nom)}</strong>
                  <small style="display:block">${g.type === "inactif" ? "Membre moins actif" : "Ami·e"}${g.tel ? ` · ${escapeHTML(g.tel)}` : ""}</small>
                </div>
                ${gTel ? `<a class="btn btn-outline btn-sm" href="https://wa.me/${gTel}?text=${gWaMsg}" target="_blank" rel="noopener">💬 WhatsApp</a>` : ""}
              </div>`;
            }).join("")}
          </div>`
        : `<p style="color:var(--ink-soft)">Aucune personne invitée</p>`}
    </div>
    <div class="d-item">
      <small>Petit mot / Note</small>
      <p>${r.note ? escapeHTML(r.note) : "—"}</p>
    </div>
    <div class="d-item">
      <small>Date d'enregistrement</small>
      <p>${fmtDate(r.at)}</p>
    </div>
  `;

  $("#dr-foot").innerHTML = `
    ${wa ? `<a class="btn btn-red" style="flex:1" href="${wa}" target="_blank" rel="noopener">${ICON.wa} Contacter sur WhatsApp</a>` : ""}
    <button class="btn btn-outline" type="button" data-del-rsvp="${r.id}" style="color:var(--crimson)">${ICON.trash} Supprimer</button>
  `;

  $("#drawer-backdrop").classList.remove("hidden");
  $("#guest-drawer").classList.remove("hidden");
  document.querySelectorAll("#tbl-rsvps tbody tr.tr-main").forEach((tr) => {
    tr.classList.toggle("open", tr.dataset.expand === currentDrawerId);
  });
}

function closeGuestDrawer() {
  currentDrawerId = null;
  $("#drawer-backdrop")?.classList.add("hidden");
  $("#guest-drawer")?.classList.add("hidden");
  document.querySelectorAll("#tbl-rsvps tbody tr.tr-main.open").forEach((tr) => tr.classList.remove("open"));
}

$("#dr-close")?.addEventListener("click", closeGuestDrawer);
$("#drawer-backdrop")?.addEventListener("click", closeGuestDrawer);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && currentDrawerId) closeGuestDrawer();
});

function render() {
  const { rsvps, guestbook, stats, branchStats = [] } = STATE;

  /* Statistiques */
  $("#st-total").textContent = stats.total ?? 0;
  $("#st-presents").textContent = stats.presents ?? 0;
  $("#st-people").textContent = stats.people ?? 0;
  $("#st-messages").textContent = stats.messages ?? 0;
  $("#st-invites").textContent = stats.invites ?? 0;

  if ($("#st-children-label")) {
    const goal = stats.goal ?? 520;
    const people = stats.people ?? 0;
    const goalPct = goal > 0 ? Math.min(100, Math.round((people / goal) * 100)) : 0;
    if ($("#st-goal-bar")) $("#st-goal-bar").style.width = goalPct + "%";
    const ch = stats.children ?? 0;
    const tr = stats.needTransport ?? 0;
    const wm = stats.wantMore ?? 0;
    $("#st-children-label").textContent = `${people} / ${goal} (${goalPct} %) · ${ch} enf.${tr > 0 ? ` · ${tr} 🚌` : ""}${wm > 0 ? ` · ${wm} 📖` : ""}`;
  }
  if ($("#st-pending-label")) {
    const pGb = stats.pendingGuestbook ?? 0;
    const pWall = stats.pendingWall ?? 0;
    const totalPending = pGb + pWall;
    $("#st-pending-label").textContent = totalPending > 0
      ? `⏳ ${totalPending} à valider (${pGb} vœu${pGb > 1 ? "x" : ""}, ${pWall} photo${pWall > 1 ? "s" : ""})`
      : "✅ Modération à jour";
  }

  /* Barre de progression « Présents annoncés » */
  const total = stats.total ?? 0, pres = stats.presents ?? 0;
  const pct = total > 0 ? Math.round((pres / total) * 100) : 0;
  $("#st-present-bar").style.width = pct + "%";
  $("#st-present-label").textContent = total ? `${pres} sur ${total} réponses · ${pct} %` : "En attente de réponses";

  if ($("#st-visits")) $("#st-visits").textContent = stats.visitsTotal ?? 0;
  if ($("#st-visits-label")) {
    const vt = stats.visitsToday ?? 0;
    const vu = stats.uniqueVisitors ?? 0;
    $("#st-visits-label").textContent = `${vt} aujourd'hui · ${vu} visiteur${vu > 1 ? "s" : ""} unique${vu > 1 ? "s" : ""}`;
  }

  /* Statistiques de pointage Jour J */
  const checkedRsvps = stats.checkedInRsvps ?? rsvps.filter((r) => r.checked_in).length;
  const checkedPeople = stats.checkedInPeople ?? rsvps.filter((r) => r.checked_in).reduce((s, r) => s + (r.people || 1), 0);
  const expectedPeople = stats.people || 0;
  const checkinPct = expectedPeople > 0 ? Math.min(100, Math.round((checkedPeople / expectedPeople) * 100)) : 0;
  if ($("#st-checkedin")) $("#st-checkedin").textContent = checkedRsvps;
  if ($("#st-checkin-bar")) $("#st-checkin-bar").style.width = checkinPct + "%";
  if ($("#st-checkin-label")) $("#st-checkin-label").textContent = `${checkedPeople} pers. en salle sur ${expectedPeople || 0}`;

  const pushData = STATE.push || { configured: false, totalSubs: 0, registeredSubs: 0, visitorSubs: 0, logs: [] };
  const rsvpTxt = String(rsvps.length);
  const checkinTxt = String(checkedRsvps);
  const gbTxt = stats.pendingGuestbook > 0 ? `${guestbook.length} (${stats.pendingGuestbook}⏳)` : String(guestbook.length);
  const wallTxt = stats.pendingWall > 0 ? `${(STATE.wall ?? []).length} (${stats.pendingWall}⏳)` : String((STATE.wall ?? []).length);
  const invTxt = String((STATE.invites ?? []).length);
  const pushTxt = String(pushData.totalSubs ?? 0);

  if ($("#c-checkin")) $("#c-checkin").textContent = checkinTxt;
  $("#c-rsvps").textContent = rsvpTxt;
  $("#c-gb").textContent = gbTxt;
  $("#c-wall").textContent = wallTxt;
  $("#c-inv").textContent = invTxt;
  if ($("#c-push")) $("#c-push").textContent = pushTxt;

  const mobCounts = { rsvps: rsvpTxt, checkin: checkinTxt, guestbook: gbTxt, wall: wallTxt, invites: invTxt, push: pushTxt };
  Object.entries(mobCounts).forEach(([k, val]) => {
    const el = document.querySelector(`[data-mob-count="${k}"]`);
    if (el) el.textContent = val;
  });

  /* Rendu de l'onglet Rappels Push */
  if ($("#push-status-hint")) {
    $("#push-status-hint").textContent = pushData.configured
      ? "✅ Notifications Push actives. Un rappel chaleureux est envoyé automatiquement chaque matin à 06h30 (Abidjan)."
      : "⚠️ Ajoutez VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY et CRON_SECRET dans les variables d'environnement Render pour activer les rappels Push.";
  }
  if ($("#push-kpi-total")) $("#push-kpi-total").textContent = `${pushData.totalSubs || 0} abonné${pushData.totalSubs > 1 ? "s" : ""}`;
  if ($("#push-kpi-reg")) $("#push-kpi-reg").textContent = `${pushData.registeredSubs || 0} inscrit${pushData.registeredSubs > 1 ? "s" : ""}`;
  if ($("#push-kpi-vis")) $("#push-kpi-vis").textContent = `${pushData.visitorSubs || 0} visiteur${pushData.visitorSubs > 1 ? "s" : ""}`;

  const logsBox = $("#push-logs-list");
  if (logsBox) {
    const logs = pushData.logs || [];
    logsBox.innerHTML = "";
    logs.forEach((l) => {
      const row = document.createElement("div");
      row.className = "checkin-row";
      const badge = l.trigger_type === "morning_cron" ? "⏰ Auto 06h30" : "📤 Manuel";
      row.innerHTML = `
        <div>
          <strong>${escapeHTML(l.title)}</strong>
          <small>${escapeHTML(l.body)}</small>
          <small style="display:block;margin-top:.15rem">${badge} · ${fmtDate(l.at)} · ✅ ${l.sent_count} envoyé(s)${l.failed_count > 0 ? ` · ${l.failed_count} expiré(s)` : ""}</small>
        </div>
      `;
      logsBox.appendChild(row);
    });
    $("#empty-push-logs")?.classList.toggle("hidden", logs.length > 0);
  }

  /* Récapitulatif par branche */
  const bWrap = $("#branch-summary-wrap");
  const bBody = $("#branch-summary-body");
  if (bWrap && bBody) {
    if (branchStats.length > 0) {
      bBody.innerHTML = branchStats.map((b) => `
        <tr>
          <td><strong>${escapeHTML(b.branche)}</strong></td>
          <td>${b.presents} / ${b.rsvps}</td>
          <td><strong>${b.people}</strong></td>
          <td>${b.children}</td>
          <td>${b.transport > 0 ? `🚌 ${b.transport}` : "—"}</td>
          <td>${b.checkedInPeople > 0 ? `✅ ${b.checkedInPeople}` : "0"}</td>
        </tr>
      `).join("");
      bWrap.classList.remove("hidden");
    } else {
      bWrap.classList.add("hidden");
    }
  }

  /* Table des inscriptions (avec filtres) */
  const q = $("#f-search").value.trim().toLowerCase();
  const filter = $("#f-filter").value;
  const matchesFilter = (r) => {
    if (filter === "all") return true;
    if (filter === "checkedin") return !!r.checked_in;
    if (filter === "present" || filter === "absent") return r.presence === filter;
    if (filter === "membre") return (r.statut || "membre") === "membre";
    if (filter === "ami") return r.statut === "ami";
    if (filter === "transport") return !!r.need_transport;
    if (filter === "wantmore") return !!r.want_more;
    return true;
  };
  const matchesSearch = (r) => {
    if (!q) return true;
    const guests = getGuestsForRsvp(r);
    return [
      r.nom,
      String(r.num || ""),
      r.branche,
      r.localite,
      r.tel,
      r.note,
      ...guests.map((g) => g.nom),
      ...guests.map((g) => g.tel),
    ].some((v) => (v || "").toLowerCase().includes(q));
  };
  const rows = rsvps
    .filter(matchesFilter)
    .filter(matchesSearch)
    .slice()
    .reverse();

  const tbody = $("#tbl-rsvps tbody");
  tbody.innerHTML = "";
  const cardsBox = $("#rsvp-cards");
  cardsBox.innerHTML = "";

  rows.forEach((r, i) => {
    const tel = r.tel ? normalizePhone(r.tel) : "";
    const wa = tel ? `https://wa.me/${tel}` : "";
    const guests = getGuestsForRsvp(r);
    const lieu = [r.branche, r.localite].filter(Boolean).join(" · ");

    /* ---------- Ligne principale compacte (6 colonnes, zéro défilement horizontal) ---------- */
    const tr = document.createElement("tr");
    tr.className = "tr-main" + (currentDrawerId === String(r.id) ? " open" : "");
    tr.dataset.expand = r.id;
    tr.tabIndex = 0;
    tr.setAttribute("role", "button");
    tr.setAttribute("aria-label", `Voir les détails de ${r.nom}`);

    const guestsBadge = guests.length
      ? `<span class="guests-badge">${ICON.users}${guests.length} invité${guests.length > 1 ? "s" : ""}</span>`
      : "";

    tr.innerHTML = `
      <td class="t-num">N°${r.num}</td>
      <td>
        <span class="t-name">${escapeHTML(r.nom)}</span>
        <span class="t-sub">${lieu ? escapeHTML(lieu) : fmtDate(r.at)}</span>
      </td>
      <td>
        <div class="t-pills">
          <span class="pill ${r.statut === "ami" ? "ami" : "membre"}">${r.statut === "ami" ? "Ami·e" : "Membre"}</span>
          <span class="pill ${r.presence === "present" ? "present" : "absent"}">${r.presence === "present" ? "Présent·e" : "Absent·e"}</span>
          ${r.checked_in ? `<span class="pill checkedin">✅ En salle</span>` : ""}
          ${r.want_more ? `<span class="pill present">📖</span>` : ""}
        </div>
      </td>
      <td><strong>${r.people}</strong>${r.children > 0 ? `<span class="t-sub">${r.children} enf.</span>` : ""}</td>
      <td>
        <div class="t-contact">
          ${r.tel ? `<a href="tel:${tel}">${escapeHTML(r.tel)}</a>` : `<span style="color:var(--ink-soft)">—</span>`}
          ${guestsBadge}
        </div>
      </td>
      <td class="row-actions">
        <button class="btn-detail" type="button" data-open-drawer="${r.id}">Détails</button>
        <button class="icon-btn" type="button" data-menu="m${r.id}" title="Actions" aria-label="Actions pour ${escapeHTML(r.nom)}">${ICON.dots}</button>
        <div class="menu hidden" id="menu-m${r.id}">
          <button type="button" data-checkin-id="${r.id}" data-checkin-val="${r.checked_in ? "0" : "1"}">${ICON.check} ${r.checked_in ? "Annuler pointage" : "Pointer l'arrivée"}</button>
          ${wa ? `<a href="${wa}" target="_blank" rel="noopener">${ICON.wa} WhatsApp</a>` : ""}
          <button type="button" class="danger" data-del-rsvp="${r.id}">${ICON.trash} Supprimer</button>
        </div>
      </td>`;
    tbody.appendChild(tr);

    /* ---------- Carte (Tablette & Mobile ≤ 820px) ---------- */
    const card = document.createElement("article");
    card.className = "rsvp-card";
    card.style.animationDelay = `${Math.min(i * 40, 300)}ms`;
    card.innerHTML = `
      <div class="rsvp-card-top">
        <strong>${escapeHTML(r.nom)}</strong>
        <small>N°${r.num}</small>
      </div>
      <div class="rsvp-card-pills">
        <span class="pill ${r.statut === "ami" ? "ami" : "membre"}">${r.statut === "ami" ? "Ami·e" : "Membre"}</span>
        <span class="pill ${r.presence === "present" ? "present" : "absent"}">${r.presence === "present" ? "Présent·e" : "Absent·e"}</span>
        <span class="pill inactif">${r.people} pers.${r.children > 0 ? ` (${r.children} enf.)` : ""}</span>
        ${r.need_transport ? `<span class="pill inactif">🚌</span>` : ""}
        ${r.want_more ? `<span class="pill present">📖</span>` : ""}
        ${r.checked_in ? `<span class="pill checkedin">✅ En salle</span>` : ""}
      </div>
      <div class="rsvp-card-meta">
        <p><small>Tél</small><span>${r.tel ? `<a href="tel:${tel}">${escapeHTML(r.tel)}</a>` : "—"}</span></p>
        <p><small>Lieu</small><span>${lieu ? escapeHTML(lieu) : "—"}</span></p>
        ${guests.length ? `<p><small>Invités</small><span>${guests.map((g) => `${g.icon} ${escapeHTML(g.nom)}`).join(" · ")}</span></p>` : ""}
        ${r.note ? `<p><small>Note</small><span>${escapeHTML(r.note)}</span></p>` : ""}
        <p><small>Date</small><span>${fmtDate(r.at)}</span></p>
      </div>
      <div class="rsvp-card-foot">
        <button class="btn btn-outline btn-sm" type="button" data-open-drawer="${r.id}">📋 Détails</button>
        <button class="btn ${r.checked_in ? "btn-outline" : "btn-red"} btn-sm" type="button" data-checkin-id="${r.id}" data-checkin-val="${r.checked_in ? "0" : "1"}">
          ${r.checked_in ? "↩️ Pointé" : "✅ Pointer"}
        </button>
        ${wa ? `<a class="btn btn-outline btn-sm" href="${wa}" target="_blank" rel="noopener">💬</a>` : ""}
      </div>`;
    cardsBox.appendChild(card);
  });
  $("#empty-rsvps").classList.toggle("hidden", rows.length > 0);

  /* Liste des arrivées dans l'onglet Pointage Jour J */
  const checkinListEl = $("#checkin-list");
  if (checkinListEl) {
    const arrived = rsvps
      .filter((r) => r.checked_in)
      .slice()
      .sort((a, b) => new Date(b.checked_in_at || 0) - new Date(a.checked_in_at || 0));
    checkinListEl.innerHTML = "";
    arrived.forEach((r) => {
      const div = document.createElement("div");
      div.className = "checkin-row";
      div.innerHTML = `
        <div>
          <strong>✅ ${escapeHTML(r.nom)} <span style="color:var(--crimson)">(N°${r.num})</span></strong>
          <small>${r.people} pers. · ${escapeHTML(r.branche || "Visiteur·se")} · Arrivé·e à ${fmtDate(r.checked_in_at)}</small>
        </div>
        <button class="btn btn-outline btn-sm" type="button" data-checkin-id="${r.id}" data-checkin-val="0">↩️ Annuler</button>
      `;
      checkinListEl.appendChild(div);
    });
    $("#empty-checkin")?.classList.toggle("hidden", arrived.length > 0);
  }

  /* Si le tiroir de détails est ouvert, le synchroniser avec les nouvelles données */
  if (currentDrawerId) openGuestDrawer(currentDrawerId);

  /* Vœux de Noël (avec filtres de modération) */
  const grid = $("#gb-grid");
  grid.innerHTML = "";
  const filteredGb = guestbook.filter((g) => {
    if (gbFilter === "pending") return g.approved === false;
    if (gbFilter === "reported") return !!g.reported;
    return true;
  });
  filteredGb.slice().reverse().forEach((g, i) => {
    const isApproved = g.approved !== false;
    const isReported = !!g.reported;
    const card = document.createElement("article");
    card.className = "gb-card";
    card.style.animationDelay = `${Math.min(i * 60, 400)}ms`;
    if (isReported || !isApproved) card.style.borderColor = "#D70B33";
    card.innerHTML = `
      <p class="who">
        <span>${escapeHTML(g.nom)}</span>
        ${isReported ? `<span class="pill absent">🚩 Signalé</span>` : ""}
        ${!isApproved ? `<span class="pill inactif">⏳ En attente</span>` : `<span class="pill present">✅ Publié</span>`}
        <span class="when">${fmtDate(g.at)}</span>
      </p>
      <p class="txt">${escapeHTML(g.msg)}</p>
      <div class="gb-card-actions">
        <button class="btn ${isApproved ? "btn-outline" : "btn-red"} btn-sm" type="button" data-mod-type="guestbook" data-mod-id="${g.id}" data-mod-val="${isApproved ? "0" : "1"}">
          ${isApproved ? "🙈 Masquer" : "✅ Approuver"}
        </button>
        <button class="icon-btn" type="button" title="Supprimer" aria-label="Supprimer le vœu de ${escapeHTML(g.nom)}" data-del-gb="${g.id}">${ICON.trash}</button>
      </div>`;
    grid.appendChild(card);
  });
  $("#empty-gb").classList.toggle("hidden", filteredGb.length > 0);

  /* Mur des sourires (avec filtres, slogan, aperçu agrandi & téléchargement de carte encadrée) */
  const wall = STATE.wall ?? [];
  const wallGrid = $("#wall-grid");
  wallGrid.innerHTML = "";
  const filteredWall = wall.filter((p) => {
    if (wallFilter === "pending") return p.approved === false;
    if (wallFilter === "reported") return !!p.reported;
    return true;
  });
  filteredWall.slice().reverse().forEach((p) => {
    const isApproved = p.approved !== false;
    const isReported = !!p.reported;
    const slogan = String(p.msg || "").trim() || "J'y serai, et toi ?";
    const card = document.createElement("article");
    card.className = "wall-admin-card";
    if (isReported || !isApproved) card.style.borderColor = "#D70B33";
    card.innerHTML = `
      <div class="wall-admin-top">
        <img class="wall-admin-thumb" src="${p.photo}" alt="${escapeHTML(p.nom)}" width="88" height="88" loading="lazy" decoding="async" data-view-photo="${p.id}" title="Cliquer pour inspecter en grand" />
        <div class="wall-admin-info">
          <strong>
            <span>${escapeHTML(p.nom)}</span>
            ${isReported ? `<span class="pill absent">🚩 Signalé</span>` : ""}
            ${!isApproved ? `<span class="pill inactif">⏳ En attente</span>` : `<span class="pill present">✅ Publiée</span>`}
          </strong>
          <span class="wall-admin-slogan">« ${escapeHTML(slogan)} »</span>
          <small>${fmtDate(p.at)}</small>
        </div>
      </div>
      <div class="wall-admin-actions">
        <button class="btn ${isApproved ? "btn-outline" : "btn-red"} btn-sm" type="button" data-mod-type="photo-wall" data-mod-id="${p.id}" data-mod-val="${isApproved ? "0" : "1"}">
          ${isApproved ? "🙈 Masquer" : "✅ Approuver"}
        </button>
        <button class="btn btn-outline btn-sm" type="button" data-dl-photo="${p.id}" title="Télécharger la carte encadrée Éclairer le Monde">⬇️ Carte</button>
        <button class="icon-btn" type="button" title="Supprimer" aria-label="Supprimer la photo de ${escapeHTML(p.nom)}" data-del-wall="${p.id}">${ICON.trash}</button>
      </div>`;
    wallGrid.appendChild(card);
  });
  $("#empty-wall").classList.toggle("hidden", filteredWall.length > 0);

  /* Invitations (Tableau Desktop + Cartes Mobile) */
  const invites = STATE.invites ?? [];
  const invTbody = $("#tbl-invites tbody");
  const invCards = $("#invite-cards");
  invTbody.innerHTML = "";
  if (invCards) invCards.innerHTML = "";

  invites.slice().reverse().forEach((i, idx) => {
    const tel = i.tel ? normalizePhone(i.tel) : "";
    const qs = new URLSearchParams({ pour: i.nom });
    if (i.par) qs.set("de", i.par);
    const personalUrl = `${location.origin}/?${qs.toString()}`;
    const wa = tel ? `https://wa.me/${tel}?text=${encodeURIComponent(`✦ Un Sauveur est né · Il est le Cadeau ✦\nCher·ère ${i.nom}, vous êtes invité·e à la fête de Noël 🎄 Jeudi 24 décembre 2026 · 10h–15h · Salle des fêtes de la mairie d'Aboisso.\n💌 Ouvrez votre enveloppe : ${personalUrl}`)}` : "";
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><span class="t-name">${escapeHTML(i.nom)}</span></td>
      <td><span class="pill ${i.type === "inactif" ? "inactif" : "ami"}">${i.type === "inactif" ? "Membre moins actif" : "Ami·e"}</span></td>
      <td>${i.tel ? `<a href="tel:${tel}" style="color:var(--crimson);text-decoration:underline;text-underline-offset:2px">${escapeHTML(i.tel)}</a>` : "—"}</td>
      <td>${i.par ? escapeHTML(i.par) : "—"}</td>
      <td>${fmtDate(i.at)}</td>
      <td class="row-actions">
        <button class="icon-btn" type="button" data-menu="i${i.id}" title="Actions" aria-label="Actions pour ${escapeHTML(i.nom)}">${ICON.dots}</button>
        <div class="menu hidden" id="menu-i${i.id}">
          ${wa ? `<a href="${wa}" target="_blank" rel="noopener">${ICON.wa} Inviter par WhatsApp</a>` : ""}
          <button type="button" class="danger" data-del-inv="${i.id}">${ICON.trash} Retirer</button>
        </div>
      </td>`;
    invTbody.appendChild(tr);

    if (invCards) {
      const card = document.createElement("article");
      card.className = "rsvp-card";
      card.style.animationDelay = `${Math.min(idx * 40, 300)}ms`;
      card.innerHTML = `
        <div class="rsvp-card-top">
          <strong>${escapeHTML(i.nom)}</strong>
          <span class="pill ${i.type === "inactif" ? "inactif" : "ami"}">${i.type === "inactif" ? "Membre moins actif" : "Ami·e"}</span>
        </div>
        <div class="rsvp-card-meta">
          <p><small>Contact</small><span>${i.tel ? `<a href="tel:${tel}">${escapeHTML(i.tel)}</a>` : "—"}</span></p>
          <p><small>Par</small><span>${i.par ? escapeHTML(i.par) : "—"}</span></p>
          <p><small>Date</small><span>${fmtDate(i.at)}</span></p>
        </div>
        <div class="rsvp-card-foot">
          ${wa ? `<a class="btn btn-outline btn-sm" href="${wa}" target="_blank" rel="noopener">💬 Inviter sur WhatsApp</a>` : ""}
          <button class="btn btn-outline btn-sm danger" type="button" data-del-inv="${i.id}" style="color:var(--crimson)">🗑️ Retirer</button>
        </div>`;
      invCards.appendChild(card);
    }
  });
  $("#empty-inv").classList.toggle("hidden", invites.length > 0);
}

/* ---------- Pointage Jour J : Formulaire & Scanner Caméra QR Code ---------- */
$("#checkin-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#checkin-num");
  const num = input.value.trim();
  if (!num) return;
  await toggleCheckin({ num, checked_in: true, showBanner: true });
  input.value = "";
  input.focus();
});

let qrStream = null;
let qrScanActive = false;

async function stopQrScanner() {
  qrScanActive = false;
  if (qrStream) {
    qrStream.getTracks().forEach((t) => t.stop());
    qrStream = null;
  }
  $("#qr-scanner")?.classList.add("hidden");
}

function extractTicketNumFromQr(raw) {
  const txt = decodeURIComponent(String(raw || "").trim());
  const hashMatch = txt.match(/#billet-([^\s#]+)/i);
  if (hashMatch) {
    const body = hashMatch[1];
    if (body.includes("--")) return body.slice(0, body.lastIndexOf("--"));
    const legacy = body.match(/^(\d+)(?:-[a-f0-9]+)?$/i);
    return legacy ? legacy[1] : body;
  }
  const codeMatch = txt.match(/([A-Z]{2,}-\d{4}-\d{1,5})/i);
  if (codeMatch) return codeMatch[1].toUpperCase();
  const numMatch = txt.match(/(\d{1,5})/);
  return numMatch ? numMatch[1] : "";
}

async function startQrScanner() {
  const scannerBox = $("#qr-scanner");
  const video = $("#qr-video");
  if (!scannerBox || !video) return;

  try {
    qrStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment" },
      audio: false,
    });
    video.srcObject = qrStream;
    scannerBox.classList.remove("hidden");
    qrScanActive = true;

    if ("BarcodeDetector" in window) {
      const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
      const scanLoop = async () => {
        if (!qrScanActive) return;
        try {
          const codes = await detector.detect(video);
          if (codes && codes.length > 0) {
            const ticketNum = extractTicketNumFromQr(codes[0].rawValue || "");
            if (ticketNum) {
              await stopQrScanner();
              await toggleCheckin({ num: ticketNum, checked_in: true, showBanner: true });
              return;
            }
          }
        } catch {}
        if (qrScanActive) requestAnimationFrame(scanLoop);
      };
      requestAnimationFrame(scanLoop);
    } else {
      toast("📱 Saisissez le numéro inscrit sur la carte d'invitation (ex. HERMANN-2955-001 ou 001).");
    }
  } catch {
    await stopQrScanner();
    toast("📷 Caméra indisponible — tapez le numéro de carte dans le champ ci-dessus.");
    $("#checkin-num")?.focus();
  }
}

$("#btn-scan-qr")?.addEventListener("click", () => {
  if (qrScanActive) stopQrScanner();
  else startQrScanner();
});
$("#btn-stop-qr")?.addEventListener("click", stopQrScanner);

async function refresh(silent = true) {
  try {
    STATE = await api("/api/admin/summary");
    render();
    if (!silent) toast("🔄 Données actualisées");
  } catch (e) {
    if (!silent) toast(e.message || "Erreur de connexion");
  }
}
$("#btn-refresh").addEventListener("click", () => refresh(false));

/* Actualisation automatique toutes les 30 s */
clearInterval(autoTimer);
autoTimer = setInterval(() => {
  if (!document.hidden && token) refresh(true);
}, 30000);

/* ---------- Filtres ---------- */
$("#f-search").addEventListener("input", render);
$("#f-filter").addEventListener("change", render);

/* ---------- Onglets & Menu Hamburger Mobile ---------- */
const adminBurger = $("#admin-burger");
const adminMobileNav = $("#admin-mobile-nav");
function setAdminMenuOpen(open) {
  adminBurger?.setAttribute("aria-expanded", open ? "true" : "false");
  adminBurger?.setAttribute("aria-label", open ? "Fermer le menu" : "Ouvrir le menu");
  adminMobileNav?.classList.toggle("hidden", !open);
}

function switchTab(tabId) {
  if (!tabId) return;
  currentTab = tabId;
  if (currentTab !== "checkin") stopQrScanner();
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t.dataset.tab === currentTab));
  document.querySelectorAll("[data-mob-tab]").forEach((t) => t.classList.toggle("on", t.dataset.mobTab === currentTab));
  ["rsvps", "checkin", "guestbook", "wall", "invites", "push", "outils"].forEach((id) => {
    $(`#panel-${id}`)?.classList.toggle("hidden", id !== currentTab);
  });
  setAdminMenuOpen(false);
}

$("#tabs")?.addEventListener("click", (e) => {
  const btn = e.target.closest(".tab");
  if (btn) switchTab(btn.dataset.tab);
});

$("#amn-tabs")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-mob-tab]");
  if (btn) switchTab(btn.dataset.mobTab);
});

adminBurger?.addEventListener("click", () => {
  const isOpen = adminBurger.getAttribute("aria-expanded") === "true";
  setAdminMenuOpen(!isOpen);
});
$("#btn-refresh-mob")?.addEventListener("click", () => {
  setAdminMenuOpen(false);
  refresh(false);
});
$("#btn-logout-mob")?.addEventListener("click", () => {
  setAdminMenuOpen(false);
  logout();
});
window.addEventListener("resize", () => {
  if (window.innerWidth > 960) setAdminMenuOpen(false);
});

/* ---------- Ouverture du Tiroir Latéral (Drawer) au clic ou au clavier ---------- */
$("#tbl-rsvps tbody").addEventListener("click", (e) => {
  if (e.target.closest("a, [data-menu], .menu, [data-checkin-id]")) return;
  const main = e.target.closest(".tr-main");
  if (!main) return;
  openGuestDrawer(main.dataset.expand);
});

$("#tbl-rsvps tbody").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  if (e.target.closest("a, button")) return;
  const main = e.target.closest(".tr-main");
  if (!main) return;
  e.preventDefault();
  openGuestDrawer(main.dataset.expand);
});

document.addEventListener("click", async (e) => {
  const checkinBtn = e.target.closest("[data-checkin-id]");
  if (checkinBtn) {
    e.stopPropagation();
    const id = checkinBtn.dataset.checkinId;
    const val = checkinBtn.dataset.checkinVal === "1";
    document.querySelectorAll(".row-actions .menu").forEach((m) => m.classList.add("hidden"));
    await toggleCheckin({ id, checked_in: val, showBanner: false });
    return;
  }

  const openBtn = e.target.closest("[data-open-drawer]");
  if (openBtn) {
    openGuestDrawer(openBtn.dataset.openDrawer);
    return;
  }
  const menuBtn = e.target.closest("[data-menu]");
  if (menuBtn) {
    const menu = document.getElementById(`menu-${menuBtn.dataset.menu}`);
    const wasOpen = !menu.classList.contains("hidden");
    document.querySelectorAll(".row-actions .menu").forEach((m) => m.classList.add("hidden"));
    menu.classList.toggle("hidden", wasOpen);
    return;
  }
  /* Clic ailleurs : refermer tous les menus ouverts */
  if (!e.target.closest(".row-actions .menu")) {
    document.querySelectorAll(".row-actions .menu").forEach((m) => m.classList.add("hidden"));
  }
});

/* ---------- Actions (suppression avec fondu, copie) ---------- */
function fadeOut(el) {
  if (!el) return Promise.resolve();
  el.classList.add("removing");
  return new Promise((r) => setTimeout(r, 260));
}

$("#gb-filter-bar")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-gb-filter]");
  if (!btn) return;
  gbFilter = btn.dataset.gbFilter;
  document.querySelectorAll("[data-gb-filter]").forEach((b) => b.classList.toggle("on", b === btn));
  render();
});

$("#wall-filter-bar")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-wall-filter]");
  if (!btn) return;
  wallFilter = btn.dataset.wallFilter;
  document.querySelectorAll("[data-wall-filter]").forEach((b) => b.classList.toggle("on", b === btn));
  render();
});

$("#apm-close")?.addEventListener("click", closeAdminPhotoModal);
$("#admin-photo-modal")?.addEventListener("click", (e) => {
  if (e.target === $("#admin-photo-modal")) closeAdminPhotoModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeAdminPhotoModal();
});

document.addEventListener("click", async (e) => {
  const viewPhoto = e.target.closest("[data-view-photo]");
  if (viewPhoto) {
    openAdminPhotoModal(viewPhoto.dataset.viewPhoto);
    return;
  }
  const dlPhoto = e.target.closest("[data-dl-photo]");
  if (dlPhoto) {
    const p = (STATE.wall || []).find((x) => String(x.id) === String(dlPhoto.dataset.dlPhoto));
    if (p && ELW.downloadFramedPhoto) {
      ELW.downloadFramedPhoto({
        photo: p.photo,
        nom: p.nom || "Noël à Aboisso",
        msg: p.msg || "J'y serai, et toi ?",
      });
    }
    return;
  }
  const modBtn = e.target.closest("[data-mod-type]");
  if (modBtn) {
    const type = modBtn.dataset.modType;
    const id = modBtn.dataset.modId;
    const approved = modBtn.dataset.modVal === "1";
    await api("/api/admin/moderate", {
      method: "POST",
      body: JSON.stringify({ type, id, approved }),
    });
    await refresh();
    if (!$("#admin-photo-modal")?.classList.contains("hidden") && type === "photo-wall") {
      openAdminPhotoModal(id);
    }
    toast(approved ? "✅ Contenu approuvé et visible sur le site" : "🙈 Contenu masqué du site public");
    return;
  }
  const delR = e.target.closest("[data-del-rsvp]");
  const delG = e.target.closest("[data-del-gb]");
  const delW = e.target.closest("[data-del-wall]");
  const delI = e.target.closest("[data-del-inv]");
  if (delR) {
    if (!confirm("Supprimer cette inscription ?")) return;
    const id = delR.dataset.delRsvp;
    if (currentDrawerId === String(id)) closeGuestDrawer();
    await fadeOut(delR.closest(".tr-main") || delR.closest(".rsvp-card"));
    await api(`/api/admin/rsvp?id=${id}`, { method: "DELETE" });
    await refresh();
    toast("🗑️ Inscription supprimée");
  }
  if (delG) {
    if (!confirm("Supprimer ce vœu ?")) return;
    await fadeOut(delG.closest(".gb-card"));
    await api(`/api/admin/guestbook?id=${delG.dataset.delGb}`, { method: "DELETE" });
    await refresh();
    toast("🗑️ Vœu supprimé");
  }
  if (delW) {
    if (!confirm("Supprimer cette photo du mur ?")) return;
    closeAdminPhotoModal();
    await fadeOut(delW.closest(".wall-admin-card"));
    await api(`/api/admin/photo-wall?id=${delW.dataset.delWall}`, { method: "DELETE" });
    await refresh();
    toast("🗑️ Photo supprimée");
  }
  if (delI) {
    if (!confirm("Retirer cette personne des invitations ?")) return;
    await fadeOut(delI.closest("tr") || delI.closest(".rsvp-card"));
    await api(`/api/admin/invite?id=${delI.dataset.delInv}`, { method: "DELETE" });
    await refresh();
    toast("🗑️ Invitation retirée");
  }
});

$("#btn-copy-phones").addEventListener("click", async () => {
  const phones = STATE.rsvps
    .filter((r) => r.presence === "present" && r.tel)
    .map((r) => normalizePhone(r.tel));
  if (!phones.length) return toast("Aucun numéro disponible 🙏");
  try {
    await navigator.clipboard.writeText(phones.join(", "));
    toast(`📋 ${phones.length} numéro(s) copié(s) !`);
  } catch {
    toast("Impossible de copier 😕");
  }
});

$("#push-send-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = ($("#push-title")?.value || "").trim();
  const body = ($("#push-body")?.value || "").trim();
  if (!title || !body) return toast("Veuillez saisir un titre et un message.");
  const subs = STATE.push?.totalSubs || 0;
  if (!confirm(`Envoyer cette notification Push à ${subs} abonné(s) ?`)) return;
  const btn = $("#btn-push-send");
  if (btn) btn.disabled = true;
  try {
    const res = await api("/api/admin/push/send", {
      method: "POST",
      body: JSON.stringify({ title, body, url: "/#rsvp" }),
    });
    $("#push-send-form").reset();
    await refresh();
    toast(`🔔 Rappel envoyé à ${res.sent} abonné(s) !`);
  } catch (err) {
    toast(`⚠️ ${err.message || "Envoi impossible"}`);
  } finally {
    if (btn) btn.disabled = false;
  }
});

$("#btn-push-morning-now")?.addEventListener("click", async () => {
  const subs = STATE.push?.totalSubs || 0;
  if (!confirm(`Envoyer le rappel automatique du matin (compte à rebours J-X) maintenant à ${subs} abonné(s) ?`)) return;
  const btn = $("#btn-push-morning-now");
  if (btn) btn.disabled = true;
  try {
    const res = await api("/api/admin/push/send", {
      method: "POST",
      body: JSON.stringify({ useMorningTemplate: true }),
    });
    await refresh();
    toast(`🌅 Rappel du matin envoyé à ${res.sent} abonné(s) !`);
  } catch (err) {
    toast(`⚠️ ${err.message || "Envoi impossible"}`);
  } finally {
    if (btn) btn.disabled = false;
  }
});
