// Active le mode strict de JavaScript.
"use strict";

// Importe le framework Express.
const express = require("express");
// Importe le module système de fichiers.
const fs = require("fs");
// Importe le module de gestion des chemins.
const path = require("path");

// Importe le registre des extensions/sources.
const registry = require("../extension/registry");
// Importe les fonctions de téléchargement et de création CBZ.
const { downloadChapter, buildCbz } = require("../extension/cbz");
// Importe l'utilitaire de proxy d'images.
const images = require("../extension/images");
// Importe les utilitaires slugify et httpError.
const { slugify, httpError } = require("../extension/utils");
// Importe la base de données légère.
const db = require("../data/db");
// Importe le cache applicatif.
const cache = require("./cache");
// Importe la gestion des tâches asynchrones.
const jobs = require("./jobs");
const crypto = require("crypto");
const packageInfo = require("../package.json");

// Cache "stale-while-revalidate" pour les recherches (les sources distantes sont lentes).
const SEARCH_FRESH_MS = 90_000;
const SEARCH_STALE_MS = 10 * 60_000;
const SEARCH_ERROR_MS = 60_000; // évite de relancer une source en panne à chaque requête
const SEARCH_FAST_MS = 1_500;   // borne avant de répondre : les sources lentes finissent en fond

// Crée le routeur Express de ce module.
const router = express.Router();

// Définit la racine du projet.
const ROOT = path.join(__dirname, "..");
// Détermine le dossier des téléchargements (CBZ).
const DOWNLOADS_DIR = process.env.OPTIMANGA_DOWNLOADS_DIR || process.env.NOVELHUB_DOWNLOADS_DIR || path.join(ROOT, "downloads");
const IMAGE_CACHE_DIR = path.join(DOWNLOADS_DIR, ".img-cache");
// Liste des clés d'état utilisateur autorisées.
const STATE_KEYS = ["favorites", "history", "progress", "collections"];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Déclare la fonction qui garantit l'existence du dossier de téléchargements.
function ensureDownloadsDir() {
  if (!fs.existsSync(DOWNLOADS_DIR)) fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}
function ensureImageCacheDir() {
  if (!fs.existsSync(IMAGE_CACHE_DIR)) fs.mkdirSync(IMAGE_CACHE_DIR, { recursive: true });
}

const metrics = { startedAt: Date.now(), requests: 0, errors: 0, byRoute: {}, bySource: {} };
function observeMetric(bucket, key, ms, ok) {
  if (!key) return;
  const store = metrics[bucket];
  const item = store[key] || (store[key] = { count: 0, errors: 0, avgMs: 0, maxMs: 0, lastMs: 0 });
  item.count += 1;
  if (!ok) item.errors += 1;
  item.lastMs = ms;
  item.maxMs = Math.max(item.maxMs, ms);
  item.avgMs = Math.round(item.avgMs + (ms - item.avgMs) / item.count);
}
async function timed(bucket, key, fn) {
  const t0 = Date.now();
  try {
    const v = await fn();
    observeMetric(bucket, key, Date.now() - t0, true);
    return v;
  } catch (err) {
    observeMetric(bucket, key, Date.now() - t0, false);
    throw err;
  }
}
router.use((req, res, next) => {
  const t0 = Date.now();
  metrics.requests += 1;
  res.on("finish", () => {
    const key = `${req.method} ${(req.route && req.route.path) || req.path || "unknown"}`;
    observeMetric("byRoute", key, Date.now() - t0, res.statusCode < 500);
    if (res.statusCode >= 500) metrics.errors += 1;
  });
  next();
});

// Déclare une borne de temps pour qu'une source bloquée ne gèle pas l'API.
function withTimeout(promise, ms, label) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(httpError(504, `${label} : délai dépassé`)), ms);
  });
  return Promise.race([Promise.resolve(promise), limit]).finally(() => clearTimeout(timer));
// Ferme la fonction.
}

// Laisse plus de temps à MangaDex (throttle + retry interne) qu'aux sources légères.
function sourceTimeout(source) {
  const id = String(source?.id || "");
  // Anime-Sama charge plusieurs pages de saison par fiche : marge plus large.
  if (id === "animesama") return 15_000;
  return id.startsWith("mangadex") ? 10_000 : 6_000;
// Ferme la fonction.
}

// Déclare la fonction de recherche sur une source, avec cache stale-while-revalidate.
// `fast` borne l'attente sur un catalogue multi-sources : la source lente continue
// en arrière-plan et alimente le cache pour les requêtes suivantes.
async function searchSource(source, query, options, { fast = false } = {}) {
  const key = `s:${source.id}:${query}:${options.genre}:${options.status}:${options.sort}:${options.limit}:${options.offset}`;
  const hit = cache.entry(key);
  const now = Date.now();
  // Valeur fraîche : retour immédiat
  if (hit && hit.expires > now) {
    if (hit.error) throw hit.error;
    return hit.value;
  }
  // Valeur périmée : on l'affiche tout de suite et on rafraîchit en fond
  if (hit && !hit.error && hit.staleUntil > now) {
    fetchFresh().catch(() => {});
    return hit.value;
  }

  // Cache froid : une seule requête amont par clé, avec mise en cache des succès et des erreurs
  const p = fetchFresh();
  if (!fast) return p;
  try {
    return await withTimeout(p, SEARCH_FAST_MS, source.name);
  } catch (err) {
    // Source trop lente : ignorée dans cette réponse, mais son chargement se poursuit en fond
    if (err.status === 504) return null;
    throw err;
  }

  function fetchFresh() {
    return cache.dedupe(key, () =>
      timed("bySource", source.id, () =>
        withTimeout(Promise.resolve(source.search(query, options)), sourceTimeout(source), source.name)
      )
        .then((value) => cache.set(key, value, SEARCH_FRESH_MS, SEARCH_STALE_MS))
        .catch((err) => { cache.setError(key, err, SEARCH_ERROR_MS); throw err; })
    );
  }
}

