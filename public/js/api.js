// OptiManga — couche réseau

// On déclare une classe d'erreur personnalisée qui hérite de la classe Error.
export class ApiError extends Error {
  // On définit le constructeur avec le message et le statut HTTP.
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

// Cache mémoire léger pour accélérer la navigation (les API sources peuvent être lentes).
// staleUntil permet de servir une valeur périmée immédiatement pendant qu'elle se rafraîchit en fond.
const _cache = new Map();
const _inflight = new Map();
const _MAX_ENTRIES = 200;

function _clone(v) {
  if (v == null) return v;
  try { return structuredClone(v); } catch { return JSON.parse(JSON.stringify(v)); }
}

// Durée de fraîcheur + fenêtre périmée par type d'endpoint.
// 0 = jamais mis en cache (données mutables / sondage).
function _cachePolicy(url) {
  if (/\/(api\/)?(jobs|state|metrics)(\?|\/|$)/.test(url) || url.includes("/api/jobs/")) return { fresh: 0, stale: 0 };
  if (url.includes("/api/updates")) return { fresh: 60_000, stale: 10 * 60_000 };
  if (url.includes("/api/genres") || url.includes("/api/extensions")) return { fresh: 5 * 60_000, stale: 30 * 60_000 };
  if (url.includes("/api/stats")) return { fresh: 60_000, stale: 10 * 60_000 };
  if (url.includes("/api/search")) return { fresh: 90_000, stale: 10 * 60_000 };
  if (/\/api\/sources\/[^/]+\/mangas\/[^/]+\/chapters\//.test(url)) return { fresh: 120_000, stale: 30 * 60_000 };
  if (/\/api\/sources\/[^/]+\/mangas\/[^/]+$/.test(url)) return { fresh: 120_000, stale: 30 * 60_000 };
  return { fresh: 90_000, stale: 10 * 60_000 };
}

// Enregistre une réponse complète dans le cache local.
function _putCache(key, data) {
  const policy = _cachePolicy(String(key));
  if (!policy.fresh) return;
  const now = Date.now();
  _cache.set(String(key), { data, exp: now + policy.fresh, staleUntil: now + policy.stale });
  while (_cache.size > _MAX_ENTRIES) _cache.delete(_cache.keys().next().value);
}

// Invalide le cache local (préfixe optionnel) après une mutation ou un rafraîchissement explicite.
export function invalidateCache(prefix = "") {
  if (!prefix) {
    _cache.clear();
    _inflight.clear();
    return;
  }
  for (const key of _cache.keys()) if (key.includes(prefix)) _cache.delete(key);
  for (const key of _inflight.keys()) if (key.includes(prefix)) _inflight.delete(key);
}

// Exécute réellement la requête HTTP et met à jour le cache si demandé.
async function _fetchJson(key, options, cacheable, policy) {
  const fetchOptions = { ...options };
  const forceFresh = Boolean(fetchOptions.noCache);
  // On retire les options propres au client avant de les transmettre à fetch.
  delete fetchOptions.noCache;
  delete fetchOptions.fresh;

  // `_fresh` force le Service Worker à aller sur le réseau (et non à servir sa copie).
  const url = forceFresh
    ? key + (key.includes("?") ? "&" : "?") + "_fresh=" + Date.now()
    : key;

  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(fetchOptions.headers || {}) },
    ...fetchOptions,
  });

  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }

  if (!res.ok) throw new ApiError(data?.error || `Erreur ${res.status}`, res.status);

  // Les réponses partielles ne doivent pas être mises en cache comme définitives.
  if (cacheable && !data?.partial && !data?.warming) _putCache(key, data);
  return data;
}

// On déclare la fonction utilitaire qui exécute les requêtes réseau.
async function request(url, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const key = String(url);
  const policy = _cachePolicy(key);
  // Un signal ne désactive plus le cache : il annule uniquement la requête froide.
  const cacheable = method === "GET" && !options.noCache && policy.fresh > 0;
  const now = Date.now();

  if (cacheable) {
    const hit = _cache.get(key);
    if (hit && hit.exp > now) return _clone(hit.data);
    // Valeur périmée : affichage immédiat + rafraîchissement silencieux en fond.
    if (hit && hit.staleUntil > now) {
      _load(key, options, cacheable, policy, true).catch(() => {});
      return _clone(hit.data);
    }
    if (_inflight.has(key)) return _clone(await _inflight.get(key));
  }

  return _load(key, options, cacheable, policy, false);
}

