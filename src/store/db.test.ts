// Copyright (c) 2026 DPSystems, LLC.
// Tests that migrations upgrade an existing database, run once, and keep its data.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { DATABASE_FILE, openStore, schemaVersion } from "./db.ts";

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "dml-db-"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe("openStore", () => {
  it("upgrades a version 1 database, keeps its data, and is safe to reopen", () => {
    const old = new DatabaseSync(join(dir, DATABASE_FILE));
    old.exec(
      `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at TEXT NOT NULL);
       INSERT INTO schema_migrations VALUES (1, 'probes', '2026-11-27');
       CREATE TABLE photo_probes (id INTEGER PRIMARY KEY, format TEXT);
       INSERT INTO photo_probes (format) VALUES ('jpeg');`,
    );
    old.close();

    openStore(dir).close();
    const db = openStore(dir);
    assert.equal(schemaVersion(db), 2);
    const probe = db.prepare("SELECT format FROM photo_probes").get();
    assert.equal(probe?.format, "jpeg");
    const settings = db.prepare("SELECT * FROM household_settings").all();
    assert.equal(settings.length, 1);
    assert.deepEqual(
      { ...settings[0] },
      {
        id: 1,
        postal_code: null,
        shipping_service: "USPSParcel",
        handling_days: 3,
        return_days: 30,
      },
    );
    db.close();
  });
});
