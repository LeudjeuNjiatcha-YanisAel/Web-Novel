// Active le mode strict (syntaxe JavaScript plus sure).
"use strict";

// Importe la classe de base de toutes les sources.
const BaseSource = require("../BaseSource");
// Importe l'utilitaire de creation d'erreurs HTTP.
const { httpError } = require("../utils");
// Importe le module de gestion des images.
const images = require("../images");

/**
 * Source Anime-Sama — catalogue d'animes en VF / VOSTFR (anime-sama.tv).
 *
 * Le site publie pour chaque saison une page contenant les listes d'épisodes
 *   var eps1 = ["lien:109343", ...]; var eps2 = [...];
 * ainsi que `epsMeta` (hébergeur, état) et `epsJeton`. Les adresses réelles
 * des vidéos sont résolues à la demande via `/api/lien.php?j=<jeton>&l=<id>`
 * et pointent vers des lecteurs tiers incrustables (Vidmoly, Uqload, VOE…).
 *
 * Le domaine historique `anime-sama.to` renvoie désormais une page de
 * transfert vers `anime-sama.tv` : toutes les requêtes utilisent le nouveau.
 */

// URL de base du site Anime-Sama.
const BASE = "https://anime-sama.tv";
// User-Agent récupéré depuis le module images.
const UA = images.USER_AGENT;
// Délai maximal d'une requête en millisecondes.
const TIMEOUT_MS = 12_000;
// Durée de cache des pages de saison (jeton inclus) en millisecondes.
const SEASON_TTL = 5 * 60_000;
// Durée de cache des URL de lecteurs résolues en millisecondes.
const LINK_TTL = 10 * 60_000;

// Langues candidates, classées par préférence (VF avant VOSTFR).
const LANG_ORDER = ["vf", "vf1", "vf2", "vqc", "vo", "va", "vostfr"];
// Table associant un code de langue à son libellé affiché.
const LANG_LABEL = {
  vostfr: "VOSTFR",
  vo: "VO",
  va: "VA",
  vf: "VF",
  vf1: "VF1",
  vf2: "VF2",
  vqc: "VQC",
};

// Donne l'indice de préférence d'une langue.
function rank(lang) {
  const i = LANG_ORDER.indexOf(lang);
  return i === -1 ? LANG_ORDER.length : i;
}

// Décode les entités HTML en caractères réels.
function decodeEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)));
}

