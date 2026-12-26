// OptiManga — accueil (cinématique, rapide, personnalisé)

import { api } from "../api.js";
import { navigate } from "../router.js";
import { icon } from "../icons.js";
import { escapeHtml, coverImage, coverImageTag, formatCount, toast } from "../ui.js";
import { serverState, markFavoriteSeen, prefs } from "../state.js";

const REDUCE_MOTION =
  typeof window !== "undefined" &&
  window.matchMedia &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function renderHome({ viewRoot, signal }) {
  const cleanups = [];
  viewRoot.innerHTML = `
    <section class="home-hero-v2">
      <div class="home-v2-bg" aria-hidden="true">
        <div class="home-v2-mesh"></div>
        <div class="home-v2-grid"></div>
        <div class="home-v2-orb o1"></div>
        <div class="home-v2-orb o2"></div>
        <div class="home-v2-orb o3"></div>
      </div>

      <div class="home-v2-wrap">
        <div class="home-v2-copy">
          <p class="home-v2-kicker home-rise" style="--d:0ms">
            <span class="pulse-dot" aria-hidden="true"></span>
            ${icon("sparkle", 13)} Ton univers manga, en mieux
          </p>
          <h1 class="home-v2-title home-rise" style="--d:80ms">
            <span>Le plaisir de lire.</span>
            <span class="home-v2-accent">Le style en plus.</span>
          </h1>
          <p class="home-v2-sub home-rise" style="--d:150ms">
            Explore, collectionne et reprends ta lecture instantanément. Tout est pensé pour être fluide, beau et rapide.
          </p>
          <div class="home-v2-actions home-rise" style="--d:220ms">
            <a class="btn btn-primary btn-lg" href="#/catalogue">${icon("search", 17)} Explorer</a>
            <a class="btn btn-lg" href="#/catalogue?sort=recent">${icon("clock", 16)} Nouveautés</a>
            <a class="btn btn-ghost btn-lg" href="#/favorites">${icon("heart", 16)} Favoris</a>
          </div>
          <div class="home-v2-stats home-rise" id="home-stats" style="--d:300ms">
            ${statSkeleton("Sources")}
            ${statSkeleton("Titres")}
            ${statSkeleton("Chapitres")}
          </div>
        </div>

        <div class="home-v2-showcase home-rise" style="--d:140ms">
          <div class="home-v2-spotlight" id="home-spotlight">
            <div class="spotlight-main skeleton"></div>
            <div class="spotlight-side">
              <div class="spotlight-card skeleton"></div>
              <div class="spotlight-card skeleton"></div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <div class="home-marquee" aria-hidden="true">
      <div class="home-marquee-track">
        ${["Action","Romance","Seinen","Anime VF","Fantasy","Nouveautés","Manhwa","Populaire","Aventure","Comédie","Action","Romance","Seinen","Anime VF","Fantasy","Nouveautés","Manhwa","Populaire","Aventure","Comédie"].map((t,i)=>`<span>${icon(["sparkle","heart","bookOpen","play","sparkle","clock","library","star","compass","sparkle"][i%10],13)} ${t}</span>`).join("")}
      </div>
    </div>

    <div id="home-updates"></div>
    <div id="home-continue"></div>
    <div id="home-rails">
      <div class="home-section reveal">${skeletonRail("Tendances du moment")}</div>
    </div>
  `;

  const reveal = createReveal(viewRoot);
  reveal.scan();
  cleanups.push(() => reveal.destroy());
  cleanups.push(initHeroMotion(viewRoot));

  renderContinue(viewRoot);
  loadUpdates(viewRoot, reveal, signal);
  loadHome(viewRoot, reveal, cleanups, signal);

  return { cleanup() { cleanups.forEach((fn) => { try { fn && fn(); } catch {} }); } };
}

function statSkeleton(label) {
  return `<div class="home-stat-v2"><strong>…</strong><span>${escapeHtml(label)}</span></div>`;
}

