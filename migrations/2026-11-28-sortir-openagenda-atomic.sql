-- Local preparation only. Production execution requires separate authorization.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='30s';
-- Same order as the writer; NOWAIT prevents a DDL/old-writer lock inversion.
LOCK TABLE public.sortir_activities,public.sortir_provenances,public.sortir_external_ids,public.sortir_collection_items,public.sortir_dedup_decisions IN SHARE MODE NOWAIT;
CREATE UNIQUE INDEX sortir_openagenda_operation_uidx ON public.sortir_collection_items ((diagnostics->>'openagendaOperation')) WHERE diagnostics ? 'openagendaOperation';
CREATE INDEX sortir_openagenda_timing_witness_idx ON public.sortir_provenances (source_id, (source_payload->'timing'->>'id')) WHERE source_payload->'timing'->>'id' IS NOT NULL;
CREATE FUNCTION public.sortir_openagenda_context(p_source_id uuid,p_occurrence_key text,p_timing_ids text[],p_at timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $body$
DECLARE ctx jsonb; n integer;
BEGIN
 IF cardinality(p_timing_ids)>20 OR p_occurrence_key IS NULL OR p_at IS NULL THEN RAISE EXCEPTION 'OPENAGENDA_CONTEXT_INVALID'; END IF;
 WITH selected AS (
 SELECT a.id FROM public.sortir_activities a WHERE a.record_status IN ('active','review') AND a.starts_at BETWEEN p_at-interval '12 hours' AND p_at+interval '12 hours'
 UNION SELECT p.activity_id FROM public.sortir_provenances p WHERE p.source_id=p_source_id AND (p.source_occurrence_key=p_occurrence_key OR p.source_payload->'timing'->>'id'=ANY(p_timing_ids))
 UNION SELECT e.activity_id FROM public.sortir_external_ids e WHERE e.source_id=p_source_id AND e.system='openagenda-timing' AND e.value=ANY(p_timing_ids)
 ), limited AS (SELECT id FROM selected ORDER BY id LIMIT 2001), hydrated AS (
 SELECT a.id,to_jsonb(a)||jsonb_build_object('provenances',coalesce((SELECT jsonb_agg(to_jsonb(p)||jsonb_build_object('source',jsonb_build_object('key',s.key,'connector_type',s.connector_type,'base_url',s.base_url)) ORDER BY p.id) FROM public.sortir_provenances p JOIN public.sortir_sources s ON s.id=p.source_id WHERE p.activity_id=a.id),'[]'::jsonb),'external_ids',coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.source_id,e.system,e.value) FROM public.sortir_external_ids e WHERE e.activity_id=a.id),'[]'::jsonb)) row
 FROM public.sortir_activities a JOIN limited l ON l.id=a.id)
 SELECT jsonb_build_object('activities',coalesce((SELECT jsonb_agg(row ORDER BY id) FROM hydrated),'[]'::jsonb),'decisions',coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM public.sortir_dedup_decisions d WHERE d.left_activity_id IN (SELECT id FROM limited) OR d.right_activity_id IN (SELECT id FROM limited)),'[]'::jsonb)),(SELECT count(*) FROM limited) INTO ctx,n;
 IF n>=2001 THEN RAISE EXCEPTION 'OPENAGENDA_CONTEXT_TOO_LARGE'; END IF;
 RETURN ctx||jsonb_build_object('token',encode(sha256(convert_to(ctx::text,'UTF8')),'hex'));
