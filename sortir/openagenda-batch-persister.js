"use strict";
const { persistSortirIngestion } = require("./supabase-persistence");
const { CompactCandidateCache } = require("./compact-candidate-cache");

// Adaptateur partagé par le pilote et le scheduler : décisions existantes, transactions
// complètes par occurrence ; aucun client n'est créé ici.
// Les tranches/deltas ne certifient pas la couverture d'une source : pas de disparition.
function createOpenAgendaBatchPersister({ store, now, batchSize = 100 }) {
  if (!store || now == null || !Number.isFinite(+new Date(now))) throw new Error("Store et instant explicites obligatoires");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) throw new Error("Taille de tranche OpenAgenda invalide");
  for (const method of ["loadOpenAgendaContext", "commitOpenAgendaOccurrence", "applyOpenAgendaDisappearances"]) {
    if (typeof store[method] !== "function") throw new Error(`Primitive groupée obligatoire : ${method}`);
  }
  const stats = { atomicRequests: 0, batches: 0 };
  const target = new Proxy(store, { get(inner,key) {
    const value=inner[key];
    if(key==='commitOpenAgendaOccurrence')return async request=>{stats.atomicRequests++;return value.call(inner,request);};
    return typeof value==='function'?value.bind(inner):value;
  }});
  const candidateCache = new CompactCandidateCache();
  const persist = async ({ key, baseUrl, results }) => {
    if (!key || !baseUrl) throw new Error("Identité de source OpenAgenda obligatoire");
    const outcomes = [];
    let batch = [];
    async function flush() {
      if (!batch.length) return;
      const result = await persistSortirIngestion({ store: target, now: new Date(now), reconcileDisappearances: false, candidateCache,
        sources: [{ key, baseUrl, connectorType: "openagenda_json", results: batch }] });
      outcomes.push(result); stats.batches++;
      if (result.status !== "completed") throw new Error("Tranche OpenAgenda incomplète : arrêt et rejeu nécessaires");
      batch = [];
    }
    try {
      for (const item of results) { batch.push(item); if (batch.length === batchSize) await flush(); }
      await flush();
      return outcomes;
    } catch (error) {
      error.outcomes = outcomes;
      throw error;
    }
  };
  persist.stats = stats;
  persist.candidateCache = candidateCache;
  persist.purgeCandidateCache = () => candidateCache.purge();
  return persist;
}
module.exports = { createOpenAgendaBatchPersister };
