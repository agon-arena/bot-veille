"use strict";
// Liste blanche SORTIR_TICK_SOURCES : validation avant toute I/O, aucun producteur hors liste,
// fonctionnement nominal inchangé quand la variable est absente. Entièrement hors ligne.
const test = require("node:test"), assert = require("node:assert/strict");
const { runSortirIngestTickIfDue, parseTickSourceAllowlist, OPENAGENDA_SOURCES, REUNION_SOURCES, PARIS_SOURCES, DATATOURISME_SOURCE_KEY } = require("./sortir-auto-ingest");
const { createSchedulerState } = require("./sortir/scheduler-state");
const { MemoryStore } = require("./sortir/test-helpers/memory-store");
const { schedulerClient } = require("./sortir/test-helpers/scheduler-client");

process.env.OPENAGENDA_PUBLIC_KEY = process.env.OPENAGENDA_PUBLIC_KEY || "cle-publique-factice-tests";
const NOW = new Date("2026-12-06T10:00:00.000Z");
const REUNION_KEYS = REUNION_SOURCES.map(s => s.key);
const ALL_KEYS = [...OPENAGENDA_SOURCES.map(s => s.key), ...REUNION_KEYS, ...PARIS_SOURCES.map(s => s.key), DATATOURISME_SOURCE_KEY];

function harness() {
  const db = Object.assign(new MemoryStore(), { getSourceCursor: async () => null, saveSourceCursor: async () => {} }), client = schedulerClient(db), real = createSchedulerState(client);
  const io = { acquire: 0, fetched: [] };
  const state = { ...real, acquire: async now => { io.acquire++; return real.acquire(now); } };
  const opts = {
    now: NOW, store: db, state, client, datatourismeMaxTotalPois: 1, closeRetryDelaysMs: [], sleep: async () => {},
    fetchEvents: async args => { io.fetched.push(OPENAGENDA_SOURCES.find(s => s.agendaUid === args.agendaUid || s.key === args.key)?.key || `inconnu:${args.agendaUid}`); return { results: [] }; },
    persist: async () => ({ status: "completed", stats: {} }),
    fetchReunionSchema: async () => ({ fields: [] }),
    fetchReunionEvents: async ({ key }) => { io.fetched.push(key); return { fetchedCount: 0, occurrencesProduced: 0, truncated: false }; },
    fetchParis: async () => { io.fetched.push(PARIS_SOURCES[0].key); return { results: [], scanned: 0, retained: 0, total: 0 }; },
    fetchDatatourisme: async () => { io.fetched.push(DATATOURISME_SOURCE_KEY); return { results: [], fetchedCount: 0, exhausted: true, nextPageUrl: null }; }
  };
  return { db, io, opts };
}
async function withDatatourismeKey(value, fn) {
  const old = process.env.DATATOURISME_API_KEY;
  if (value === undefined) delete process.env.DATATOURISME_API_KEY; else process.env.DATATOURISME_API_KEY = value;
  try { return await fn(); } finally { if (old === undefined) delete process.env.DATATOURISME_API_KEY; else process.env.DATATOURISME_API_KEY = old; }
}
const run = async (h, tickSources) => {
  const r = await runSortirIngestTickIfDue({ ...h.opts, tickSources });
  return { tick: r, summary: r.workPromise ? await r.workPromise : null };
};
const fetchedKeys = h => [...new Set(h.io.fetched)].sort();

test("parse : absente = nominal ; listes valides acceptées", () => {
  const known = new Set(ALL_KEYS);
  assert.deepEqual(parseTickSourceAllowlist(undefined, known), { ok: true, allow: null });
  const r = parseTickSourceAllowlist(` ${REUNION_KEYS.join(" , ")} `, known);
  assert.equal(r.ok, true); assert.deepEqual([...r.allow], REUNION_KEYS);
});

test("parse : vide, entrée vide, mal formée, doublon, inconnue => refus", () => {
  const known = new Set(ALL_KEYS);
  for (const raw of ["", "   ", ",", " , ", `${REUNION_KEYS[0]},,${REUNION_KEYS[1]}`, `${REUNION_KEYS[0]},`, "OPENAGENDA-2568169-JSON",
    "openagenda-2568169-json;openagenda-50316469-json", `${REUNION_KEYS[0]},${REUNION_KEYS[0]}`, "openagenda-999-json",
    `${REUNION_KEYS[0]},inconnue`, "*", "all"]) {
    const r = parseTickSourceAllowlist(raw, known);
    assert.equal(r.ok, false, `doit refuser ${JSON.stringify(raw)}`); assert.match(r.error, /SORTIR_TICK_SOURCES/);
  }
});