END $body$;
CREATE FUNCTION public.sortir_openagenda_prepare(p_batch jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $body$
DECLARE ctx jsonb; n integer; snapshot_token text;
BEGIN
 -- A bounded read-only probe: no query text, backend identity or private data.
 IF p_batch->>'probe'='true' THEN
  RETURN jsonb_build_object('maintenance',EXISTS(SELECT 1 FROM pg_catalog.pg_locks WHERE granted AND pid<>pg_backend_pid() AND mode='ShareUpdateExclusiveLock' AND relation IN ('public.sortir_activities'::regclass,'public.sortir_provenances'::regclass,'public.sortir_external_ids'::regclass,'public.sortir_collection_items'::regclass,'public.sortir_dedup_decisions'::regclass)));
 END IF;
 IF jsonb_typeof(p_batch->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(p_batch->'items') NOT BETWEEN 1 AND 100 OR p_batch->>'sourceId' IS NULL THEN RAISE EXCEPTION 'OPENAGENDA_BATCH_INVALID'; END IF;
 WITH targets AS MATERIALIZED (
 SELECT x.*, (SELECT array_agg(e->>'value') FROM jsonb_array_elements(x.ids)e WHERE e->>'system'='openagenda timing') timing_ids
 FROM jsonb_to_recordset(p_batch->'items') AS x("recordId" text,"occurrenceKey" text,at timestamptz,city text,address text,latitude double precision,longitude double precision,ids jsonb,hosts jsonb)
 ), known AS MATERIALIZED (
 SELECT t."occurrenceKey",t."recordId",p.activity_id FROM targets t JOIN public.sortir_provenances p ON p.source_id=(p_batch->>'sourceId')::uuid AND p.source_occurrence_key=t."occurrenceKey" AND p.source_record_id IS NOT DISTINCT FROM t."recordId"
 ), unresolved AS MATERIALIZED (
 SELECT t.* FROM targets t WHERE NOT EXISTS(SELECT 1 FROM known k JOIN public.sortir_activities a ON a.id=k.activity_id WHERE k."occurrenceKey"=t."occurrenceKey" AND k."recordId" IS NOT DISTINCT FROM t."recordId" AND a.record_status IN ('active','review'))
 ), selected AS (
 SELECT activity_id id FROM known
 UNION SELECT p.activity_id FROM public.sortir_provenances p WHERE p.source_id=(p_batch->>'sourceId')::uuid AND p.source_payload->'timing'->>'id'=ANY(ARRAY(SELECT unnest(t.timing_ids) FROM unresolved t))
 UNION SELECT e.activity_id FROM public.sortir_external_ids e WHERE e.source_id=(p_batch->>'sourceId')::uuid AND e.system='openagenda-timing' AND e.value=ANY(ARRAY(SELECT unnest(t.timing_ids) FROM unresolved t))
 UNION SELECT a.id FROM public.sortir_activities a WHERE a.record_status IN ('active','review') AND a.starts_at BETWEEN (SELECT min(at)-interval '12 hours' FROM unresolved) AND (SELECT max(at)+interval '12 hours' FROM unresolved)
 AND EXISTS(SELECT 1 FROM unresolved t WHERE a.starts_at BETWEEN t.at-interval '12 hours' AND t.at+interval '12 hours' AND (
 -- Same conservative prefilter as candidate-prefilter.js. No title/score approximation.
 EXISTS(SELECT 1 FROM jsonb_array_elements(t.ids)i WHERE i->>'system'='datatourisme poi')
 OR (t.city<>'' AND btrim(regexp_replace(lower(regexp_replace(normalize(coalesce(a.city,''),NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))=t.city)
 OR (t.address<>'' AND btrim(regexp_replace(lower(regexp_replace(normalize(coalesce(a.address,''),NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))=t.address)
 OR (t.latitude IS NOT NULL AND t.longitude IS NOT NULL AND a.latitude IS NOT NULL AND a.longitude IS NOT NULL AND
 power(sin(radians(a.latitude-t.latitude)/2),2)+cos(radians(a.latitude))*cos(radians(t.latitude))*power(sin(radians(a.longitude-t.longitude)/2),2)<=power(sin(200.0/6371000/2),2))
 OR EXISTS(SELECT 1 FROM public.sortir_external_ids e JOIN LATERAL jsonb_array_elements(t.ids)i ON true WHERE e.activity_id=a.id AND btrim(e.value)=btrim(i->>'value') AND btrim(regexp_replace(lower(regexp_replace(normalize(e.system,NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))=i->>'system')
 OR EXISTS(SELECT 1 FROM public.sortir_provenances p WHERE p.activity_id=a.id AND p.original_event_url IS NOT NULL AND (t.hosts ? lower(substring(p.original_event_url from '^[Hh][Tt][Tt][Pp][Ss]?://([^/:?#]+)')) OR p.original_event_url ~ '[@\[\u0080-\uffff]' OR p.original_event_url !~ '^[Hh][Tt][Tt][Pp][Ss]?://'))
 ))
 ), limited AS MATERIALIZED (SELECT id FROM selected ORDER BY id LIMIT 5001), hydrated AS (
 SELECT a.id,to_jsonb(a)||jsonb_build_object('provenances',coalesce((SELECT jsonb_agg(to_jsonb(p)||jsonb_build_object('source',jsonb_build_object('key',s.key,'connector_type',s.connector_type,'base_url',s.base_url)) ORDER BY p.id) FROM public.sortir_provenances p JOIN public.sortir_sources s ON s.id=p.source_id WHERE p.activity_id=a.id),'[]'::jsonb),'external_ids',coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.source_id,e.system,e.value) FROM public.sortir_external_ids e WHERE e.activity_id=a.id),'[]'::jsonb)) row FROM public.sortir_activities a JOIN limited l ON l.id=a.id
 ), versions AS (
 SELECT 'a:'||a.id::text k,a.xmin::text v FROM public.sortir_activities a JOIN limited l ON l.id=a.id
 UNION ALL SELECT 'p:'||p.id::text,p.xmin::text FROM public.sortir_provenances p JOIN limited l ON l.id=p.activity_id
 UNION ALL SELECT jsonb_build_array('e',e.activity_id,e.source_id,e.system,e.value)::text,e.xmin::text FROM public.sortir_external_ids e JOIN limited l ON l.id=e.activity_id
 UNION ALL SELECT 'd:'||d.id::text,d.xmin::text FROM public.sortir_dedup_decisions d WHERE d.left_activity_id IN (SELECT id FROM limited) OR d.right_activity_id IN (SELECT id FROM limited)
 UNION ALL SELECT 's:'||s.id::text,s.xmin::text FROM public.sortir_sources s WHERE s.id IN (SELECT p.source_id FROM public.sortir_provenances p JOIN limited l ON l.id=p.activity_id)
 ) SELECT jsonb_build_object('activities',CASE WHEN p_batch->>'tokenOnly'='true' THEN '[]'::jsonb ELSE coalesce((SELECT jsonb_agg(row ORDER BY id) FROM hydrated),'[]'::jsonb) END,'decisions',CASE WHEN p_batch->>'tokenOnly'='true' THEN '[]'::jsonb ELSE coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM public.sortir_dedup_decisions d WHERE d.left_activity_id IN (SELECT id FROM limited) OR d.right_activity_id IN (SELECT id FROM limited)),'[]'::jsonb) END,'scope',CASE WHEN NOT EXISTS(SELECT 1 FROM unresolved) THEN 'known' ELSE 'candidates' END),(SELECT count(*) FROM limited),encode(sha256(convert_to(coalesce((SELECT jsonb_agg(jsonb_build_array(k,v) ORDER BY k)::text FROM versions),'[]'),'UTF8')),'hex') INTO ctx,n,snapshot_token;
 IF n>=5001 THEN RAISE EXCEPTION 'OPENAGENDA_CONTEXT_TOO_LARGE'; END IF;
 RETURN ctx||jsonb_build_object('token',snapshot_token);
END $body$;
CREATE FUNCTION public.sortir_openagenda_commit(p_request jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog,public AS $body$
DECLARE r jsonb:=p_request; saved public.sortir_collection_items; a public.sortir_activities; p public.sortir_provenances; ctx jsonb; e jsonb; d jsonb; result jsonb; oldp public.sortir_provenances; n integer; activity_changed boolean:=false;
BEGIN
 IF p_request->>'version'='openagenda-atomic-batch-v1' THEN
 DECLARE spec jsonb:=p_request->'context'; initial jsonb; batch_results jsonb:='[]'::jsonb; all_replayed boolean; ids uuid[];
 BEGIN
  IF jsonb_typeof(p_request->'requests') IS DISTINCT FROM 'array' OR jsonb_array_length(p_request->'requests') NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'OPENAGENDA_BATCH_INVALID'; END IF;
  IF (SELECT count(DISTINCT q->>'operation') FROM jsonb_array_elements(p_request->'requests')q)<>jsonb_array_length(p_request->'requests') OR (SELECT count(DISTINCT q->>'sourceRunId') FROM jsonb_array_elements(p_request->'requests')q)<>1 OR (SELECT count(DISTINCT q->>'ingestionId') FROM jsonb_array_elements(p_request->'requests')q)<>1 THEN RAISE EXCEPTION 'OPENAGENDA_BATCH_INVALID'; END IF;
  IF coalesce(p_request->>'contextToken','') !~ '^[0-9a-f]{64}$' OR coalesce(p_request->>'contextScope','') NOT IN ('known','candidates') OR spec ? 'probe' OR jsonb_typeof(spec->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(spec->'items')<>jsonb_array_length(p_request->'requests') THEN RAISE EXCEPTION 'OPENAGENDA_BATCH_CONTEXT_INVALID'; END IF;
  PERFORM set_config('lock_timeout','1s',true);
  -- OA writers serialize without taking a maintenance-incompatible table lock.
  IF NOT pg_try_advisory_xact_lock(730284719349011::bigint) THEN RAISE EXCEPTION 'OPENAGENDA_WRITER_BUSY' USING ERRCODE='55P03'; END IF;
  SELECT bool_and(EXISTS(SELECT 1 FROM public.sortir_collection_items i WHERE i.diagnostics ? 'openagendaOperation' AND i.diagnostics->>'openagendaOperation'=q->>'operation')) INTO all_replayed FROM jsonb_array_elements(p_request->'requests')q;
  IF NOT all_replayed THEN
   PERFORM id FROM public.sortir_sources ORDER BY id FOR SHARE NOWAIT;
   IF p_request->>'contextScope'='known' AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_request->'requests')q WHERE q->>'mode' IS DISTINCT FROM 'known') THEN
    SELECT array_agg(DISTINCT (entry->'row'->>'id')::uuid) INTO ids FROM jsonb_array_elements(p_request->'requests')entry;
    -- Acquire ordinary DML modes before row locks: no later table-lock upgrade can deadlock with DDL/legacy writers.
    -- ROW EXCLUSIVE is compatible with VACUUM's SHARE UPDATE EXCLUSIVE; it does not serialize other DML.
    LOCK TABLE public.sortir_activities,public.sortir_provenances,public.sortir_external_ids,public.sortir_collection_items,public.sortir_dedup_decisions IN ROW EXCLUSIVE MODE NOWAIT;
    -- Parent rows first, then children in deterministic order. FOR UPDATE also blocks new FK links.
    PERFORM id FROM public.sortir_activities WHERE id=ANY(ids) ORDER BY id FOR UPDATE NOWAIT;
    PERFORM id FROM public.sortir_provenances WHERE activity_id=ANY(ids) ORDER BY id FOR UPDATE NOWAIT;
    PERFORM activity_id FROM public.sortir_external_ids WHERE activity_id=ANY(ids) ORDER BY activity_id,source_id,system,value FOR UPDATE NOWAIT;
   ELSE
    -- Rare identity decisions need phantom protection against unchanged non-OA writers.
    -- Fail immediately and retry outside this transaction if maintenance/writers are active.
    LOCK TABLE public.sortir_activities,public.sortir_provenances,public.sortir_external_ids,public.sortir_collection_items,public.sortir_dedup_decisions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
   END IF;
   ctx:=public.sortir_openagenda_prepare(spec||jsonb_build_object('tokenOnly',true));
   IF (p_request->>'contextScope'='known' AND ctx->>'scope'<>'known') OR ctx->>'token' IS DISTINCT FROM p_request->>'contextToken' THEN RAISE EXCEPTION 'OPENAGENDA_CONCURRENT_CHANGE' USING ERRCODE='40001'; END IF;
  END IF;
  IF NOT all_replayed AND ctx->>'scope'='known' AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_request->'requests')q WHERE q->>'unchanged' IS DISTINCT FROM 'true') THEN
   -- This path does not change scalar activities, identifiers, payloads or links.
   -- Validate every receipt and identity before either of the two grouped writes.
   IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_request->'requests')q
    LEFT JOIN public.sortir_provenances pv ON pv.id=(q->'provenance'->>'id')::uuid
    LEFT JOIN public.sortir_activities ac ON ac.id=pv.activity_id
    WHERE q->>'version' IS DISTINCT FROM 'openagenda-atomic-v1' OR q->>'mode' IS DISTINCT FROM 'known' OR coalesce(q->>'operation','') !~ '^[0-9a-f]{64}$' OR coalesce(q->>'requestHash','') !~ '^[0-9a-f]{64}$'
     OR q->'externalIds' IS DISTINCT FROM '[]'::jsonb OR q->'decisions' IS DISTINCT FROM '[]'::jsonb OR q->'row'->>'id' IS NULL OR q->'provenance'->>'activity_id' IS NULL OR q->'observation'->>'activity_id' IS NULL OR q->'observation'->>'provenance_id' IS NULL OR q->>'at' IS NULL OR q->'provenance'->>'last_seen_at' IS NULL OR q->'observation'->>'validation_status' NOT IN ('VALID','NEEDS_REVIEW')
     OR q->>'sourceId' IS DISTINCT FROM spec->>'sourceId' OR pv.id IS NULL OR ac.id IS NULL OR ac.id<>(q->'row'->>'id')::uuid OR pv.source_id<>(q->>'sourceId')::uuid OR pv.activity_id<>(q->'provenance'->>'activity_id')::uuid OR pv.payload_hash IS DISTINCT FROM q->'provenance'->>'payload_hash' OR pv.source_record_id IS DISTINCT FROM q->'provenance'->>'source_record_id' OR pv.source_occurrence_key IS DISTINCT FROM q->>'occurrenceKey'
     OR ac.record_status NOT IN ('active','review') OR ac.starts_at<>(q->>'at')::timestamptz OR ac.ends_at IS DISTINCT FROM (q->>'endsAt')::timestamptz
     OR (q->'observation'->>'activity_id')::uuid<>ac.id OR (q->'observation'->>'provenance_id')::uuid<>pv.id OR q->'observation'->'diagnostics'->>'openagendaOperation' IS DISTINCT FROM q->>'operation' OR q->'observation'->'diagnostics'->>'openagendaRequestHash' IS DISTINCT FROM q->>'requestHash'
     OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(spec->'items')x WHERE (x->>'index')::int=(q->'observation'->'diagnostics'->>'sourceIndex')::int AND x->>'occurrenceKey'=q->>'occurrenceKey' AND x->>'recordId' IS NOT DISTINCT FROM q->'provenance'->>'source_record_id' AND (x->>'at')::timestamptz=(q->>'at')::timestamptz)
     OR NOT EXISTS(SELECT 1 FROM public.sortir_source_runs sr JOIN public.sortir_ingestion_runs ir ON ir.id=sr.ingestion_run_id JOIN public.sortir_sources src ON src.id=sr.source_id WHERE sr.id=(q->>'sourceRunId')::uuid AND sr.source_id=pv.source_id AND sr.ingestion_run_id=(q->>'ingestionId')::uuid AND sr.status='running' AND ir.status='running' AND src.connector_type IN ('openagenda_json','openagenda_ical'))
   ) THEN RAISE EXCEPTION 'OPENAGENDA_UNCHANGED_IDENTITY_INVALID'; END IF;
   -- Run locks prevent an operator closing a run between validation and write.
   PERFORM sr.id FROM public.sortir_source_runs sr JOIN public.sortir_ingestion_runs ir ON ir.id=sr.ingestion_run_id JOIN public.sortir_sources src ON src.id=sr.source_id WHERE sr.id=ANY(ARRAY(SELECT (q->>'sourceRunId')::uuid FROM jsonb_array_elements(p_request->'requests')q)) AND sr.status='running' AND ir.status='running' AND src.connector_type IN ('openagenda_json','openagenda_ical') ORDER BY sr.id FOR SHARE OF sr,ir,src;
   IF NOT FOUND THEN RAISE EXCEPTION 'OPENAGENDA_RUN_INVALID'; END IF;
   IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_request->'requests')q JOIN public.sortir_collection_items ci ON ci.diagnostics ? 'openagendaOperation' AND ci.diagnostics->>'openagendaOperation'=q->>'operation' WHERE ci.diagnostics->>'openagendaRequestHash' IS DISTINCT FROM q->>'requestHash' OR ci.source_run_id<>(q->>'sourceRunId')::uuid) THEN RAISE EXCEPTION 'OPENAGENDA_REPLAY_CONFLICT'; END IF;
   UPDATE public.sortir_provenances pv SET last_seen_at=(q->'provenance'->>'last_seen_at')::timestamptz,last_seen_run_id=(q->>'sourceRunId')::uuid,active=true FROM jsonb_array_elements(p_request->'requests')q WHERE pv.id=(q->'provenance'->>'id')::uuid AND NOT EXISTS(SELECT 1 FROM public.sortir_collection_items ci WHERE ci.diagnostics ? 'openagendaOperation' AND ci.diagnostics->>'openagendaOperation'=q->>'operation');
   INSERT INTO public.sortir_collection_items(source_run_id,activity_id,provenance_id,validation_status,diagnostics)
   SELECT (q->>'sourceRunId')::uuid,(q->'row'->>'id')::uuid,(q->'provenance'->>'id')::uuid,q->'observation'->>'validation_status',(q->'observation'->'diagnostics')||jsonb_build_object('openagendaEffect',jsonb_build_object('activityId',q->'row'->>'id','created',false,'updated',false)) FROM jsonb_array_elements(p_request->'requests')q WHERE NOT EXISTS(SELECT 1 FROM public.sortir_collection_items ci WHERE ci.diagnostics ? 'openagendaOperation' AND ci.diagnostics->>'openagendaOperation'=q->>'operation');
   RETURN jsonb_build_object('results',(SELECT jsonb_agg(jsonb_build_object('activityId',q->'row'->>'id','provenanceId',q->'provenance'->>'id','created',false,'effect',jsonb_build_object('activityId',q->'row'->>'id','created',false,'updated',false))) FROM jsonb_array_elements(p_request->'requests')q));
  END IF;
  FOR r IN SELECT value FROM jsonb_array_elements(p_request->'requests') LOOP
   activity_changed:=false;
 IF r->>'version' IS DISTINCT FROM 'openagenda-atomic-v1' OR coalesce(r->>'operation','') !~ '^[0-9a-f]{64}$' OR coalesce(r->>'requestHash','') !~ '^[0-9a-f]{64}$' OR coalesce(r->>'mode','') NOT IN ('create','known','match') OR jsonb_typeof(r->'externalIds') IS DISTINCT FROM 'array' OR jsonb_typeof(r->'decisions') IS DISTINCT FROM 'array' OR jsonb_array_length(r->'externalIds')>100 OR jsonb_array_length(r->'decisions')>2000 THEN RAISE EXCEPTION 'OPENAGENDA_REQUEST_INVALID'; END IF;
 -- No SECURITY DEFINER and no new table privileges: callers need their existing DML rights.
 -- These short locks close phantom races even with a non-OpenAgenda writer.

 SELECT * INTO saved FROM public.sortir_collection_items WHERE diagnostics ? 'openagendaOperation' AND diagnostics->>'openagendaOperation'=r->>'operation';
 IF FOUND THEN
  IF saved.diagnostics->>'openagendaRequestHash' IS DISTINCT FROM r->>'requestHash' OR saved.source_run_id<>(r->>'sourceRunId')::uuid THEN RAISE EXCEPTION 'OPENAGENDA_REPLAY_CONFLICT'; END IF;
  SELECT * INTO p FROM public.sortir_provenances WHERE id=saved.provenance_id; SELECT * INTO a FROM public.sortir_activities WHERE id=p.activity_id;
  -- The receipt is historical. Follow the provenance's current activity, never assume equality with saved.activity_id.
  IF a.id IS NULL OR p.id IS NULL OR p.source_id<>(r->>'sourceId')::uuid THEN RAISE EXCEPTION 'OPENAGENDA_RECEIPT_INCONSISTENT'; END IF;
  batch_results:=batch_results||jsonb_build_array(jsonb_build_object('activityId',a.id,'provenanceId',p.id,'replayed',true,'created',false,'effect',saved.diagnostics->'openagendaEffect')); CONTINUE;
 END IF;
 PERFORM sr.id FROM public.sortir_source_runs sr JOIN public.sortir_ingestion_runs ir ON ir.id=sr.ingestion_run_id JOIN public.sortir_sources s ON s.id=sr.source_id WHERE sr.id=(r->>'sourceRunId')::uuid AND sr.source_id=(r->>'sourceId')::uuid AND sr.ingestion_run_id=(r->>'ingestionId')::uuid AND sr.status='running' AND ir.status='running' AND s.connector_type IN ('openagenda_json','openagenda_ical') FOR SHARE OF sr,ir,s;
 IF NOT FOUND THEN RAISE EXCEPTION 'OPENAGENDA_RUN_INVALID'; END IF;
 IF r->>'sourceId' IS DISTINCT FROM spec->>'sourceId' OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(spec->'items')x WHERE (x->>'index')::int=(r->'observation'->'diagnostics'->>'sourceIndex')::int AND x->>'occurrenceKey'=r->>'occurrenceKey' AND (x->>'at')::timestamptz=(r->>'at')::timestamptz AND x->>'recordId' IS NOT DISTINCT FROM r->'provenance'->>'source_record_id') THEN RAISE EXCEPTION 'OPENAGENDA_BATCH_IDENTITY_INVALID'; END IF;
 IF r->>'unchanged'='true' THEN
  SELECT * INTO a FROM public.sortir_activities WHERE id=(r->'row'->>'id')::uuid;
  SELECT * INTO p FROM public.sortir_provenances WHERE id=(r->'provenance'->>'id')::uuid;
  IF r->>'mode'<>'known' OR a.id IS NULL OR p.id IS NULL OR p.activity_id<>a.id OR p.source_id<>(r->>'sourceId')::uuid OR p.payload_hash IS DISTINCT FROM r->'provenance'->>'payload_hash' OR a.record_status NOT IN ('active','review') OR a.starts_at<>(r->>'at')::timestamptz OR a.ends_at IS DISTINCT FROM (r->>'endsAt')::timestamptz OR p.source_record_id IS DISTINCT FROM r->'provenance'->>'source_record_id' OR p.source_occurrence_key IS DISTINCT FROM r->>'occurrenceKey' THEN RAISE EXCEPTION 'OPENAGENDA_UNCHANGED_IDENTITY_INVALID'; END IF;
  r:=r||jsonb_build_object('row',to_jsonb(a),'provenance',to_jsonb(p)||(r->'provenance'));
 END IF;
 a:=jsonb_populate_record(NULL::public.sortir_activities,r->'row');p:=jsonb_populate_record(NULL::public.sortir_provenances,r->'provenance');
 IF a.id IS NULL OR p.id IS NULL OR p.activity_id<>a.id OR p.source_id<>(r->>'sourceId')::uuid OR p.last_seen_run_id<>(r->>'sourceRunId')::uuid OR p.source_occurrence_key IS DISTINCT FROM r->>'occurrenceKey' OR a.starts_at<>(r->>'at')::timestamptz OR a.ends_at IS DISTINCT FROM (r->>'endsAt')::timestamptz OR a.record_status NOT IN ('active','review','stale') THEN RAISE EXCEPTION 'OPENAGENDA_IDENTITY_INVALID'; END IF;
 IF r->>'mode'='create' THEN
  INSERT INTO public.sortir_activities SELECT a.*;
 ELSE
  IF r->>'mode' NOT IN ('known','match') OR NOT EXISTS(SELECT 1 FROM public.sortir_activities x WHERE x.id=a.id) THEN RAISE EXCEPTION 'OPENAGENDA_ACTIVITY_INVALID'; END IF;
  SELECT to_jsonb(x) IS DISTINCT FROM to_jsonb(a) INTO activity_changed FROM public.sortir_activities x WHERE x.id=a.id;
  -- Explicit scalar columns, never delete/reinsert an existing activity or its references.
  IF activity_changed THEN
  UPDATE public.sortir_activities x SET title=a.title,description=a.description,starts_at=a.starts_at,ends_at=a.ends_at,timezone=a.timezone,lifecycle_status=a.lifecycle_status,location_type=a.location_type,venue_name=a.venue_name,address=a.address,postal_code=a.postal_code,city=a.city,country=a.country,latitude=a.latitude,longitude=a.longitude,online_url=a.online_url,booking_url=a.booking_url,admission_type=a.admission_type,organizers=a.organizers,category=a.category,subcategory=a.subcategory,tags=a.tags,image_url=a.image_url,confidence=a.confidence,field_confidence=a.field_confidence,evidence=a.evidence,record_status=a.record_status,last_seen_at=a.last_seen_at,updated_at=a.updated_at WHERE x.id=a.id;
  END IF;
 END IF;
 SELECT * INTO oldp FROM public.sortir_provenances WHERE id=p.id;
 IF FOUND THEN
  IF r->>'mode'<>'known' OR oldp.activity_id<>a.id OR oldp.source_id<>p.source_id THEN RAISE EXCEPTION 'OPENAGENDA_PROVENANCE_INVALID'; END IF;
  IF r->>'unchanged'='true' THEN
   UPDATE public.sortir_provenances x SET last_seen_at=p.last_seen_at,last_seen_run_id=p.last_seen_run_id,active=true WHERE x.id=p.id;
  ELSE
  UPDATE public.sortir_provenances x SET source_record_id=p.source_record_id,source_occurrence_key=p.source_occurrence_key,original_event_url=p.original_event_url,source_payload=p.source_payload,payload_hash=p.payload_hash,last_seen_at=p.last_seen_at,last_seen_run_id=p.last_seen_run_id,active=p.active WHERE x.id=p.id;
  END IF;
 ELSE
  IF r->>'mode'='known' THEN RAISE EXCEPTION 'OPENAGENDA_PROVENANCE_MISSING'; END IF;
  INSERT INTO public.sortir_provenances SELECT p.*;
 END IF;
 FOR e IN SELECT value FROM jsonb_array_elements(r->'externalIds') LOOP
  INSERT INTO public.sortir_external_ids(activity_id,source_id,system,value) SELECT a.id,p.source_id,e->>'system',e->>'value' WHERE NOT EXISTS(SELECT 1 FROM public.sortir_external_ids x WHERE x.activity_id=a.id AND x.source_id=p.source_id AND x.system=e->>'system' AND x.value=e->>'value') ON CONFLICT DO NOTHING;
 END LOOP;
 FOR d IN SELECT value FROM jsonb_array_elements(r->'decisions') LOOP
  IF d->>'decision'<>'REVIEW' OR (d->>'right_activity_id')::uuid<>a.id OR (d->>'ingestion_run_id')::uuid<>(r->>'ingestionId')::uuid THEN RAISE EXCEPTION 'OPENAGENDA_DECISION_INVALID'; END IF;
  INSERT INTO public.sortir_dedup_decisions(ingestion_run_id,left_activity_id,right_activity_id,decision,algorithm_version,signals,review_status) VALUES((d->>'ingestion_run_id')::uuid,(d->>'left_activity_id')::uuid,a.id,'REVIEW',d->>'algorithm_version',d->'signals','pending');
 END LOOP;
 IF (r->'observation'->>'activity_id')::uuid<>a.id OR (r->'observation'->>'provenance_id')::uuid<>p.id OR r->'observation'->'diagnostics'->>'openagendaOperation' IS DISTINCT FROM r->>'operation' OR r->'observation'->'diagnostics'->>'openagendaRequestHash' IS DISTINCT FROM r->>'requestHash' THEN RAISE EXCEPTION 'OPENAGENDA_OBSERVATION_INVALID'; END IF;
 INSERT INTO public.sortir_collection_items(source_run_id,activity_id,provenance_id,validation_status,diagnostics) VALUES((r->>'sourceRunId')::uuid,a.id,p.id,r->'observation'->>'validation_status',(r->'observation'->'diagnostics')||jsonb_build_object('openagendaEffect',jsonb_build_object('activityId',a.id,'created',r->>'mode'='create','updated',activity_changed)));
 batch_results:=batch_results||jsonb_build_array(jsonb_build_object('activityId',a.id,'provenanceId',p.id,'replayed',false,'created',r->>'mode'='create','effect',jsonb_build_object('activityId',a.id,'created',r->>'mode'='create','updated',activity_changed)));

  END LOOP;
  RETURN jsonb_build_object('results',batch_results);
 END;
 END IF;
 IF r->>'version' IS DISTINCT FROM 'openagenda-atomic-v1' OR coalesce(r->>'operation','') !~ '^[0-9a-f]{64}$' OR coalesce(r->>'requestHash','') !~ '^[0-9a-f]{64}$' OR coalesce(r->>'mode','') NOT IN ('create','known','match') OR jsonb_typeof(r->'externalIds') IS DISTINCT FROM 'array' OR jsonb_typeof(r->'decisions') IS DISTINCT FROM 'array' OR jsonb_array_length(r->'externalIds')>100 OR jsonb_array_length(r->'decisions')>2000 THEN RAISE EXCEPTION 'OPENAGENDA_REQUEST_INVALID'; END IF;
 -- No SECURITY DEFINER and no new table privileges: callers need their existing DML rights.
 -- These short locks close phantom races even with a non-OpenAgenda writer.
 PERFORM set_config('lock_timeout','1s',true);
 LOCK TABLE public.sortir_activities,public.sortir_provenances,public.sortir_external_ids,public.sortir_collection_items,public.sortir_dedup_decisions IN SHARE ROW EXCLUSIVE MODE;
 SELECT * INTO saved FROM public.sortir_collection_items WHERE diagnostics ? 'openagendaOperation' AND diagnostics->>'openagendaOperation'=r->>'operation';
 IF FOUND THEN
  IF saved.diagnostics->>'openagendaRequestHash' IS DISTINCT FROM r->>'requestHash' OR saved.source_run_id<>(r->>'sourceRunId')::uuid THEN RAISE EXCEPTION 'OPENAGENDA_REPLAY_CONFLICT'; END IF;
  SELECT * INTO p FROM public.sortir_provenances WHERE id=saved.provenance_id; SELECT * INTO a FROM public.sortir_activities WHERE id=p.activity_id;
  -- The receipt is historical. Follow the provenance's current activity, never assume equality with saved.activity_id.
  IF a.id IS NULL OR p.id IS NULL OR p.source_id<>(r->>'sourceId')::uuid THEN RAISE EXCEPTION 'OPENAGENDA_RECEIPT_INCONSISTENT'; END IF;
  RETURN jsonb_build_object('activity',to_jsonb(a),'provenance',to_jsonb(p),'replayed',true,'created',false,'effect',saved.diagnostics->'openagendaEffect');
 END IF;
 PERFORM sr.id FROM public.sortir_source_runs sr JOIN public.sortir_ingestion_runs ir ON ir.id=sr.ingestion_run_id JOIN public.sortir_sources s ON s.id=sr.source_id WHERE sr.id=(r->>'sourceRunId')::uuid AND sr.source_id=(r->>'sourceId')::uuid AND sr.ingestion_run_id=(r->>'ingestionId')::uuid AND sr.status='running' AND ir.status='running' AND s.connector_type IN ('openagenda_json','openagenda_ical') FOR SHARE OF sr,ir,s;
 IF NOT FOUND THEN RAISE EXCEPTION 'OPENAGENDA_RUN_INVALID'; END IF;
 ctx:=public.sortir_openagenda_context((r->>'sourceId')::uuid,r->>'occurrenceKey',ARRAY(SELECT jsonb_array_elements_text(r->'timingIds')),(r->>'at')::timestamptz);
 IF ctx->>'token' IS DISTINCT FROM r->>'contextToken' THEN RAISE EXCEPTION 'OPENAGENDA_CONCURRENT_CHANGE' USING ERRCODE='40001'; END IF;
 a:=jsonb_populate_record(NULL::public.sortir_activities,r->'row');p:=jsonb_populate_record(NULL::public.sortir_provenances,r->'provenance');
 IF a.id IS NULL OR p.id IS NULL OR p.activity_id<>a.id OR p.source_id<>(r->>'sourceId')::uuid OR p.last_seen_run_id<>(r->>'sourceRunId')::uuid OR p.source_occurrence_key IS DISTINCT FROM r->>'occurrenceKey' OR a.starts_at<>(r->>'at')::timestamptz OR a.ends_at IS DISTINCT FROM (r->>'endsAt')::timestamptz OR a.record_status NOT IN ('active','review','stale') THEN RAISE EXCEPTION 'OPENAGENDA_IDENTITY_INVALID'; END IF;
 IF r->>'mode'='create' THEN
  INSERT INTO public.sortir_activities SELECT a.*;
 ELSE
  IF r->>'mode' NOT IN ('known','match') OR NOT EXISTS(SELECT 1 FROM public.sortir_activities x WHERE x.id=a.id) THEN RAISE EXCEPTION 'OPENAGENDA_ACTIVITY_INVALID'; END IF;
  SELECT to_jsonb(x) IS DISTINCT FROM to_jsonb(a) INTO activity_changed FROM public.sortir_activities x WHERE x.id=a.id;
  -- Explicit scalar columns, never delete/reinsert an existing activity or its references.
  IF activity_changed THEN
  UPDATE public.sortir_activities x SET title=a.title,description=a.description,starts_at=a.starts_at,ends_at=a.ends_at,timezone=a.timezone,lifecycle_status=a.lifecycle_status,location_type=a.location_type,venue_name=a.venue_name,address=a.address,postal_code=a.postal_code,city=a.city,country=a.country,latitude=a.latitude,longitude=a.longitude,online_url=a.online_url,booking_url=a.booking_url,admission_type=a.admission_type,organizers=a.organizers,category=a.category,subcategory=a.subcategory,tags=a.tags,image_url=a.image_url,confidence=a.confidence,field_confidence=a.field_confidence,evidence=a.evidence,record_status=a.record_status,last_seen_at=a.last_seen_at,updated_at=a.updated_at WHERE x.id=a.id;
  END IF;
 END IF;
 SELECT * INTO oldp FROM public.sortir_provenances WHERE id=p.id;
 IF FOUND THEN
  IF r->>'mode'<>'known' OR oldp.activity_id<>a.id OR oldp.source_id<>p.source_id THEN RAISE EXCEPTION 'OPENAGENDA_PROVENANCE_INVALID'; END IF;
  UPDATE public.sortir_provenances x SET source_record_id=p.source_record_id,source_occurrence_key=p.source_occurrence_key,original_event_url=p.original_event_url,source_payload=p.source_payload,payload_hash=p.payload_hash,last_seen_at=p.last_seen_at,last_seen_run_id=p.last_seen_run_id,active=p.active WHERE x.id=p.id;
 ELSE
  IF r->>'mode'='known' THEN RAISE EXCEPTION 'OPENAGENDA_PROVENANCE_MISSING'; END IF;
  INSERT INTO public.sortir_provenances SELECT p.*;
 END IF;
 FOR e IN SELECT value FROM jsonb_array_elements(r->'externalIds') LOOP
  INSERT INTO public.sortir_external_ids(activity_id,source_id,system,value) VALUES(a.id,p.source_id,e->>'system',e->>'value') ON CONFLICT DO NOTHING;
 END LOOP;
 FOR d IN SELECT value FROM jsonb_array_elements(r->'decisions') LOOP
  IF d->>'decision'<>'REVIEW' OR (d->>'right_activity_id')::uuid<>a.id OR (d->>'ingestion_run_id')::uuid<>(r->>'ingestionId')::uuid THEN RAISE EXCEPTION 'OPENAGENDA_DECISION_INVALID'; END IF;
  INSERT INTO public.sortir_dedup_decisions(ingestion_run_id,left_activity_id,right_activity_id,decision,algorithm_version,signals,review_status) VALUES((d->>'ingestion_run_id')::uuid,(d->>'left_activity_id')::uuid,a.id,'REVIEW',d->>'algorithm_version',d->'signals','pending');
 END LOOP;
 IF (r->'observation'->>'activity_id')::uuid<>a.id OR (r->'observation'->>'provenance_id')::uuid<>p.id OR r->'observation'->'diagnostics'->>'openagendaOperation' IS DISTINCT FROM r->>'operation' OR r->'observation'->'diagnostics'->>'openagendaRequestHash' IS DISTINCT FROM r->>'requestHash' THEN RAISE EXCEPTION 'OPENAGENDA_OBSERVATION_INVALID'; END IF;
 INSERT INTO public.sortir_collection_items(source_run_id,activity_id,provenance_id,validation_status,diagnostics) VALUES((r->>'sourceRunId')::uuid,a.id,p.id,r->'observation'->>'validation_status',(r->'observation'->'diagnostics')||jsonb_build_object('openagendaEffect',jsonb_build_object('activityId',a.id,'created',r->>'mode'='create','updated',activity_changed)));
 RETURN jsonb_build_object('activity',to_jsonb(a),'provenance',to_jsonb(p),'replayed',false,'created',r->>'mode'='create','effect',jsonb_build_object('activityId',a.id,'created',r->>'mode'='create','updated',activity_changed));
