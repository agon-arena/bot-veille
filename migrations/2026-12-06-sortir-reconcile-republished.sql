-- SORTIR : rattachement des séances republiées par leur source sous une nouvelle identité (06/12/2026).
-- Préparation locale uniquement. Application en production soumise à autorisation explicite.
--
-- Cas traité : une source remplace l'identité d'une séance (nouvel événement, nouvelle clé) sans changer
-- la séance. Le dédoublonnage place la nouvelle activité N en REVIEW (identités source différentes) ; la
-- disparition de l'ancienne identité rend l'ancienne activité A stale : la séance n'est plus publiée.
-- La fonction ne rattache N à A que si TOUTES les conditions sont réunies (sinon REVIEW inchangé) :
--  1. décision REVIEW en attente entre A (gauche) et N (droite) ;
--  2. N en review, non terminée, avec une provenance active de la source p_source_id ;
--  3. A stale, sans aucune provenance active, avec une provenance de p_source_id désormais inactive
--     (la source ne publie plus l'ancienne identité) ;
--  4. séance identique : même début, même fin, titre normalisé et adresse normalisée (non vide) égaux ;
--  5. correspondance 1 pour 1 entre paires exactes, aucune autre activité active/review identique ;
--  6. aucune référence utilisateur sur N.
-- Effet : A (UUID, références, historique conservés) reprend le contenu actuel de N et redevient active ;
-- provenances et identifiants de N rattachés à A ; N merged_into A ; décision confirmed_match.
-- Les observations historiques gardent leur activity_id d'origine (même règle que la réparation des 32).
CREATE FUNCTION public.sortir_reconcile_republished(p_source_id uuid, p_max integer DEFAULT 200)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog,public AS $body$
DECLARE r record; done jsonb := '[]'::jsonb; moved integer;
BEGIN
 IF p_source_id IS NULL OR p_max IS NULL OR p_max NOT BETWEEN 1 AND 1000 THEN RAISE EXCEPTION 'REPUBLISHED_ARGUMENTS_INVALID'; END IF;
 PERFORM set_config('lock_timeout','1s',true);
 IF NOT pg_try_advisory_xact_lock(730284719349011::bigint) THEN RAISE EXCEPTION 'OPENAGENDA_WRITER_BUSY' USING ERRCODE='55P03'; END IF;
 FOR r IN
  WITH norm AS (SELECT 1),
  pairs AS (
   SELECT d.id did, A.id a, N.id n, N.starts_at s, N.ends_at e,
    btrim(regexp_replace(lower(regexp_replace(normalize(N.title,NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g')) nt,
    btrim(regexp_replace(lower(regexp_replace(normalize(coalesce(N.address,''),NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g')) na
   FROM public.sortir_dedup_decisions d
   JOIN public.sortir_activities A ON A.id=d.left_activity_id
   JOIN public.sortir_activities N ON N.id=d.right_activity_id
   WHERE d.decision='REVIEW' AND d.review_status='pending'
    AND N.record_status='review' AND N.merged_into_id IS NULL AND coalesce(N.ends_at,N.starts_at)>now()
    AND A.record_status='stale' AND A.merged_into_id IS NULL
    AND A.starts_at=N.starts_at AND A.ends_at IS NOT DISTINCT FROM N.ends_at
    AND btrim(regexp_replace(lower(regexp_replace(normalize(A.title,NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))
      = btrim(regexp_replace(lower(regexp_replace(normalize(N.title,NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))
    AND btrim(regexp_replace(lower(regexp_replace(normalize(coalesce(A.address,''),NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))
      = btrim(regexp_replace(lower(regexp_replace(normalize(coalesce(N.address,''),NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))
    AND coalesce(N.address,'')<>''
    AND EXISTS(SELECT 1 FROM public.sortir_provenances p WHERE p.activity_id=N.id AND p.source_id=p_source_id AND p.active)
    AND EXISTS(SELECT 1 FROM public.sortir_provenances p WHERE p.activity_id=A.id AND p.source_id=p_source_id AND NOT p.active)
    AND NOT EXISTS(SELECT 1 FROM public.sortir_provenances p WHERE p.activity_id=A.id AND p.active)
    AND NOT EXISTS(SELECT 1 FROM public.social_events se WHERE se.subject_id=N.id::text)
  )
  SELECT p.* FROM pairs p
  WHERE (SELECT count(*) FROM pairs x WHERE x.n=p.n)=1 AND (SELECT count(*) FROM pairs x WHERE x.a=p.a)=1
   AND NOT EXISTS(SELECT 1 FROM public.sortir_activities o WHERE o.id NOT IN (p.a,p.n) AND o.record_status IN ('active','review')
     AND o.starts_at=p.s AND o.ends_at IS NOT DISTINCT FROM p.e
     AND btrim(regexp_replace(lower(regexp_replace(normalize(o.title,NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))=p.nt
     AND btrim(regexp_replace(lower(regexp_replace(normalize(coalesce(o.address,''),NFD),U&'[\0300-\036f]','','g') COLLATE "C"),'[^a-z0-9]+',' ','g'))=p.na)
  ORDER BY p.s, p.did LIMIT p_max
 LOOP
  PERFORM 1 FROM public.sortir_activities WHERE id IN (r.a,r.n) ORDER BY id FOR UPDATE NOWAIT;
  PERFORM 1 FROM public.sortir_provenances WHERE activity_id IN (r.a,r.n) ORDER BY id FOR UPDATE NOWAIT;
  PERFORM 1 FROM public.sortir_dedup_decisions WHERE id=r.did FOR UPDATE NOWAIT;
  -- Revalidation sous verrou (état inchangé depuis la sélection).
  IF NOT EXISTS(SELECT 1 FROM public.sortir_dedup_decisions WHERE id=r.did AND review_status='pending')
   OR NOT EXISTS(SELECT 1 FROM public.sortir_activities WHERE id=r.a AND record_status='stale')
   OR NOT EXISTS(SELECT 1 FROM public.sortir_activities WHERE id=r.n AND record_status='review')
   OR EXISTS(SELECT 1 FROM public.sortir_provenances WHERE activity_id=r.a AND active) THEN
   RAISE EXCEPTION 'REPUBLISHED_STATE_CHANGED' USING ERRCODE='40001';
  END IF;
  UPDATE public.sortir_activities a SET
   title=n.title, description=n.description, starts_at=n.starts_at, ends_at=n.ends_at, timezone=n.timezone,
   lifecycle_status=n.lifecycle_status, location_type=n.location_type, venue_name=n.venue_name, address=n.address,
   postal_code=n.postal_code, city=n.city, country=n.country, latitude=n.latitude, longitude=n.longitude,
   online_url=n.online_url, booking_url=n.booking_url, admission_type=n.admission_type, organizers=n.organizers,
   category=n.category, subcategory=n.subcategory, tags=n.tags, image_url=n.image_url, confidence=n.confidence,
   field_confidence=n.field_confidence, evidence=n.evidence, record_status='active',
   first_seen_at=least(a.first_seen_at,n.first_seen_at), last_seen_at=greatest(a.last_seen_at,n.last_seen_at),
   updated_at=clock_timestamp()
  FROM public.sortir_activities n WHERE a.id=r.a AND n.id=r.n;
  UPDATE public.sortir_provenances SET activity_id=r.a WHERE activity_id=r.n;
  GET DIAGNOSTICS moved=ROW_COUNT;
  IF moved<1 THEN RAISE EXCEPTION 'REPUBLISHED_NO_PROVENANCE'; END IF;
  DELETE FROM public.sortir_external_ids e WHERE e.activity_id=r.n
   AND EXISTS(SELECT 1 FROM public.sortir_external_ids x WHERE x.activity_id=r.a AND x.source_id=e.source_id AND x.system=e.system AND x.value=e.value);
  UPDATE public.sortir_external_ids SET activity_id=r.a WHERE activity_id=r.n;
  UPDATE public.sortir_activities SET record_status='merged', merged_into_id=r.a, updated_at=clock_timestamp() WHERE id=r.n;
  UPDATE public.sortir_dedup_decisions SET review_status='confirmed_match', resolved_at=clock_timestamp(),
   signals=signals||jsonb_build_array(jsonb_build_object('type','republication_reconciled','version','sortir-republication-v1','kept',r.a,'merged',r.n)) WHERE id=r.did;
  done := done || jsonb_build_array(jsonb_build_object('decision',r.did,'kept',r.a,'merged',r.n,'provenances',moved));
 END LOOP;
 RETURN jsonb_build_object('reconciled',jsonb_array_length(done),'pairs',done);
END $body$;
REVOKE ALL ON FUNCTION public.sortir_reconcile_republished(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sortir_reconcile_republished(uuid,integer) TO service_role;
