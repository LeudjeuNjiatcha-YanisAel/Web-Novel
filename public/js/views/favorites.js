// OptiManga — favoris (suivi des mangas)

import { navigate } from "../router.js";
import { icon } from "../icons.js";
import { toast, emptyState, modal, escapeHtml } from "../ui.js";
import { serverState, toggleFavorite, prefs, savePrefs, removeCollection } from "../state.js";
import { mangaCard } from "./cards.js";

export function renderFavorites({ viewRoot }) {
  const favs = Array.isArray(serverState.favorites) ? serverState.favorites : [];
  const collections = Array.isArray(serverState.collections) ? serverState.collections : [];
  const activeId = prefs.activeCollection || "all";
  const active = activeId === "all" ? null : collections.find((c) => c.id === activeId) || null;
  const visibleFavs = active ? favs.filter((f) => (active.items || []).some((it) => it.sourceId === f.sourceId && it.mangaId === f.mangaId)) : favs;

  viewRoot.innerHTML = `
    <header class="page-head page-head-row">
      <div>
        <span class="eyebrow">Suivi</span>
        <h1>Favoris</h1>
        <p class="lead">Retrouve ici les mangas que tu suis. Organise-les en collections pour t'y retrouver plus vite.</p>
      </div>
      ${favs.length ? `<span class="badge">${visibleFavs.length} / ${favs.length} manga${favs.length > 1 ? "s" : ""}</span>` : ""}
    </header>

    <div class="collection-tabs" id="collection-tabs">
      <button class="chip ${activeId === "all" ? "active" : ""}" data-col="all">Tous</button>
      ${collections.map((c) => `<button class="chip ${activeId === c.id ? "active" : ""}" data-col="${escapeHtml(c.id)}">${escapeHtml(c.name)} <span class="muted">(${(c.items||[]).length})</span></button>`).join("")}
      <button class="chip" id="add-collection">${icon("plus", 13)} Nouvelle collection</button>
      ${active ? `<button class="chip" id="rename-collection">Renommer</button><button class="chip" id="delete-collection">Supprimer</button>` : ""}
    </div>

    <div id="fav-grid" class="grid"></div>
  `;

  const tabs = viewRoot.querySelector("#collection-tabs");
  tabs.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-col]");
    if (!btn) return;
    prefs.activeCollection = btn.dataset.col;
    savePrefs();
    renderFavorites({ viewRoot });
  });

  viewRoot.querySelector("#add-collection")?.addEventListener("click", () => promptCollection(viewRoot));
  viewRoot.querySelector("#rename-collection")?.addEventListener("click", () => promptCollection(viewRoot, active));
  viewRoot.querySelector("#delete-collection")?.addEventListener("click", () => {
    if (!active) return;
    modal({
      title: "Supprimer la collection ?",
      text: `« ${active.name} » sera supprimée. Les favoris resteront dans ta liste.`,
      actions: [{ label: "Supprimer", type: "danger", onClick: async ({ close }) => { removeCollection(active.id); prefs.activeCollection = "all"; savePrefs(); close(); renderFavorites({ viewRoot }); } }],
    });
  });

  const grid = viewRoot.querySelector("#fav-grid");

  if (!visibleFavs.length) {
    grid.innerHTML = emptyState({
      iconName: "heart",
      title: active ? "Collection vide" : "Aucun favori pour l'instant",
      text: active ? "Ajoute des mangas à cette collection depuis une fiche manga." : "Passe le cœur sur les cartes du catalogue ou depuis une fiche manga pour suivre cette série ici.",
      action: active ? `<button class="btn btn-primary" id="fav-all">Voir tous les favoris</button>` : `<button class="btn btn-primary" id="fav-cta">${icon("sparkle", 16)} Découvrir le catalogue</button>`,
    });
    grid.querySelector("#fav-cta")?.addEventListener("click", () => navigate("/catalogue"));
    grid.querySelector("#fav-all")?.addEventListener("click", () => { prefs.activeCollection = "all"; savePrefs(); renderFavorites({ viewRoot }); });
    return;
  }

  grid.innerHTML = visibleFavs
    .map((f) => {
      const inCols = collections.filter((c) => (c.items||[]).some((it) => it.sourceId === f.sourceId && it.mangaId === f.mangaId)).map((c) => c.name);
      return `
        <div class="fav-wrap">
          ${mangaCard({ sourceId: f.sourceId, id: f.mangaId, title: f.title, author: f.author, cover: f.cover, genre: f.genre, rating: f.rating, status: f.status, chapterCount: f.chapterCount })}
          ${inCols.length ? `<div class="collection-badge" style="margin:8px 4px 0;">${icon("star", 12)} ${escapeHtml(inCols.slice(0,2).join(", "))}${inCols.length>2?` +${inCols.length-2}`:""}</div>` : ""}
        </div>`;
    })
    .join("");

  grid.querySelectorAll(".novel-card").forEach((card, index) => {
    const fav = visibleFavs[index];
    card.addEventListener("click", (e) => {
      if (e.target.closest("[data-fav]")) return;
      navigate(`/manga/${fav.sourceId}/${fav.mangaId}`);
    });
    card.querySelector("[data-fav]").addEventListener("click", (e) => {
      e.stopPropagation();
      toggleFavorite({ ...fav, id: fav.mangaId, sourceId: fav.sourceId });
      toast("Retiré des favoris");
      renderFavorites({ viewRoot });
    });
  });
}

function promptCollection(viewRoot, existing = null) {
  modal({
    title: existing ? "Renommer la collection" : "Nouvelle collection",
    text: "Les collections servent à ranger tes favoris (ex. À lire, Shonen, En cours).",
    body: `<div class="modal-inputs"><div><div class="input-label">Nom</div><input id="col-name" class="field" type="text" maxlength="40" value="${escapeHtml(existing?.name || "")}" placeholder="Ex. À lire" /></div></div>`,
    actions: [{
      label: existing ? "Enregistrer" : "Créer",
      type: "primary",
      onClick: async ({ close, root }) => {
        const name = root.querySelector("#col-name").value.trim();
        if (!name) return toast("Choisis un nom.", "error");
        if (existing) {
          const { upsertCollection } = await import("../state.js");
          upsertCollection({ ...existing, name });
          toast("Collection renommée.");
        } else {
          const { upsertCollection } = await import("../state.js");
          const col = upsertCollection({ name });
          prefs.activeCollection = col.id;
          savePrefs();
          toast("Collection créée.");
        }
        close();
        renderFavorites({ viewRoot });
      },
    }],
  });
}
