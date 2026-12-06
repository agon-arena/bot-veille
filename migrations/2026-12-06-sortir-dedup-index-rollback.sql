-- SORTIR : RETOUR ARRIÈRE de 2026-12-06-sortir-dedup-index.sql (appliquée en production le 06/12/2026 15:12:06 UTC, sha256 7edd7033…).
-- NE PAS EXÉCUTER hors retour arrière explicitement autorisé. Si la V3 est en place, exécuter d'abord
-- 2026-12-07-sortir-prepare-v3-rollback.sql (la V3 n'utilise pas ces index, mais l'ordre inverse d'application est conservé).
-- Aucune fonction ni donnée modifiée : suppression des 4 index de soutien.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='60s';
DROP INDEX public.sortir_activities_dedup_window_idx, public.sortir_dedup_decisions_left_idx, public.sortir_dedup_decisions_right_idx, public.sortir_provenances_activity_url_idx;
COMMIT;
