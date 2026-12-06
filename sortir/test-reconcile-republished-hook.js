"use strict";
// Appel de sortir_reconcile_republished après les disparitions d'une source complète (06/12/2026). Hors ligne.
const test = require("node:test");
const assert = require("node:assert/strict");
const { convertOpenAgendaJsonEvent } = require("./connectors/openagenda-json");
const { persistSortirIngestion } = require("./supabase-persistence");
const { MemoryStore } = require("./test-helpers/memory-store");

const NOW = "2026-12-06T10:00:00Z";
const results = convertOpenAgendaJsonEvent({ uid: 9, title: "Café littéraire", timezone: "Europe/Paris", canonicalUrl: "https://openagenda.com/m/events/9", status: 1, attendanceMode: 1,
  location: { name: "Médiathèque", address: "Place Saint-Pierre", city: "Senlis", postalCode: "60300", countryCode: "FR", latitude: 49.2, longitude: 2.58 },
  timings: [{ id: "T1", begin: "2027-01-16T10:00:00+01:00", end: "2027-01-16T12:00:00+01:00" }] }, { now: NOW, fetchedAt: NOW, agendaUid: 1, sourceName: "M", sourceUrl: "u" });

function store({ reconcile = async () => ({ reconciled: 0, pairs: [] }) } = {}) {
  const db = new MemoryStore(), calls = [];
  db.applyDisappearances = async args => { calls.push(["disparitions", args.sourceId]); };
  db.reconcileRepublished = async sourceId => { calls.push(["republications", sourceId]); return reconcile(sourceId); };
  return { db, calls };
}
const run = (db, opts = {}) => persistSortirIngestion({ store: db, now: new Date(NOW), reconcileDisappearances: true, ...opts,
  sources: [{ key: "openagenda-m-json", connectorType: "openagenda_json", baseUrl: "u", results: opts.results ?? results }] });

test("source complète : rattachement appelé une fois, après les disparitions, pour cette source", async () => {
  const { db, calls } = store();
  const out = await run(db);
  assert.equal(out.status, "completed");
  assert.deepEqual(calls.map(c => c[0]), ["disparitions", "republications"]);
  assert.equal(calls[0][1], calls[1][1]);
});

test("disparitions désactivées : aucun rattachement", async () => {
  const { db, calls } = store();
  await run(db, { reconcileDisappearances: false });
  assert.equal(calls.length, 0);
});

test("source en échec : aucun rattachement", async () => {
  const { db, calls } = store();
  const out = await run(db, { results: [{ error: "lecture impossible" }] });
  assert.notEqual(out.status, "completed");
  assert(!calls.some(c => c[0] === "republications"));
});

test("erreur du rattachement : source partial et erreur visible, aucune exception", async () => {
  const { db } = store({ reconcile: async () => { throw Object.assign(new Error("REPUBLISHED_STATE_CHANGED"), { code: "40001" }); } });
  const out = await run(db);
  assert.equal(out.status, "partial");
  assert.match(JSON.stringify(out), /séances republiées/);
});

test("store sans la méthode (tests, anciens stores) : comportement inchangé", async () => {
  const db = new MemoryStore();
  db.applyDisappearances = async () => {};
  const out = await run(db);
  assert.equal(out.status, "completed");
});