async function loadHome(viewRoot, reveal, cleanups, signal) {
  const railsHost = viewRoot.querySelector("#home-rails");
  if (!railsHost) return;
  const alive = () => viewRoot.isConnected && !signal?.aborted;

  // Toutes les requêtes partent en parallèle : aucune ne bloque le rendu des autres.
  const extPromise = api.extensions({ signal }).catch(() => ({ installed: [] }));
  const statsPromise = api.stats({ signal }).catch(() => null);
  const popularPromise = api.search({ sort: "popularity", limit: 12 }, { signal }).catch(() => ({ results: [] }));
  const recentPromise = api.search({ sort: "recent", limit: 12 }, { signal }).catch(() => ({ results: [] }));

  // Statistiques dès que extensions + stats sont prêtes (sans attendre les recherches).
  Promise.all([extPromise, statsPromise]).then(([extData, stats]) => {
    if (!alive()) return;
    renderStats(viewRoot, stats, extData.installed || [], 0);
  });

  // Spotlight dès que la recherche populaire répond.
  popularPromise.then((popular) => {
    if (!alive()) return;
    renderSpotlight(viewRoot, popular.results || []);
  });

  const sections = [];
  const mountRail = (rail) => {
    if (!alive() || !rail || !rail.items.length) return;
    sections.push(rail);
    railsHost.innerHTML = sections.map((r) => railHtml(r)).join("");
    wireRails(railsHost);
    railsHost.querySelectorAll(".home-rail-shell").forEach((shell) => {
      if (!shell.dataset.ready) { shell.dataset.ready = "1"; cleanups.push(initRail(shell)); }
    });
    reveal.scan(railsHost);
  };

  // Rail anime lancé dès que la liste des extensions est connue (en parallèle des autres).
  const animePromise = extPromise.then((extData) => {
    const animeSource = (extData.installed || []).find((e) => e.mediaType === "anime" && e.enabled);
    if (!animeSource) return null;
    return api.search({ source: animeSource.id, sort: "popularity", limit: 12 }, { signal })
      .then((animeRail) => ({ animeSource, animeRail }))
      .catch(() => null);
  });

  const popular = await popularPromise;
  if (!alive()) return;
  mountRail({ id:"popular", icon:"sparkle", title:"Tendances du moment", hint:"Les titres les plus suivis en ce moment", items: popular.results || [], href:"#/catalogue?sort=popularity", ranked:true });

  const recent = await recentPromise;
  if (!alive()) return;
  mountRail({ id:"recent", icon:"clock", title:"Nouveautés", hint:"Fraîchement ajoutés sur les sources", items: recent.results || [], href:"#/catalogue?sort=recent" });

  const anime = await animePromise;
  if (anime && alive()) {
    mountRail({ id:"anime", icon:"play", title:"Anime à regarder", hint:"Streaming intégré, prêt à lancer", items: anime.animeRail.results || [], href:`#/catalogue?source=${encodeURIComponent(anime.animeSource.id)}`, accent:true });
  }

  if (!sections.length && alive()) {
    railsHost.innerHTML = `<div class="empty">${icon("info", 40)}<h3>Aucune source active</h3><p>Active une extension pour remplir ton accueil avec des mangas et animés.</p><a class="btn btn-primary" href="#/extensions">Ouvrir les extensions</a></div>`;
  }
}

function renderSpotlight(viewRoot, items) {
  const host = viewRoot.querySelector("#home-spotlight");
  if (!host) return;
  const picks = (items || []).filter((m) => m && m.cover).slice(0, 3);
  if (!picks.length) return;
  const [hero, a, b] = picks;
  host.innerHTML = `
    <button class="spotlight-main" data-src="${escapeHtml(hero.sourceId)}" data-nid="${escapeHtml(hero.id)}" aria-label="${escapeHtml(hero.title)}">
      <span class="spotlight-media">${coverImage(hero, hero.title)}</span>
      <span class="spotlight-overlay"></span>
      <span class="spotlight-content">
        <span class="spotlight-pill">${icon("sparkle", 12)} À la une</span>
        <strong>${escapeHtml(hero.title)}</strong>
        <small>${escapeHtml(hero.author || hero.sourceName || "Découvrir maintenant")}</small>
      </span>
    </button>
    <div class="spotlight-side">
      ${[a,b].filter(Boolean).map((m, i) => `
        <button class="spotlight-card" data-src="${escapeHtml(m.sourceId)}" data-nid="${escapeHtml(m.id)}" aria-label="${escapeHtml(m.title)}">
          <span class="spotlight-media">${coverImage(m, m.title)}</span>
          <span class="spotlight-overlay"></span>
          <span class="spotlight-content compact">
            <span class="spotlight-pill subtle">${i === 0 ? "Tendance" : "Populaire"}</span>
            <strong>${escapeHtml(m.title)}</strong>
          </span>
        </button>`).join("")}
    </div>`;
  host.querySelectorAll("[data-src]").forEach((el) => el.addEventListener("click", () => navigate(`/manga/${el.dataset.src}/${el.dataset.nid}`)));
}

