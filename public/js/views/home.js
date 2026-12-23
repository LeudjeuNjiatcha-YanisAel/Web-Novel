// OptiManga — page d'accueil (cinématique, chargement progressif)

import { api } from "../api.js";
import { navigate } from "../router.js";
import { icon } from "../icons.js";
import { escapeHtml, coverImage, coverImageTag, formatCount } from "../ui.js";
import { serverState } from "../state.js";

const RANK_BADGE = ["01", "02", "03"];
const REDUCE_MOTION =
  typeof window !== "undefined" &&
  window.matchMedia &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function renderHome({ viewRoot }) {
  const cleanups = [];

  viewRoot.innerHTML = `
    <section class="home-hero">
      <div class="home-aurora" aria-hidden="true">
        <span class="ha ha-a"></span>
        <span class="ha ha-b"></span>
        <span class="ha ha-c"></span>
        <span class="ha-grid"></span>
      </div>

      <div class="home-hero-layout">
        <div class="home-hero-copy">
          <p class="home-kicker home-rise" style="--d:0ms">
            <span class="home-kicker-dot" aria-hidden="true"></span>
            ${icon("sparkle", 13)} Ta liseuse anime & manga
          </p>

          <h1 class="home-title home-rise" style="--d:80ms">
            <span class="home-title-line">Lis. Suis.</span>
            <span class="home-title-line home-grad">Vibre.</span>
          </h1>

          <p class="home-sub home-rise" style="--d:160ms">
            Découvre des pépites, reprends ta lecture en une seconde et garde ton univers manga & anime au même endroit.
          </p>

          <div class="home-cta home-rise" style="--d:240ms">
            <a class="btn btn-primary btn-lg" href="#/catalogue">${icon("search", 17)} Explorer le catalogue</a>
            <a class="btn btn-lg" href="#/catalogue?sort=recent">${icon("clock", 16)} Nouveautés</a>
            <a class="btn btn-ghost btn-lg home-cta-ghost" href="#/favorites">${icon("heart", 15)} Mes favoris</a>
          </div>

          <div class="home-stats home-rise" id="home-stats" style="--d:320ms">
            <div class="home-stat"><strong>…</strong><span>Sources</span></div>
            <div class="home-stat"><strong>…</strong><span>Titres</span></div>
            <div class="home-stat"><strong>…</strong><span>Chapitres</span></div>
          </div>
        </div>

        <div class="home-hero-visual home-rise" style="--d:180ms" aria-hidden="true">
          <div class="home-poster-stack" id="home-poster-stack">
            <div class="home-poster p1"><span class="skeleton" style="position:absolute;inset:0;border-radius:inherit"></span></div>
            <div class="home-poster p2"><span class="skeleton" style="position:absolute;inset:0;border-radius:inherit"></span></div>
            <div class="home-poster p3"><span class="skeleton" style="position:absolute;inset:0;border-radius:inherit"></span></div>
          </div>
        </div>
      </div>
    </section>

    <div class="home-marquee" aria-hidden="true">
      <div class="home-marquee-track">
        <span>${icon("sparkle", 13)} Action</span>
        <span>${icon("heart", 13)} Romance</span>
        <span>${icon("bookOpen", 13)} Seinen</span>
        <span>${icon("play", 13)} Anime VF</span>
        <span>${icon("sparkle", 13)} Fantasy</span>
        <span>${icon("clock", 13)} Nouveautés</span>
        <span>${icon("library", 13)} Manhwa</span>
        <span>${icon("star", 13)} Populaire</span>
        <span>${icon("sparkle", 13)} Action</span>
        <span>${icon("heart", 13)} Romance</span>
        <span>${icon("bookOpen", 13)} Seinen</span>
        <span>${icon("play", 13)} Anime VF</span>
        <span>${icon("sparkle", 13)} Fantasy</span>
        <span>${icon("clock", 13)} Nouveautés</span>
        <span>${icon("library", 13)} Manhwa</span>
        <span>${icon("star", 13)} Populaire</span>
      </div>
    </div>

    <div id="home-continue"></div>
    <div id="home-rails">
      <div class="home-section reveal">${skeletonRail("Tendances du moment")}</div>
    </div>
  `;

  renderContinue(viewRoot);

  const reveal = createReveal(viewRoot);
  reveal.scan();
  cleanups.push(() => reveal.destroy());
  cleanups.push(initHeroMotion(viewRoot));

  loadHome(viewRoot, reveal, cleanups);

  return {
    cleanup() {
      cleanups.forEach((fn) => {
        try { fn && fn(); } catch (err) { console.warn(err); }
      });
    },
  };
}