test("variable absente : fonctionnement nominal, les dix producteurs s'exécutent", () => withDatatourismeKey("factice", async () => {
  const h = harness(); const { tick, summary } = await run(h, undefined);
  assert.equal(tick.triggered, true); assert.equal(summary.status, "completed");
  assert.deepEqual(summary.sources.map(s => s.source).sort(), [...ALL_KEYS].sort());
  assert.deepEqual(fetchedKeys(h), [...ALL_KEYS].sort());
}));

test("liste Réunion : seuls les cinq agendas Réunion sont collectés ; Senlis, Paris, DATAtourisme jamais appelés", () => withDatatourismeKey("factice", async () => {
  const h = harness(); const { tick, summary } = await run(h, REUNION_KEYS.join(","));
  assert.equal(tick.triggered, true); assert.equal(summary.status, "completed");
  assert.deepEqual(summary.sources.map(s => s.source), REUNION_KEYS);
  assert.deepEqual(summary.expectedSources, REUNION_KEYS);
  assert.deepEqual(fetchedKeys(h), [...REUNION_KEYS].sort());
  const cycle = h.db.ingestions.find(i => i.id === tick.cycleId);
  assert.deepEqual(cycle.error_summary[0].expectedSources, REUNION_KEYS);
  // Les producteurs hors liste n'ont aucun run source, ni enveloppe ni ingestion.
  const ranSources = new Set(h.db.sourceRuns.map(r => h.db.sources.find(s => s.id === r.source_id)?.key));
  for (const key of ALL_KEYS.filter(k => !REUNION_KEYS.includes(k))) assert.equal(ranSources.has(key), false, key);
}));

test("liste partielle (deux agendas) : seuls ceux-ci tournent", () => withDatatourismeKey("factice", async () => {
  const h = harness(); const keys = [REUNION_KEYS[2], OPENAGENDA_SOURCES[0].key];
  const { summary } = await run(h, keys.join(","));
  assert.deepEqual(summary.sources.map(s => s.source).sort(), [...keys].sort());
  assert.deepEqual(fetchedKeys(h), [...keys].sort());
}));

test("liste invalide : refus avant tout verrou, toute lecture et toute collecte", () => withDatatourismeKey("factice", async () => {
  for (const raw of ["", " ", `${REUNION_KEYS[0]},openagenda-senlis`, `${REUNION_KEYS[0]},,${REUNION_KEYS[1]}`, "openagenda-inconnu-json"]) {
    const h = harness();
    h.opts.client = { from() { throw new Error("aucune lecture Supabase attendue"); } };
    h.opts.store = new Proxy({}, { get() { throw new Error("aucun accès au store attendu"); } });
    const { tick } = await run(h, raw);
    assert.equal(tick.triggered, false); assert.equal(tick.reason, "invalid source allowlist");
    assert.equal(h.io.acquire, 0); assert.deepEqual(h.io.fetched, []);
  }
}));

test("liste valide sans producteur exécutable : verrou rendu, aucun cycle, tick nominal possible ensuite", () => withDatatourismeKey(undefined, async () => {
  const h = harness();
  const { tick } = await run(h, DATATOURISME_SOURCE_KEY);
  assert.deepEqual(tick, { triggered: false, reason: "no allowed producer configured" });
  assert.equal(h.io.acquire, 1); assert.deepEqual(h.io.fetched, []); assert.equal(h.db.ingestions.filter(i => i.orchestrator_version === "sortir-scheduler-cycle-v1").length, 0);
  const next = await run(h, REUNION_KEYS.join(","));
  assert.equal(next.tick.triggered, true); assert.equal(next.summary.status, "completed");
}));

test("après un pilote Réunion, un tick nominal ne relance que les producteurs non encore traités", () => withDatatourismeKey("factice", async () => {
  const h = harness(); await run(h, REUNION_KEYS.join(","));
  h.io.fetched.length = 0; h.opts.now = new Date(NOW.getTime() + 61 * 60000);
  const { summary } = await run(h, undefined);
  assert.deepEqual(summary.sources.map(s => s.source).sort(), ALL_KEYS.filter(k => !REUNION_KEYS.includes(k)).sort());
}));
