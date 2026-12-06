-- SORTIR : sortir_openagenda_prepare v3 (07/12/2026). Préparation locale ; application soumise à autorisation.
-- Sémantique strictement inchangée (mêmes candidats, même contexte, même jeton ; vérifié par empreintes) :
--  * candidats des occurrences nouvelles calculés de façon ensembliste (fenêtres, identifiants par valeur,
--    provenances par hôte) au lieu de sondes répétées par activité ;
--  * décisions gauche OU droite réécrites en UNION de deux recherches indexées ;
--  * hydratation et jeton de version lus par recherches indexées ligne à ligne (plans stables).
-- Signature, STABLE, SECURITY INVOKER, search_path et droits inchangés (CREATE OR REPLACE conserve l'ACL).
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='120s';
CREATE INDEX sortir_activities_dedup_window_cover_idx ON public.sortir_activities (starts_at) INCLUDE (id,city,address,latitude,longitude) WHERE record_status IN ('active','review');
CREATE INDEX sortir_external_ids_value_trim_idx ON public.sortir_external_ids (btrim(value)) INCLUDE (activity_id,system);
CREATE INDEX sortir_provenances_url_host_idx ON public.sortir_provenances ((lower(substring(original_event_url from '^[Hh][Tt][Tt][Pp][Ss]?://([^/:?#]+)')))) INCLUDE (activity_id,original_event_url) WHERE original_event_url IS NOT NULL;
CREATE INDEX sortir_provenances_url_odd_idx ON public.sortir_provenances (activity_id) INCLUDE (original_event_url) WHERE original_event_url IS NOT NULL AND (original_event_url ~ '[@\[\u0080-\uffff]' OR original_event_url !~ '^[Hh][Tt][Tt][Pp][Ss]?://');

CREATE OR REPLACE FUNCTION public.sortir_openagenda_prepare(p_batch jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $body$
DECLARE ctx jsonb; n integer; snapshot_token text;
BEGIN
 -- A bounded read-only probe: no query text, backend identity or private data.
 IF p_batch->>'probe'='true' THEN
  RETURN jsonb_build_object('maintenance',EXISTS(SELECT 1 FROM pg_catalog.pg_locks WHERE granted AND pid<>pg_backend_pid() AND mode='ShareUpdateExclusiveLock' AND relation IN ('public.sortir_activities'::regclass,'public.sortir_provenances'::regclass,'public.sortir_external_ids'::regclass,'public.sortir_collection_items'::regclass,'public.sortir_dedup_decisions'::regclass)));
 END IF;
 IF jsonb_typeof(p_batch->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(p_batch->'items') NOT BETWEEN 1 AND 100 OR p_batch->>'sourceId' IS NULL THEN RAISE EXCEPTION 'OPENAGENDA_BATCH_INVALID'; END IF;
 WITH targets AS MATERIALIZED (
 SELECT x.*, it.ord, (SELECT array_agg(e->>'value') FROM jsonb_array_elements(x.ids)e WHERE e->>'system'='openagenda timing') timing_ids
 FROM jsonb_array_elements(p_batch->'items') WITH ORDINALITY AS it(j,ord) CROSS JOIN LATERAL jsonb_to_record(it.j) AS x("recordId" text,"occurrenceKey" text,at timestamptz,city text,address text,latitude double precision,longitude double precision,ids jsonb,hosts jsonb)
 ), known AS MATERIALIZED (
 SELECT t."occurrenceKey",t."recordId",p.activity_id FROM targets t JOIN public.sortir_provenances p ON p.source_id=(p_batch->>'sourceId')::uuid AND p.source_occurrence_key=t."occurrenceKey" AND p.source_record_id IS NOT DISTINCT FROM t."recordId"
 ), unresolved AS MATERIALIZED (
 SELECT t.* FROM targets t WHERE NOT EXISTS(SELECT 1 FROM known k JOIN public.sortir_activities a ON a.id=k.activity_id WHERE k."occurrenceKey"=t."occurrenceKey" AND k."recordId" IS NOT DISTINCT FROM t."recordId" AND a.record_status IN ('active','review'))
 ), uw AS MATERIALIZED (
 -- Paires (occurrence nouvelle, activité de sa fenêtre ±12 h) : colonnes lues dans l'index de fenêtre.
 SELECT t.ord, t.ids, t.hosts, t.city tcity, t.address taddr, t.latitude tlat, t.longitude tlon, a.id, a.city, a.address, a.latitude, a.longitude
 FROM unresolved t JOIN public.sortir_activities a ON a.record_status IN ('active','review') AND a.starts_at BETWEEN t.at-interval '12 hours' AND t.at+interval '12 hours'
 ), ext_hit AS MATERIALIZED (
 -- Identifiants partagés : une recherche par valeur au lieu d'une sonde par activité.
 SELECT DISTINCT t.ord, e.activity_id id FROM unresolved t CROSS JOIN LATERAL jsonb_array_elements(t.ids) i
 JOIN public.sortir_external_ids e ON btrim(e.value)=btrim(i->>'value')
 WHERE btrim(regexp_replace(lower(regexp_replace(normalize(e.system,NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))=i->>'system'
 ), url_hit AS MATERIALIZED (
 -- Provenances par hôte des occurrences nouvelles, plus URL atypiques : une recherche par hôte.
 SELECT DISTINCT p.activity_id id, hh.h, false w FROM (SELECT DISTINCT jsonb_array_elements_text(t.hosts) h FROM unresolved t) hh
 CROSS JOIN LATERAL (SELECT p.activity_id FROM public.sortir_provenances p WHERE lower(substring(p.original_event_url from '^[Hh][Tt][Tt][Pp][Ss]?://([^/:?#]+)'))=hh.h AND p.original_event_url IS NOT NULL OFFSET 0) p
 UNION SELECT DISTINCT p.activity_id, lower(substring(p.original_event_url from '^[Hh][Tt][Tt][Pp][Ss]?://([^/:?#]+)')), true FROM public.sortir_provenances p WHERE p.original_event_url IS NOT NULL AND (p.original_event_url ~ '[@\[\u0080-\uffff]' OR p.original_event_url !~ '^[Hh][Tt][Tt][Pp][Ss]?://')
 ), cand AS MATERIALIZED (
 -- Même disjonction que la version précédente, exprimée en union de trois branches ensemblistes.
 SELECT uw.id FROM uw WHERE
 EXISTS(SELECT 1 FROM jsonb_array_elements(uw.ids)i WHERE i->>'system'='datatourisme poi')
 OR (uw.tcity<>'' AND btrim(regexp_replace(lower(regexp_replace(normalize(coalesce(uw.city,''),NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))=uw.tcity)
 OR (uw.taddr<>'' AND btrim(regexp_replace(lower(regexp_replace(normalize(coalesce(uw.address,''),NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))=uw.taddr)
 OR (uw.tlat IS NOT NULL AND uw.tlon IS NOT NULL AND uw.latitude IS NOT NULL AND uw.longitude IS NOT NULL AND
 power(sin(radians(uw.latitude-uw.tlat)/2),2)+cos(radians(uw.latitude))*cos(radians(uw.tlat))*power(sin(radians(uw.longitude-uw.tlon)/2),2)<=power(sin(200.0/6371000/2),2))
 UNION SELECT uw.id FROM uw JOIN ext_hit x ON x.ord=uw.ord AND x.id=uw.id
 UNION SELECT uw.id FROM uw JOIN url_hit u ON u.id=uw.id WHERE u.w OR uw.hosts ? u.h
 ), selected AS (
 SELECT activity_id id FROM known
 UNION SELECT p.activity_id FROM public.sortir_provenances p WHERE p.source_id=(p_batch->>'sourceId')::uuid AND p.source_payload->'timing'->>'id'=ANY(ARRAY(SELECT unnest(t.timing_ids) FROM unresolved t))
 UNION SELECT e.activity_id FROM public.sortir_external_ids e WHERE e.source_id=(p_batch->>'sourceId')::uuid AND e.system='openagenda-timing' AND e.value=ANY(ARRAY(SELECT unnest(t.timing_ids) FROM unresolved t))
 UNION SELECT c.id FROM cand c
 ), limited AS MATERIALIZED (SELECT id FROM selected ORDER BY id LIMIT 5001), hydrated AS (
 SELECT a.id,to_jsonb(a)||jsonb_build_object('provenances',coalesce((SELECT jsonb_agg(to_jsonb(p)||jsonb_build_object('source',jsonb_build_object('key',s.key,'connector_type',s.connector_type,'base_url',s.base_url)) ORDER BY p.id) FROM public.sortir_provenances p JOIN public.sortir_sources s ON s.id=p.source_id WHERE p.activity_id=a.id),'[]'::jsonb),'external_ids',coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.source_id,e.system,e.value) FROM public.sortir_external_ids e WHERE e.activity_id=a.id),'[]'::jsonb)) row FROM limited l CROSS JOIN LATERAL (SELECT * FROM public.sortir_activities x WHERE x.id=l.id OFFSET 0) a
 ), versions AS (
 SELECT 'a:'||a.id::text k,a.xmin::text v FROM limited l CROSS JOIN LATERAL (SELECT x.id,x.xmin FROM public.sortir_activities x WHERE x.id=l.id OFFSET 0) a
 UNION ALL SELECT 'p:'||p.id::text,p.xmin::text FROM limited l CROSS JOIN LATERAL (SELECT x.id,x.xmin FROM public.sortir_provenances x WHERE x.activity_id=l.id OFFSET 0) p
 UNION ALL SELECT jsonb_build_array('e',e.activity_id,e.source_id,e.system,e.value)::text,e.xmin::text FROM limited l CROSS JOIN LATERAL (SELECT x.activity_id,x.source_id,x.system,x.value,x.xmin FROM public.sortir_external_ids x WHERE x.activity_id=l.id OFFSET 0) e
 UNION ALL SELECT 'd:'||d.id::text,d.xmin::text FROM public.sortir_dedup_decisions d WHERE d.id IN (SELECT d1.id FROM public.sortir_dedup_decisions d1 JOIN limited l1 ON d1.left_activity_id=l1.id UNION SELECT d2.id FROM public.sortir_dedup_decisions d2 JOIN limited l2 ON d2.right_activity_id=l2.id)
 UNION ALL SELECT 's:'||s.id::text,s.xmin::text FROM public.sortir_sources s WHERE s.id IN (SELECT p.source_id FROM limited l CROSS JOIN LATERAL (SELECT x.source_id FROM public.sortir_provenances x WHERE x.activity_id=l.id OFFSET 0) p)
 ) SELECT jsonb_build_object('activities',CASE WHEN p_batch->>'tokenOnly'='true' THEN '[]'::jsonb ELSE coalesce((SELECT jsonb_agg(row ORDER BY id) FROM hydrated),'[]'::jsonb) END,'decisions',CASE WHEN p_batch->>'tokenOnly'='true' THEN '[]'::jsonb ELSE coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM public.sortir_dedup_decisions d WHERE d.id IN (SELECT d1.id FROM public.sortir_dedup_decisions d1 JOIN limited l1 ON d1.left_activity_id=l1.id UNION SELECT d2.id FROM public.sortir_dedup_decisions d2 JOIN limited l2 ON d2.right_activity_id=l2.id)),'[]'::jsonb) END,'scope',CASE WHEN NOT EXISTS(SELECT 1 FROM unresolved) THEN 'known' ELSE 'candidates' END),(SELECT count(*) FROM limited) n,encode(sha256(convert_to(coalesce((SELECT jsonb_agg(jsonb_build_array(k,v) ORDER BY k)::text FROM versions),'[]'),'UTF8')),'hex') token INTO ctx,n,snapshot_token;
 IF n>=5001 THEN RAISE EXCEPTION 'OPENAGENDA_CONTEXT_TOO_LARGE'; END IF;
 RETURN ctx||jsonb_build_object('token',snapshot_token);
END $body$;
COMMIT;
