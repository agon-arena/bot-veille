// Test-only extension for older in-file fixture stores, without changing their instrumentation.
function atomicFixture(Store) {
 const {MemoryStore}=require('./memory-store');
 for(const key of ['hydrate','loadOpenAgendaContext','commitOpenAgendaOccurrence','applyOpenAgendaDisappearances'])if(!Store.prototype[key])Store.prototype[key]=MemoryStore.prototype[key];
}
module.exports={atomicFixture};
