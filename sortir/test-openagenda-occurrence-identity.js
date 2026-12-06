'use strict';
// Synthetic fixtures only. No production snapshots, credentials or HTTP.
const test = require('node:test'), assert = require('node:assert/strict');
const {MemoryStore} = require('./test-helpers/memory-store');
const {persistSortirIngestion, createSupabaseSortirStore} = require('./supabase-persistence');
const {compareActivities, mergeActivities} = require('./activity-deduplication');
const day = n => new Date(`2026-11-${String(n).padStart(2,'0')}T00:00:00Z`);
const morning = '2026-12-17T13:30:00.000Z', afternoon = '2026-12-17T17:30:00.000Z';
function item(start=morning, end='2026-12-17T15:00:00.000Z', code='MORNING', overrides={}) {
  start = new Date(start).toISOString(); end = end && new Date(end).toISOString();
  const uid = String(overrides.uid || '4242'), occurrence = `openagenda:${uid}:${start}`;
  const activity = { title:'Atelier local synthétique', description:'Fixture de test locale.',
    startsAt:start, endsAt:end, timezone:'Europe/Paris', lifecycleStatus:'scheduled', locationType:'physical',
    venueName:'Bibliothèque de test',address:'1 rue Imaginaire',postalCode:'60300',city:'Senlis',country:'FR',latitude:49.2,longitude:2.58,
    organizers:[{name:'Organisateur de test'}],tags:[],admissionType:'free',confidence:0.95,fieldConfidence:{},evidence:[],
    provenances:[{sourceType:'api',sourceName:'Agenda local',sourceUrl:'https://api.openagenda.com/v2/agendas/local/events',originalEventUrl:`https://openagenda.com/events/${uid}`,externalId:occurrence,fetchedAt:day(1).toISOString()}],
    externalIds:[{system:'openagenda-event',value:uid},{system:'openagenda-occurrence',value:occurrence},...(code ? [{system:'openagenda-timing',value:code}] : [])], ...overrides };
  delete activity.uid;
  return {activity,sourcePayload:{version:'openagenda-occurrence-v1',eventUid:uid,timing:{begin:start,end,...(code ? {id:code} : {})}}};
}
const second = () => item(afternoon,'2026-12-17T19:00:00.000Z','AFTERNOON');
const source = (results,key='local-a',connectorType='openagenda_json') => ({key,connectorType,baseUrl:`https://api.openagenda.com/${key}`,results});
const ingest = (db,results,n=1,key='local-a',connectorType='openagenda_json') => persistSortirIngestion({store:db,sources:[source(results,key,connectorType)],now:day(n),staleAfterMs:0});
const business = db => structuredClone({activities:db.activities,provenances:db.provenances,externalIds:db.externalIds});
function references(db,id) {
  db.userReferences={favorites:[{id:'local-favorite',activityId:id}],promotions:[{id:'local-promotion',activityId:id,ingestionItemId:'local-historical-item'}],share:{id:'local-share',subjectId:id,snapshot:{startsAt:morning}},thread:{id:'local-private-thread',sourceEventId:'local-share'},participants:['local-p1','local-p2'],notifications:[{sourceEventId:'local-share',threadId:'local-private-thread'}]};
  return structuredClone(db.userReferences);
}

