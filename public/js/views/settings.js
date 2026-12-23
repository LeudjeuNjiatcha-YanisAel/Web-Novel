// OptiManga — réglages, personnalisation, diagnostics

import { api } from "../api.js";
import { icon } from "../icons.js";
import { escapeHtml, toast, modal } from "../ui.js";
import { prefs, savePrefs, loadServerState, serverState, resetServerState } from "../state.js";

function applyPrefsNow() {
  const dark = prefs.theme !== "light";
  document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
  document.documentElement.dataset.accent = prefs.accent || "champagne";
  document.documentElement.dataset.density = prefs.density || "comfortable";
  document.documentElement.style.fontSize = `${Math.round((prefs.fontScale || 100) * 0.15) / 10 + 13.5}px`;
  const reduce = prefs.reduceMotion || "auto";
  const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const shouldReduce = reduce === "on" || (reduce === "auto" && !!mq?.matches);
  document.documentElement.classList.toggle("reduce-motion", shouldReduce);
  window.dispatchEvent(new CustomEvent("nh:theme"));
}

export async function renderSettings({ viewRoot }) {
  const theme = prefs.theme || "dark";
  const accent = prefs.accent || "champagne";
  const density = prefs.density || "comfortable";
  const fontScale = Number(prefs.fontScale || 100);
  const reduceMotion = prefs.reduceMotion || "auto";

  viewRoot.innerHTML = `
    <header class="page-head">
      <span class="eyebrow">Préférences</span>
      <h1>Réglages</h1>
      <p class="lead">Personnalise l'apparence, la lecture et le comportement de l'application.</p>
    </header>

    <section class="settings-stats" id="stats-row">
      ${[1, 2, 3, 4, 5].map(() => `<div class="stat-card"><div class="skeleton" style="height:14px;width:60%;border-radius:6px"></div><div class="skeleton" style="height:32px;width:40%;margin-top:10px;border-radius:6px"></div></div>`).join("")}
    </section>

    <div class="settings-layout">
      <section class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-icon">${icon("settings", 18)}</div>
          <div><h2>Personnalisation</h2><p class="sub">Fais de l'app ton espace de lecture.</p></div>
        </div>

        <div class="settings-grid">
          <div class="setting-card">
            <h3>Thème</h3>
            <p>Choisis l'ambiance générale.</p>
            <div class="seg" id="theme-seg">
              <button data-v="dark" class="${theme === "dark" ? "active" : ""}">${icon("moon", 15)} Sombre</button>
              <button data-v="light" class="${theme === "light" ? "active" : ""}">${icon("sun", 15)} Clair</button>
            </div>
          </div>

          <div class="setting-card">
            <h3>Couleur d'accent</h3>
            <p>La teinte principale des boutons, liens et détails.</p>
            <div class="option-row" id="accent-row">
              ${[
                ["champagne","Champagne"],
                ["ocean","Océan"],
                ["rose","Rose"],
                ["mint","Menthe"],
              ].map(([v,label]) => `<button class="swatch ${accent===v?"active":""}" data-accent="${v}" title="${label}" aria-label="${label}"></button>`).join("")}
            </div>
          </div>

          <div class="setting-card">
            <h3>Densité</h3>
            <p>Confortable pour respirer, compact pour voir plus de mangas.</p>
            <div class="seg" id="density-seg">
              <button data-v="comfortable" class="${density === "comfortable" ? "active" : ""}">Confortable</button>
              <button data-v="compact" class="${density === "compact" ? "active" : ""}">Compact</button>
            </div>
          </div>

          <div class="setting-card">
            <h3>Taille du texte</h3>
            <p>Ajuste la lisibilité de l'interface.</p>
            <div class="range-row">
              <input id="font-scale" type="range" min="90" max="115" step="1" value="${fontScale}" />
              <span class="range-val" id="font-scale-val">${fontScale}%</span>
            </div>
          </div>

          <div class="setting-card">
            <h3>Animations</h3>
            <p>Réduis les mouvements si tu préfères une interface plus calme.</p>
            <div class="seg" id="motion-seg">
              <button data-v="auto" class="${reduceMotion === "auto" ? "active" : ""}">Auto</button>
              <button data-v="on" class="${reduceMotion === "on" ? "active" : ""}">Réduire</button>
              <button data-v="off" class="${reduceMotion === "off" ? "active" : ""}">Complètes</button>
            </div>
          </div>

          <div class="setting-card">
            <h3>Nouveautés favoris</h3>
            <p>Affiche une section sur l'accueil quand de nouveaux chapitres sont détectés.</p>
            <div class="toggle-line">
              <div><label for="updates-toggle">Surveiller les nouveautés</label><small>Utilise l'endpoint /api/updates (peut prendre quelques secondes selon les sources).</small></div>
              <button class="btn ${prefs.notifyUpdates !== false ? "btn-primary" : ""}" id="updates-toggle" type="button">${prefs.notifyUpdates !== false ? "Activé" : "Désactivé"}</button>
            </div>
          </div>

          <div class="setting-card">
            <h3>Hors-ligne / PWA</h3>
            <p>Installe l'app pour un accès plus rapide. Les pages et images déjà consultées peuvent être réutilisées hors connexion.</p>
            <div class="option-row">
              <button class="btn" id="pwa-install" type="button">${icon("download", 15)} Installer l'app</button>
              <button class="btn btn-ghost" id="pwa-clear" type="button">${icon("refresh", 15)} Vider le cache local</button>
            </div>
            <p class="muted" id="pwa-status" style="margin-top:10px;font-size:.78rem;"></p>
          </div>
        </div>
      </section>

      <section class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-icon violet">${icon("info", 18)}</div>
          <div><h2>À propos</h2><p class="sub">OptiManga — liseuse manga & anime premium.</p></div>
        </div>
        <div class="about-line"><span class="k">Version</span><span class="v">2.0.0</span></div>
        <div class="about-line"><span class="k">Stockage</span><span class="v">Serveur local (data/db.json)</span></div>
        <div class="about-line"><span class="k">Sources actives</span><span class="v" id="active-sources">…</span></div>
        <div class="about-line"><span class="k">État</span><span class="v" id="api-health">…</span></div>
        <div class="about-line"><span class="k">Mode</span><span class="v" id="net-mode">${navigator.onLine === false ? "Hors-ligne" : "En ligne"}</span></div>
        <p class="muted about-note">OptiManga respecte le travail des éditeurs et des scanlators. Les téléchargements CBZ sont destinés à un usage personnel, hors ligne.</p>
      </section>

      <section class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-icon emerald">${icon("library", 18)}</div>
          <div><h2>Données</h2><p class="sub">Sauvegarde locale et réinitialisation.</p></div>
        </div>
        <div class="settings-actions">
          <button class="btn" id="export-data">${icon("download", 15)} Exporter mes données (JSON)</button>
          <button class="btn btn-danger-ghost" id="reset-data">${icon("trash", 15)} Réinitialiser les données locales</button>
        </div>
        <p class="muted" style="margin-top:14px;font-size:.78rem;line-height:1.6">La réinitialisation efface les favoris, l'historique, la progression et les collections sur ce serveur local.</p>
      </section>
    </div>
  `;

  wirePrefs(viewRoot);
  wirePwa(viewRoot);
  loadStats(viewRoot);
  loadAbout(viewRoot);

  viewRoot.querySelector("#export-data").addEventListener("click", exportData);
  viewRoot.querySelector("#reset-data").addEventListener("click", () => confirmReset(viewRoot));
}

