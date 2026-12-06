"use strict";
// Composition bornée des appels OpenAgenda (06/12/2026) : connues par 100, nouvelles par <= 2 sur <= 24 h,
// rejeu en deux moitiés uniquement sur délai dépassé pendant la préparation. Hors ligne.
const test = require("node:test");
const assert = require("node:assert/strict");
const { planOpenAgendaBatches, occurrenceIdentity, MAX_NEW_PER_CALL, MAX_NEW_SPAN_MS } = require("./openagenda-batch-plan");
const { convertOpenAgendaJsonEvent } = require("./connectors/openagenda-json");
const { persistSortirIngestion } = require("./supabase-persistence");
const { MemoryStore } = require("./test-helpers/memory-store");

const NOW = "2026-12-06T10:00:00Z";
const DAY = 86400000;
const entry = (id, iso) => ({ id, validation: { activity: { startsAt: iso } } });

test("planificateur : connues par 100 dans l'ordre, nouvelles triées par date, <= 2 et <= 24 h", () => {
  const known = Array.from({ length: 230 }, (_, i) => entry(`k${i}`, new Date(Date.parse(NOW) + (230 - i) * DAY).toISOString()));
  const fresh = ["2026-12-20T10:00:00Z", "2026-12-07T10:00:00Z", "2026-12-07T20:00:00Z", "2026-12-07T21:00:00Z", "2026-12-09T09:00:00Z", "2026-12-09T09:00:00Z"].map((iso, i) => entry(`n${i}`, iso));
  const all = [...known.slice(0, 50), ...fresh, ...known.slice(50)];
  const isKnown = e => e.id.startsWith("k");
  const batches = planOpenAgendaBatches(all, isKnown);
  assert.deepEqual(batches.slice(0, 3).map(b => b.length), [100, 100, 30]);
  assert.deepEqual(batches.slice(0, 3).flat().map(e => e.id), known.map(e => e.id));
  const freshBatches = batches.slice(3).map(b => b.map(e => e.id));
  assert.deepEqual(freshBatches, [["n1", "n2"], ["n3"], ["n4", "n5"], ["n0"]]);
  for (const b of batches.slice(3)) {
    assert(b.length <= MAX_NEW_PER_CALL);
    assert(Date.parse(b.at(-1).validation.activity.startsAt) - Date.parse(b[0].validation.activity.startsAt) <= MAX_NEW_SPAN_MS);
  }
  assert.deepEqual(batches.flat().map(e => e.id).sort(), all.map(e => e.id).sort(), "chaque occurrence exactement une fois");
});

test("planificateur : paramètres invalides refusés, entrées vides acceptées, date absente refusée", () => {
  assert.deepEqual(planOpenAgendaBatches([], () => false), []);
  for (const opts of [{ maxItems: 0 }, { maxItems: 101 }, { maxNew: 0 }, { maxItems: 10, maxNew: 11 }, { maxNewSpanMs: -1 }])
    assert.throws(() => planOpenAgendaBatches([], () => false, opts), /OPENAGENDA_BATCH_PLAN/);
  assert.throws(() => planOpenAgendaBatches([{ validation: { activity: {} } }], () => false), /horaire de début absent/);
  assert.equal(occurrenceIdentity(null, "k"), occurrenceIdentity(undefined, "k"));
  assert.notEqual(occurrenceIdentity("", "k"), occurrenceIdentity(null, "k"), "même règle que IS NOT DISTINCT FROM");
});

// --- Persistance réelle avec un store qui enregistre les appels prepare/commit -------------------------
const timing = (id, begin, end) => ({ id, begin, end });
function oaEvent(uid, timings) {
  return { uid, title: `Atelier ${uid}`, description: "Test", timezone: "Europe/Paris", canonicalUrl: `https://openagenda.com/senlis/events/${uid}`,
    status: 1, attendanceMode: 1, location: { name: "Médiathèque", city: "Senlis", postalCode: "60300", countryCode: "FR", latitude: 49.2, longitude: 2.58 }, timings };
}
function results(events) {
  const options = { now: NOW, fetchedAt: NOW, agendaUid: 60837943, sourceName: "Senlis", sourceUrl: "https://api.openagenda.com/v2/agendas/60837943/events" };
  return events.flatMap(e => convertOpenAgendaJsonEvent(e, options)).map(r => ({ ...r, sourcePayload: r.sourcePayload }));
}
function recordingStore({ knownKeys = null, failPrepare = () => null, failCommit = () => null } = {}) {
  const db = new MemoryStore(), log = { prepares: [], commits: [] };
  db.findOpenAgendaKnownOccurrences = knownKeys
    ? async (sourceId, keys) => keys.filter(k => knownKeys(k)).map(k => ({ recordId: k.slice(0, k.lastIndexOf("@")), occurrenceKey: k }))
    : undefined;
  db.getOpenAgendaBatch = async spec => {
    if (spec.probe) return { maintenance: false };
    log.prepares.push(spec.items.map(i => i.occurrenceKey));
    const fail = failPrepare(spec, log.prepares.length);
    if (fail) throw fail;
    return { activities: [], decisions: [], token: `t${log.prepares.length}`, scope: "candidates" };
  };
  db.commitOpenAgendaOccurrence = async env => {
    log.commits.push(env.requests.map(r => r.occurrenceKey));
    const fail = failCommit(env, log.commits.length);
    if (fail) throw fail;
    return { results: env.requests.map(r => ({ replayed: false, created: r.mode === "create", effect: { activityId: r.row?.id, created: r.mode === "create", updated: false } })) };
  };
  return { db, log };
}
const ingest = (db, res) => persistSortirIngestion({ store: db, now: new Date(NOW), reconcileDisappearances: false,
  sources: [{ key: "openagenda-test-json", connectorType: "openagenda_json", baseUrl: "https://api.openagenda.com/v2/agendas/60837943/events", results: res }] });