// Retire les balises HTML et normalise les espaces.
function cleanText(html) {
  return decodeEntities(String(html || "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** Démarre le compteur d'épisodes depuis un nom « [Épisode X à Y] », sinon 1. */
function seasonStart(name) {
  const m = /(\d+)\s*à\s*(\d+|\.\.\.)/i.exec(String(name || ""));
  return m ? Number(m[1]) : 1;
}

/** mapLimit : exécute fn sur items avec une concurrence bornée. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// Effectue une requête HTTP et renvoie le texte de la réponse.
async function request(url, { method = "GET", body = null, allow404 = false, referer = `${BASE}/` } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
        Referer: referer,
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err.name === "TimeoutError" ? "délai dépassé" : err.message;
    throw httpError(502, `Anime-Sama injoignable (${reason})`);
  }
  if (res.status === 404) {
    if (allow404) return null;
    throw httpError(404, "Ressource Anime-Sama introuvable");
  }
  if (!res.ok) throw httpError(502, `Anime-Sama : réponse HTTP ${res.status}`);
  return res.text();
}

/** Parse une page de saison -> { arrays, jeton, meta }.
 *  Les listes `epsN` contiennent soit des URLs directes, soit des repères
 *  « lien:<id> » à résoudre via /api/lien.php. */
function parseSeason(html) {
  const arrays = [];
  const re = /var\s+eps(\d*)\s*=\s*\[([\s\S]*?)\];/g;
  let match;
  while ((match = re.exec(html))) {
    const n = match[1] ? Number(match[1]) : 1;
    const urls = [...match[2].matchAll(/["']([^"']+)["']/g)]
      .map((m) => m[1].trim())
      .filter((u) => /^(https?:\/\/|lien:)/i.test(u));
    arrays.push({ n, urls });
  }
  arrays.sort((a, b) => a.n - b.n);

  const jeton = (/var\s+epsJeton\s*=\s*["']([^"']+)["']/.exec(html) || [])[1] || "";
  let meta = {};
  const metaJson = /var\s+epsMeta\s*=\s*(\{[\s\S]*?\});/.exec(html);
  if (metaJson) {
    try { meta = JSON.parse(metaJson[1]); } catch { meta = {}; }
  }
  return { arrays: arrays.map((a) => a.urls), jeton, meta };
}

// Fiabilité observée des lecteurs tiers dans un vrai navigateur.
const HOST_RANK = [
  { re: /uqload\./i, label: "Uqload" },
  { re: /smoothpre\.com/i, label: "Smoothpre" },
  { re: /vidmoly\./i, label: "Vidmoly" },
  { re: /voe\.sx|teresapolitical|jeremyparticipantanything|minochinos/i, label: "Voe" },
  { re: /ansembed\.net/i, label: "Ansembed" },
  { re: /vk(?:video)?\.(?:com|ru)/i, label: "VK" },
  { re: /oneupload\.to/i, label: "OneUpload" },
  { re: /embed4me\.com/i, label: "Embed4Me" },
  { re: /movearnpre\.com/i, label: "Movearnpre" },
  { re: /sibnet\.ru/i, label: "Sibnet" },
  { re: /sendvid\.com/i, label: "Sendvid" },
];

// Détermine le rang et le libellé d'un hébergeur.
function hostInfo(url, hostFromMeta) {
  const haystack = hostFromMeta ? `${hostFromMeta} ${url}` : url;
  for (let i = 0; i < HOST_RANK.length; i++) {
    if (HOST_RANK[i].re.test(haystack)) return { rank: i, label: HOST_RANK[i].label };
  }
  let host = "";
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    host = String(hostFromMeta || "").replace(/^www\./, "");
  }
  return { rank: HOST_RANK.length, label: host || "Lecteur" };
}

/** Tous les lecteurs disponibles pour l'épisode i, du plus fiable au moins. */
function preferredPlayers(arrays, i, meta = {}) {
  const urls = [];
  for (const arr of arrays) {
    if (arr && arr[i]) urls.push(arr[i]);
  }
  const uniq = [...new Set(urls)];
  const scored = uniq.map((url) => {
    const id = url.startsWith("lien:") ? url.slice(5) : null;
    const info = meta[id] || null;
    const dead = Boolean(info && info[1]);
    const h = hostInfo(url, info && info[0]);
    return { label: h.label, url, rank: h.rank, dead };
  });
  // Les lecteurs marqués hors service par le site passent en dernier.
  scored.sort((a, b) => Number(a.dead) - Number(b.dead) || a.rank - b.rank);
  return scored;
}

// Cache mémoire des résolutions « lien:<id> » -> URL réelle.
const _linkCache = new Map();

// Résout un repère « lien:<id> » en URL incrustable via l'API du site.
async function resolveLink(url, page, seasonUrl) {
  if (!url.startsWith("lien:")) return url;
  const id = url.slice(5);
  const cached = _linkCache.get(id);
  if (cached && Date.now() - cached.at < LINK_TTL) return cached.url;
  if (!page.jeton) return null;

  const call = async (jeton) => {
    const body = await request(
      `${BASE}/api/lien.php?j=${encodeURIComponent(jeton)}&l=${encodeURIComponent(id)}`,
      { referer: seasonUrl }
    );
    try { return JSON.parse(body); } catch { return null; }
  };

  let data = await call(page.jeton);
  // Jeton expiré : on recharge la page de saison une fois pour en obtenir un neuf.
  if (data && data.erreur === "expire" && page.reload) {
    const fresh = await page.reload();
    if (fresh && fresh.jeton) {
      Object.assign(page, fresh);
      data = await call(fresh.jeton);
    }
  }
  if (!data || !data.u || !/^https?:\/\//i.test(data.u)) return null;
  _linkCache.set(id, { url: data.u, at: Date.now() });
  return data.u;
}

// Déclare la classe de la source Anime-Sama.
class AnimesamaSource extends BaseSource {
  // Initialise la source avec ses métadonnées.
  constructor() {
    super({
      id: "animesama",
      name: "Anime-Sama",
      baseUrl: BASE,
      lang: "fr",
      version: "2.0.0",
      author: "OptiManga",
      mediaType: "anime",
      color: "#f97316",
      description:
        "Catalogue d'animes gratuit en VF et VOSTFR (anime-sama.tv). Les épisodes sont lus " +
        "directement dans le lecteur intégré, sans redirection vers un autre site. " +
        "Fiches, saisons et épisodes en français.",
      defaultEnabled: true,
    });
    // Cache des pages de saison par clé dossier/langue.
    this._seasonCache = new Map(); // "slug/dir/lang" -> { arrays, jeton, meta, at }
  }

  // ---- Recherche ----------------------------------------------------------

  // Recherche des animes ou parcourt le catalogue.
  async search(query = "", options = {}) {
    const { sort = "relevance", limit = 24, offset = 0 } = options;
    const q = String(query || "").trim();
    let items = q ? await this._searchSite(q) : await this._browse();

    if (sort === "title") items = items.slice().sort((a, b) => a.title.localeCompare(b.title, "fr"));

    const total = items.length;
    const lim = Math.min(100, Math.max(1, Number(limit) || 24));
    const off = Math.max(0, Number(offset) || 0);
    return { results: items.slice(off, off + lim), total };
  }

  // Recherche les animes via l'endpoint du site.
  async _searchSite(q) {
    const html = await request(`${BASE}/template-php/defaut/fetch.php`, {
      method: "POST",
      body: new URLSearchParams({ query: q }).toString(),
    });
    const re =
      /<a\s+href="([^"]+?)"\s+class="asn-search-result">\s*<img[^>]*?src="([^"]*)"[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/g;
    const items = [];
    const seen = new Set();
    let match;
    while ((match = re.exec(html))) {
      const slug = this._slugOf(match[1]);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      items.push(this._brief(slug, cleanText(match[3]), match[2] || null));
    }
    // Repli sur le catalogue filtré si la recherche rapide ne renvoie rien.
    if (!items.length) {
      const filtered = await request(`${BASE}/catalogue/?search=${encodeURIComponent(q)}`).catch(() => "");
      for (const m of filtered.matchAll(this._cardRegex())) {
        const slug = this._slugOf(m[1]);
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        items.push(this._brief(slug, cleanText(m[4] || m[2]), m[3] || null));
      }
    }
    return items;
  }

  // Parcourt le catalogue complet du site.
  async _browse() {
    const html = await request(`${BASE}/catalogue/`);
    const items = [];
    const seen = new Set();
    for (const m of html.matchAll(this._cardRegex())) {
      const slug = this._slugOf(m[1]);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      items.push(this._brief(slug, cleanText(m[4] || m[2]), m[3] || null));
    }
    return items;
  }

  // Motif des cartes du catalogue (nouveau design anime-sama.tv).
  _cardRegex() {
    return /<div class="as-carte as-carte-oeuvre"\s+data-url="([^"]+)"[^>]*data-nom="([^"]*)"[\s\S]*?<img[^>]*?src="([^"]*)"[\s\S]*?<h3[^>]*class="as-carte-titre"[^>]*>([\s\S]*?)<\/h3>/g;
  }

  // Extrait le slug depuis un lien de catalogue.
  _slugOf(href) {
    const m = /\/catalogue\/([^/?"']+)/.exec(String(href || ""));
    return m ? m[1].replace(/\/+$/, "") : null;
  }

  // Résout et proxifie une couverture Anime-Sama (URL relative ou absolue).
  _cover(raw) {
    const value = String(raw || "").trim();
    if (!value) return null;
    try {
      return images.proxied(new URL(value, BASE).toString());
    } catch {
      return null;
    }
  }

  // Construit une fiche résumé à partir de données brutes.
  _brief(slug, title, cover) {
    return {
      id: slug,
      title: title || slug.replace(/-/g, " "),
      author: null,
      cover: this._cover(cover),
      status: null,
      genre: "",
      tags: [],
      rating: null,
      popularity: null,
      year: null,
      chapterCount: null,
      mediaType: "anime",
      sourceId: this.id,
      sourceName: this.name,
    };
  }

  // ---- Fiche anime --------------------------------------------------------

  // Récupère les informations détaillées d'un anime.
  async getMangaInfo(mangaId) {
    const slug = this._slugOf(`/catalogue/${mangaId}`);
    if (!slug) throw httpError(404, "Anime introuvable");
    const html = await request(`${BASE}/catalogue/${slug}/`);

    const title = cleanText((/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html) || [])[1]) || slug.replace(/-/g, " ");
    const altTitle = cleanText((/<h2[^>]*id="titreAlter"[^>]*>([\s\S]*?)<\/h2>/.exec(html) || [])[1]);
    const description =
      (/(?:<meta\s+name="description"\s+content="([^"]*)")/i.exec(html) || [])[1] ||
      (/(?:<meta\s+content="([^"]*)"\s+name="description")/i.exec(html) || [])[1] ||
      "";
    const cover =
      (/(?:<meta\s+property="og:image"\s+content="([^"]*)")/i.exec(html) || [])[1] ||
      (/(?:<meta\s+content="([^"]*)"\s+property="og:image")/i.exec(html) || [])[1] ||
      null;

    const genres = [...html.matchAll(/<span class="genre-pill">([^<]*)<\/span>/g)]
      .map((m) => cleanText(m[1]))
      .filter(Boolean);

    const seasons = this._seasons(html);
    if (!seasons.length) throw httpError(404, "Aucune saison trouvée sur Anime-Sama");

    const langs = await this._availableLangs(slug, seasons[0].dir, seasons[0].lang);
    const chapters = await this._buildChapters(slug, seasons, langs);

    return {
      id: slug,
      title,
      author: altTitle || null,
      description: cleanText(description),
      cover: this._cover(cover),
      status: null,
      genre: genres[0] || "",
      tags: genres,
      rating: null,
      popularity: null,
      year: null,
      chapterCount: chapters.length,
      chapters,
      mediaType: "anime",
      sourceId: this.id,
      sourceName: this.name,
    };
  }

  // Analyse les panneaux de saisons dans le HTML.
  _seasons(html) {
    const seasons = [];
    const seen = new Set();
    const re = /panneauAnime\(\s*"([^"]*)"\s*,\s*"([^"]*)"\s*\)/g;
    let match;
    while ((match = re.exec(html))) {
      const name = cleanText(match[1]);
      const path = match[2].trim().replace(/^\/+|\/+$/g, "");
      if (!name || name === "nom" || !path || path === "url") continue;
      const parts = path.split("/");
      const lang = parts.pop();
      const dir = parts.join("/");
      if (!dir || !lang) continue;
      const key = `${dir}/${lang}`;
      if (seen.has(key)) continue;
      seen.add(key);
      seasons.push({ name, dir, lang });
    }
    return seasons;
  }

  /** Langues réellement disponibles pour une saison (sonde la page de saison). */
  async _availableLangs(slug, dir, defaultLang) {
    const candidates = [...new Set([defaultLang, "vf", "vostfr", "vqc", "vo"])];
    const checks = await mapLimit(candidates, 5, async (lang) => {
      const page = await this._seasonPage(slug, dir, lang).catch(() => null);
      return page && page.arrays.length ? lang : null;
    });
    const langs = checks.filter(Boolean);
    langs.sort((a, b) => rank(a) - rank(b));
    return langs.length ? langs : [defaultLang];
  }

  // Charge et analyse la page d'une combinaison saison/langue (avec cache court).
  async _seasonPage(slug, dir, lang) {
    const key = `${slug}/${dir}/${lang}`;
    const hit = this._seasonCache.get(key);
    if (hit && Date.now() - hit.at < SEASON_TTL) return hit;

    const url = `${BASE}/catalogue/${slug}/${dir}/${lang}/`;
    const html = await request(url, { allow404: true });
    if (!html) throw httpError(404, "Page de saison introuvable");
    const page = parseSeason(html);
    if (!page.arrays.length) throw httpError(404, "Aucun épisode pour cette saison");
    const entry = {
      ...page,
      at: Date.now(),
      reload: async () => {
        this._seasonCache.delete(key);
        return this._seasonPage(slug, dir, lang);
      },
    };
    this._seasonCache.set(key, entry);
    return entry;
  }

  // Construit tous les épisodes de toutes les saisons (sans résoudre les vidéos).
  async _buildChapters(slug, seasons, langs) {
    const multiLang = langs.length > 1;
    const perSeason = await mapLimit(seasons, 4, async (season) => {
      const byLang = await mapLimit(langs, 3, async (lang) => {
        const page = await this._seasonPage(slug, season.dir, lang).catch(() => null);
        if (!page || !page.arrays.length) return { lang, arrays: null, meta: {} };
        return { lang, arrays: page.arrays, meta: page.meta };
      });
      return { season, byLang: byLang.filter((b) => b.arrays) };
    });

    const chapters = [];
    let order = 0;
    for (const { season, byLang } of perSeason) {
      const base = seasonStart(season.name);
      for (const { lang, arrays, meta } of byLang) {
        const count = Math.max(...arrays.map((a) => a.length), 0);
        const label = LANG_LABEL[lang] || lang.toUpperCase();
        for (let i = 0; i < count; i++) {
          const candidates = preferredPlayers(arrays, i, meta).filter((p) => !p.dead);
          // Les URLs « lien:<id> » sont résolues à l'ouverture de l'épisode,
          // pas ici : évite des centaines d'appels à /api/lien.php par fiche.
          const direct = candidates.find((p) => !p.url.startsWith("lien:"));
          if (!direct && !candidates.length) continue;
          order += 1;
          chapters.push({
            id: `${season.dir}~${lang}~${i + 1}`,
            title: `${season.name} · Épisode ${base + i}`,
            order,
            group: multiLang ? label : null,
            externalUrl: direct ? direct.url : null,
            pages: 0,
          });
        }
      }
    }
    return chapters;
  }

  // ---- Lecture ------------------------------------------------------------

  // Récupère les lecteurs d'un épisode donné, résolus en URLs incrustables.
  async getChapterPages(mangaId, chapterId) {
    const parts = String(chapterId || "").split("~");
    if (parts.length !== 3) throw httpError(404, "Épisode introuvable");
    const [dir, lang, num] = parts;
    const index = Number(num) - 1;
    if (!dir || !lang || !Number.isInteger(index) || index < 0) {
      throw httpError(404, "Épisode introuvable");
    }

    const page = await this._seasonPage(String(mangaId), dir, lang).catch(() => null);
    if (!page) throw httpError(404, "Lecteur introuvable pour cet épisode");
    const seasonUrl = `${BASE}/catalogue/${mangaId}/${dir}/${lang}/`;
    const candidates = preferredPlayers(page.arrays, index, page.meta)
      .filter((p) => !p.dead)
      .slice(0, 5);

    // Résout jusqu'à 5 lecteurs en parallèle (le plus fiable en premier).
    const resolved = await mapLimit(candidates, 5, async (p) => {
      const url = await resolveLink(p.url, page, seasonUrl).catch(() => null);
      return url ? { label: p.label, url } : null;
    });
    const players = resolved.filter(Boolean);
    if (!players.length) throw httpError(404, "Lecteur introuvable pour cet épisode");

    return {
      id: chapterId,
      title: null,
      order: null,
      pages: [],
      pagesLow: [],
      externalUrl: players[0].url,
      players,
    };
  }
}

// Exporte la classe pour le chargeur de sources.
module.exports = AnimesamaSource;