function renderStats(viewRoot, data, extensions, popularCount) {
  const host = viewRoot.querySelector("#home-stats");
  if (!host) return;
  const active = extensions.filter((e) => e.enabled).length;
  const values = [
    { value: active || extensions.length || 0, label: "Sources actives" },
    { value: data ? data.mangas : popularCount, label: "Titres disponibles" },
    { value: data ? data.chapters : 0, label: "Chapitres" },
  ];
  host.innerHTML = values.map((v) => {
    const n = Number(v.value) || 0;
    const shown = !REDUCE_MOTION && n > 0 ? "0" : (n ? formatCount(n) : "—");
    return `<div class="home-stat-v2"><strong ${n ? `data-count="${n}"` : ""}>${escapeHtml(shown)}</strong><span>${escapeHtml(v.label)}</span></div>`;
  }).join("");

  if (REDUCE_MOTION) return;
  host.querySelectorAll("strong[data-count]").forEach((el, i) => {
    const target = Number(el.dataset.count) || 0;
    if (!target) return;
    setTimeout(() => animateCount(el, target), 220 + i * 90);
  });
}

function animateCount(el, target) {
  const duration = 900;
  const start = performance.now();
  function tick(now) {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = formatCount(Math.round(target * eased));
    if (t < 1) requestAnimationFrame(tick); else el.textContent = formatCount(target);
  }
  requestAnimationFrame(tick);
}

async function loadUpdates(viewRoot, reveal, signal) {
  const slot = viewRoot.querySelector("#home-updates");
  if (!slot) return;
  if (prefs.notifyUpdates === false) return;
  const favs = serverState.favorites || [];
  if (favs.length === 0) return;

  try {
    const res = await api.updates(8, { signal });
    if (!viewRoot.isConnected || signal?.aborted) return;
    const updates = (res?.updates || []).filter((u) => u.hasUpdate);
    if (!updates.length) return;
    slot.innerHTML = `
      <section class="home-updates reveal">
        <div class="home-section-head">
          <div>
            <h2>${icon("sparkle", 17)} Nouveaux chapitres</h2>
            <p>Des mises à jour ont été détectées sur tes favoris.</p>
          </div>
          <span class="badge">${updates.length} nouveauté${updates.length > 1 ? "s" : ""}</span>
        </div>
        <div class="home-updates-list">
          ${updates.slice(0,4).map((u) => `
            <button class="home-update-card" data-src="${escapeHtml(u.sourceId)}" data-nid="${escapeHtml(u.mangaId)}" data-latest="${Number(u.latestChapterCount)||0}">
              <span class="home-update-cover">${u.cover ? coverImageTag({ cover: u.cover, id: `${u.sourceId}:${u.mangaId}`, title: u.title }) : icon("bookOpen", 24)}</span>
              <span class="home-update-body">
                <b>${escapeHtml(u.title || "")}</b>
                <small>+${u.delta} nouveau${u.delta>1?"x":""} chapitre${u.delta>1?"s":""}</small>
              </span>
              <span class="home-update-go">${icon("arrowRight", 16)}</span>
            </button>`).join("")}
        </div>
      </section>`;
    slot.querySelectorAll(".home-update-card").forEach((btn) => {
      btn.addEventListener("click", () => {
        markFavoriteSeen(btn.dataset.src, btn.dataset.nid, Number(btn.dataset.latest) || 0);
        navigate(`/manga/${btn.dataset.src}/${btn.dataset.nid}`);
      });
    });
    reveal.scan(slot);
  } catch {
    /* silencieux: les updates ne doivent pas bloquer l'accueil */
  }
}