async function loadHome(viewRoot, reveal, cleanups) {
  const railsHost = viewRoot.querySelector("#home-rails");
  if (!railsHost) return;

  // Charge les méta (rapide) + les rails en parallèle, mais affiche progressivement.
  const extPromise = api.extensions().catch(() => ({ installed: [] }));
  const statsPromise = api.stats().catch(() => null);
  const popularPromise = api.search({ sort: "popularity", limit: 12 }).catch(() => ({ results: [] }));
  const recentPromise = api.search({ sort: "recent", limit: 12 }).catch(() => ({ results: [] }));

  // Stats dès que possible.
  Promise.all([extPromise, statsPromise, popularPromise]).then(([extData, stats, popular]) => {
    if (!viewRoot.isConnected) return;
    renderStats(viewRoot, stats, extData.installed || [], (popular.results || []).length);
    renderPosterStack(viewRoot, popular.results || []);
  });

  // Rails progressifs.
  const sections = [];
  const mountRail = (rail) => {
    if (!viewRoot.isConnected || !rail || !rail.items.length) return;
    sections.push(rail);
    railsHost.innerHTML = sections.map((r) => railHtml(r)).join("");
    wireRails(railsHost);
    railsHost.querySelectorAll(".home-rail-shell").forEach((shell) => {
      if (!shell.dataset.ready) {
        shell.dataset.ready = "1";
        cleanups.push(initRail(shell));
      }
    });
    reveal.scan(railsHost);
  };

  const popular = await popularPromise;
  if (!viewRoot.isConnected) return;
  mountRail({
    id: "popular",
    icon: "sparkle",
    title: "Tendances du moment",
    hint: "Les titres les plus suivis",
    items: popular.results || [],
    href: "#/catalogue?sort=popularity",
    ranked: true,
  });

  const recent = await recentPromise;
  if (!viewRoot.isConnected) return;
  mountRail({
    id: "recent",
    icon: "clock",
    title: "Nouveautés",
    hint: "Fraîchement publiés",
    items: recent.results || [],
    href: "#/catalogue?sort=recent",
  });

  const extData = await extPromise;
  const animeSource = (extData.installed || []).find((e) => e.mediaType === "anime" && e.enabled);
  if (animeSource) {
    const animeRail = await api.search({ source: animeSource.id, sort: "popularity", limit: 12 }).catch(() => ({ results: [] }));
    if (!viewRoot.isConnected) return;
    mountRail({
      id: "anime",
      icon: "play",
      title: "Anime VF",
      hint: "Streaming officiel, priorité au français",
      items: animeRail.results || [],
      href: `#/catalogue?source=${encodeURIComponent(animeSource.id)}`,
      accent: true,
    });
  }

  if (!sections.length && viewRoot.isConnected) {
    railsHost.innerHTML = `<div class="empty">${icon("info", 40)}<h3>Rien à afficher</h3><p>Active une extension pour remplir ton accueil.</p><a class="btn btn-primary" href="#/extensions">Ouvrir les extensions</a></div>`;
  }
}

function renderPosterStack(viewRoot, items) {
  const host = viewRoot.querySelector("#home-poster-stack");
  if (!host) return;
  const picks = (items || []).filter((m) => m && m.cover).slice(0, 3);
  if (!picks.length) return;
  const cls = ["p1", "p2", "p3"];
  host.innerHTML = picks.map((m, i) => `
    <button class="home-poster ${cls[i] || "p3"}" data-src="${escapeHtml(m.sourceId)}" data-nid="${escapeHtml(m.id)}" aria-label="${escapeHtml(m.title)}">
      <span class="home-poster-media">${coverImage(m, m.title)}</span>
      <span class="home-poster-meta">
        <small>${i === 0 ? "À la une" : "Tendance"}</small>
        <b>${escapeHtml(m.title)}</b>
      </span>
    </button>
  `).join("");
  host.querySelectorAll(".home-poster[data-src]").forEach((el) => {
    el.addEventListener("click", () => navigate(`/manga/${el.dataset.src}/${el.dataset.nid}`));
  });
}

