'use strict';
const assert=require('node:assert/strict'),S=require('../historical-recovery-supervisor');
// Archive inspection for pure budget tests only: never authorizes the writer.
// Production loadBundle must keep rejecting the stale codeHash.
function archivedBundleForBudgetTests() {
 const fs=require('fs'),path=require('path'),crypto=require('crypto'),W=require('../organizer-review-writer');
 const file=path.join(__dirname,'../recovery-data/2026-11-02-national/plans-index.json'),bytes=fs.readFileSync(file),manifest=JSON.parse(bytes);
 assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),S.MANIFEST_SHA256);
 assert.notEqual(manifest.codeHash,W.codeHash());
 assert.throws(()=>S.loadBundle(file),/Exact current plan authorization required/);
 return {...manifest,minimumCommittedBatches:[17,1,1,4,30,21,0,0,0,0,0,0],plans:manifest.plans.map(meta=>{
  const data=fs.readFileSync(path.join(path.dirname(file),meta.path));
  assert.equal(crypto.createHash('sha256').update(data).digest('hex'),meta.fileSha256);
  const plan=JSON.parse(data),{planHash,...body}=plan;
  assert.equal(W.hash(body),planHash);assert.equal(planHash,meta.planHash);
  assert.equal(plan.codeHash,manifest.codeHash);
  assert.throws(()=>W.validatePlan(plan,meta.planHash),/Exact current plan authorization required/);
  return {...meta,plan};
 })};
}
module.exports={archivedBundleForBudgetTests};
