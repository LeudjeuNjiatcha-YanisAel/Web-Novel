"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const jobs = require("../src/jobs");

test("job rejects an invalid runner and normalizes its total", () => {
  assert.throws(() => jobs.create({ type: "test", title: "Invalid", run: null }), /fonction/);

  const job = jobs.create({
    type: "test",
    title: "Valid",
    total: "7.9",
    run: async () => "done",
  });
  assert.equal(job.total, 7);
  assert.equal(typeof job.id, "string");
});

test("running or queued job can be cancelled and exposes no internal runner", () => {
  let started = false;
  const job = jobs.create({
    type: "test",
    title: "Cancelled",
    run: async () => { started = true; },
  });
  const cancelled = jobs.cancel(job.id);

  assert.ok(cancelled.status === "cancelled" || cancelled.status === "running");
  assert.equal(" _run" in cancelled, false);
  const stored = jobs.get(job.id);
  assert.ok(stored.status === "cancelled" || (stored.status === "running" && stored.cancelRequested));
  assert.equal(started, false);
});