function renderStats(viewRoot, data, extensions, popularCount) {
  const host = viewRoot.querySelector("#home-stats");
  if (!host) return;
  const active = extensions.filter((e) => e.enabled).length;
  const values = [
    { value: active || extensions.length || 0, label: "Sources actives" },
    { value: data ? data.mangas : popularCount, label: "Titres" },
    { value: data ? data.chapters : 0, label: "Chapitres" },
  ];
  host.innerHTML = values
    .map((v) => {
      const n = Number(v.value) || 0;
      const shown = !REDUCE_MOTION && n > 0 ? "0" : (n ? formatCount(n) : "—");
      return `<div class="home-stat"><strong ${n ? `data-count="${n}"` : ""}>${escapeHtml(shown)}</strong><span>${escapeHtml(v.label)}</span></div>`;
    })
    .join("");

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
    if (t < 1) requestAnimationFrame(tick);
    else el.textContent = formatCount(target);
  }
  requestAnimationFrame(tick);
}

function renderContinue(viewRoot) {
  const slot = viewRoot.querySelector("#home-continue");
  if (!slot) return;
  const latest = (serverState.history || [])[0];
  if (!latest || !latest.chapterId) return;
  slot.innerHTML = `
    <button class="home-continue reveal" data-continue>
      <span class="home-continue-cover">${latest.cover ? coverImageTag({ cover: latest.cover, id: `${latest.sourceId}:${latest.mangaId}`, title: latest.mangaTitle }) : icon("bookOpen", 28)}</span>
      <span class="home-continue-info">
        <span class="home-continue-tag">${icon("play", 12)} Reprendre la lecture</span>
        <b>${escapeHtml(latest.mangaTitle || latest.novelTitle || "")}</b>
        <small>${escapeHtml(latest.chapterTitle || `Chapitre ${latest.order || ""}`)}</small>
      </span>
      <span class="home-continue-go">${icon("arrowRight", 18)}</span>
    </button>`;
  slot.querySelector("[data-continue]")?.addEventListener("click", () => {
    navigate(`/read/${latest.sourceId}/${latest.mangaId || latest.novelId}/${latest.chapterId}`);
  });
}

function railHtml(rail) {
  const items = (rail.items || [])
    .filter((m) => m && (m.cover || m.title))
    .map((m, i) => {
      const rank = rail.ranked && i < 3 ? `<span class="home-rank">${RANK_BADGE[i]}</span>` : "";
      const sub = m.chapterCount ? `${formatCount(m.chapterCount)} ${m.mediaType === "anime" ? "ép." : "chap."}` : (m.author || "");
      const hoverIcon = m.mediaType === "anime" ? "play" : "bookOpen";
      return `
        <button class="home-card" data-src="${escapeHtml(m.sourceId)}" data-nid="${escapeHtml(m.id)}" aria-label="${escapeHtml(m.title)}" style="--rd:${Math.min(i, 10) * 45}ms">
          <span class="home-card-cover">${coverImage(m, m.title)}${rank}<span class="home-card-hover">${icon(hoverIcon, 22)}</span></span>
          <span class="home-card-body">
            <b>${escapeHtml(m.title)}</b>
            <small>${escapeHtml(sub)}</small>
          </span>
        </button>`;
    })
    .join("");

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
      <div>
        <h2>${icon("sparkle", 17)} ${escapeHtml(title)}</h2>
        <p>Chargement des titres…</p>
      </div>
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
  const hero = viewRoot.querySelector(".home-hero");
  if (!hero || REDUCE_MOTION) return () => {};
  let raf = 0;
  function onMove(e) {
    const r = hero.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const mx = (e.clientX - r.left) / r.width - 0.5;
    const my = (e.clientY - r.top) / r.height - 0.5;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      hero.style.setProperty("--mx", mx.toFixed(3));
      hero.style.setProperty("--my", my.toFixed(3));
    });
  }
  function onLeave() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    hero.style.setProperty("--mx", "0");
    hero.style.setProperty("--my", "0");
  }
  hero.addEventListener("mousemove", onMove);
  hero.addEventListener("mouseleave", onLeave);
  return () => {
    hero.removeEventListener("mousemove", onMove);
    hero.removeEventListener("mouseleave", onLeave);
    if (raf) cancelAnimationFrame(raf);
  };
}