test('two same-day sessions remain distinct; source hours never become one continuous interval',async()=>{
  const db=new MemoryStore();const r=await ingest(db,[item(),second()]);assert.equal(r.status,'completed');
  assert.equal(db.activities.length,2);assert.equal(db.provenances.length,2);
  assert.deepEqual(db.activities.map(a=>[a.starts_at,a.ends_at]),[[morning,'2026-12-17T15:00:00.000Z'],[afternoon,'2026-12-17T19:00:00.000Z']]);
});
test('same occurrence from two agendas keeps its activity ID and source-specific provenances',async()=>{
  const db=new MemoryStore();await ingest(db,[item()]);const id=db.activities[0].id,refs=references(db,id);
  assert.equal((await ingest(db,[item()],2,'local-b')).status,'completed');assert.equal(db.activities.length,1);
  assert.equal(db.activities[0].id,id);assert.equal(db.provenances.length,2);assert.deepEqual(db.userReferences,refs);
});
test('multiple opening periods, including adjacent periods, are distinct technical occurrences',async()=>{
  for(const next of ['2026-12-17T12:00:00Z','2026-12-17T13:00:00Z']){
    const db=new MemoryStore();await ingest(db,[item('2026-12-17T09:00:00Z','2026-12-17T12:00:00Z','A'),item(next,'2026-12-17T17:00:00Z','B')]);
    assert.equal(db.activities.length,2);
  }
});
test('OpenAgenda URL alone cannot merge distinct starts, even five minutes apart',()=>{
  const a=item().activity,b=item('2026-12-17T13:35:00Z','2026-12-17T15:00:00Z').activity;
  a.externalIds=[];b.externalIds=[];assert.equal(compareActivities(a,b).decision,'DISTINCT');
  assert.throws(()=>mergeActivities(a,b),/Fusion refusée/);
});
test('missing event UID still uses occurrence identity; same start and discrepant end requires review',()=>{
  const a=item().activity,b=second().activity;a.externalIds=a.externalIds.filter(e=>e.system!=='openagenda-event');b.externalIds=b.externalIds.filter(e=>e.system!=='openagenda-event');
  assert.equal(compareActivities(a,b).decision,'DISTINCT');
  assert.equal(compareActivities(a,{...a,endsAt:'2026-12-17T15:15:00Z'}).decision,'REVIEW');
});
test('equivalent offsets represent one occurrence, not an editorial duplication',async()=>{
  const db=new MemoryStore();await ingest(db,[item()]);await ingest(db,[item('2026-12-17T14:30:00+01:00','2026-12-17T16:00:00+01:00')],2,'local-b');assert.equal(db.activities.length,1);
});
test('known end-time correction preserves activity/provenance IDs, references and historical items',async()=>{
  const db=new MemoryStore();await ingest(db,[item()]);const a=db.activities[0].id,p=db.provenances[0].id,refs=references(db,a),old=structuredClone(db.items);
  const r=await ingest(db,[item(morning,'2026-12-17T15:20:00Z')],2);assert.equal(r.status,'completed');
  assert.equal(db.activities.length,1);assert.equal(db.activities[0].id,a);assert.equal(db.provenances[0].id,p);assert.equal(db.activities[0].ends_at,'2026-12-17T15:20:00.000Z');
  assert.deepEqual(db.items.slice(0,old.length),old);assert.deepEqual(db.userReferences,refs);
});
test('proved timing-ID start correction outside the 12h window preserves stable IDs and is replayable',async()=>{
  const db=new MemoryStore();await ingest(db,[item()]);const a=db.activities[0].id,p=db.provenances[0].id,refs=references(db,a);
  const moved=item('2026-12-20T09:00:00Z','2026-12-20T10:30:00Z');assert.equal((await ingest(db,[moved],2)).status,'completed');
  assert.equal(db.activities.length,1);assert.equal(db.activities[0].id,a);assert.equal(db.provenances[0].id,p);
  assert.equal(db.provenances[0].source_record_id,'openagenda:4242:2026-12-20T09:00:00.000Z');
  assert.equal((await ingest(db,[moved],3)).status,'completed');assert.equal(db.activities.length,1);assert.deepEqual(db.userReferences,refs);
});
test('no timing witness: a different start is distinct and never takes over the old ID',async()=>{
  const db=new MemoryStore();await ingest(db,[item(morning,'2026-12-17T15:00:00Z',null)]);const id=db.activities[0].id;
  await ingest(db,[item(afternoon,'2026-12-17T19:00:00Z',null)],2);assert.equal(db.activities.length,2);assert.equal(db.activities[0].id,id);assert.equal(db.activities[0].starts_at,morning);
});
test('a timing code is scoped to source AND event, not a globally unique identifier',async()=>{
  const db=new MemoryStore();await ingest(db,[item()]);await ingest(db,[item(afternoon,'2026-12-17T19:00:00Z','MORNING',{uid:'9999',title:'Autre événement indépendant'})],2);
  assert.equal(db.activities.length,2);
  await ingest(db,[second()],3,'local-b');assert.equal(db.activities.length,3);
});
test('two entries reusing a timing code or occurrence key with conflicting periods fail before business writes',async()=>{
  for(const entries of [[item(),item(afternoon,'2026-12-17T19:00:00Z','MORNING')],[item(),item(morning,'2026-12-17T16:00:00Z','OTHER')]]){
    const db=new MemoryStore();assert.notEqual((await ingest(db,entries)).status,'completed');assert.equal(db.activities.length,0);assert.equal(db.provenances.length,0);
  }
});
test('a start change cannot overwrite another occurrence already at the target key',async()=>{
  const db=new MemoryStore();await ingest(db,[item(),second()]);const before=business(db);
  const r=await ingest(db,[item(afternoon,'2026-12-17T19:00:00Z','MORNING')],2);assert.notEqual(r.status,'completed');assert.deepEqual(business(db),before);
});
test('both old and moved keys in one input cannot authorize a schedule correction',async()=>{
  const db=new MemoryStore();await ingest(db,[item()]);const before=business(db);
  const r=await ingest(db,[item(),item('2026-12-18T13:30:00Z','2026-12-18T15:00:00Z')],2);assert.notEqual(r.status,'completed');assert.deepEqual(business(db),before);
});
test('known legacy collapse is fenced before hash-unchanged fast path or content updates; no auto-repair',async()=>{
  for(const change of [false,true]){
    const db=new MemoryStore();await ingest(db,[item(),second()]);const id=db.activities[0].id,other=db.activities[1].id;
    for(const p of db.provenances)if(p.activity_id===other)p.activity_id=id;
    for(const e of db.externalIds)if(e.activity_id===other)e.activity_id=id;
    db.activities=db.activities.filter(a=>a.id!==other);const before=business(db),refs=references(db,id);
    const incoming=item();if(change)incoming.activity.description='Description modifiée localement';
    assert.notEqual((await ingest(db,[incoming],2)).status,'completed');assert.deepEqual(business(db),before);assert.deepEqual(db.userReferences,refs);
  }
});
test('a source correction conflicting with other provenance hours is fenced, not silently propagated',async()=>{
  const db=new MemoryStore();await ingest(db,[item()]);await ingest(db,[item()],2,'local-b');const before=business(db);
  assert.notEqual((await ingest(db,[item(morning,'2026-12-17T15:20:00Z')],3)).status,'completed');assert.deepEqual(business(db),before);
});
test('cancellation and disappearance affect their occurrence, never its sibling or user references',async()=>{
  const db=new MemoryStore();await ingest(db,[item(),second()]);const refs=references(db,db.activities[0].id),cancelled=item();cancelled.activity.lifecycleStatus='cancelled';
  await ingest(db,[cancelled,second()],2);assert.equal(db.activities[0].lifecycle_status,'cancelled');assert.equal(db.activities[1].lifecycle_status,'scheduled');
  await ingest(db,[cancelled],3);assert.equal(db.activities[0].record_status,'active');assert.equal(db.activities[1].record_status,'stale');assert.deepEqual(db.userReferences,refs);
});
test('repeating an identical multisource ingestion preserves identities and never deletes history',async()=>{
  const db=new MemoryStore();await ingest(db,[item(),second()]);await ingest(db,[item(),second()],1,'local-b');
  const ids=db.activities.map(a=>a.id),pids=db.provenances.map(p=>p.id),e=structuredClone(db.externalIds),history=structuredClone(db.items);
  await ingest(db,[item(),second()],2);await ingest(db,[item(),second()],2,'local-b');
  assert.deepEqual(db.activities.map(a=>a.id),ids);assert.deepEqual(db.provenances.map(p=>p.id),pids);assert.deepEqual(db.externalIds,e);assert.deepEqual(db.items.slice(0,history.length),history);
});
test('legacy iCalendar identity matches the same JSON occurrence and keeps distinct hours apart',async()=>{
  const db=new MemoryStore(),legacy=item();legacy.activity.externalIds=[{system:'ical',value:'4242//20261217T133000Z'}];legacy.activity.provenances[0].externalId='4242//20261217T133000Z';
  legacy.sourcePayload={startsAt:morning,endsAt:'2026-12-17T15:00:00Z'};
  await ingest(db,[legacy],1,'legacy','openagenda_ical');const id=db.activities[0].id;assert.equal((await ingest(db,[item()],2)).status,'completed');
  assert.equal(db.activities.length,1);assert.equal(db.activities[0].id,id);assert(db.externalIds.some(e=>e.system==='ical'));
  await ingest(db,[second()],3);assert.equal(db.activities.length,2);
});
test('aggregate timing aliases with no retained source witness cannot authorize a start change',async()=>{
  const db=new MemoryStore();await ingest(db,[item()]);db.provenances[0].source_payload={startsAt:morning,endsAt:'2026-12-17T15:00:00Z'};const before=business(db);
  assert.notEqual((await ingest(db,[item('2026-12-18T13:30:00Z','2026-12-18T15:00:00Z')],2)).status,'completed');assert.deepEqual(business(db),before);
});
test('interrupted time update rolls back exactly and replay succeeds atomically',async()=>{
  const db=new MemoryStore();await ingest(db,[item()]);const update=db.updateActivity.bind(db);db.updateActivity=async()=>{throw Error('local injected failure');};
  const moved=item('2026-12-18T13:30:00Z','2026-12-18T15:00:00Z');assert.notEqual((await ingest(db,[moved],2)).status,'completed');db.updateActivity=update;
  const before=business(db);assert.equal((await ingest(db,[moved],3)).status,'completed');assert.equal(db.activities.length,1);assert.equal(db.activities[0].starts_at,moved.activity.startsAt);
});
test('real store timing lookup is source-scoped, bounded and rejects a truncated result',async()=>{
  const calls=[];let data=[];
  const client={from(table){calls.push(['from',table]);const q={};for(const m of ['select','eq','in','limit'])q[m]=(...args)=>{calls.push([m,...args]);return q;};q.then=(resolve,reject)=>Promise.resolve({data,error:null}).then(resolve,reject);return q;}};
  const db=createSupabaseSortirStore(client);db.getActivitiesBatch=async()=>[];
  assert.deepEqual(await db.findOpenAgendaTimingProvenances('local-source',['A']),[]);
  assert(calls.some(x=>x[0]==='eq'&&x[1]==='source_id'&&x[2]==='local-source'));assert(calls.some(x=>x[0]==='limit'&&x[1]===1001));
  data=Array.from({length:1001},()=>({activity_id:'local'}));await assert.rejects(()=>db.findOpenAgendaTimingProvenances('local-source',['A']),/tronquée/);
});

