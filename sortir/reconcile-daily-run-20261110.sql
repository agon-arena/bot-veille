-- PREPARATION ONLY. NOT AUTHORIZED FOR PRODUCTION EXECUTION.
-- Requires fresh operator proof of owner termination and a separate explicit authorization.
-- Also reserves the existing scheduler mutex for an explicitly authorized limited test.
-- This prevents the next GitHub tick from starting the whole daily cycle after closure.
-- Default is ROLLBACK. No activities, provenances, external IDs, sources, or historical
-- plans/checkpoints are changed. Execute on one direct/session PostgreSQL connection.
BEGIN;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '15s';
-- Excludes scheduler acquisition, ordinary persistence and the historical writer.
-- NOWAIT: a live writer makes this transaction fail instead of waiting or taking over.
LOCK TABLE public.sortir_ingestion_runs, public.sortir_source_runs, public.sortir_sources,
  public.sortir_activities, public.sortir_provenances, public.sortir_external_ids,
  public.sortir_collection_items, public.sortir_dedup_decisions,
  public.sortir_datatourisme_poi_states IN SHARE ROW EXCLUSIVE MODE NOWAIT;
DO $reconcile$
DECLARE expected record; actual_hash text; changed integer; child record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.sortir_ingestion_runs WHERE
    id='be127190-19a4-4f50-b615-7a9a78b8ff14' AND status='completed'
    AND orchestrator_version='sortir-scheduler-lock-v1') THEN
    RAISE EXCEPTION 'Scheduler not idle; no takeover permitted';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sortir_ingestion_runs WHERE status='running'
    AND id<>'caa4ae36-7a50-464a-aaed-52b1f14523e7') OR
    EXISTS (SELECT 1 FROM public.sortir_source_runs WHERE status='running') THEN
    RAISE EXCEPTION 'Another run is active; stop without modification';
  END IF;
  -- Full-row hashes observed READ ONLY on 2026-11-20. Any change requires reconciliation
  -- and new review; never replace these automatically to make a check pass.
  FOR expected IN SELECT * FROM (VALUES
    ('sortir_ingestion_runs','caa4ae36-7a50-464a-aaed-52b1f14523e7'::uuid,'867d05a1a08ca456d7de86f5bccba4b2115f2042c4a57b06f24c18aa177d5115'),
    ('sortir_ingestion_runs','98ba8d8b-dc88-4ba6-8e12-cf6cfa1ef6b7'::uuid,'ce7abf486762d9a4f3dece624c34f56927ec21d499fbdb23445329692146d5d1'),
    ('sortir_ingestion_runs','19618a6c-a628-4631-9781-5141c6d58f93'::uuid,'81fe6d4e61c98e5cf8a07ea5da67509db6714c7ec8b5eb46b099f7e387f96ddc'),
    ('sortir_source_runs','429db29b-6e01-4fea-9ea0-48ae9dad16e8'::uuid,'30a22cf153e4a117c6dc5fcc840baaae96d7e62420223efc826f44d74689c2e0'),
    ('sortir_source_runs','0fd2890c-1181-4594-af80-c1a4af53a318'::uuid,'a98296dc3717382a232e48b900b25a2b70481802306aa04c4e17a9f4aee66346')
  ) AS v(table_name,id,row_hash) LOOP
    EXECUTE format('SELECT encode(sha256(convert_to(to_jsonb(r)::text,''UTF8'')),''hex'') FROM public.%I r WHERE id=$1',expected.table_name)
      INTO actual_hash USING expected.id;
    IF actual_hash IS DISTINCT FROM expected.row_hash THEN
      RAISE EXCEPTION 'Evidence changed for % / %; stop',expected.table_name,expected.id;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM public.sortir_ingestion_runs WHERE
    id='caa4ae36-7a50-464a-aaed-52b1f14523e7' AND status='running' AND finished_at IS NULL
    AND orchestrator_version='sortir-ingestion-v1' AND started_at='2026-11-10T10:05:19.738Z') THEN
    RAISE EXCEPTION 'Not the exact abandoned run';
  END IF;
  IF (SELECT count(*) FROM public.sortir_ingestion_runs WHERE
    id IN ('98ba8d8b-dc88-4ba6-8e12-cf6cfa1ef6b7','19618a6c-a628-4631-9781-5141c6d58f93')
    AND status='failed' AND finished_at IS NOT NULL) <> 2 THEN
    RAISE EXCEPTION 'Producer/cycle termination not proven';
  END IF;
  IF (SELECT count(*) FROM public.sortir_source_runs WHERE
    ingestion_run_id='caa4ae36-7a50-464a-aaed-52b1f14523e7') <> 1 THEN
    RAISE EXCEPTION 'Unexpected child run';
  END IF;
  SELECT * INTO STRICT child FROM public.sortir_source_runs WHERE id='429db29b-6e01-4fea-9ea0-48ae9dad16e8';
  IF child.status<>'partial' OR child.finished_at IS NULL OR child.collected_count<>1512
    OR child.valid_count<>812 OR child.needs_review_count<>624 OR child.invalid_count<>76 THEN
    RAISE EXCEPTION 'Source evidence differs';
  END IF;
  IF (SELECT count(*) FROM public.sortir_collection_items WHERE source_run_id=child.id)<>1512
    OR (SELECT count(DISTINCT activity_id) FROM public.sortir_collection_items WHERE source_run_id=child.id)<>1433 THEN
    RAISE EXCEPTION 'Persisted item evidence differs';
  END IF;
  UPDATE public.sortir_ingestion_runs SET status='failed',finished_at=clock_timestamp(),
    collected_count=child.collected_count,valid_count=child.valid_count,
    needs_review_count=child.needs_review_count,invalid_count=child.invalid_count,
    error_summary=jsonb_build_array(jsonb_build_object(
      'kind','sortir_daily_manual_reconciliation','reconciled_at',clock_timestamp(),
      'source','paris-data-que-faire','sourceRunId',child.id,'source_error',child.error,
      'cause','Comptage final ou cloture interne non confirmee; cause technique exacte non conservee',
      'producer_failed_at','2026-11-10T10:06:46.077Z',
      'unknown_counters',jsonb_build_array('merged_count','review_count','final_count'),
      'already_written_items',1512,'distinct_activities',1433))
    WHERE id='caa4ae36-7a50-464a-aaed-52b1f14523e7' AND status='running'
    AND orchestrator_version='sortir-ingestion-v1' AND started_at='2026-11-10T10:05:19.738Z';
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed<>1 THEN RAISE EXCEPTION 'Expected exactly one abandoned-run update'; END IF;
  UPDATE public.sortir_ingestion_runs SET status='running',started_at=clock_timestamp(),finished_at=NULL,
    error_summary=jsonb_build_array(jsonb_build_object('kind','sortir_daily_maintenance',
      'token','20261120-daily-repair-caa4ae36','phase','prepared'))
    WHERE id='be127190-19a4-4f50-b615-7a9a78b8ff14' AND status='completed'
      AND orchestrator_version='sortir-scheduler-lock-v1';
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed<>1 THEN RAISE EXCEPTION 'Maintenance mutex not reserved'; END IF;
END
$reconcile$;
SELECT id,status,collected_count,valid_count,needs_review_count,invalid_count,error_summary
FROM public.sortir_ingestion_runs WHERE id IN ('caa4ae36-7a50-464a-aaed-52b1f14523e7','be127190-19a4-4f50-b615-7a9a78b8ff14');
-- Deliberately dry by default. Only a separately authorized reviewed copy may use COMMIT.
ROLLBACK;
