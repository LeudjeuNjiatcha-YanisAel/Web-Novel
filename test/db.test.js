"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function loadDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "optimanga-db-"));
  process.env.NOVELHUB_DATA_DIR = dir;
  const dbPath = require.resolve("../data/db");
  delete require.cache[dbPath];
  return { db: require(dbPath), dir };
}

test("database restores defaults for malformed persisted shapes", () => {
  const { db, dir } = loadDb();
  fs.writeFileSync(db.DB_FILE, JSON.stringify({
    favorites: "not-an-array",
    history: null,
    progress: [],
    library: {},
    extensions: null,
    stats: { downloads: -4, chaptersRead: "many" },
  }));

  assert.deepEqual(db.get("favorites"), []);
  assert.deepEqual(db.get("history"), []);
  assert.deepEqual(db.get("library"), []);
  assert.deepEqual(db.get("progress"), {});
  assert.deepEqual(db.get("extensions"), {});
  assert.deepEqual(db.get("stats"), { downloads: 0, chaptersRead: 0 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("database keeps valid arrays and objects", () => {
  const { db, dir } = loadDb();
  db.set("favorites", [{ id: "manga-1" }]);
  db.set("progress", { "manga-1": { read: ["1"], words: 42 } });
  db.flush();

  assert.deepEqual(db.get("favorites"), [{ id: "manga-1" }]);
  assert.deepEqual(db.get("progress"), { "manga-1": { read: ["1"], words: 42 } });
  fs.rmSync(dir, { recursive: true, force: true });
});
