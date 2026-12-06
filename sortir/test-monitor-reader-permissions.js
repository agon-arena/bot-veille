'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {PGlite}=require('@electric-sql/pglite');
const SQL=fs.readFileSync(require.resolve('./prepare-monitor-reader-2026-11-20.sql'),'utf8');
async function fixture(){const db=new PGlite();await db.exec(`CREATE ROLE authenticator NOLOGIN NOINHERIT;
 CREATE TABLE sortir_ingestion_runs(id uuid,status text,orchestrator_version text,started_at timestamptz,finished_at timestamptz,error_summary jsonb,collected_count int);
 CREATE TABLE sortir_source_runs(id uuid,started_at timestamptz,status text,error text);
 CREATE TABLE sortir_activities(id int,record_status text);CREATE TABLE sortir_organizer_recovery_batches(id int);
 CREATE SCHEMA storage;CREATE TABLE storage.objects(id int);
 ALTER TABLE sortir_ingestion_runs ENABLE ROW LEVEL SECURITY;ALTER TABLE sortir_source_runs ENABLE ROW LEVEL SECURITY;
 INSERT INTO sortir_ingestion_runs VALUES('00000000-0000-0000-0000-000000000001','running','fixture',now(),NULL,'[]',0);
 INSERT INTO sortir_source_runs VALUES('00000000-0000-0000-0000-000000000002',now(),'partial','fixture');`);return db;}
const committed=()=>SQL.replace(/ROLLBACK;\s*$/,'COMMIT;'); // In-memory fixtures only.
test('prepared identity SQL rolls back by default and changes no production object',async()=>{
 const db=await fixture();try{await db.exec(SQL);assert.equal((await db.query("SELECT count(*)::int n FROM pg_roles WHERE rolname='sortir_monitor_reader'")).rows[0].n,0);}finally{await db.close();}
});
test('dedicated role reads only permitted columns on two run tables and no business/Storage data',async()=>{
 const db=await fixture();try{await db.exec(committed());await db.exec('SET SESSION AUTHORIZATION authenticator; SET ROLE sortir_monitor_reader');
  assert.equal((await db.query('SELECT id,status,orchestrator_version,started_at,finished_at,error_summary FROM sortir_ingestion_runs')).rows.length,1);
  assert.equal((await db.query('SELECT id,started_at,status FROM sortir_source_runs')).rows.length,1);
  for(const q of ['SELECT * FROM sortir_ingestion_runs','SELECT error FROM sortir_source_runs','SELECT * FROM sortir_activities','SELECT * FROM sortir_organizer_recovery_batches','SELECT * FROM storage.objects'])await assert.rejects(db.query(q),/permission denied/);
 }finally{await db.close();}
});
test('dedicated role cannot insert, update, delete, truncate, create, grant or become service_role',async()=>{
 const db=await fixture();try{await db.exec('CREATE ROLE service_role NOLOGIN BYPASSRLS');await db.exec(committed());await db.exec('SET SESSION AUTHORIZATION authenticator; SET ROLE sortir_monitor_reader');
 for(const q of ["INSERT INTO sortir_ingestion_runs(id) VALUES('00000000-0000-0000-0000-000000000003')","UPDATE sortir_ingestion_runs SET status='completed'","DELETE FROM sortir_ingestion_runs","UPDATE sortir_source_runs SET status='completed'","INSERT INTO sortir_activities VALUES(1,'active')","TRUNCATE sortir_ingestion_runs","CREATE TABLE public.unauthorized(id int)","GRANT SELECT ON sortir_activities TO sortir_monitor_reader","SET ROLE service_role"])await assert.rejects(db.exec(q),undefined,q);
 }finally{await db.close();}
});
test('provisioning refuses unexpected PUBLIC business reads and writes without broadening production permissions',async()=>{
 for(const grant of ['GRANT SELECT ON sortir_activities TO PUBLIC','GRANT UPDATE(record_status) ON sortir_activities TO PUBLIC']){
  const db=await fixture();try{await db.exec(grant);await assert.rejects(db.exec(SQL),/unexpected table rights/);await db.exec('ROLLBACK');assert.equal((await db.query("SELECT count(*)::int n FROM pg_roles WHERE rolname='sortir_monitor_reader'")).rows[0].n,0);}finally{await db.close();}
 }
});
test('provisioning refuses accessible SECURITY DEFINER RPCs',async()=>{
 const db=await fixture();try{await db.exec("CREATE FUNCTION public.unsafe_write() RETURNS void LANGUAGE sql SECURITY DEFINER AS 'INSERT INTO sortir_activities VALUES(1,''active'')'");await assert.rejects(db.exec(SQL),/privileged public function/);await db.exec('ROLLBACK');}finally{await db.close();}
});

test('provisioning refuses PUBLIC schema creation and sequence permissions',async()=>{
 for(const grant of ['GRANT CREATE ON SCHEMA public TO PUBLIC','CREATE SEQUENCE public.exposed_sequence; GRANT USAGE ON SEQUENCE public.exposed_sequence TO PUBLIC']){
  const db=await fixture();try{await db.exec(grant);await assert.rejects(db.exec(SQL),/unexpected schema or sequence rights/);await db.exec('ROLLBACK');}finally{await db.close();}
 }
});


