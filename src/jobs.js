// Active le mode strict de JavaScript
"use strict";

/** File d'attente légère pour les tâches longues (export CBZ). */

const jobs = new Map();
const MAX_AGE = 45 * 60 * 1000;
const MAX_CONCURRENT = 2;
let active = 0;
const queue = [];

function _gc() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > MAX_AGE && job.status !== "running" && job.status !== "queued") jobs.delete(id);
  }
}

function _pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const id = queue.shift();
    const job = jobs.get(id);
    if (!job || job.status !== "queued" || !job._run) continue;
    active++;
    job.status = "running";
    job.message = job.message || "Démarrage…";
    Promise.resolve()
      .then(job._run)
      .then((result) => {
        if (jobs.get(id) !== job) return;
        if (job.cancelRequested) {
          job.status = "cancelled";
          job.message = "Annulé.";
          job.finishedAt = Date.now();
          return;
        }
        job.status = "done";
        job.progress = job.total || job.progress || 1;
        job.result = result || job.result || null;
        job.message = "Terminé.";
        job.finishedAt = Date.now();
      })
      .catch((err) => {
        if (jobs.get(id) !== job) return;
        if (job.cancelRequested) {
          job.status = "cancelled";
          job.message = "Annulé.";
          job.finishedAt = Date.now();
          return;
        }
        job.status = "error";
        job.error = err?.message || "Erreur inconnue";
        job.message = job.error;
        job.finishedAt = Date.now();
      })
      .finally(() => {
        active = Math.max(0, active - 1);
        _pump();
      });
  }
}

function create({ type, title, total = 0, run }) {
  if (typeof run !== "function") throw new TypeError("Le gestionnaire du job doit être une fonction");
  const normalizedTotal = Number.isFinite(Number(total)) ? Math.max(0, Math.floor(Number(total))) : 0;
  const id = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const job = {
    id,
    type,
    title,
    status: "queued",
    progress: 0,
    total: normalizedTotal,
    message: "En file d'attente…",
    result: null,
    error: null,
    cancelRequested: false,
    createdAt: Date.now(),
    finishedAt: null,
    _run: run,
  };
  jobs.set(id, job);
  queue.push(id);
  _gc();
  _pump();
  return job;
}

function get(id) {
  const job = jobs.get(id);
  if (!job) return null;
  const { _run, ...safe } = job;
  return safe;
}

function update(id, patch) {
  const job = jobs.get(id);
  if (!job) return null;
  Object.assign(job, patch);
  const { _run, ...safe } = job;
  return safe;
}

function cancel(id) {
  const job = jobs.get(id);
  if (!job) return null;
  if (job.status === "queued") {
    job.cancelRequested = true;
    job.status = "cancelled";
    job.message = "Annulé.";
    job.finishedAt = Date.now();
    const i = queue.indexOf(id);
    if (i >= 0) queue.splice(i, 1);
  } else if (job.status === "running") {
    job.cancelRequested = true;
    job.message = "Annulation…";
  }
  const { _run, ...safe } = job;
  return safe;
}

function list() {
  _gc();
  return Array.from(jobs.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 30)
    .map(({ _run, ...safe }) => safe);
}

module.exports = { create, get, update, cancel, list };
