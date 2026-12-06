'use strict';
// Pure planning; one SQL RPC commits the complete occurrence and its observation.
const crypto=require('crypto');
const {compareActivities,mergeActivities,DECISIONS,openAgendaEventIds,ALGORITHM_VERSION}=require('./activity-deduplication');
const {sameInterval}=require('./datatourisme-occurrence-identity');
const hash=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
function planOccurrence({context,source,sourceRunId,ingestionId,index,metadata,payloadHash,validation,startedAt,helpers}) {
 const {rowToActivity,activityToRow,knownInput,reactivationStatus,organizerWarningNonBlocking,quarantineSignal}=helpers;
 const incoming=validation.activity,rows=context.activities;
 const operation=hash([sourceRunId,source.id,index]);
 const uuidFor=tag=>{const h=hash([operation,tag]).slice(0,32).split('');h[12]='8';h[16]=(8+(parseInt(h[16],16)%4)).toString(16);const x=h.join('');return `${x.slice(0,8)}-${x.slice(8,12)}-${x.slice(12,16)}-${x.slice(16,20)}-${x.slice(20)}`;};
 const exact=rows.flatMap(a=>a.provenances).filter(p=>p.source_id===source.id&&p.source_record_id===metadata.sourceRecordId&&p.source_occurrence_key===metadata.sourceOccurrenceKey);
 if(exact.length>1)throw Error('OPENAGENDA_IDENTITY_CONFLICT: clés multiples');
 const timings=new Set(incoming.externalIds.filter(e=>e.system==='openagenda-timing').map(e=>e.value)),events=openAgendaEventIds(incoming);
 let provenance=exact[0];
 if(!provenance&&timings.size){
  const possible=rows.filter(a=>{const ids=openAgendaEventIds(rowToActivity(a));return !ids.size||[...events].some(e=>ids.has(e));});
  const witnessed=[];
  for(const a of possible)for(const p of a.provenances.filter(p=>p.source_id===source.id)){
   const code=p.source_payload?.timing?.id;
   const aggregated=a.external_ids.some(e=>e.source_id===source.id&&e.system==='openagenda-timing'&&timings.has(e.value));
   if(aggregated&&!p.source_payload?.timing)throw Error('OPENAGENDA_IDENTITY_UNPROVEN: code sans témoin');
   if(timings.has(String(code))&&events.has(String(p.source_payload?.eventUid)))witnessed.push(p);
  }
  if(witnessed.length>1)throw Error('OPENAGENDA_IDENTITY_CONFLICT: témoins multiples');
  provenance=witnessed[0];
 }
 const candidates=rows.filter(a=>['active','review'].includes(a.record_status)&&Math.abs(Date.parse(a.starts_at)-Date.parse(incoming.startsAt))<=43200000);
 let existing=provenance&&rows.find(a=>a.id===provenance.activity_id),row,mode,decisions=[];
 let review=false;
 if(provenance){
  if(!existing)throw Error('OPENAGENDA_OCCURRENCE_INCONSISTENT');
  const input=knownInput(existing,provenance,incoming);
  let status=existing.record_status;
  if(status==='merged')throw Error('OPENAGENDA_OCCURRENCE_INCONSISTENT: activité fusionnée');
  if(status==='stale'){
   status=reactivationStatus(existing.id,context.decisions);
   if(validation.status==='NEEDS_REVIEW'&&existing.provenances.every(p=>p.id===provenance.id)){
    if(!organizerWarningNonBlocking(validation,source.connector_type)||candidates.some(c=>c.id!==existing.id&&compareActivities(rowToActivity(c),incoming).decision!==DECISIONS.DISTINCT))status='review';
   }
  }
  const {provenances,external_ids,...scalar}=existing;
  row=provenance.payload_hash===payloadHash?{...scalar,record_status:status,...(status!==existing.record_status?{updated_at:startedAt}:{})}:{...scalar,...activityToRow(mergeActivities(input,incoming).activity,status),updated_at:startedAt,last_seen_at:startedAt};
  mode='known';
 }else{
  const comparisons=candidates.map(candidate=>{let result=compareActivities(rowToActivity(candidate),incoming);if(result.decision===DECISIONS.MATCH&&!sameInterval({startsAt:candidate.starts_at,endsAt:candidate.ends_at},incoming))result={...result,decision:DECISIONS.REVIEW};return {candidate,result};});
  const eligible=validation.status==='VALID'||validation.status==='NEEDS_REVIEW'&&!validation.errors.length&&validation.warnings.length&&validation.warnings.every(w=>w.code==='organizer_name_missing');
  const matches=eligible?comparisons.filter(x=>x.result.decision===DECISIONS.MATCH):[];
  if(matches.length>1)throw Error('OPENAGENDA_IDENTITY_CONFLICT: plusieurs activités compatibles');
  if(matches.length){existing=matches[0].candidate;const {provenances,external_ids,...scalar}=existing;row={...scalar,...activityToRow(mergeActivities(rowToActivity(existing),incoming).activity,existing.record_status),last_seen_at:startedAt,updated_at:startedAt};mode='match';}
  else{
   const reviews=comparisons.filter(x=>x.result.decision===DECISIONS.REVIEW);
   review=validation.status==='NEEDS_REVIEW'&&!organizerWarningNonBlocking(validation,source.connector_type)||reviews.length>0;
   row={id:uuidFor('activity'),merged_into_id:null,...activityToRow(incoming,review?'review':'active'),first_seen_at:startedAt,last_seen_at:startedAt,created_at:startedAt,updated_at:startedAt};mode='create';
   decisions=reviews.map(({candidate,result})=>({ingestion_run_id:ingestionId,left_activity_id:candidate.id,right_activity_id:row.id,decision:'REVIEW',algorithm_version:ALGORITHM_VERSION,review_status:'pending',signals:[...result.signals,quarantineSignal({quarantinedActivityId:row.id,candidateActivityId:candidate.id,sourceId:source.id,metadata,activity:incoming})]}));
  }
 }
 const pv={...(provenance?Object.fromEntries(Object.entries(provenance).filter(([k])=>k!=='source')):{id:uuidFor('provenance'),first_seen_at:startedAt}),activity_id:row.id,source_id:source.id,source_record_id:metadata.sourceRecordId,source_occurrence_key:metadata.sourceOccurrenceKey,original_event_url:metadata.originalEventUrl,source_payload:metadata.sourcePayload,payload_hash:payloadHash,last_seen_at:startedAt,last_seen_run_id:sourceRunId,active:true};
 // Intent excludes random generated IDs, read snapshot and write timestamps: a lost response can be replayed.
 const intent={sourceId:source.id,sourceRunId,index,record:metadata.sourceRecordId,key:metadata.sourceOccurrenceKey,payloadHash,sourcePayload:metadata.sourcePayload,validation:validation.status};
 return {version:'openagenda-atomic-v1',operation,requestHash:hash(intent),contextToken:context.token,sourceId:source.id,sourceRunId,ingestionId,at:incoming.startsAt,endsAt:incoming.endsAt,occurrenceKey:metadata.sourceOccurrenceKey,timingIds:[...timings],mode,row,provenance:pv,externalIds:incoming.externalIds,decisions,observation:{source_run_id:sourceRunId,activity_id:row.id,provenance_id:pv.id,validation_status:validation.status,diagnostics:{errors:validation.errors,warnings:validation.warnings,sourceIndex:index,openagendaOperation:operation,openagendaRequestHash:hash(intent)}},created:mode==='create',review};
}


