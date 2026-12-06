"use strict";
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');
const SQL = fs.readFileSync(require.resolve('./reconcile-daily-run-20261110.sql'), 'utf8');
const target = 'caa4ae36-7a50-464a-aaed-52b1f14523e7', child = '429db29b-6e01-4fea-9ea0-48ae9dad16e8';
async function fixture() {
  const db = new PGlite();
  await db.exec(`CREATE TABLE sortir_ingestion_runs(id uuid PRIMARY KEY,status text,orchestrator_version text,started_at timestamptz,finished_at timestamptz,
    collected_count int DEFAULT 0,valid_count int DEFAULT 0,needs_review_count int DEFAULT 0,invalid_count int DEFAULT 0,error_summary jsonb DEFAULT '[]');
    CREATE TABLE sortir_source_runs(id uuid PRIMARY KEY,ingestion_run_id uuid,status text,finished_at timestamptz,
    collected_count int,valid_count int,needs_review_count int,invalid_count int,error text);
    CREATE TABLE sortir_collection_items(id int,source_run_id uuid,activity_id uuid);`);
  for (const table of ['sortir_sources','sortir_activities','sortir_provenances','sortir_external_ids','sortir_dedup_decisions','sortir_datatourisme_poi_states']) await db.exec(`CREATE TABLE ${table}(id int)`);
  await db.query(`INSERT INTO sortir_ingestion_runs(id,status,orchestrator_version,started_at,finished_at) VALUES
    ($1,'running','sortir-ingestion-v1','2026-11-10T10:05:19.738Z',null),
    ('98ba8d8b-dc88-4ba6-8e12-cf6cfa1ef6b7','failed','sortir-scheduler-source-v1','2026-11-10T10:05:19.738Z','2026-11-10T10:06:46.077Z'),
    ('19618a6c-a628-4631-9781-5141c6d58f93','failed','sortir-scheduler-cycle-v1','2026-11-10T10:05:19.738Z','2026-11-10T10:06:46.761Z'),
    ('be127190-19a4-4f50-b615-7a9a78b8ff14','completed','sortir-scheduler-lock-v1','2026-11-20',now())`, [target]);
  await db.query(`INSERT INTO sortir_source_runs VALUES($1,$2,'partial',now(),1512,812,624,76,'Fusion refusee REVIEW'),
    ('0fd2890c-1181-4594-af80-c1a4af53a318','98ba8d8b-dc88-4ba6-8e12-cf6cfa1ef6b7','failed',now(),0,0,0,0,'cloture non confirmee')`, [child,target]);
  await db.query(`INSERT INTO sortir_collection_items SELECT i,$1,('00000000-0000-0000-0000-'||lpad(((i-1)%1433+1)::text,12,'0'))::uuid FROM generate_series(1,1512)i`,[child]);
  let sql = SQL;
  // The checked artifact retains production hashes. Only this in-memory test copy binds
  // the expected full-row hashes of the synthetic fixture before any adversarial mutation.
  for (const m of SQL.matchAll(/\('(sortir_(?:ingestion|source)_runs)','([a-f0-9-]+)'::uuid,'([a-f0-9]{64})'\)/g)) {
    const hash = (await db.query(`SELECT encode(sha256(convert_to(to_jsonb(r)::text,'UTF8')),'hex') AS h FROM ${m[1]} r WHERE id=$1`,[m[2]])).rows[0].h;
    sql = sql.replace(m[3],hash);
  }
  return { db, sql, async row() { return (await db.query('SELECT * FROM sortir_ingestion_runs WHERE id=$1',[target])).rows[0]; } };
}
test('prepared SQL rolls back by default; authorized simulation changes only the abandoned metadata', async () => {
  const f = await fixture(); try {
    const before = await f.row(); await f.db.exec(f.sql); assert.deepEqual(await f.row(),before);
    const others = (await f.db.query("SELECT * FROM sortir_ingestion_runs WHERE id<>$1 AND orchestrator_version<>'sortir-scheduler-lock-v1' ORDER BY id",[target])).rows;
    const sourceBefore = (await f.db.query('SELECT * FROM sortir_source_runs ORDER BY id')).rows;
    await f.db.exec(f.sql.replace(/ROLLBACK;\s*$/, 'COMMIT;'));
    const after = await f.row(); assert.equal(after.status,'failed'); assert.equal(after.collected_count,1512);
    const mutex = (await f.db.query("SELECT * FROM sortir_ingestion_runs WHERE orchestrator_version='sortir-scheduler-lock-v1'")).rows[0];
    assert.equal(mutex.status,'running'); assert.equal(mutex.error_summary[0].phase,'prepared');
    assert.match(JSON.stringify(after.error_summary),/Fusion refusee REVIEW/);
    assert.deepEqual((await f.db.query('SELECT * FROM sortir_source_runs ORDER BY id')).rows,sourceBefore);
    assert.deepEqual((await f.db.query("SELECT * FROM sortir_ingestion_runs WHERE id<>$1 AND orchestrator_version<>'sortir-scheduler-lock-v1' ORDER BY id",[target])).rows,others);
    assert.equal((await f.db.query('SELECT count(*)::int n FROM sortir_collection_items')).rows[0].n,1512);
  } finally { await f.db.close(); }
});
for (const [name, mutate] of [
  ['live mutex', db => db.exec("UPDATE sortir_ingestion_runs SET status='running' WHERE orchestrator_version='sortir-scheduler-lock-v1'")],
  ['live producer', db => db.exec("INSERT INTO sortir_ingestion_runs(id,status) VALUES('00000000-0000-0000-0000-000000009999','running')")],
  ['live source', db => db.exec("UPDATE sortir_source_runs SET status='running' WHERE id='"+child+"'")],
  ['changed target evidence', db => db.query('UPDATE sortir_ingestion_runs SET collected_count=1 WHERE id=$1',[target])],
  ['missing child evidence', db => db.query('DELETE FROM sortir_source_runs WHERE id=$1',[child])],
  ['changed item evidence', db => db.exec('DELETE FROM sortir_collection_items WHERE id=1512')],
  ['target already closed', db => db.query("UPDATE sortir_ingestion_runs SET status='failed' WHERE id=$1",[target])]
]) test('reconciliation refuses '+name+' without updating the target', async () => {
  const f = await fixture(); try { await mutate(f.db); const before = await f.row();
    await assert.rejects(f.db.exec(f.sql)); await f.db.exec('ROLLBACK'); assert.deepEqual(await f.row(),before);
  } finally { await f.db.close(); }
});
