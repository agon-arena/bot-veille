"use strict";
// Composition des appels sortir_openagenda_prepare/commit d'une source OpenAgenda (06/12/2026).
//
// Coût mesuré en production : pour chaque occurrence NOUVELLE d'un appel, la recherche conservatrice de
// candidats évalue toutes les activités active/review de France dans sa fenêtre de ±12 h (~8 blocs par
// activité), et le parcours de base couvre toute la plage min→max des dates des nouvelles occurrences.
// Les occurrences déjà connues sont peu coûteuses. On borne donc par appel le nombre de nouvelles
// occurrences et l'étendue de leurs dates ; les connues restent groupées par 100 dans l'ordre d'origine.
// La composition ne change ni la sémantique SQL, ni l'atomicité (un appel = une transaction), ni le
// rejeu (reçus par occurrence) : une erreur de classement ne coûte que des performances.
const MAX_ITEMS_PER_CALL = 100;          // plafond SQL de sortir_openagenda_prepare
const MAX_NEW_PER_CALL = 2;
const MAX_NEW_SPAN_MS = 24 * 3600 * 1000;

function startMs(entry) {
  const t = Date.parse(entry?.validation?.activity?.startsAt);
  if (!Number.isFinite(t)) throw new Error("OPENAGENDA_BATCH_PLAN: horaire de début absent");
  return t;
}

function planOpenAgendaBatches(entries, isKnown, { maxItems = MAX_ITEMS_PER_CALL, maxNew = MAX_NEW_PER_CALL, maxNewSpanMs = MAX_NEW_SPAN_MS } = {}) {
  if (!Array.isArray(entries)) throw new Error("OPENAGENDA_BATCH_PLAN: entrées invalides");
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > MAX_ITEMS_PER_CALL) throw new Error("OPENAGENDA_BATCH_PLAN: maxItems invalide");
  if (!Number.isInteger(maxNew) || maxNew < 1 || maxNew > maxItems) throw new Error("OPENAGENDA_BATCH_PLAN: maxNew invalide");
  if (!Number.isFinite(maxNewSpanMs) || maxNewSpanMs < 0) throw new Error("OPENAGENDA_BATCH_PLAN: maxNewSpanMs invalide");
  const known = [], fresh = [];
  for (const entry of entries) (isKnown(entry) ? known : fresh).push(entry);
  const batches = [];
  for (let i = 0; i < known.length; i += maxItems) batches.push(known.slice(i, i + maxItems));
  // Tri stable par date de début, puis découpage par nombre et par étendue de dates.
  const sorted = fresh.map((entry, order) => ({ entry, order, at: startMs(entry) }))
    .sort((a, b) => a.at - b.at || a.order - b.order);
  let current = [], first = null;
  for (const { entry, at } of sorted) {
    if (current.length && (current.length >= maxNew || at - first > maxNewSpanMs)) { batches.push(current); current = []; }
    if (!current.length) first = at;
    current.push(entry);
  }
  if (current.length) batches.push(current);
  return batches;
}

// Clé de classement identique au CTE "known" du SQL : (source_record_id IS NOT DISTINCT FROM, source_occurrence_key).
function occurrenceIdentity(recordId, occurrenceKey) {
  return JSON.stringify([recordId ?? null, occurrenceKey]);
}

module.exports = { planOpenAgendaBatches, occurrenceIdentity, MAX_ITEMS_PER_CALL, MAX_NEW_PER_CALL, MAX_NEW_SPAN_MS };