function renderContinue(viewRoot) {
  const slot = viewRoot.querySelector("#home-continue");
  if (!slot) return;
  const latest = (serverState.history || [])[0];
  if (!latest || !latest.chapterId) return;
  slot.innerHTML = `
    <button class="home-continue reveal" data-continue>
      <span class="home-continue-cover">${latest.cover ? coverImageTag({ cover: latest.cover, id: `${latest.sourceId}:${latest.mangaId}`, title: latest.mangaTitle || latest.novelTitle }) : icon("bookOpen", 28)}</span>
      <span class="home-continue-info">
        <span class="home-continue-tag">${icon("play", 12)} Reprendre la lecture</span>
        <b>${escapeHtml(latest.mangaTitle || latest.novelTitle || "")}</b>
        <small>${escapeHtml(latest.chapterTitle || `Chapitre ${latest.order || ""}`)}</small>
      </span>
      <span class="home-continue-go">Continuer ${icon("arrowRight", 18)}</span>
    </button>`;
  slot.querySelector("[data-continue]")?.addEventListener("click", () => {
    navigate(`/read/${latest.sourceId}/${latest.mangaId || latest.novelId}/${latest.chapterId}`);
  });
}

function railHtml(rail) {
  const items = (rail.items || []).filter((m) => m && (m.cover || m.title)).map((m, i) => {
    const rank = rail.ranked && i < 3 ? `<span class="home-rank">0${i + 1}</span>` : "";
    const sub = m.chapterCount ? `${formatCount(m.chapterCount)} ${m.mediaType === "anime" ? "ép." : "chap."}` : (m.author || "");
    const hoverIcon = m.mediaType === "anime" ? "play" : "bookOpen";
    return `
      <button class="home-card" data-src="${escapeHtml(m.sourceId)}" data-nid="${escapeHtml(m.id)}" aria-label="${escapeHtml(m.title)}" style="--rd:${Math.min(i, 10) * 45}ms">
        <span class="home-card-cover">${coverImage(m, m.title)}${rank}<span class="home-card-hover">${icon(hoverIcon, 22)}</span></span>
        <span class="home-card-body"><b>${escapeHtml(m.title)}</b><small>${escapeHtml(sub)}</small></span>
      </button>`;
  }).join("");

  return `
    <section class="home-section reveal ${rail.accent ? "accent" : ""}">
      <div class="home-section-head">
        <div>
          <h2>${icon(rail.icon, 17)} ${escapeHtml(rail.title)}</h2>
          <p>${escapeHtml(rail.hint)}</p>
        </div>
        <a class="home-more" href="${escapeHtml(rail.href)}">Tout voir ${icon("chevronRight", 15)}</a>
      </div>
      <div class="home-rail-shell">
        <div class="home-rail" data-rail-track>${items}</div>
        <button class="home-rail-btn prev" type="button" aria-label="Faire défiler vers la gauche" data-rail-prev>${icon("chevronLeft", 18)}</button>
        <button class="home-rail-btn next" type="button" aria-label="Faire défiler vers la droite" data-rail-next>${icon("chevronRight", 18)}</button>
      </div>
    </section>`;
}

function skeletonRail(title = "Chargement") {
  const cells = Array.from({ length: 7 }, () => `
    <div class="home-card is-skeleton">
      <span class="skeleton" style="aspect-ratio:2/3;border-radius:14px"></span>
      <span class="skeleton" style="height:13px;width:80%;border-radius:6px;margin-top:10px"></span>
    </div>`).join("");
  return `
    <div class="home-section-head">
      <div><h2>${icon("sparkle", 17)} ${escapeHtml(title)}</h2><p>Chargement des titres…</p></div>
    </div>
    <div class="home-rail-shell"><div class="home-rail" data-rail-track>${cells}</div></div>`;
}

function wireRails(host) {
  host.querySelectorAll(".home-card:not(.is-skeleton):not([data-wired])").forEach((card) => {
    card.dataset.wired = "1";
    card.addEventListener("click", () => navigate(`/manga/${card.dataset.src}/${card.dataset.nid}`));
  });
}