const timeout = () => Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });

const sixNew = () => results([oaEvent(1, [timing("A1", "2026-12-10T10:00:00+01:00", "2026-12-10T12:00:00+01:00"), timing("A2", "2026-12-10T14:00:00+01:00", "2026-12-10T16:00:00+01:00"), timing("A3", "2026-12-10T18:00:00+01:00", "2026-12-10T19:00:00+01:00")]),
  oaEvent(2, [timing("B1", "2027-03-01T10:00:00+01:00", "2027-03-01T12:00:00+01:00"), timing("B2", "2026-12-11T10:00:00+01:00", "2026-12-11T12:00:00+01:00"), timing("B3", "2027-06-01T10:00:00+02:00", "2027-06-01T12:00:00+02:00")])]);

test("persistance : sans classement disponible, toutes nouvelles → appels <= 2 et <= 24 h, chacune commitée une fois", async () => {
  const { db, log } = recordingStore();
  const res = sixNew(); const out = await ingest(db, res);
  assert.equal(out.status, "completed");
  assert(log.prepares.every(p => p.length <= 2));
  assert.equal(log.prepares.length, log.commits.length);
  assert.deepEqual(log.commits.flat().sort(), log.prepares.flat().sort());
  assert.equal(new Set(log.commits.flat()).size, res.length);
});

test("persistance : connues groupées par 100, nouvelles isolées en petits appels", async () => {
  const many = results([oaEvent(7, Array.from({ length: 150 }, (_, i) => timing(`K${i}`, new Date(Date.parse("2026-12-08T09:00:00Z") + i * DAY).toISOString(), new Date(Date.parse("2026-12-08T10:00:00Z") + i * DAY).toISOString())))]);
  // Connues : toutes sauf les 3 dernières dates (clé = "<recordId>@<début>").
  const lastThree = many.slice(-3).map(r => new Date(r.activity.startsAt).toISOString());
  const { db, log } = recordingStore({ knownKeys: k => !lastThree.some(at => k.includes(at)) });
  const out = await ingest(db, many);
  assert.equal(out.status, "completed");
  assert.deepEqual(log.prepares.map(p => p.length), [100, 47, 2, 1]);
});

test("persistance : délai dépassé à la préparation → rejeu en deux moitiés, aucune occurrence perdue ni doublée", async () => {
  const { db, log } = recordingStore({ failPrepare: (spec, n) => n === 1 ? timeout() : null });
  const res = sixNew(); const out = await ingest(db, res);
  assert.equal(out.status, "completed");
  assert.equal(log.prepares[0].length, 2, "premier appel de 2 nouvelles en échec");
  assert.deepEqual(log.prepares.slice(1, 3).map(p => p.length), [1, 1], "rejoué en deux moitiés");
  assert.deepEqual(log.prepares.slice(1, 3).flat(), log.prepares[0]);
  assert.equal(new Set(log.commits.flat()).size, res.length);
  assert.equal(log.commits.flat().length, res.length, "chaque occurrence commitée exactement une fois");
  assert(!log.commits.some(c => c.length === 2 && c.join() === log.prepares[0].join()), "aucun commit du groupe en échec");
});

test("persistance : délai sur un appel d'une seule occurrence → échec explicite, rien de commité pour elle", async () => {
  const { db, log } = recordingStore({ failPrepare: () => timeout() });
  const out = await ingest(db, sixNew());
  assert.equal(out.status, "failed");
  assert.equal(log.commits.length, 0);
});

test("persistance : délai pendant le COMMIT jamais rejoué par moitiés (sémantique existante)", async () => {
  const { db, log } = recordingStore({ failCommit: (env, n) => n === 1 ? timeout() : null });
  const out = await ingest(db, sixNew());
  assert.equal(out.status, "failed");
  assert(log.prepares.every(p => p.length <= 2));
  assert.equal(log.prepares.filter(p => p.length === 1 && log.prepares[0].includes(p[0])).length, 0, "pas de découpage après un échec de commit");
});

test("persistance : autre erreur de préparation non transformée en rejeu", async () => {
  const { db, log } = recordingStore({ failPrepare: () => Object.assign(new Error("OPENAGENDA_CONTEXT_TOO_LARGE"), { code: "P0001" }) });
  const out = await ingest(db, sixNew());
  assert.equal(out.status, "failed");
  assert.equal(log.prepares.length, 1);
  assert.equal(log.commits.length, 0);
});

test("persistance : une occurrence seule en délai → un unique rejeu séquentiel, puis commit unique", async () => {
  const one = results([oaEvent(5, [timing("S1", "2026-12-12T10:00:00+01:00", "2026-12-12T12:00:00+01:00")])]);
  let timeouts = 0;
  const { db, log } = recordingStore({ failPrepare: () => (timeouts++ === 0 ? timeout() : null) });
  const out = await ingest(db, one);
  assert.equal(out.status, "completed");
  assert.equal(log.prepares.length, 2, "un essai + un rejeu");
  assert.deepEqual(log.prepares[0], log.prepares[1]);
  assert.equal(log.commits.length, 1);
});

test("persistance : délais répétés → arrêt après le plafond, nombre d'appels borné, aucun commit", async () => {
  const { db, log } = recordingStore({ failPrepare: () => timeout() });
  const out = await ingest(db, sixNew());
  assert.equal(out.status, "failed");
  assert(log.prepares.length <= 7, `appels bornés (${log.prepares.length})`);
  assert.equal(log.commits.length, 0);
});
