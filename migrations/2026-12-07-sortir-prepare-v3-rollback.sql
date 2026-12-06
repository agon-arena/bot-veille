-- SORTIR : RETOUR ARRIÈRE de 2026-12-07-sortir-prepare-v3.sql (appliquée en production le 06/12/2026 16:44:19 UTC, sha256 2da1012a…).
-- NE PAS EXÉCUTER hors retour arrière explicitement autorisé. À exécuter AVANT 2026-12-06-sortir-dedup-index-rollback.sql.
-- Restaure la définition V1 exacte de sortir_openagenda_prepare (md5 pg_get_functiondef 6fd9fffd…, identique à la production avant migration) et retire les 4 index V3.
BEGIN;
SET LOCAL lock_timeout='1s';
CREATE OR REPLACE FUNCTION public.sortir_openagenda_prepare(p_batch jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog', 'public'
AS $function$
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
END $function$

;
DROP INDEX public.sortir_activities_dedup_window_cover_idx, public.sortir_external_ids_value_trim_idx, public.sortir_provenances_url_host_idx, public.sortir_provenances_url_odd_idx;
COMMIT;