// Déduplique les requêtes concurrentes vers une même clé.
function _load(key, options, cacheable, policy, background) {
  if (cacheable && _inflight.has(key)) return _inflight.get(key).then(_clone);
  // Les GET mis en cache (SWR) ne sont jamais annulés par la navigation : sans cela,
  // un re-rendu au démarrage ferait échouer la requête dédupliquée partagée avec lui.
  const opts = background || cacheable ? { ...options, signal: undefined } : options;
  const p = _fetchJson(key, opts, cacheable, policy);
  if (!cacheable) return p;
  _inflight.set(key, p);
  const cleanup = () => { if (_inflight.get(key) === p) _inflight.delete(key); };
  p.then(cleanup, cleanup);
  return p.then(_clone);
}

// On déclare la fonction qui construit une chaîne de paramètres d'URL.
function qs(params) {
  const parts = Object.entries(params || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  return parts.length ? "?" + parts.join("&") : "";
}

// Certaines réponses sont volontairement partielles pour s'afficher vite pendant que
// les sources lentes terminent en arrière-plan : on les complète avec un ou deux appels
// rapides au cache serveur, sans bloquer le premier rendu.
async function _complete(url, first, options, isPending, retries = 3) {
  let data = first;
  if (isPending(data)) options?.onPartial?.(data);
  for (let i = 0; i < retries && isPending(data); i++) {
    if (options?.signal?.aborted) return data;
    await new Promise((resolve) => setTimeout(resolve, 900 + i * 700));
    if (options?.signal?.aborted) return data;
    try {
      const next = await request(url, { ...options, noCache: true });
      if (!isPending(next)) {
        _putCache(url, next);
        return next;
      }
      data = next;
      options?.onPartial?.(data);
    } catch {
      return data;
    }
  }
  return data;
}

// On expose un objet regroupant tous les appels à l'API.
export const api = {
  health: () => request("/api/health"),

  search: (params, options = {}) => {
    const url = "/api/search" + qs(params);
    return request(url, options).then((data) => _complete(url, data, options, (d) => Boolean(d?.partial)));
  },
  genres: (options = {}) => request("/api/genres", options),
  stats: (options = {}) =>
    request("/api/stats", options).then((data) => _complete("/api/stats", data, options, (d) => Boolean(d?.warming))),

  extensions: (options = {}) => request("/api/extensions", options),
  toggleExtension: (id, enabled) =>
    request(`/api/extensions/${id}`, { method: "PATCH", body: JSON.stringify({ enabled }) })
      .then((res) => { invalidateCache(); return res; }),

  manga: (sourceId, mangaId, { signal } = {}) =>
    request(`/api/sources/${sourceId}/mangas/${mangaId}`, { signal }),
  // Aperçu instantané (depuis le cache serveur) pendant le chargement de la fiche complète.
  mangaSummary: (sourceId, mangaId, { signal } = {}) =>
    request(`/api/sources/${sourceId}/mangas/${mangaId}?summary=1`, { signal }),
  chapter: (sourceId, mangaId, chapterId, { signal, fresh } = {}) => {
    const url = `/api/sources/${sourceId}/mangas/${mangaId}/chapters/${chapterId}${fresh ? "?refresh=1" : ""}`;
    if (fresh) invalidateCache(url.split("?")[0]);
    return request(url, { signal, noCache: Boolean(fresh) });
  },

  downloadCbz: (sourceId, mangaId, from, to) =>
    request(`/api/sources/${sourceId}/mangas/${mangaId}/download`, {
      method: "POST",
      body: JSON.stringify({ from, to }),
    }).then((res) => { invalidateCache("/api/stats"); return res; }),

  job: (jobId) => request(`/api/jobs/${encodeURIComponent(jobId)}`, { noCache: true }),

  library: () => request("/api/library"),
  deleteLibraryEntry: (id) =>
    request(`/api/library/${id}`, { method: "DELETE" })
      .then((res) => { invalidateCache("/api/library"); invalidateCache("/api/stats"); return res; }),

  jobs: () => request("/api/jobs", { noCache: true }),
  cancelJob: (id) => request(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  updates: (limit = 12, options = {}) => request(`/api/updates?limit=${encodeURIComponent(limit)}`, options),
  metrics: () => request("/api/metrics", { noCache: true }),

  getState: () => request("/api/state", { noCache: true }),
  putState: (patch) =>
    request("/api/state", { method: "PUT", body: JSON.stringify(patch) })
      .then((res) => { invalidateCache("/api/stats"); invalidateCache("/api/updates"); return res; }),
  resetState: () =>
    request("/api/state", { method: "DELETE" })
      .then((res) => { invalidateCache(); return res; }),

  invalidateCache,
};
