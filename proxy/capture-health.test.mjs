import test from 'node:test';
import assert from 'node:assert/strict';
import {captureHealth,sourceStreamId} from './capture-health.mjs';
import {openEvidenceStore} from './evidence-store.mjs';
import {recordHookEvents,recordRecoveredReplies} from './hook-events.mjs';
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

// Stopping a sandbox writes its close event and its stream's end at the same moment.
// Each is converted to this machine's clock on its own, so they can differ by some ms.
const stopped={...stream,ended_ms:1000};
const closeAt=(at,extra={})=>({kind:'collector_disconnected',event_id:'close',recorded_at_ms:at,source_instance_id:'boot',source_connection_id:'conn',...extra});
const watchOf=(events,extra={})=>sample({streams:[stopped],throughWatchEnd:true,events,...extra}).watch;
for(const [where,at] of [['at',1000],['just before',999],['well before',981],['just after',1001]])
 test(`the close that ends a watch is no problem inside it (${where} the stream end)`,()=>{
  assert.deepEqual(watchOf([closeAt(at)]),{endedAt:1000,issues:[],history:'no_known_gaps'});
 });
for(const [where,at] of [['at',1000],['just before',999],['just after',1001]])
 test(`a stopped collector leaves the watch unknown (${where} the stream end)`,()=>{
  const watch=watchOf([closeAt(at,{reason:'collector stopped'})]);
  assert.equal(watch.history,'unknown');
  assert.deepEqual(watch.issues.map(i=>i.reason),['collector_disconnected']);
 });