END $body$;
CREATE FUNCTION public.sortir_openagenda_disappearances(p_source_id uuid,p_run_id uuid,p_cutoff timestamptz) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog,public AS $body$
DECLARE affected uuid[];
BEGIN
 PERFORM set_config('lock_timeout','1s',true);
 IF NOT pg_try_advisory_xact_lock(730284719349011::bigint) THEN RAISE EXCEPTION 'OPENAGENDA_WRITER_BUSY' USING ERRCODE='55P03'; END IF;
 LOCK TABLE public.sortir_activities,public.sortir_provenances IN ROW EXCLUSIVE MODE NOWAIT;
 SELECT array_agg(DISTINCT activity_id) INTO affected FROM public.sortir_provenances WHERE source_id=p_source_id AND active AND last_seen_run_id IS DISTINCT FROM p_run_id AND last_seen_at<p_cutoff;
 PERFORM id FROM public.sortir_activities WHERE id=ANY(affected) ORDER BY id FOR UPDATE NOWAIT;
 PERFORM id FROM public.sortir_provenances WHERE activity_id=ANY(affected) ORDER BY id FOR UPDATE NOWAIT;
 PERFORM sr.id FROM public.sortir_source_runs sr JOIN public.sortir_sources s ON s.id=sr.source_id JOIN public.sortir_ingestion_runs ir ON ir.id=sr.ingestion_run_id WHERE sr.id=p_run_id AND sr.source_id=p_source_id AND sr.status='running' AND ir.status='running' AND s.connector_type IN ('openagenda_json','openagenda_ical') FOR SHARE OF sr,ir,s;
 IF NOT FOUND THEN RAISE EXCEPTION 'OPENAGENDA_RUN_INVALID'; END IF;
 WITH changed AS (UPDATE public.sortir_provenances SET active=false WHERE activity_id=ANY(affected) AND source_id=p_source_id AND active AND last_seen_run_id IS DISTINCT FROM p_run_id AND last_seen_at<p_cutoff RETURNING activity_id) SELECT array_agg(DISTINCT activity_id) INTO affected FROM changed;
 UPDATE public.sortir_activities a SET record_status='stale',updated_at=clock_timestamp() WHERE id=ANY(affected) AND NOT EXISTS(SELECT 1 FROM public.sortir_provenances p WHERE p.activity_id=a.id AND p.active);
END $body$;
REVOKE ALL ON FUNCTION public.sortir_openagenda_context(uuid,text,text[],timestamptz),public.sortir_openagenda_commit(jsonb),public.sortir_openagenda_disappearances(uuid,uuid,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sortir_openagenda_context(uuid,text,text[],timestamptz),public.sortir_openagenda_commit(jsonb),public.sortir_openagenda_disappearances(uuid,uuid,timestamptz) TO service_role;
REVOKE ALL ON FUNCTION public.sortir_openagenda_prepare(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sortir_openagenda_prepare(jsonb) TO service_role;
COMMIT;