test('PUBLIC SELECT on extension views without schema USAGE is not an exploitable read',async()=>{
 const db=await fixture();try{
  await db.exec(`CREATE SCHEMA extensions;
   CREATE VIEW extensions.pg_stat_statements AS SELECT 'fixture'::text AS query;
   CREATE VIEW extensions.pg_stat_statements_info AS SELECT 0 AS dealloc;
   GRANT SELECT ON extensions.pg_stat_statements,extensions.pg_stat_statements_info TO PUBLIC;
   CREATE ROLE existing_reader NOLOGIN;
   GRANT USAGE ON SCHEMA public TO existing_reader;
   GRANT SELECT(id) ON sortir_ingestion_runs TO existing_reader;
   CREATE POLICY existing_run_reader ON sortir_ingestion_runs FOR SELECT TO existing_reader USING(true);`);
  const beforeAcl=(await db.query("SELECT c.relname,c.relacl::text,n.nspacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='extensions' ORDER BY c.relname")).rows;
  const beforePolicies=(await db.query("SELECT policyname,roles,cmd,qual FROM pg_policies WHERE policyname='existing_run_reader'")).rows;
  const beforeRights=(await db.query("SELECT has_column_privilege('existing_reader','sortir_ingestion_runs','id','SELECT') AS id_read,has_column_privilege('existing_reader','sortir_ingestion_runs','status','SELECT') AS status_read,has_table_privilege('existing_reader','sortir_ingestion_runs','UPDATE') AS writes")).rows;
  await db.exec(committed());
  assert.deepEqual((await db.query("SELECT c.relname,c.relacl::text,n.nspacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='extensions' ORDER BY c.relname")).rows,beforeAcl);
  assert.deepEqual((await db.query("SELECT policyname,roles,cmd,qual FROM pg_policies WHERE policyname='existing_run_reader'")).rows,beforePolicies);
  assert.deepEqual((await db.query("SELECT has_column_privilege('existing_reader','sortir_ingestion_runs','id','SELECT') AS id_read,has_column_privilege('existing_reader','sortir_ingestion_runs','status','SELECT') AS status_read,has_table_privilege('existing_reader','sortir_ingestion_runs','UPDATE') AS writes")).rows,beforeRights);
  const rights=(await db.query("SELECT has_table_privilege('sortir_monitor_reader','extensions.pg_stat_statements','SELECT') AS object_select,has_schema_privilege('sortir_monitor_reader','extensions','USAGE') AS schema_usage")).rows[0];
  assert.deepEqual(rights,{object_select:true,schema_usage:false});
  await db.exec('SET SESSION AUTHORIZATION authenticator; SET ROLE sortir_monitor_reader');
  assert.equal((await db.query('SELECT id,status FROM public.sortir_ingestion_runs')).rows.length,1);
  for(const q of ['SELECT * FROM extensions.pg_stat_statements','SELECT * FROM extensions.pg_stat_statements_info'])await assert.rejects(db.query(q),/permission denied for schema extensions/);
  await assert.rejects(db.exec('ALTER ROLE sortir_monitor_reader BYPASSRLS'));
 }finally{await db.close();}
});

test('PUBLIC SELECT plus schema USAGE is a real excess and provisioning rolls back',async()=>{
 const db=await fixture();try{
  await db.exec(`CREATE SCHEMA extensions;CREATE VIEW extensions.pg_stat_statements AS SELECT 1 AS calls;
   GRANT SELECT ON extensions.pg_stat_statements TO PUBLIC;GRANT USAGE ON SCHEMA extensions TO PUBLIC;`);
  await assert.rejects(db.exec(SQL),/unexpected table rights/);await db.exec('ROLLBACK');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname='sortir_monitor_reader'")).rows[0].n,0);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM pg_policies WHERE policyname='sortir_monitor_read'")).rows[0].n,0);
 }finally{await db.close();}
});

test('effective inherited SELECT and schema USAGE are detected rather than inspecting only direct ACLs',async()=>{
 const db=await fixture();try{
  await db.exec(`CREATE SCHEMA extensions;CREATE VIEW extensions.extra_view AS SELECT 1 AS fixture;
   CREATE ROLE excess_reader NOLOGIN;GRANT USAGE ON SCHEMA extensions TO excess_reader;
   GRANT SELECT ON extensions.extra_view TO excess_reader;`);
  // Inject a hypothetical inherited grant only in this in-memory test copy.
  const inherited=SQL.replace('DO $check$','GRANT excess_reader TO sortir_monitor_reader WITH INHERIT TRUE;\nDO $check$');
  await assert.rejects(db.exec(inherited),/unexpected table rights/);await db.exec('ROLLBACK');
 }finally{await db.close();}
});

test('inaccessible schema never makes a PUBLIC write grant acceptable',async()=>{
 const db=await fixture();try{
  await db.exec(`CREATE SCHEMA extensions;CREATE TABLE extensions.extra_table(id int);
   GRANT UPDATE(id) ON extensions.extra_table TO PUBLIC;`);
  await assert.rejects(db.exec(SQL),/unexpected table rights/);await db.exec('ROLLBACK');
 }finally{await db.close();}
});