function initHeroMotion(viewRoot) {
  const hero = viewRoot.querySelector(".home-hero-v2");
  if (!hero || REDUCE_MOTION) return () => {};
  let raf = 0;
  function onMove(e) {
    const r = hero.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const mx = (e.clientX - r.left) / r.width - 0.5;
    const my = (e.clientY - r.top) / r.height - 0.5;
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; hero.style.setProperty("--mx", mx.toFixed(3)); hero.style.setProperty("--my", my.toFixed(3)); });
  }
  function onLeave() { if (raf) cancelAnimationFrame(raf); raf = 0; hero.style.setProperty("--mx","0"); hero.style.setProperty("--my","0"); }
  hero.addEventListener("mousemove", onMove);
  hero.addEventListener("mouseleave", onLeave);
  return () => { hero.removeEventListener("mousemove", onMove); hero.removeEventListener("mouseleave", onLeave); if (raf) cancelAnimationFrame(raf); };
}

function createReveal(viewRoot) {
  let io = null;
  if (!REDUCE_MOTION && "IntersectionObserver" in window) {
    io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => { if (entry.isIntersecting) { entry.target.classList.add("is-in"); io.unobserve(entry.target); } });
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
  }
  function scan(root = viewRoot) { root.querySelectorAll(".reveal").forEach((el) => { if (el.classList.contains("is-in")) return; if (io) io.observe(el); else el.classList.add("is-in"); }); }
  return { scan, destroy() { if (io) io.disconnect(); } };
}

function initRail(shell) {
  if (!shell || shell.dataset.bound) return () => {};
  shell.dataset.bound = "1";
  const rail = shell.querySelector("[data-rail-track]");
  if (!rail) return () => {};
  const prev = shell.querySelector("[data-rail-prev]");
  const next = shell.querySelector("[data-rail-next]");
  const disposers = [];
  const step = () => Math.max(rail.clientWidth * 0.85, 220);
  function updateButtons() {
    const max = rail.scrollWidth - rail.clientWidth;
    if (prev) prev.disabled = rail.scrollLeft <= 2;
    if (next) next.disabled = rail.scrollLeft >= max - 2;
  }
  function go(dir) { rail.scrollTo({ left: rail.scrollLeft + dir * step(), behavior: REDUCE_MOTION ? "auto" : "smooth" }); }
  if (prev) { const onPrev = () => go(-1); prev.addEventListener("click", onPrev); disposers.push(() => prev.removeEventListener("click", onPrev)); }
  if (next) { const onNext = () => go(1); next.addEventListener("click", onNext); disposers.push(() => next.removeEventListener("click", onNext)); }
  rail.addEventListener("scroll", updateButtons, { passive: true });
  disposers.push(() => rail.removeEventListener("scroll", updateButtons));
  updateButtons(); requestAnimationFrame(updateButtons);

  let down = false; let moved = false; let suppress = false; let startX = 0; let startLeft = 0;
  function onDown(e) { if (e.pointerType === "touch" || e.button !== 0) return; down = true; moved = false; startX = e.clientX; startLeft = rail.scrollLeft; rail.classList.add("dragging"); }
  function onMove(e) { if (!down) return; const dx = e.clientX - startX; if (Math.abs(dx) > 4) moved = true; rail.scrollLeft = startLeft - dx; }
  function endDrag() { if (!down) return; down = false; rail.classList.remove("dragging"); if (moved) { suppress = true; setTimeout(() => { suppress = false; }, 0); } }
  function onClickCapture(e) { if (suppress) { e.stopImmediatePropagation(); e.preventDefault(); } }
  rail.addEventListener("pointerdown", onDown);
  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointermove", onMove);
  rail.addEventListener("click", onClickCapture, true);
  disposers.push(() => { rail.removeEventListener("pointerdown", onDown); window.removeEventListener("pointerup", endDrag); window.removeEventListener("pointermove", onMove); rail.removeEventListener("click", onClickCapture, true); });
  return () => disposers.forEach((fn) => fn());
}