// Récupère un aperçu d'un manga depuis les résultats de recherche déjà en cache,
// pour afficher la fiche immédiatement pendant que la source charge les chapitres.
function summaryFromSearch(source, mangaId) {
  return cache.find(`s:${source.id}:`, (value) => {
    const list = Array.isArray(value) ? value : value && Array.isArray(value.results) ? value.results : [];
    return list.find((m) => String(m?.id) === String(mangaId)) || null;
  });
}

// Déclare la fonction de récupération des infos manga, avec cache.
function mangaInfo(source, mangaId) {
  // Frais 5 min, périmé réutilisable 30 min, erreur courte (5 s) pour ne pas bloquer un retry.
  return cache.staleWrap(
    `i:${source.id}:${mangaId}`,
    300_000,
    30 * 60_000,
    () => withTimeout(Promise.resolve(source.getMangaInfo(mangaId)), sourceTimeout(source), source.name),
    5_000
  );
// Ferme la fonction.
}

// Déclare la fonction de récupération des pages d'un chapitre, avec cache.
function chapterPages(source, mangaId, chapterId) {
  // Met en cache les pages du chapitre 8 minutes (les URL signées MangaDex expirent à 15 min),
  // et reste utilisable jusqu'à 30 min en stale-while-revalidate.
  return cache.staleWrap(
    `c:${source.id}:${mangaId}:${chapterId}`,
    480_000,
    30 * 60_000,
    () => withTimeout(Promise.resolve(source.getChapterPages(mangaId, chapterId)), sourceTimeout(source), source.name),
    30_000
  );
// Ferme la fonction.
}

/** Uniformise le retour d'un search : { results, total }. */
// Déclare la fonction qui uniformise le retour d'une recherche.
function normalizeSearch(out, fallbackTotal) {
  // Uniformise les résultats en un tableau.
  const results = Array.isArray(out) ? out : out && Array.isArray(out.results) ? out.results : [];
  // Uniformise la valeur totale de résultats.
  const total = out && Number.isFinite(out.total) ? Number(out.total) : fallbackTotal;
  // Renvoie un couple résultats/total uniformisé.
  return { results, total };
// Ferme la fonction.
}

// Déclare la fonction qui récupère tous les mangas de toutes les sources.
async function allMangas() {
  // Stale-while-revalidate : statistics instantanées dès que le catalogue a été chargé une fois.
  // Partage le cache de recherche avec /search pour ne pas interroger deux fois les sources.
  return cache.staleWrap("all:mangas", 60_000, 10 * 60_000, async () => {
    // Lance les recherches de toutes les sources en parallèle.
    const perSource = await Promise.allSettled(
      registry.enabled().map(async (s) => {
        // Interroge la source sans filtre (catalogue complet), sans bloquer sur les sources lentes.
        const out = await searchSource(s, "", { genre: "all", status: "all", sort: "relevance", limit: 100, offset: 0 }, { fast: true });
        // Normalise et annote chaque résultat avec l'identifiant de sa source.
        return out ? normalizeSearch(out, 0).results.map((n) => ({ sourceId: s.id, sourceName: s.name, ...n })) : [];
      })
    );
    // Aplatit les listes de résultats de toutes les sources.
    return perSource.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  }, 30_000);
// Ferme la fonction.
}

// ---------------------------------------------------------------------------
// Proxy d'images (CDN exigeant un Referer émis par leur domaine)
// ---------------------------------------------------------------------------

// En-tête de cache des images proxifiées (1 semaine).
const IMAGE_CACHE_CONTROL = "public, max-age=604800, immutable";
// Nombre maximum de téléchargements d'images simultanés.
const IMAGE_MAX_CONCURRENT = 12;
// Nombre maximum d'entrées dans le cache d'images.
const IMAGE_MAX_ENTRIES = 120;
// Taille maximale totale du cache d'images (64 Mo).
const IMAGE_MAX_BYTES = 64 * 1024 * 1024;
// Taille maximale d'une image proxifiée (15 Mo).
const IMAGE_MAX_SIZE = 15 * 1024 * 1024;

// Cache mémoire des images (clé : URL).
const imageCache = new Map(); // url -> { buf, type, bytes }
// Compteur d'octets actuellement en cache.
let imageCacheBytes = 0;
// Compteur de téléchargements d'images en cours.
let imageActive = 0;
// File d'attente des requêtes d'images en attente.
const imageWaiters = [];