function createReveal(viewRoot) {
  let io = null;
  if (!REDUCE_MOTION && "IntersectionObserver" in window) {
    io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-in");
            io.unobserve(entry.target);
          }
        });
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.08 }
    );
  }
  function scan(root = viewRoot) {
    root.querySelectorAll(".reveal").forEach((el) => {
      if (el.classList.contains("is-in")) return;
      if (io) io.observe(el);
      else el.classList.add("is-in");
    });
  }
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
  function go(dir) {
    rail.scrollTo({ left: rail.scrollLeft + dir * step(), behavior: REDUCE_MOTION ? "auto" : "smooth" });
  }
  if (prev) { const onPrev = () => go(-1); prev.addEventListener("click", onPrev); disposers.push(() => prev.removeEventListener("click", onPrev)); }
  if (next) { const onNext = () => go(1); next.addEventListener("click", onNext); disposers.push(() => next.removeEventListener("click", onNext)); }
  rail.addEventListener("scroll", updateButtons, { passive: true });
  disposers.push(() => rail.removeEventListener("scroll", updateButtons));
  updateButtons();
  requestAnimationFrame(updateButtons);

  let down = false; let moved = false; let suppress = false; let startX = 0; let startLeft = 0;
  function onDown(e) {
    if (e.pointerType === "touch" || e.button !== 0) return;
    down = true; moved = false; startX = e.clientX; startLeft = rail.scrollLeft;
    rail.classList.add("dragging");
  }
  function onMove(e) {
    if (!down) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 4) moved = true;
    rail.scrollLeft = startLeft - dx;
  }
  function endDrag() {
    if (!down) return;
    down = false; rail.classList.remove("dragging");
    if (moved) { suppress = true; setTimeout(() => { suppress = false; }, 0); }
  }
  function onClickCapture(e) { if (suppress) { e.stopImmediatePropagation(); e.preventDefault(); } }
  rail.addEventListener("pointerdown", onDown);
  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointermove", onMove);
  rail.addEventListener("click", onClickCapture, true);
  disposers.push(() => {
    rail.removeEventListener("pointerdown", onDown);
    window.removeEventListener("pointerup", endDrag);
    window.removeEventListener("pointermove", onMove);
    rail.removeEventListener("click", onClickCapture, true);
  });

  let tilted = null;
  function resetTilt(card) { card.style.removeProperty("--rx"); card.style.removeProperty("--ry"); }
  function onTilt(e) {
    if (e.pointerType === "touch" || down) return;
    const card = e.target.closest?.(".home-card");
    if (!card) return;
    const r = card.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const px = (e.clientX - r.left) / r.width - 0.5;
    const py = (e.clientY - r.top) / r.height - 0.5;
    if (tilted && tilted !== card) resetTilt(tilted);
    tilted = card;
    card.style.setProperty("--ry", `${(px * 10).toFixed(2)}deg`);
    card.style.setProperty("--rx", `${(-py * 10).toFixed(2)}deg`);
  }
  function onTiltLeave() { if (tilted) { resetTilt(tilted); tilted = null; } }
  rail.addEventListener("pointermove", onTilt);
  rail.addEventListener("pointerleave", onTiltLeave);
  disposers.push(() => { rail.removeEventListener("pointermove", onTilt); rail.removeEventListener("pointerleave", onTiltLeave); });

  return () => disposers.forEach((fn) => fn());
}