// Pure batch planning; the database revalidates this snapshot under the appropriate locks.
function batchContext(source, entries) {
 const {normalizedText}=require('./activity-deduplication');
 return {sourceId:source.id,items:entries.map(({metadata,validation,index})=>{const a=validation.activity;
  return {index,recordId:metadata.sourceRecordId,occurrenceKey:metadata.sourceOccurrenceKey,at:a.startsAt,city:normalizedText(a.city),address:normalizedText(a.address),latitude:a.latitude??null,longitude:a.longitude??null,
   ids:a.externalIds.map(e=>({system:normalizedText(e.system),value:e.value})),hosts:[...new Set(a.provenances.flatMap(p=>{try{return [new URL(p.originalEventUrl).hostname.toLowerCase()];}catch{return []}}))]};})};
}
function applyPlanned(context, request, source) {
 const previous=context.activities.find(a=>a.id===request.row.id);
 const provenances=(previous?.provenances||[]).filter(p=>p.id!==request.provenance.id);
 provenances.push({...request.provenance,source:{key:source.key,connector_type:source.connector_type,base_url:source.base_url}});
 const external_ids=[...(previous?.external_ids||[])];
 for(const e of request.externalIds)if(!external_ids.some(x=>x.source_id===source.id&&x.system===e.system&&x.value===e.value))external_ids.push({activity_id:request.row.id,source_id:source.id,...e});
 const row={...request.row,provenances,external_ids};
 const i=context.activities.findIndex(a=>a.id===row.id);if(i<0)context.activities.push(row);else context.activities[i]=row;
 context.decisions.push(...request.decisions.map((d,i)=>({...d,id:request.operation+':'+i})));
}
const canonical=value=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
function compactUnchanged(request, context) {
 const a=context.activities.find(a=>a.id===request.row.id),p=a?.provenances.find(p=>p.id===request.provenance.id);
 if(request.mode!=='known'||!a||!p||p.payload_hash!==request.provenance.payload_hash||canonical(request.row)!==canonical(Object.fromEntries(Object.entries(a).filter(([k])=>!['provenances','external_ids'].includes(k))))||canonical(p.source_payload)!==canonical(request.provenance.source_payload)||p.original_event_url!==request.provenance.original_event_url||!request.externalIds.every(e=>a.external_ids.some(x=>x.source_id===request.sourceId&&x.system===e.system&&x.value===e.value)))return request;
 return {...request,unchanged:true,row:{id:a.id},provenance:Object.fromEntries(['id','activity_id','source_id','source_record_id','source_occurrence_key','payload_hash','last_seen_at','last_seen_run_id','active'].map(k=>[k,request.provenance[k]])),externalIds:[]};
}
async function persistPreparedBatch({store,source,sourceRunId,ingestionId,entries,startedAt,helpers,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),clock=()=>require("node:perf_hooks").performance.now(),maintenanceWaitMs=30000}) {
 const spec=batchContext(source,entries);
 let envelope,plans,conflicts=0,busy=0,uncertain=0,maintenanceDeadline;
 while(true){
  if(!envelope){
   const context=await store.getOpenAgendaBatch(spec),view=structuredClone(context);plans=[];const requests=[];
   for(const entry of entries){const plan=planOccurrence({...entry,context:view,source,sourceRunId,ingestionId,startedAt,helpers});plans.push(plan);requests.push(compactUnchanged(plan,view));applyPlanned(view,plan,source);}
   envelope={version:'openagenda-atomic-batch-v1',context:spec,contextToken:context.token,contextScope:context.scope,requests};
  }
  try {const result=await store.commitOpenAgendaOccurrence(envelope);if(!Array.isArray(result?.results)||result.results.length!==entries.length)throw Object.assign(Error('OPENAGENDA_BATCH_RESPONSE_UNCERTAIN'),{code:'FETCH_ERROR'});return {results:result.results,plans};}
  catch(error){
   if(error.replayExhausted||error.cause?.replayExhausted)throw error;
   if(error.code==='40001'&&++conflicts<3){envelope=null;continue;}
   if(error.code==='55P03'){
    const availability=await store.getOpenAgendaBatch({probe:true});
    if(availability.maintenance){
     maintenanceDeadline??=clock()+maintenanceWaitMs;
     const remaining=maintenanceDeadline-clock();
     if(remaining<=0)throw error;
     // No transaction or locks are held during this wait. SQL remains NOWAIT.
     await sleep(Math.min(500,remaining));continue;
    }
   }
   if(['55P03','40P01'].includes(error.code)&&busy++<8){await sleep(Math.min(1000,50*2**busy));continue;}
   // On transport uncertainty replay the EXACT envelope, not a newly planned intention.
   if(['ECONNRESET','ETIMEDOUT','FETCH_ERROR'].includes(error.code)&&++uncertain<3)continue;
   throw error;
  }
 }
}
module.exports={planOccurrence,batchContext,applyPlanned,compactUnchanged,persistPreparedBatch};