// Déclare la fonction qui insère une image dans le cache.
function imageCachePut(url, entry) {
  // Ignore la mise en cache d'une image trop grande.
  if (entry.bytes > IMAGE_MAX_BYTES) return;
  // Retire l'ancienne position de l'image dans le cache.
  imageCache.delete(url);
  // Insère la nouvelle image dans le cache.
  imageCache.set(url, entry);
  // Ajoute la taille de l'image au compteur du cache.
  imageCacheBytes += entry.bytes;
  // Évince les entrées jusqu'à respecter les limites.
  while (imageCache.size > IMAGE_MAX_ENTRIES || imageCacheBytes > IMAGE_MAX_BYTES) {
    // Récupère la plus ancienne entrée du cache pour l'évincer.
    const oldest = imageCache.keys().next().value;
    // Retire la taille de l'entrée évincée du compteur.
    imageCacheBytes -= imageCache.get(oldest).bytes;
    // Supprime l'entrée évincée du cache.
    imageCache.delete(oldest);
  // Ferme la boucle while.
  }
// Ferme la fonction.
}

// Déclare la fonction qui réserve un emplacement de téléchargement d'image.
function acquireImageSlot() {
  // Vérifie qu'un emplacement d'image est disponible.
  if (imageActive < IMAGE_MAX_CONCURRENT) {
    // Réserve un emplacement d'image.
    imageActive++;
    // Autorise immédiatement la poursuite.
    return Promise.resolve();
  // Ferme le bloc conditionnel if.
  }
  // Met la requête en file d'attente.
  return new Promise((resolve) => imageWaiters.push(resolve));
// Ferme la fonction.
}

// Déclare la fonction qui libère un emplacement de téléchargement d'image.
function releaseImageSlot() {
  // Retire le premier emplacement en attente.
  const next = imageWaiters.shift();
  // Réveille la prochaine requête d'image en attente.
  if (next) next();
  // Sinon décrémente le compteur d'images actives.
  else imageActive--;
// Ferme la fonction.
}

// Définit la route GET /image qui proxifie les images.
router.get("/image", async (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Résout l'URL de l'image demandée.
    const url = images.resolve(String(req.query.url || ""));
    // Refuse une URL d'image non autorisée.
    if (!images.isProxiable(url)) throw httpError(400, "URL d'image non autorisée");

    const auth = req.originalUrl || "";
    const cacheKey = `${url}|${images.vwtOf(auth) || ""}|${images.kOf(auth) || ""}`;
    // Cherche l'image dans le cache mémoire.
    const hit = imageCache.get(cacheKey);
    if (hit) {
      imageCache.delete(cacheKey);
      imageCache.set(cacheKey, hit);
      res.set("Content-Type", hit.type).set("Cache-Control", IMAGE_CACHE_CONTROL).send(hit.buf);
      return;
    }

    // Cache disque (accélère les rechargements / redémarrages).
    ensureImageCacheDir();
    const diskName = crypto.createHash("sha1").update(cacheKey).digest("hex");
    const diskPath = path.join(IMAGE_CACHE_DIR, diskName);
    const metaPath = diskPath + ".json";
    if (fs.existsSync(diskPath) && fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        const buf = fs.readFileSync(diskPath);
        if (buf.length) {
          imageCachePut(cacheKey, { buf, type: meta.type || "image/jpeg", bytes: buf.length });
          res.set("Content-Type", meta.type || "image/jpeg").set("Cache-Control", IMAGE_CACHE_CONTROL).send(buf);
          return;
        }
      } catch {}
    }

    // Attend un emplacement de téléchargement d'image.
    await acquireImageSlot();
    // Ouvre un nouveau bloc de code.
    try {
      // Crée un contrôleur d'annulation pour la requête amont.
      const ctrl = new AbortController();
      // Programme l'abandon de la requête après 20 secondes.
      const timer = setTimeout(() => ctrl.abort(), 20_000);
      // Variable destinée à la réponse HTTP amont.
      let upstream;
      // Ouvre un nouveau bloc de code.
      try {
        // Télécharge l'image depuis l'URL amont.
        upstream = await fetch(url, { signal: ctrl.signal, headers: images.headersFor(req.originalUrl || url) });
      // Ferme le bloc try puis ouvre le bloc finally.
      } finally {
        // Annule le minuteur d'abandon.
        clearTimeout(timer);
      // Ferme le bloc finally.
      }
      // Vérifie que la réponse amont est valide.
      if (!upstream.ok) throw httpError(502, `Image indisponible (${upstream.status})`);
      // Détermine le type MIME de l'image.
      const type = (upstream.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
      // Refuse une réponse HTML (page d'erreur) qui casserait le rendu côté client.
      if (!type.startsWith("image/")) throw httpError(502, "Réponse image invalide");

      // Décode ou retraite l'image reçue.
      const buf = images.decodePage(Buffer.from(await upstream.arrayBuffer()), images.kOf(auth));
      // Rejette une image trop volumineuse.
      if (buf.length > IMAGE_MAX_SIZE) throw httpError(502, "Image trop volumineuse");
      // Place l'image téléchargée dans le cache (mémoire + disque).
      imageCachePut(cacheKey, { buf, type, bytes: buf.length });
      try {
        ensureImageCacheDir();
        const diskName = crypto.createHash("sha1").update(cacheKey).digest("hex");
        fs.writeFileSync(path.join(IMAGE_CACHE_DIR, diskName), buf);
        fs.writeFileSync(path.join(IMAGE_CACHE_DIR, diskName + ".json"), JSON.stringify({ type, ts: Date.now() }));
      } catch {}
      // Renseigne les en-têtes puis renvoie l'image.
      res.set("Content-Type", type).set("Cache-Control", IMAGE_CACHE_CONTROL).send(buf);
    // Ferme le bloc try puis ouvre le bloc finally.
    } finally {
      // Libère l'emplacement d'image utilisé.
      releaseImageSlot();
    // Ferme le bloc finally.
    }
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// ---------------------------------------------------------------------------
// Santé / statistiques
// ---------------------------------------------------------------------------

router.get("/health", (req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    time: new Date().toISOString(),
    version: packageInfo.version,
    node: process.version,
  });
});