test('a correctly sealed historical manifest for the previous codeHash remains refused',()=>{
  const W=require('./organizer-review-writer'),F=require('./test-helpers/organizer-writer-fixture');
  const f=F.fixture(),current=W.buildWritePlan({snapshot:f.snapshot,result:f.result,batchSize:75});
  W.validatePlan(current,current.planHash);
  const {planHash,...stale}=current;stale.codeHash='1b1feff8f66eb18f10176c9ce15b753a331672dfcc2a17fc647c429608452a74';
  assert.notEqual(stale.codeHash,W.codeHash());stale.planHash=W.hash(stale);
  assert.throws(()=>W.validatePlan(stale,stale.planHash),/Exact current plan authorization/);
});

test('real store accepts a retained timing witness, rejects unproved aliases and ignores another event namespace',async()=>{
  const rows=[{activity_id:'local-activity',value:'CODE'}];
  const client={from(){const q={};for(const m of ['select','eq','in','limit','abortSignal'])q[m]=()=>q;q.then=(a,b)=>Promise.resolve({data:rows,error:null}).then(a,b);return q;}};
  const store=createSupabaseSortirStore(client);
  const p={id:'local-prov',source_id:'local-source',source_record_id:`openagenda:4242:${morning}`,source_payload:{eventUid:'4242',timing:{id:'CODE',begin:morning,end:'2026-12-17T15:00:00Z'}}};
  store.getActivitiesBatch=async()=>[{id:'local-activity',starts_at:morning,ends_at:'2026-12-17T15:00:00Z',external_ids:[{system:'openagenda-event',value:'4242'}],provenances:[p]}];
  assert.deepEqual((await store.findOpenAgendaTimingProvenances('local-source',['CODE'],['4242'])).map(x=>x.id),['local-prov']);
  p.source_payload={startsAt:morning,endsAt:'2026-12-17T15:00:00Z'};
  await assert.rejects(()=>store.findOpenAgendaTimingProvenances('local-source',['CODE'],['4242']),/IDENTITY_UNPROVEN/);
  assert.deepEqual(await store.findOpenAgendaTimingProvenances('local-source',['CODE'],['other-event']),[]);
});
test('a duplicated retained timing witness cannot choose an arbitrary activity for a moved start',async()=>{
  const db=new MemoryStore();await ingest(db,[item(),second()]);
  db.provenances[1].source_payload.timing.id='MORNING';
  await db.upsertExternalIds(db.activities[1].id,db.sources[0].id,[{system:'openagenda-timing',value:'MORNING'}]);
  const before=business(db);assert.notEqual((await ingest(db,[item('2026-12-18T13:30:00Z','2026-12-18T15:00:00Z')],2)).status,'completed');assert.deepEqual(business(db),before);
});
test('non-OpenAgenda collectors keep their previous identity rules and make no timing lookup',async()=>{
  const db=new MemoryStore();db.findOpenAgendaTimingProvenances=async()=>{throw Error('OpenAgenda lookup forbidden for another collector');};
  const a=item(),b=item('2026-12-17T13:35:00Z','2026-12-17T15:05:00Z');
  for(const x of [a,b]){x.activity.externalIds=[{system:'fixture-event',value:'one'}];x.activity.provenances=[{sourceType:'api',sourceName:'Local other source',sourceUrl:'https://fixture.invalid/api',originalEventUrl:'https://fixture.invalid/one',externalId:'one',fetchedAt:day(1).toISOString()}];}
  const run=(x,n)=>persistSortirIngestion({store:db,sources:[{key:'other',connectorType:'mobilizon',baseUrl:'https://fixture.invalid/api',results:[x]}],now:day(n),staleAfterMs:0});
  assert.equal((await run(a,1)).status,'completed');assert.equal(db.activities.length,1);
  assert.equal((await run(b,2)).status,'completed');assert.equal(db.activities.length,1);
});
