import test from 'node:test';
import assert from 'node:assert/strict';
import {captureHealth,sourceStreamId} from './capture-health.mjs';
import {openEvidenceStore} from './evidence-store.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const sessionId='rtp-'+'a'.repeat(32);
const stream={id:'conn',collector_id:'boot',started_ms:100,heartbeat_ms:1000,ended_ms:null,clock_measured:true};
const checkpoint={source_instance_id:'boot',checked_at_ms:1000,latest:5,cursor:5,forwarded_through_ms:1000};
const sample=(extra={})=>captureHealth({sessionId,streams:[stream],checkpoints:[checkpoint],events:[],since:200,until:800,now:1100,...extra});
test('live liveness and historic interval are independent',()=>{
 assert.equal(sample().live,'reporting');assert.equal(sample().history,'no_known_gaps');
 const old=sample({now:17000});assert.equal(old.live,'not_reporting');assert.equal(old.history,'no_known_gaps');
 assert.equal(sample({checkpoints:[{...checkpoint,cursor:4}]}).live,'catching_up');
});
test('unknown start, missing clock, legacy recording and imported data never claim live health',()=>{
 assert.equal(sample({streams:[]}).history,'unknown');
 assert.equal(sample({streams:[{...stream,clock_measured:false}]}).history,'unknown');
 assert.equal(sample({checkpoints:[{...checkpoint,imported:true}]}).live,'unknown');
 assert.equal(captureHealth({sessionId:'host-session'}).history,'not_applicable');
});
test('gaps are scoped to the run, including the interval before the dropped-count report',()=>{
 assert.equal(sample({events:[{kind:'collection_gap',recorded_at_ms:900,gap_from_ms:700,dropped_delta:2}]}).history,'gaps_detected');
 assert.equal(sample({events:[{kind:'collection_gap',recorded_at_ms:1100,gap_from_ms:1001}]}).history,'no_known_gaps');
 assert.equal(sample({events:[{kind:'collector_disconnected',recorded_at_ms:700}]}).history,'unknown');
});
test('source identities survive event-id reuse after a collector restart',()=>{
 assert.notEqual(sourceStreamId('box',{source_instance_id:'a',source_connection_id:'c'}),sourceStreamId('box',{source_instance_id:'b',source_connection_id:'c'}));
});
test('SQLite progress survives reopening and deleting one sandbox removes its metadata only',()=>{
 const dir=mkdtempSync(join(tmpdir(),'recording-health-'));const file=join(dir,'evidence.db');let db=openEvidenceStore(file);
 try {
  db.saveCaptureProgress({containerId:'box',projectId:sessionId,sourceId:'boot',cursor:5,coverage:{...checkpoint,streams:[stream]}});
  db.saveCaptureProgress({containerId:'other',projectId:'rtp-'+'b'.repeat(32),sourceId:'boot',cursor:3,coverage:{...checkpoint,streams:[{...stream,id:'other'}]}});
  db.close();db=openEvidenceStore(file);assert.equal(db.captureCheckpoint('box','boot'),5);
  assert.equal(db.captureHealth(sessionId,{since:200,until:800,now:1100}).history,'no_known_gaps');
  db.forgetSessions([sessionId]);assert.equal(db.captureCheckpoint('box','boot'),0);assert.equal(db.captureCheckpoint('other','boot'),3);
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test('a current outage or later backlog cannot invalidate a previously forwarded historical interval',()=>{
 const health=sample({checkpoints:[{...checkpoint,unavailable:true,latest:100}],now:50000});
 assert.equal(health.live,'not_reporting');assert.equal(health.history,'no_known_gaps');
});
test('post-agent watch checks its actual end and preserves post-finish gaps',()=>{
 const ended={...stream,ended_ms:1000};
 const clean=sample({streams:[ended],throughWatchEnd:true});
 assert.deepEqual(clean.checkedInterval,{from:200,until:1000});
 assert.deepEqual(clean.watch,{endedAt:1000,issues:[],history:'no_known_gaps'});
 assert.deepEqual(clean.run,{history:'no_known_gaps'});
 assert.equal(clean.history,'no_known_gaps');
 const gap=sample({streams:[ended],throughWatchEnd:true,events:[
  {kind:'collection_gap',event_id:'gap-after',recorded_at_ms:900,gap_from_ms:850,dropped_delta:1}
 ]});
 assert.equal(gap.history,'no_known_gaps');
 assert.equal(gap.watch.history,'gaps_detected');
 assert.equal(gap.run.history,'no_known_gaps');
 assert.equal(gap.watch.issues[0].eventId,'gap-after');
});
test('early shutdown and absent health cannot produce a clean watch',()=>{
 const early=sample({streams:[{...stream,ended_ms:700,heartbeat_ms:700}],throughWatchEnd:true});
 assert.equal(early.watch.history,'unknown');
 assert.equal(early.history,'unknown');
 const absent=sample({streams:[],checkpoints:[],throughWatchEnd:true});
 assert.deepEqual(absent.watch,{endedAt:null,issues:[],history:'unknown'});
 assert.equal(absent.history,'unknown');
 const open=sample({throughWatchEnd:true});
 assert.equal(open.history,'no_known_gaps');
 assert.equal(open.watch.history,'unknown');
 assert.equal(open.run.history,'no_known_gaps');
});
test('open watch stays unknown for unrelated later gaps and surfaces in-window gaps',()=>{
 const reusedLaterGap=sample({throughWatchEnd:true,events:[
  {kind:'collection_gap',event_id:'gap-reused-later',recorded_at_ms:900,gap_from_ms:850,dropped_delta:1}
 ]});
 assert.equal(reusedLaterGap.history,'no_known_gaps');
 assert.equal(reusedLaterGap.watch.history,'unknown');
 assert.equal(reusedLaterGap.run.history,'no_known_gaps');
 assert.deepEqual(reusedLaterGap.issues,[]);
 const inWindowGap=sample({throughWatchEnd:true,events:[
  {kind:'collection_gap',event_id:'gap-in-run',recorded_at_ms:600,gap_from_ms:550,dropped_delta:1},
  {kind:'collection_gap',event_id:'gap-other-session',session_id:'rtp-'+'f'.repeat(32),recorded_at_ms:650,gap_from_ms:620,dropped_delta:2}
 ]});
 assert.equal(inWindowGap.history,'gaps_detected');
 assert.equal(inWindowGap.run.history,'gaps_detected');
 assert.equal(inWindowGap.watch.history,'unknown');
 assert.deepEqual(inWindowGap.issues.map(i=>i.eventId),['gap-in-run']);
});

test('a restart and the next run cannot extend an earlier watch',()=>{
 const streams=[{...stream,ended_ms:1000},{...stream,started_ms:1200,ended_ms:1600}];
 const events=[{kind:'collection_error',recorded_at_ms:900}];
 const first=sample({throughWatchEnd:true,streams,events,nextRunAt:900});
 assert.equal(first.watch.endedAt,900);
 assert.equal(first.watch.history,'no_known_gaps');
 assert.deepEqual(first.issues,[]);
 const second=sample({throughWatchEnd:true,streams,events,since:900,until:950});
 assert.equal(second.history,'gaps_detected');
 assert.equal(second.watch.endedAt,1000);
});