router.get("/metrics", (req, res) => {
  res.json({
    uptime: process.uptime(),
    requests: metrics.requests,
    errors: metrics.errors,
    byRoute: metrics.byRoute,
    bySource: metrics.bySource,
    cache: cache.stats(),
    jobs: jobs.list().slice(0, 10),
  });
});

router.get("/jobs", (req, res) => {
  res.json({ jobs: jobs.list() });
});

router.post("/jobs/:id/cancel", (req, res, next) => {
  try {
    const job = jobs.cancel(req.params.id);
    if (!job) throw httpError(404, "Tâche introuvable");
    res.json(job);
  } catch (err) { next(err); }
});

// Nouveautés pour les favoris (compare le nombre de chapitres connus).
router.get("/updates", async (req, res, next) => {
  try {
    const favorites = Array.isArray(db.get("favorites")) ? db.get("favorites") : [];
    const limit = Math.min(30, Math.max(1, Number(req.query.limit) || 12));
    const targets = favorites.slice(0, limit);
    // La clé inclut les compteurs vus : marquer une nouveauté comme lue invalide le résultat.
    const signature = targets.map((f) => `${f.sourceId}:${f.mangaId}:${f?.seenChapterCount ?? f?.chapterCount ?? 0}`).join("|");
    const result = await cache.staleWrap(`updates:${limit}:${signature}`, 60_000, 10 * 60_000, async () => {
      const checks = await Promise.allSettled(targets.map(async (fav) => {
        const source = registry.get(String(fav.sourceId));
        const info = await mangaInfo(source, fav.mangaId);
        const latest = Number(info?.chapterCount || (info?.chapters || []).length || 0);
        const seen = Number(fav?.seenChapterCount ?? fav?.chapterCount ?? 0);
        return {
          sourceId: fav.sourceId,
          mangaId: fav.mangaId,
          title: info?.title || fav.title,
          cover: info?.cover || fav.cover,
          latestChapterCount: latest,
          seenChapterCount: seen,
          hasUpdate: latest > seen,
          delta: Math.max(0, latest - seen),
        };
      }));
      const updates = checks
        .filter((r) => r.status === "fulfilled")
        .map((r) => r.value)
        .filter((u) => u.hasUpdate)
        .sort((a,b) => b.delta - a.delta);
      return { count: updates.length, updates };
    }, 30_000);
    res.json(result);
  } catch (err) { next(err); }
});