function wirePrefs(viewRoot) {
  viewRoot.querySelector("#theme-seg").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-v]"); if (!btn) return;
    prefs.theme = btn.dataset.v; savePrefs();
    viewRoot.querySelectorAll("#theme-seg button").forEach((b) => b.classList.toggle("active", b === btn));
    applyPrefsNow();
  });

  viewRoot.querySelector("#accent-row").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-accent]"); if (!btn) return;
    prefs.accent = btn.dataset.accent; savePrefs();
    viewRoot.querySelectorAll("#accent-row .swatch").forEach((b) => b.classList.toggle("active", b === btn));
    applyPrefsNow();
  });

  viewRoot.querySelector("#density-seg").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-v]"); if (!btn) return;
    prefs.density = btn.dataset.v; savePrefs();
    viewRoot.querySelectorAll("#density-seg button").forEach((b) => b.classList.toggle("active", b === btn));
    applyPrefsNow();
  });

  viewRoot.querySelector("#motion-seg").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-v]"); if (!btn) return;
    prefs.reduceMotion = btn.dataset.v; savePrefs();
    viewRoot.querySelectorAll("#motion-seg button").forEach((b) => b.classList.toggle("active", b === btn));
    applyPrefsNow();
  });

  const range = viewRoot.querySelector("#font-scale");
  const val = viewRoot.querySelector("#font-scale-val");
  range.addEventListener("input", () => {
    prefs.fontScale = Number(range.value);
    val.textContent = `${prefs.fontScale}%`;
    applyPrefsNow();
  });
  range.addEventListener("change", () => { savePrefs(); toast("Taille du texte enregistrée."); });

  viewRoot.querySelector("#updates-toggle")?.addEventListener("click", (e) => {
    prefs.notifyUpdates = prefs.notifyUpdates === false;
    savePrefs();
    e.currentTarget.textContent = prefs.notifyUpdates ? "Activé" : "Désactivé";
    e.currentTarget.classList.toggle("btn-primary", prefs.notifyUpdates);
    toast(prefs.notifyUpdates ? "Nouveautés activées." : "Nouveautés désactivées.");
  });
}

