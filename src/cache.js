// Active le mode strict de JavaScript
"use strict";

/** Cache mémoire TTL — évite de régénérer les métadonnées et contenus. */

// Stockage en mémoire des entrées du cache (clé -> { value, expires, staleUntil, error })
const store = new Map();
// Promesses en cours par clé (déduplication des appels concurrents)
const inflight = new Map();
// Nombre maximal d'entrées conservées
const MAX_ENTRIES = 500;

// Retire l'entrée la plus ancienne quand le cache dépasse sa taille maximale
function evict() {
  while (store.size > MAX_ENTRIES) {
    // Récupère la première clé insérée (la plus ancienne)
    const firstKey = store.keys().next().value;
    // Supprime cette entrée
    store.delete(firstKey);
  }
}

// Récupère une valeur du cache si elle n'a pas expiré
function get(key) {
  // Lit l'entrée correspondant à la clé
  const entry = store.get(key);
  // Retourne undefined si aucune entrée n'existe
  if (!entry) return undefined;
  // Vérifie si l'entrée a dépassé sa date d'expiration
  if (Date.now() > entry.expires) {
    // Supprime l'entrée expirée du cache
    store.delete(key);
    // Retourne undefined pour signaler l'absence de valeur valide
    return undefined;
  }
  // Une erreur mise en cache n'est pas une valeur exploitable
  if (entry.error) return undefined;
  // Retourne la valeur mise en cache
  return entry.value;
}

// Renvoie l'entrée brute du cache (permet le stale-while-revalidate côté appelant)
function entry(key) {
  // Lit l'entrée correspondant à la clé
  const item = store.get(key);
  // Supprime les entrées expirées au-delà de leur fenêtre de fraîcheur
  if (item && !item.error && Date.now() > item.staleUntil) store.delete(key);
  // Renvoie l'entrée (ou undefined)
  return item;
}

// Enregistre une valeur dans le cache avec une durée de vie et une fenêtre périmée
function set(key, value, ttlMs = 60_000, staleMs = 0) {
  // Calcule l'instant courant
  const now = Date.now();
  const ttl = Number.isFinite(ttlMs) ? Math.max(0, ttlMs) : 60_000;
  const stale = Number.isFinite(staleMs) ? Math.max(0, staleMs) : 0;
  // Stocke la valeur avec son horodatage d'expiration
  const expires = ttl <= 0 ? now - 1 : now + ttl;
  store.set(key, { value, expires, staleUntil: expires + stale, error: null });
  // Applique la limite de taille
  evict();
  // Retourne la valeur enregistrée
  return value;
}

// Mémorise brièvement une erreur pour éviter de relancer une source en panne à chaque requête
function setError(key, err, ttlMs = 20_000) {
  // Calcule l'instant courant
  const now = Date.now();
  // Conserve une valeur périmée encore présentable pendant le rafraîchissement en fond
  const previous = store.get(key);
  if (previous && !previous.error && previous.value !== undefined && previous.staleUntil > now) {
    store.set(key, { ...previous, expires: now, error: null });
    return;
  }
  // Sinon stocke l'erreur sans valeur exploitable
  store.set(key, { value: undefined, expires: now + ttlMs, staleUntil: now + ttlMs, error: err });
  // Applique la limite de taille
  evict();
}

// Déduplique un producteur asynchrone pour une même clé
function dedupe(key, producer) {
  // Réutilise la promesse déjà en cours le cas échéant
  if (inflight.has(key)) return inflight.get(key);
  // Lance le producteur
  const p = Promise.resolve().then(producer);
  // Enregistre la promesse avant tout settlement
  inflight.set(key, p);
  // Libère la clé une fois terminée (sans créer de promesse rejetée non gérée)
  const cleanup = () => { if (inflight.get(key) === p) inflight.delete(key); };
  p.then(cleanup, cleanup);
  // Renvoie la promesse partagée
  return p;
}

// Renvoie une valeur du cache ou la calcule via un producteur (appels concurrents fusionnés)
function wrap(key, ttlMs, producer) {
  // Tente de lire une valeur déjà en cache
  const cached = get(key);
  // Retourne la valeur en cache si elle existe
  if (cached !== undefined) return Promise.resolve(cached);
  // Sinon calcule et met en cache (dédupliqué)
  return dedupe(key, () => Promise.resolve(producer()).then((value) => set(key, value, ttlMs)));
}

// Cache avec stale-while-revalidate :
// - frais : retour immédiat
// - périmé mais encore utilisable : retour immédiat + rafraîchissement en arrière-plan
// - froid : attend le producteur, puis mémorise aussi les erreurs brièvement
function staleWrap(key, freshMs, staleMs, producer, errorTtlMs = 20_000) {
  // Lit l'état courant du cache
  const item = entry(key);
  const now = Date.now();
  // Entrée encore fraîche
  if (item && item.expires > now) {
    // Erreur récente : on échoue vite sans relancer la source
    if (item.error) return Promise.reject(item.error);
    // Valeur fraîche
    return Promise.resolve(item.value);
  }
  // Valeur périmée mais encore présentable : on la sert tout de suite
  if (item && !item.error && item.staleUntil > now) {
    // Rafraîchissement en arrière-plan (silencieux, dédupliqué)
    refresh().catch(() => {});
    // Retour immédiat de la valeur périmée
    return Promise.resolve(item.value);
  }
  // Cache froid : on attend la première réponse
  return refresh();

  // Calcule (une seule fois) puis met à jour le cache
  function refresh() {
    return dedupe(key, () =>
      Promise.resolve()
        .then(producer)
        .then((value) => set(key, value, freshMs, staleMs))
        .catch((err) => { setError(key, err, errorTtlMs); throw err; })
    );
  }
}

// Recherche une valeur dans les entrées non erronées correspondant à un préfixe.
// Le prédicat reçoit la valeur mise en cache et renvoie l'élément trouvé (ou null).
function find(prefix, predicate) {
  for (const [key, item] of store) {
    if (!key.startsWith(prefix) || item.error || item.value === undefined) continue;
    const found = predicate(item.value, key);
    if (found) return found;
  }
  return null;
}

// Vide le cache, éventuellement filtré par préfixe de clé
function clear(prefix) {
  // Vide entièrement le cache s'il n'y a pas de préfixe
  if (!prefix) {
    store.clear();
    inflight.clear();
    return;
  }
  // Parcourt toutes les clés du cache
  for (const key of store.keys()) if (key.startsWith(prefix)) store.delete(key);
  // Libère aussi les calculs en cours correspondant au préfixe
  for (const key of inflight.keys()) if (key.startsWith(prefix)) inflight.delete(key);
}

// Statistiques du cache pour /api/metrics
function stats() {
  return { entries: store.size, inflight: inflight.size };
}

// Exporte les fonctions publiques du module de cache
module.exports = { get, entry, set, setError, dedupe, wrap, staleWrap, find, clear, stats };