// Définit la route GET /stats des statistiques.
// Les compteurs locaux sont toujours instantanés ; les totaux du catalogue viennent
// du cache partagé avec /search, et sont réchauffés en arrière-plan si absents.
router.get("/stats", async (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Récupère les données de progression.
    const progress = db.get("progress") || {};
    // Compteur du nombre de chapitres lus.
    let readChapters = 0;
    // Parcourt chaque entrée de progression.
    for (const entry of Object.values(progress)) {
      // Additionne les chapitres lus.
      readChapters += (entry.read || []).length;
    // Ferme la boucle for.
    }
    // Lit le catalogue depuis le cache (sans attendre les sources lentes).
    const hit = cache.entry("all:mangas");
    const warming = !hit || (!hit.error && hit.value === undefined);
    // Réchauffe le catalogue en arrière-plan pour les prochaines requêtes.
    if (warming) allMangas().catch(() => {});
    const mangas = !warming && !hit.error ? hit.value : [];
    // Calcule le nombre total de chapitres.
    const chapters = mangas.reduce((sum, n) => sum + (n.chapterCount || 0), 0);
    // Compte les favoris.
    const favorites = (db.get("favorites") || []).length;
    // Compte les entrées de la bibliothèque.
    const library = (db.get("library") || []).length;
    // Renvoie un objet JSON en réponse.
    res.json({
      // Nombre de sources activées.
      sources: registry.enabled().length,
      // Nombre total de mangas.
      mangas: mangas.length,
      // Nombre total de chapitres.
      chapters,
      // Nombre de favoris.
      favorites,
      // Nombre d'entrées de bibliothèque.
      library,
      // Nombre de chapitres lus.
      readChapters,
      // Nombre de téléchargements effectués.
      downloads: db.get("stats").downloads || 0,
      // Indique que les totaux du catalogue seront affinés au prochain appel.
      warming,
    // Ferme le bloc (callback) et l'appel associé.
    });
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// ---------------------------------------------------------------------------
// Extensions (découverte automatique : scan de extension/sources/*.js)
// ---------------------------------------------------------------------------

// Définit la route GET /extensions listant les extensions.
router.get("/extensions", (req, res) => {
  // Renvoie la liste des extensions installées.
  res.json({ installed: registry.list() });
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// Définit la route PATCH /extensions/:id pour activer/désactiver une extension.
router.patch("/extensions/:id", (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Extrait le drapeau enabled du corps.
    const { enabled } = req.body || {};
    // Valide que enabled est un booléen.
    if (typeof enabled !== "boolean") throw httpError(400, "Champ « enabled » attendu (booléen)");
    // Active ou désactive l'extension demandée.
    const ext = registry.setEnabled(req.params.id, enabled);
    // Vide le cache applicatif.
    cache.clear();
    // Renvoie l'extension mise à jour.
    res.json(ext);
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// Définit la route GET /genres listant les genres (cache mémoire, invalidé au changement d'extension).
router.get("/genres", async (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Renvoie les genres disponibles.
    res.json(await cache.staleWrap("genres", 10 * 60_000, 60 * 60_000, () => registry.genres(), 30_000));
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// ---------------------------------------------------------------------------
// Recherche / catalogue
// ---------------------------------------------------------------------------

// Définit la route GET /search de recherche.
router.get("/search", async (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Extrait les paramètres de recherche de la requête.
    const { q = "", source = "all", genre = "all", status = "all", sort = "relevance" } = req.query;
    // Borne la limite de résultats entre 1 et 100.
    const parsedLimit = Number(req.query.limit);
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(100, Math.max(1, Math.floor(parsedLimit)))
      : 24;
    // Calcule le décalage de pagination.
    const parsedOffset = Number(req.query.offset);
    const offset = Number.isFinite(parsedOffset) ? Math.max(0, Math.floor(parsedOffset)) : 0;
    // Regroupe les options de recherche.
    const options = { genre, status, sort, limit, offset };
    // Liste des critères de tri autorisés.
    const allowedSorts = ["relevance", "popularity", "rating", "recent", "chapters", "title"];
    // Rejette un critère de tri non autorisé.
    if (!allowedSorts.includes(sort)) throw httpError(400, "Tri invalide");

    // Variable destinée aux résultats de recherche.
    let results;
    // Variable destinée au total de résultats.
    let total;
    // Indique si la source gère la pagination.
    let paginated = false;
    // Indique si certaines sources sont encore en cours de chargement en arrière-plan.
    let partial = false;
    // Détaille les sources réussies, indisponibles ou sans résultat.
    let sourceStatus = [];

    // Cas d'une recherche sur toutes les sources.
    if (source === "all") {
      // Récupère les sources actuellement activées.
      const sources = registry.enabled();
      // Une seule source active => on délègue (permet la pagination du catalogue).
      // Si une seule source est active, elle gère la pagination.
      if (sources.length === 1) {
        // Lance la recherche sur l'unique source.
        const out = await searchSource(sources[0], String(q), options);
        // Normalise le résultat brut de recherche.
        const norm = normalizeSearch(out, 0);
        // Affecte la liste des résultats normalisés.
        results = norm.results;
        // Affecte le total normalisé.
        total = norm.total;
        // Indique que la pagination est prise en charge.
        paginated = true;
      // Ferme le bloc conditionnel if puis ouvre le bloc else.
      } else {
        // Interroge assez de résultats par source pour pouvoir paginer l'agrégat côté serveur.
        // Mode « fast » : une source lente ne bloque pas le rendu, elle continue en arrière-plan
        // et son résultat sera disponible immédiatement pour la requête suivante.
        const perSourceLimit = 100;
        const perSource = await Promise.allSettled(
          sources.map((s) =>
            searchSource(s, String(q), { ...options, limit: perSourceLimit, offset: 0 }, { fast: true })
              .then((value) => {
                if (value === null) partial = true;
                return { source: s, value };
              })
          )
        );
        sourceStatus = perSource.map((r, index) => {
          if (r.status === "rejected") {
            return { id: sources[index].id, name: sources[index].name, status: "unavailable", error: r.reason?.message || "Indisponible" };
          }
          if (!r.value.value) {
            return { id: r.value.source.id, name: r.value.source.name, status: "pending" };
          }
          const normalized = normalizeSearch(r.value.value, 0);
          return {
            id: r.value.source.id,
            name: r.value.source.name,
            status: normalized.results.length ? "available" : "empty",
          };
        });
        if (sourceStatus.some((entry) => entry.status === "pending" || entry.status === "unavailable")) partial = true;
        // Concatène les résultats de toutes les sources, annotés de leur origine.
        const candidates = perSource.flatMap((r) =>
          r.status === "fulfilled" && r.value.value
            ? normalizeSearch(r.value.value, 0).results.map((m) => ({
                ...m,
                sourceId: m.sourceId || r.value.source.id,
                sourceName: m.sourceName || r.value.source.name,
              }))
            : []
        );
        // Supprime les doublons (variantes MangaDex FR/EN incluses).
        const seen = new Set();
        const merged = candidates.filter((m) => {
          const key = `${String(m.title || "").toLowerCase().trim()}|${String(m.author || "").toLowerCase().trim()}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        // Table des fonctions de tri selon le critère demandé.
        const sorters = {
          relevance: (a, b) => (b.popularity || 0) - (a.popularity || 0),
          popularity: (a, b) => (b.popularity || 0) - (a.popularity || 0),
          rating: (a, b) => (b.rating || 0) - (a.rating || 0),
          recent: (a, b) => (b.year || 0) - (a.year || 0),
          chapters: (a, b) => (b.chapterCount || 0) - (a.chapterCount || 0),
          title: (a, b) => a.title.localeCompare(b.title, "fr"),
        };
        // Applique le tri puis ne renvoie que la page demandée.
        merged.sort(sorters[sort]);
        total = merged.length;
        results = merged.slice(offset, offset + limit);
        paginated = true;
      // Ferme le bloc else.
      }
    // Ferme le bloc conditionnel if puis ouvre le bloc else.
    } else {
      // Récupère la source désignée par le paramètre.
      const src = registry.get(String(source));
      // Lance la recherche sur la source désignée.
      const out = await searchSource(src, String(q), options);
      // Normalise le résultat brut de recherche.
      const norm = normalizeSearch(out, 0);
      // Affecte la liste des résultats normalisés.
      results = norm.results;
      // Affecte le total normalisé.
      total = norm.total;
      // Indique que la pagination est prise en charge.
      paginated = true;
    // Ferme le bloc else.
    }

    // Renvoie un objet JSON en réponse.
    res.json({ count: results.length, total, paginated, partial, sourceStatus, results });
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// ---------------------------------------------------------------------------
// Lecture
// ---------------------------------------------------------------------------

// Définit la route GET donnant les infos d'un manga.
router.get("/sources/:sourceId/mangas/:mangaId", async (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Récupère la source indiquée dans l'URL.
    const source = registry.get(req.params.sourceId);
    // Aperçu instantané issu du cache de recherche (fiche complète chargée ensuite par le client).
    if (String(req.query.summary || "") === "1") {
      const hit = cache.entry(`i:${source.id}:${req.params.mangaId}`);
      if (hit && !hit.error && hit.expires > Date.now()) return res.json(hit.value);
      const summary = summaryFromSearch(source, req.params.mangaId);
      return res.json(summary ? { ...summary, sourceId: source.id, sourceName: source.name, summary: true } : null);
    }
    // Renvoie les infos du manga demandé.
    res.json(await mangaInfo(source, req.params.mangaId));
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// Définit la route GET donnant les pages d'un chapitre.
router.get("/sources/:sourceId/mangas/:mangaId/chapters/:chapterId", async (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Récupère la source indiquée dans l'URL.
    const source = registry.get(req.params.sourceId);
    // Extrait les identifiants manga et chapitre de l'URL.
    const { mangaId, chapterId } = req.params;
    // Une image périmée peut nécessiter de nouvelles URL de pages.
    if (String(req.query.refresh || "") === "1") cache.clear(`c:${source.id}:${mangaId}:${chapterId}`);
    // Variable destinée à contenir le chapitre récupéré.
    let chapter;
    // Ouvre un nouveau bloc de code.
    try {
      // Récupère les pages du chapitre (avec cache).
      chapter = await chapterPages(source, mangaId, chapterId);
    // Ferme le bloc try puis ouvre le bloc catch (erreur).
    } catch (err) {
      // Chapitre non hébergé (lecture chez l'éditeur) : on renvoie les
      // métadonnées (externalUrl) pour l'affichage embarqué dans le lecteur.
      // Ne traite que les chapitres absents (404).
      if (err.status !== 404) throw err;
      // Récupère les métadonnées du manga.
      const info = await mangaInfo(source, mangaId);
      // Cherche les métadonnées du chapitre dans la fiche manga.
      const meta = (info.chapters || []).find((c) => c.id === chapterId);
      // Propage l'erreur si le chapitre est introuvable.
      if (!meta) throw err;
      // Construit une fiche minimale pour un chapitre hébergé en externe.
      chapter = {
        // Définit la propriété « id » de l'objet.
        id: chapterId,
        // Définit la propriété « title » de l'objet.
        title: meta.title || null,
        // Définit la propriété « order » de l'objet.
        order: meta.order ?? null,
        // Définit la propriété « pages » de l'objet.
        pages: [],
        // Définit la propriété « pagesLow » de l'objet.
        pagesLow: [],
        // Définit la propriété « externalUrl » de l'objet.
        externalUrl: meta.externalUrl || null,
      // Ferme le bloc (objet ou littéral).
      };
    // Ferme le bloc catch.
    }
    // Complète le titre / l'ordre depuis la fiche (mis en cache par le lecteur).
    // Ouvre un nouveau bloc de code.
    try {
      // Récupère les métadonnées du manga.
      const info = await mangaInfo(source, mangaId);
      // Cherche les métadonnées du chapitre dans la fiche manga.
      const meta = (info.chapters || []).find((c) => c.id === chapterId);
      // Ouvre un nouveau bloc de code.
      if (meta) {
        // Complète le titre du chapitre si absent.
        chapter.title = chapter.title || meta.title;
        // Complète l'ordre du chapitre si absent.
        chapter.order = chapter.order ?? meta.order;
        // Complète l'URL externe si absente.
        if (chapter.externalUrl == null) chapter.externalUrl = meta.externalUrl || null;
      // Ferme le bloc conditionnel if.
      }
    // Ferme le bloc try puis ouvre le bloc catch (sans variable).
    } catch {
    // Ferme le bloc catch.
    }
    // Renvoie les données du chapitre.
    res.json(chapter);
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// ---------------------------------------------------------------------------
// Export CBZ (job asynchrone avec progression)
// ---------------------------------------------------------------------------

// Définit la route POST lançant l'export CBZ d'une plage de chapitres.
router.post("/sources/:sourceId/mangas/:mangaId/download", async (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Récupère la source indiquée dans l'URL.
    const source = registry.get(req.params.sourceId);
    // Extrait l'identifiant du manga de l'URL.
    const { mangaId } = req.params;
    // Extrait la plage de chapitres demandée.
    const { from, to } = req.body || {};

    // Récupère les métadonnées du manga.
    const info = await mangaInfo(source, mangaId);
    // Récupère la liste des chapitres du manga.
    let chapters = info.chapters || [];
    // Rejette si aucun chapitre n'existe.
    if (!chapters.length) throw httpError(400, "Aucun chapitre à exporter");

    // Extrait les numéros d'ordre des chapitres.
    const orders = chapters.map((c) => c.order);
    // Détermine le numéro du premier chapitre de la plage.
    const fromN = Number.isFinite(Number(from)) ? Math.floor(Number(from)) : orders[0];
    // Détermine le numéro du dernier chapitre de la plage.
    const toN = Number.isFinite(Number(to)) ? Math.floor(Number(to)) : orders[orders.length - 1];
    // Rejette une plage de chapitres incohérente.
    if (fromN > toN) throw httpError(400, "Plage de chapitres invalide");
    // Ne garde que les chapitres dans la plage demandée.
    chapters = chapters.filter((c) => c.order >= fromN && c.order <= toN);
    // Rejette si la plage ne contient aucun chapitre.
    if (!chapters.length) throw httpError(400, "Aucun chapitre dans cette plage");

    const job = jobs.create({
      type: "cbz",
      title: info.title,
      total: chapters.length,
      run: async () => {
        const tmpRoot = path.join(DOWNLOADS_DIR, `.tmp-${job.id}`);
        let downloaded = 0;
        let skipped = 0;
        try {
          fs.mkdirSync(tmpRoot, { recursive: true });
          for (let i = 0; i < chapters.length; i++) {
            const current = jobs.get(job.id);
            if (current?.cancelRequested) throw httpError(499, "Export annulé");
            const meta = chapters[i];
            jobs.update(job.id, { progress: downloaded + skipped, message: `Chapitre ${i + 1} / ${chapters.length} : ${meta.title || meta.order}` });
            if (meta.externalUrl) { skipped++; continue; }
            let pages;
            try { pages = await chapterPages(source, mangaId, meta.id); } catch { skipped++; continue; }
            if (!pages.pages || !pages.pages.length) { skipped++; continue; }
            await downloadChapter({ ...meta, pages: pages.pages }, tmpRoot, { concurrency: 3 });
            downloaded++;
          }

          if (jobs.get(job.id)?.cancelRequested) throw httpError(499, "Export annulé");
          if (!downloaded) throw httpError(400, "Aucun chapitre hébergé dans cette plage (liens externes uniquement).");

          jobs.update(job.id, { message: "Empaquetage du CBZ…" });
          const buffer = buildCbz(tmpRoot);
          ensureDownloadsDir();
          const filename = `${slugify(info.title)}-${source.id}-${Date.now().toString(36)}.cbz`;
          fs.writeFileSync(path.join(DOWNLOADS_DIR, filename), buffer);

          const entry = {
            id: `lib_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            title: info.title,
            author: info.author,
            cover: info.cover,
            sourceId: source.id,
            sourceName: source.name,
            mangaId,
            filename,
            chapterCount: downloaded,
            skipped,
            range: [fromN, toN],
            size: buffer.length,
            downloadedAt: new Date().toISOString(),
          };

          db.update("library", (list) => [entry, ...list.filter((e) => e.filename !== filename)]);
          db.update("stats", (s) => ({ ...s, downloads: (s.downloads || 0) + 1 }));
          jobs.update(job.id, { progress: chapters.length, message: skipped ? `Terminé (${skipped} chapitre(s) externe(s) ignoré(s))` : "Terminé" });
          return { ...entry, url: `/files/${filename}` };
        } finally {
          fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
      },
    });

    // Répond 202 avec l'identifiant de la tâche.
    res.status(202).json({ jobId: job.id });
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// Définit la route GET /jobs/:id donnant l'état d'une tâche.
router.get("/jobs/:id", (req, res) => {
  // Récupère la tâche par son identifiant.
  const job = jobs.get(req.params.id);
  // Répond 404 si la tâche est introuvable.
  if (!job) return res.status(404).json({ error: "Tâche introuvable" });
  // Renvoie l'état de la tâche.
  res.json(job);
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// ---------------------------------------------------------------------------
// Bibliothèque (CBZ générés)
// ---------------------------------------------------------------------------

// Définit la route GET /library listant les CBZ générés.
router.get("/library", (req, res) => {
  // Prépare la liste de la bibliothèque avec les URLs.
  const list = (db.get("library") || []).map((e) => ({
    // Étale les propriétés de l'entrée existante.
    ...e,
    // Ajoute l'URL si le fichier existe encore.
    url: fs.existsSync(path.join(DOWNLOADS_DIR, e.filename)) ? `/files/${e.filename}` : null,
  // Ferme le bloc (callback) et l'appel associé.
  }));
  // Renvoie la bibliothèque.
  res.json(list);
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// Définit la route DELETE /library/:id supprimant un CBZ.
router.delete("/library/:id", (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Variable destinée à l'entrée supprimée.
    let removed = null;
    // Met à jour la bibliothèque via un callback.
    db.update("library", (list) => {
      // Repère l'entrée à supprimer.
      removed = list.find((e) => e.id === req.params.id) || null;
      // Renvoie la liste sans l'entrée supprimée.
      return list.filter((e) => e.id !== req.params.id);
    // Ferme la fonction fléchée (callback) et l'appel associé.
    });
    // Répond 404 si l'entrée n'existe pas.
    if (!removed) throw httpError(404, "Entrée introuvable");
    // Calcule le chemin du fichier CBZ à supprimer.
    const filePath = path.join(DOWNLOADS_DIR, path.basename(removed.filename));
    // Supprime le fichier s'il existe.
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    // Confirme la suppression.
    res.json({ ok: true, id: removed.id });
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// ---------------------------------------------------------------------------
// État utilisateur (favoris / historique / progression)
// ---------------------------------------------------------------------------

// Définit la route GET /state renvoyant l'état utilisateur.
router.get("/state", (req, res) => {
  // Renvoie un objet JSON en réponse.
  res.json({
    // Inclut les favoris dans la réponse.
    favorites: db.get("favorites"),
    // Inclut l'historique dans la réponse.
    history: db.get("history"),
    // Inclut la progression dans la réponse.
    progress: db.get("progress"),
  // Ferme le bloc (callback) et l'appel associé.
  });
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// Définit la route PUT /state mettant à jour l'état utilisateur.
router.put("/state", (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Récupère le corps de la requête.
    const body = req.body || {};
    // Objet accumulant les résultats de mise à jour.
    const result = {};
    // Parcourt les clés d'état autorisées.
    for (const key of STATE_KEYS) {
      // Ignore les clés absentes du corps.
      if (!(key in body)) continue;
      // Récupère la valeur correspondant à la clé.
      const value = body[key];
      // Traitement spécifique de la progression.
      if (key === "progress") {
        // Vérifie que la progression est un objet.
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          // Rejette une progression qui n'est pas un objet.
          throw httpError(400, "progress doit être un objet");
        // Ferme le bloc conditionnel if.
        }
        // Objet destiné à la progression nettoyée.
        const clean = {};
        // Parcourt au plus 500 entrées de progression.
        for (const [k, v] of Object.entries(value).slice(0, 500)) {
          if (k === "__proto__" || k === "prototype" || k === "constructor") continue;
          // Ignore les entrées de progression invalides.
          if (typeof v !== "object" || !v) continue;
          // Construit une entrée de progression nettoyée.
          clean[k] = {
            // Nettoie et borne la liste des chapitres lus.
            read: Array.isArray(v.read) ? v.read.slice(0, 500).map(String) : [],
            // Nettoie le nombre de mots lus.
            words: Number.isFinite(v.words) ? Math.max(0, Math.floor(v.words)) : 0,
            // Nettoie la dernière position de lecture.
            last: v.last && typeof v.last === "object" ? v.last : null,
            // Horodate la mise à jour de la progression.
            updatedAt: v.updatedAt || new Date().toISOString(),
          // Ferme le bloc (objet ou littéral).
          };
        // Ferme la boucle for.
        }
        // Enregistre la progression nettoyée.
        result[key] = db.set(key, clean);
      // Ferme le bloc conditionnel if puis ouvre le bloc else.
      } else {
        // Vérifie que la valeur est un tableau.
        if (!Array.isArray(value)) throw httpError(400, `${key} doit être un tableau`);
        // Limite le tableau à 500 éléments.
        const capped = value.slice(0, 500);
        // Valide chaque élément du tableau.
        for (const item of capped) {
          // Rejette un élément invalide.
          if (typeof item !== "object" || item === null) throw httpError(400, "Élément invalide");
        // Ferme la boucle for.
        }
        // Enregistre le tableau nettoyé.
        result[key] = db.set(key, capped);
      // Ferme le bloc else.
      }
    // Ferme la boucle for.
    }
    // Renvoie le résultat de la mise à jour d'état.
    res.json(result);
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// Définit la route DELETE /state réinitialisant l'état utilisateur.
router.delete("/state", (req, res, next) => {
  // Ouvre un nouveau bloc de code.
  try {
    // Réinitialise complètement la base d'état utilisateur.
    db.reset();
    // Vide le cache applicatif.
    cache.clear();
    // Renvoie un accusé de réussite.
    res.json({ ok: true });
  // Ferme le bloc try puis ouvre le bloc catch (erreur).
  } catch (err) {
    // Transmet l'erreur au middleware de gestion d'erreurs.
    next(err);
  // Ferme le bloc catch.
  }
// Ferme la fonction fléchée (callback) et l'appel associé.
});

// Exporte le routeur pour l'application.
module.exports = router;