function wirePwa(viewRoot) {
  let deferred = null;
  const status = viewRoot.querySelector("#pwa-status");
  const installBtn = viewRoot.querySelector("#pwa-install");
  const isStandalone = window.matchMedia?.("(display-mode: standalone)")?.matches || window.navigator.standalone;
  status.textContent = isStandalone ? "L'application est déjà installée." : "Installation disponible selon le navigateur.";

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e;
    status.textContent = "Prête à être installée.";
  });

  installBtn.addEventListener("click", async () => {
    if (isStandalone) return toast("L'application est déjà installée.", "info");
    if (!deferred) return toast("Utilise le menu du navigateur pour installer l'app.", "info");
    deferred.prompt();
    await deferred.userChoice.catch(() => null);
    deferred = null;
    status.textContent = "Installation lancée.";
  });

  viewRoot.querySelector("#pwa-clear").addEventListener("click", async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      toast("Cache local vidé.");
    } catch {
      toast("Impossible de vider le cache local.", "error");
    }
  });
}

async function loadStats(viewRoot) {
  const statsRow = viewRoot.querySelector("#stats-row");
  try {
    const s = await api.stats();
    const items = [
      { value: s.mangas, label: "mangas", icon: "bookOpen", cls: "" },
      { value: s.chapters, label: "chapitres", icon: "fileText", cls: "violet" },
      { value: s.favorites, label: "favoris", icon: "heart", cls: "rose" },
      { value: s.library, label: "dans la bibliothèque", icon: "library", cls: "emerald" },
      { value: s.readChapters, label: "chapitres lus", icon: "check", cls: "cyan" },
    ];
    statsRow.innerHTML = items.map((it) => `
      <div class="stat-card">
        <div class="stat-card-top">
          <span class="stat-label">${escapeHtml(it.label)}</span>
          <span class="stat-icon ${it.cls}">${icon(it.icon, 18)}</span>
        </div>
        <div class="stat-value">${Number(it.value || 0).toLocaleString("fr-FR")}</div>
      </div>`).join("");
  } catch {
    statsRow.innerHTML = `<p class="muted">Statistiques indisponibles (serveur inaccessible).</p>`;
  }
}

async function loadAbout(viewRoot) {
  try {
    const health = await api.health();
    const el = viewRoot.querySelector("#api-health");
    if (el) el.textContent = health.ok ? "Connecté" : "Erreur";
  } catch {
    const el = viewRoot.querySelector("#api-health");
    if (el) el.textContent = "Hors ligne";
  }

  try {
    const extData = await api.extensions();
    const active = (extData.installed || []).filter((e) => e.enabled);
    const sourcesEl = viewRoot.querySelector("#active-sources");
    if (sourcesEl) sourcesEl.textContent = active.length ? active.map((e) => e.name).join(", ") : "Aucune (active une extension)";
  } catch {
    const sourcesEl = viewRoot.querySelector("#active-sources");
    if (sourcesEl) sourcesEl.textContent = "Indisponible";
  }
}

function exportData() {
  try {
    const payload = {
      exportedAt: new Date().toISOString(),
      favorites: serverState.favorites || [],
      history: serverState.history || [],
      progress: serverState.progress || {},
      collections: serverState.collections || [],
      prefs,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `optimanga-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast("Données exportées.");
  } catch {
    toast("Export impossible.", "error");
  }
}

function confirmReset(viewRoot) {
  modal({
    title: "Tout réinitialiser ?",
    text: "Favoris, historique, progressions de lecture, collections et fichiers liés seront effacés côté serveur local.",
    actions: [
      {
        label: "Réinitialiser",
        type: "danger",
        onClick: async ({ close }) => {
          try {
            await resetServerState();
            close();
            toast("Données réinitialisées.");
            renderSettings({ viewRoot });
          } catch (err) {
            toast(err.message || "Erreur lors de la réinitialisation.");
          }
        },
      },
    ],
  });
}
