-- SORTIR : index de soutien à sortir_openagenda_prepare (06/12/2026). Aucune fonction modifiée.
-- Préparation locale uniquement ; application en production soumise à autorisation explicite.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='60s';
-- Fenêtres ±12 h des occurrences nouvelles : parcours borné au lieu de l'index (lifecycle_status, starts_at) entier.
CREATE INDEX sortir_activities_dedup_window_idx ON public.sortir_activities (starts_at) WHERE record_status IN ('active','review');
-- Décisions liées aux activités du contexte (gauche OU droite) : au lieu du parcours complet de la clé primaire.
CREATE INDEX sortir_dedup_decisions_left_idx ON public.sortir_dedup_decisions (left_activity_id);
CREATE INDEX sortir_dedup_decisions_right_idx ON public.sortir_dedup_decisions (right_activity_id);
-- Sonde URL par activité candidate : lecture de l'URL dans l'index, sans visite de la table.
CREATE INDEX sortir_provenances_activity_url_idx ON public.sortir_provenances (activity_id) INCLUDE (original_event_url);
COMMIT;