test('gaps and errors still count in a watch that ends with its own close',()=>{
 const gap={kind:'collection_gap',event_id:'gap',recorded_at_ms:990,gap_from_ms:900,dropped_delta:1};
 assert.equal(watchOf([gap,closeAt(1000)]).history,'gaps_detected');
 assert.deepEqual(watchOf([gap,closeAt(1000)]).issues.map(i=>i.eventId),['gap']);
 assert.equal(watchOf([{kind:'collection_error',recorded_at_ms:1000,source_instance_id:'boot',source_connection_id:'conn'},closeAt(1000)]).history,'gaps_detected');
});
test('any close other than the one that ends the watch still leaves it unknown',()=>{
 // Same time as the end, but another connection, another collector, or no identity at all.
 for(const other of [{source_connection_id:'other'},{source_instance_id:'other'},{source_connection_id:undefined},{source_instance_id:undefined}])
  assert.equal(watchOf([closeAt(1000,other)]).history,'unknown',JSON.stringify(other));
 // Two streams saw the finish; the first closed before the watch ended.
 const earlier={...stream,id:'earlier',ended_ms:900,heartbeat_ms:900};
 const watch=watchOf([closeAt(900,{event_id:'early',source_connection_id:'earlier'}),closeAt(1000)],{streams:[earlier,stopped]});
 assert.equal(watch.history,'unknown');
 assert.deepEqual(watch.issues.map(i=>i.eventId),['early']);
});
test('a close is only passed over by the watch it ends',()=>{
 // The plain interval, and a run the stream closed during, still report it.
 assert.equal(sample({streams:[stopped],events:[closeAt(700)]}).history,'unknown');
 assert.equal(sample({streams:[stopped],until:1000,events:[closeAt(1000)]}).history,'unknown');
 assert.equal(sample({streams:[{...stopped,ended_ms:700,heartbeat_ms:700}],throughWatchEnd:true,events:[closeAt(700)]}).run.history,'unknown');
 // Not read past the end yet: still unknown, for that reason alone.
 assert.deepEqual(watchOf([closeAt(1000)],{checkpoints:[{...checkpoint,forwarded_through_ms:990}]}),{endedAt:1000,issues:[],history:'unknown'});
});
test('final_reply_missing events persist idempotently and surface in captureHealth',()=>{
 const dir=mkdtempSync(join(tmpdir(),'recording-health-final-'));const file=join(dir,'evidence.db');const db=openEvidenceStore(file);
 try {
  const ended={...stream,ended_ms:1000};
  db.saveCaptureProgress({containerId:'box',projectId:sessionId,sourceId:'boot',cursor:5,coverage:{...checkpoint,streams:[ended]}});
  const event={kind:'final_reply_missing',reason:'partial_line',server_offset:42,recorded_at_ms:700};
  assert.equal(recordHookEvents(db,{sandboxId:'box',agentSessionId:'sess-1',events:[event]}),1);
  assert.equal(recordHookEvents(db,{sandboxId:'box',agentSessionId:'sess-1',events:[event]}),1);
  const rows=db.db.prepare("SELECT event_kind FROM runtime_events WHERE event_kind='final_reply_missing'").all();
  assert.equal(rows.length,1);
  const health=db.captureHealth(sessionId,{since:200,until:800,now:1100});
  assert.equal(health.history,'gaps_detected');
  assert.deepEqual(health.issues,[{reason:'final_reply_missing',eventId:42,at:700,dropped:null,detail:'partial_line',serverOffset:42}]);
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test('a closing disconnect that lost open processes leaves watch unknown without changing run health',()=>{
 for(const [where,at] of [['at',1000],['just before',999],['just after',1001]]) {
  const health=sample({streams:[stopped],throughWatchEnd:true,events:[closeAt(at,{lost_processes:1})]});
  assert.equal(health.run.history,'no_known_gaps',where);
  assert.equal(health.history,'no_known_gaps',where);
  assert.equal(health.watch.history,'unknown',where);
  assert.deepEqual(health.watch.issues,[{reason:'process_exit_lost',eventId:'close',at:1000,dropped:null,lostProcesses:1}],where);
 }
 // Closing with zero lost processes stays clean.
 assert.deepEqual(watchOf([closeAt(1000,{lost_processes:0})]),{endedAt:1000,issues:[],history:'no_known_gaps'});
 // A process lost in an earlier stream also keeps the watch unknown with process_exit_lost.
 const earlier={...stream,id:'earlier',ended_ms:900,heartbeat_ms:900};
 const watch=watchOf([closeAt(900,{event_id:'early',source_connection_id:'earlier',lost_processes:2}),closeAt(1000)],{streams:[earlier,stopped]});
 assert.equal(watch.history,'unknown');
 assert.deepEqual(watch.issues,[{reason:'process_exit_lost',eventId:'early',at:900,dropped:null,lostProcesses:2}]);
});
test('a sandbox that ran out of memory is the reason its watch ended, never a clean end',()=>{
 const ranOut=(at,more={})=>({event_id:'oom',kind:'sandbox_out_of_memory',recorded_at_ms:at,source_connection_id:stopped.id,source_instance_id:stopped.collector_id,memory_limit_bytes:512*1024**2,exhausted:'machine',...more});
 const issue={reason:'sandbox_out_of_memory',eventId:'oom',at:1000,dropped:null,memoryLimitBytes:512*1024**2,exhausted:'machine'};
 // Its time and the stream's end reach this clock separately, so either can come first.
 for(const at of [999,1000,1001]) {
  const health=sample({streams:[stopped],throughWatchEnd:true,events:[closeAt(at),ranOut(at)]});
  assert.equal(health.run.history,'no_known_gaps');
  assert.deepEqual(health.watch,{endedAt:1000,history:'unknown',issues:[issue]},String(at));
 }
 const both=watchOf([closeAt(1000,{lost_processes:2}),ranOut(1000)]);
 assert.deepEqual(both.issues.map(i=>i.reason),['process_exit_lost','sandbox_out_of_memory']);
 // One from an earlier stream belongs to that stream's end, not to this one's.
 assert.equal(watchOf([closeAt(1000),ranOut(100,{source_connection_id:'before'})]).history,'no_known_gaps');
});
test('a full disk is reported for every run it lasted into, and for no other',()=>{
 const event=(kind,at,more={})=>({event_id:`${kind}-${at}`,kind,recorded_at_ms:at,source_connection_id:stream.id,source_instance_id:stream.collector_id,...more});
 const reasons=events=>sample({events}).issues.map(i=>[i.reason,i.at]);
 const {from,to}=(()=>{const h=sample({throughWatchEnd:true}).checkedInterval;return {from:h.from,to:h.until};})();
 const full=event('sandbox_disk_full',from-50);
 // Filled before the run and still full: the run has no event of its own.
 assert.deepEqual(reasons([full]),[['sandbox_disk_full',from-50]]);
 assert.deepEqual(reasons([full,event('sandbox_disk_freed',from+1)]),[['sandbox_disk_full',from-50]]);
 assert.deepEqual(reasons([full,event('sandbox_disk_freed',from-1)]),[]);
 assert.deepEqual(reasons([full,event('collector_disconnected',from-1)]),[]);
 // Another recording's end says nothing about this one.
 assert.deepEqual(reasons([full,event('sandbox_disk_freed',from-1,{source_connection_id:'other'})]).length,1);
 assert.deepEqual(reasons([event('sandbox_disk_full',to+1)]),[]);
 // The recorder kept its own space: nothing is missing from the recording.
 assert.equal(sample({events:[event('sandbox_disk_full',from+1)]}).history,'no_known_gaps');
});
test('the store hands an out-of-memory end to recording health',()=>{
 const dir=mkdtempSync(join(tmpdir(),'recording-health-oom-'));const db=openEvidenceStore(join(dir,'evidence.db'));
 try {
  db.saveCaptureProgress({containerId:'box',projectId:sessionId,sourceId:'boot',cursor:5,coverage:{...checkpoint,streams:[{...stream,ended_ms:1000}]}});
  db.recordCaptureEvent({containerId:'box',projectId:sessionId,raw:{event_id:1,kind:'sandbox_disk_full',recorded_at_ms:100,source_instance_id:'boot',source_connection_id:'conn'}});
  db.recordCaptureEvent({containerId:'box',projectId:sessionId,raw:{event_id:2,kind:'sandbox_disk_freed',recorded_at_ms:300,source_instance_id:'boot',source_connection_id:'conn'}});
  assert.deepEqual(db.captureHealth(sessionId,{since:200,until:800,now:1100}).issues.map(i=>i.reason),['sandbox_disk_full']);
  assert.deepEqual(db.captureHealth(sessionId,{since:400,until:800,now:1100}).issues,[]);
  db.recordCaptureEvent({containerId:'box',projectId:sessionId,raw:{event_id:3,kind:'sandbox_out_of_memory',recorded_at_ms:1000,source_instance_id:'boot',source_connection_id:'conn',memory_limit_bytes:2147483648}});
  const {watch}=db.captureHealth(sessionId,{since:200,until:800,now:1100,throughWatchEnd:true});
  assert.equal(watch.history,'unknown');
  assert.deepEqual(watch.issues,[{reason:'sandbox_out_of_memory',eventId:3,at:1000,dropped:null,memoryLimitBytes:2147483648,exhausted:null}]);
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test('loseOpenProcesses records lost process count so watch health reports process_exit_lost',()=>{
 const dir=mkdtempSync(join(tmpdir(),'recording-health-lost-'));const file=join(dir,'evidence.db');const db=openEvidenceStore(file);
 try {
  const ended={...stream,ended_ms:1000};
  db.saveCaptureProgress({containerId:'box',projectId:sessionId,sourceId:'boot',cursor:5,coverage:{...checkpoint,streams:[ended]}});
  db.recordProcessStart({containerId:'box',projectId:sessionId,raw:{event_id:1,kind:'exec_succeeded',pid:42,process_start_ns:'100',timestamp_ns:'100',source_instance_id:'boot',source_connection_id:'conn'}});
  const lost=db.loseOpenProcesses({containerId:'box',reason:'collector disconnected',raw:{event_id:2,kind:'collector_disconnected',recorded_at_ms:1000,source_instance_id:'boot',source_connection_id:'conn'}});
  assert.equal(lost,1);
  const health=db.captureHealth(sessionId,{since:200,until:800,now:1100,throughWatchEnd:true});
  assert.equal(health.run.history,'no_known_gaps');
  assert.equal(health.watch.history,'unknown');
  assert.deepEqual(health.watch.issues,[{reason:'process_exit_lost',eventId:2,at:1000,dropped:null,lostProcesses:1}]);
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test('a missing reply is withdrawn only once its own turn\'s reply is in the transcript',()=>{
 const dir=mkdtempSync(join(tmpdir(),'recording-health-recovered-'));const file=join(dir,'evidence.db');const db=openEvidenceStore(file);
 const line=(type,content,extra={})=>JSON.stringify({type,message:{content,...extra}})+'\n';
 const early=line('user','one 😀')+line('assistant',[{type:'tool_use',id:'t'}],{stop_reason:'tool_use'})+line('user',[{type:'tool_result',tool_use_id:'t'}]);
 const reply=line('assistant',[{type:'text',text:'done'}],{stop_reason:'end_turn'});
 const missing={kind:'final_reply_missing',reason:'final_reply_not_flushed',server_offset:Buffer.byteLength(early),recorded_at_ms:700};
 const issues=()=>db.captureHealth(sessionId,{since:200,until:800,now:1100}).issues.map(i=>[i.reason,i.serverOffset]);
 const recover=(text,agentSessionId='sess-1')=>recordRecoveredReplies(db,{sandboxId:'box',agentSessionId,transcript:Buffer.from(text)});
 try {
  db.saveCaptureProgress({containerId:'box',projectId:sessionId,sourceId:'boot',cursor:5,coverage:{...checkpoint,streams:[{...stream,ended_ms:1000}]}});
  for(const agentSessionId of ['sess-1','sess-2']) recordHookEvents(db,{sandboxId:'box',agentSessionId,events:[missing]});
  const both=[['final_reply_missing',missing.server_offset],['final_reply_missing',missing.server_offset]];
  assert.deepEqual(issues(),both);
  for(const more of ['',line('system'),line('assistant',[{type:'thinking'}]),reply.slice(0,-5),line('user','two')+reply]) {
   assert.equal(recover(early+more),0,more); assert.deepEqual(issues(),both,more);
  }
  // Its own session's reply, after a record that is not a message.
  assert.equal(recover(early+line('system')+reply+line('user','two')),1);
  assert.deepEqual(issues(),both.slice(1));
  assert.equal(recover(early+reply),0);           // said once
  // The same report sent again does not bring it back.
  recordHookEvents(db,{sandboxId:'box',agentSessionId:'sess-1',events:[missing]});
  assert.deepEqual(issues(),both.slice(1));
  assert.equal(recover(early+reply,'sess-2'),1);
  assert.deepEqual(issues(),[]);
  assert.equal(db.captureHealth(sessionId,{since:200,until:800,now:1100}).history,'no_known_gaps');
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
