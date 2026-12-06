"use strict";

// Store de simulation extrait de test-supabase-persistence.js. Aucun client réseau.
class MemoryStore {
  constructor() { this.seq = 0; this.sources = []; this.ingestions = []; this.sourceRuns = []; this.activities = []; this.provenances = []; this.externalIds = []; this.items = []; this.decisions = []; this.payloadWrites = 0; }
  id(prefix) { this.seq += 1; return `${prefix}-${this.seq}`; }
  async ensureSource(row) { let found = this.sources.find((x) => x.key === row.key); if (!found) { found = { id: this.id("src"), key: row.key, connector_type: row.connectorType, base_url: row.baseUrl }; this.sources.push(found); } return found; }
  async createIngestionRun(row) { const value = { id: this.id("ing"), ...row }; this.ingestions.push(value); return value; }
  async updateIngestionRun(id, row) { Object.assign(this.ingestions.find((x) => x.id === id), row); }
  async createSourceRun(row) { const value = { id: this.id("run"), ...row }; this.sourceRuns.push(value); return value; }
  async updateSourceRun(id, row) { Object.assign(this.sourceRuns.find((x) => x.id === id), row); }
  async findProvenance(sourceId, recordId, occurrenceKey) { return this.provenances.find((x) => x.source_id === sourceId && (x.source_record_id || "") === (recordId || "") && x.source_occurrence_key === occurrenceKey) || null; }
  async findProvenancesBatch(sourceId, occurrenceKeys) { const keys = new Set(occurrenceKeys); return this.provenances.filter((x) => x.source_id === sourceId && keys.has(x.source_occurrence_key)); }
  async findOpenAgendaKnownOccurrences(sourceId, occurrenceKeys) { const keys = new Set(occurrenceKeys); return this.provenances.filter((x) => x.source_id === sourceId && keys.has(x.source_occurrence_key) && ['active', 'review'].includes(this.activities.find((a) => a.id === x.activity_id)?.record_status)).map((x) => ({ recordId: x.source_record_id, occurrenceKey: x.source_occurrence_key })); }
  async findOpenAgendaTimingProvenances(sourceId, timingIds, eventIds = []) {
    const ids = new Set(timingIds), activities = new Set(this.externalIds.filter(e => e.source_id === sourceId && e.system === 'openagenda-timing' && ids.has(e.value)).map(e => e.activity_id));
    const result = [];
    for (const p of this.provenances.filter(p => p.source_id === sourceId && activities.has(p.activity_id))) {
      const knownEvents = this.externalIds.filter(e => e.activity_id === p.activity_id && e.system === 'openagenda-event').map(e => e.value);
      if (eventIds.length && knownEvents.length && !eventIds.some(id => knownEvents.includes(id))) continue;
      if (!p.source_payload?.timing) throw new Error('OPENAGENDA_IDENTITY_UNPROVEN: code agrégé sans correspondance source');
      if (ids.has(String(p.source_payload.timing.id))) result.push(p);
    }
    return result;
  }
  hydrate(row) { return { ...row, provenances: this.provenances.filter((p) => p.activity_id === row.id).map((p) => ({ ...p, source: this.sources.find((s) => s.id === p.source_id) })), external_ids: this.externalIds.filter((id) => id.activity_id === row.id) }; }
  async loadOpenAgendaContext({ sourceId, occurrenceKey, timingIds, at }) {
    const known = new Set(this.provenances.filter(p => p.source_id === sourceId && (p.source_occurrence_key === occurrenceKey || timingIds.includes(String(p.source_payload?.timing?.id)))).map(p => p.activity_id));
    for (const e of this.externalIds) if (e.source_id === sourceId && e.system === 'openagenda-timing' && timingIds.includes(e.value)) known.add(e.activity_id);
    const activities = this.activities.filter(a => known.has(a.id) || ['active','review'].includes(a.record_status) && Math.abs(Date.parse(a.starts_at)-Date.parse(at)) <= 43200000).map(a => this.hydrate(a));
    const ids = new Set(activities.map(a => a.id)), decisions = this.decisions.filter(d => ids.has(d.left_activity_id) || ids.has(d.right_activity_id));
    const context = structuredClone({activities,decisions});
    return {...context,token:require('crypto').createHash('sha256').update(JSON.stringify(context)).digest('hex')};
  }
  async commitOpenAgendaOccurrence(r) {
    const saved = this.items.find(i => i.diagnostics?.openagendaOperation === r.operation);
    if (saved) {
      if (saved.diagnostics.openagendaRequestHash !== r.requestHash) throw Error('OPENAGENDA_REPLAY_CONFLICT');
      const provenance=this.provenances.find(p=>p.id===saved.provenance_id);return {activity:await this.getActivity(provenance.activity_id),provenance,replayed:true,effect:saved.diagnostics.openagendaEffect};
    }
    const current = await this.loadOpenAgendaContext(r);
    if (current.token !== r.contextToken) throw Object.assign(Error('OPENAGENDA_CONCURRENT_CHANGE'),{code:'40001'});
    const backup = structuredClone({activities:this.activities,provenances:this.provenances,externalIds:this.externalIds,items:this.items,decisions:this.decisions,payloadWrites:this.payloadWrites,seq:this.seq});
    try {
      const prior=this.activities.find(a=>a.id===r.row.id);
      const effect={activityId:r.row.id,created:r.mode==='create',updated:r.mode!=='create'&&require('../supabase-persistence').stableJson(prior)!==require('../supabase-persistence').stableJson(r.row)};
      if (r.mode === 'create') await this.createActivity(r.row); else await this.updateActivity(r.row.id,r.row);
      if (r.mode === 'known') {const patch={...r.provenance};if(JSON.stringify(this.provenances.find(p=>p.id===patch.id).source_payload)===JSON.stringify(patch.source_payload))delete patch.source_payload;await this.updateProvenance(r.provenance.id,patch);} else await this.createProvenanceIdempotent(r.provenance);
      await this.upsertExternalIds(r.row.id,r.sourceId,r.externalIds);
      for (const d of r.decisions) await this.insertDedupDecision(d);
      await this.insertCollectionItem({...r.observation,diagnostics:{...r.observation.diagnostics,openagendaEffect:effect}});
      return {activity:await this.getActivity(r.row.id),provenance:this.provenances.find(p=>p.id===r.provenance.id),created:r.created,replayed:false,effect};
    } catch(error) {Object.assign(this,backup);throw error;}
  }
  async applyOpenAgendaDisappearances(args) {
    const backup=structuredClone({activities:this.activities,provenances:this.provenances});
    try {await this.applyDisappearances(args);} catch(error) {Object.assign(this,backup);throw error;}
  }
  async getActivity(id) { const row = this.activities.find((x) => x.id === id); if (!row) throw new Error("activité absente"); return this.hydrate(row); }
  async getActivitiesBatch(ids) { const set = new Set(ids); return this.activities.filter((x) => set.has(x.id)).map((x) => this.hydrate(x)); }
  async listCandidateActivitiesInRange(startIso, endIso) { const start = Date.parse(startIso), end = Date.parse(endIso); return this.activities.filter((x) => ["active", "review"].includes(x.record_status) && Date.parse(x.starts_at) >= start && Date.parse(x.starts_at) <= end).map((x) => this.hydrate(x)); }
  // Mêmes colonnes réduites que le store Supabase, par pages de 500.
  async scanCandidateKeysInRange(startIso, endIso, onPage) { const start = Date.parse(startIso), end = Date.parse(endIso); const rows = this.activities.filter((x) => ["active", "review"].includes(x.record_status) && Date.parse(x.starts_at) >= start && Date.parse(x.starts_at) <= end).map((x) => this.hydrate(x)).sort((a, b) => a.id < b.id ? -1 : 1).map((r) => ({ id: r.id, starts_at: r.starts_at, city: r.city, address: r.address, latitude: r.latitude, longitude: r.longitude, provenances: r.provenances.map((p) => ({ original_event_url: p.original_event_url })), external_ids: r.external_ids.map((e) => ({ system: e.system, value: e.value })) })); for (let i = 0; i === 0 || i < rows.length; i += 500) onPage(rows.slice(i, i + 500)); }
  async createActivity(row) { const value = { id: this.id("act"), merged_into_id: null, ...row }; this.activities.push(value); return value; }
  async updateActivity(id, row) { const value = this.activities.find((x) => x.id === id); Object.assign(value, row); return value; }
  async markActivityMerged(id, canonicalId) { return this.updateActivity(id, { record_status: "merged", merged_into_id: canonicalId }); }
  async updateProvenance(id, row) { if (Object.prototype.hasOwnProperty.call(row, "source_payload")) this.payloadWrites += 1; const value = this.provenances.find((x) => x.id === id); Object.assign(value, row); return value; }
  async touchProvenancesBatch(ids, touch) { const set = new Set(ids); for (const p of this.provenances) if (set.has(p.id)) Object.assign(p, touch); }
  async moveProvenances(fromId, toId) { for (const p of this.provenances) if (p.activity_id === fromId) p.activity_id = toId; }
  async moveExternalIds(fromId, toId) { for (const id of this.externalIds.filter((x) => x.activity_id === fromId)) if (!this.externalIds.some((x) => x.activity_id === toId && x.source_id === id.source_id && x.system === id.system && x.value === id.value)) this.externalIds.push({ ...id, activity_id: toId }); this.externalIds = this.externalIds.filter((x) => x.activity_id !== fromId); }
  async createProvenanceIdempotent(row) { const existing = await this.findProvenance(row.source_id, row.source_record_id, row.source_occurrence_key); if (existing) return existing; const value = { id: this.id("prov"), ...row }; this.provenances.push(value); this.payloadWrites += 1; return value; }
  async upsertExternalIds(activityId, sourceId, ids) { for (const id of ids) if (!this.externalIds.some((x) => x.activity_id === activityId && x.source_id === sourceId && x.system === id.system && x.value === id.value)) this.externalIds.push({ activity_id: activityId, source_id: sourceId, system: id.system, value: id.value }); }
  async insertCollectionItem(row) { const value = { id: this.id("item"), ...row }; this.items.push(value); return value; }
  async insertCollectionItemsBatch(rows) { for (const row of rows) this.items.push({ id: this.id("item"), ...row }); }
  async insertDedupDecision(row) { if (row.left_activity_id === row.right_activity_id) return null; if (!this.decisions.some((x) => x.left_activity_id === row.left_activity_id && x.right_activity_id === row.right_activity_id && x.algorithm_version === row.algorithm_version)) this.decisions.push({ id: this.id("decision"), ...row }); }
  async applyDisappearances({ sourceId, sourceRunId, cutoff }) { const affected = new Set(); for (const p of this.provenances) if (p.source_id === sourceId && p.active && p.last_seen_run_id !== sourceRunId && p.last_seen_at < cutoff) { p.active = false; affected.add(p.activity_id); } for (const id of affected) if (!this.provenances.some((p) => p.activity_id === id && p.active)) await this.updateActivity(id, { record_status: "stale" }); }
  // Primitives groupées de la même interface que le store Supabase, sans réseau.
  async createActivitiesBatch(rows) { return Promise.all(rows.map(row => this.createActivity(row))); }
  async createProvenancesBatch(rows) { return Promise.all(rows.map(row => this.createProvenanceIdempotent(row))); }
  async insertDedupDecisionsBatch(rows) { for (const row of rows) await this.insertDedupDecision(row); }
  async upsertExternalIdsBatch(rows) { for (const row of rows) await this.upsertExternalIds(row.activity_id, row.source_id, [{ system: row.system, value: row.value }]); }
  async flipActivitiesBatch(ids, patch) { for (const id of ids) await this.updateActivity(id, patch); }
  async countFinalActivities() { return this.activities.filter((x) => x.record_status === "active").length; }
}

module.exports = { MemoryStore };
