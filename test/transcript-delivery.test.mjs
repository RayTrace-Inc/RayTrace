import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const session = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const setup = (repo) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-delivery-'));
  const home = join(dir, 'isolated-home');
  const state = join(dir, 'offsets');
  const transcript = join(home, '.claude', 'projects', 'test', `${session}.jsonl`);
  mkdirSync(resolve(transcript, '..'), {recursive:true});
  mkdirSync(join(home,'.raytace'), {recursive:true});
  mkdirSync(join(home,'.raytace-codex'), {recursive:true});
  writeFileSync(join(home,'.raytace','sandbox-token'), 'synthetic-token');
  writeFileSync(join(home,'.raytace-codex','config.toml'), '"x-raytace-sandbox-token" = "synthetic-token"');
  const hookPath = fileURLToPath(new URL('../worker/sandbox/claude-hook.mjs', import.meta.url));
  const source = readFileSync(hookPath,'utf8')
    .replace("const home = process.env.HOME || '/home/node';", `const home = ${JSON.stringify(home)};`)
    .replace("const STATE_DIR = '/tmp/raytace-claude';", `const STATE_DIR = ${JSON.stringify(state)};`);
  const hook = join(dir,'hook.mjs'); writeFileSync(hook,source);
  const preloader = join(dir,'fake-transport.mjs');
  const adapter = pathToFileURL(resolve(root,'proxy/claude-code-adapter.mjs')).href;
  writeFileSync(preloader, `
import {existsSync,readFileSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseTranscript,exchangesFromTranscript} from ${JSON.stringify(adapter)};
const dir=${JSON.stringify(dir)};
appendFileSync(join(dir,'started.txt'),process.pid+'\\n');
process.on('exit',()=>{try{appendFileSync(join(dir,'ended.txt'),process.pid+'\\n');}catch{}});
globalThis.fetch=async (url,init)=>{
 const note=JSON.parse(init.body), calls=join(dir,'calls.jsonl'), server=join(dir,'received.txt');
 appendFileSync(calls, JSON.stringify({note,bytes:Buffer.byteLength(init.body),pid:process.pid})+'\\n');
 const mode=JSON.parse(readFileSync(join(dir,'mode.json'),'utf8'));
 if(mode.grow){appendFileSync(${JSON.stringify(transcript)},mode.grow);writeFileSync(join(dir,'mode.json'),'{}');}
 let bytes=existsSync(server)?readFileSync(server):Buffer.alloc(0);
 const answer=(status,body)=>({status,ok:status===200,json:async()=>body});
 if(mode.fail) return answer(503,{});
 if(mode.conflict) return answer(409,{size:bytes.length});
 if(note.offset!==bytes.length) return answer(409,{size:bytes.length});
 bytes=Buffer.concat([bytes,Buffer.from(note.text)]);writeFileSync(server,bytes);
 if(mode.loseAck){writeFileSync(join(dir,'mode.json'),'{}');throw new Error('synthetic lost acknowledgement');}
 const lines=parseTranscript(bytes.toString('utf8'));
 const rows=exchangesFromTranscript(lines,{final:note.hook_event_name==='Stop'&&note.more!==true});
 for(const row of rows) appendFileSync(join(dir,'rows.jsonl'),JSON.stringify(row)+'\\n');
 return answer(200,{size:bytes.length});
};`);
  writeFileSync(join(dir,'mode.json'),'{}');
  const count=(name)=>existsSync(join(dir,name))?readFileSync(join(dir,name),'utf8').trim().split('\n').length:0;
  return {dir,state,transcript,
  /** Runs the hook, then waits for the copy it leaves behind when the reply is not there yet. `late` is written, and the server's mode set to `then`, once the hook has returned. */
  run(event='Stop',{wait=700,said,late,then}={}) {
    const before=count('started.txt');
    const result=spawnSync(process.execPath,['--import',pathToFileURL(preloader).href,hook],{
      input:JSON.stringify({session_id:session,transcript_path:transcript,hook_event_name:event,...(said===undefined?{}:{last_assistant_message:said})}),
      encoding:'utf8',timeout:15000,env:{...process.env,RAYTRACE_STOP_WAIT_MS:String(wait)},maxBuffer:1024*1024,
    });
    assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);
    const own=existsSync(join(dir,'calls.jsonl'))?this.calls().at(-1):null;
    if (late) appendFileSync(transcript,late);
    if (then) this.mode(then);
    const left=event==='Stop'&&own?.note.more===true&&this.offset()===own.note.offset+Buffer.byteLength(own.note.text);
    const until=Date.now()+15000, done=()=>count('started.txt')===before+(left?2:1)&&count('ended.txt')===count('started.txt');
    while(!done()) { assert.ok(Date.now()<until,'the copy left behind did not finish'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20); }
    return left;
  }, calls(){return readFileSync(join(dir,'calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse);},
  mode(value){writeFileSync(join(dir,'mode.json'),JSON.stringify(value));},
  offset(){return existsSync(join(state,`${session}.offset`))?Number(readFileSync(join(state,`${session}.offset`),'utf8')):0;},
  received(){return existsSync(join(dir,'received.txt'))?readFileSync(join(dir,'received.txt'),'utf8'):'';},
  rows(){return existsSync(join(dir,'rows.jsonl'))?readFileSync(join(dir,'rows.jsonl'),'utf8').trim().split('\n').map(JSON.parse):[];},
  close(){rmSync(dir,{recursive:true,force:true});}};
};
for (const repo of ['local']) {
 test(`${repo}: actual hook drains escaped oversized lines across UTF-8 boundaries and finalizes only once`,()=>{
  const fixture=setup(repo);
  try {
   const line=(type,message,extra={})=>JSON.stringify({type,sessionId:session,timestamp:'2026-10-28T00:00:00Z',message,...extra})+'\n';
   const raw=line('user',{content:'synthetic prompt'})
    +line('assistant',{id:'message',content:[{type:'text',text:'first part'}]},{requestId:'request'})
    +line('user',{content:[{type:'tool_result',tool_use_id:'call',content:'\\'.repeat(2_500_000)+'😀'.repeat(300_000)}]})
    +line('assistant',{id:'message',content:[{type:'text',text:'last part'}]},{requestId:'request'});
   writeFileSync(fixture.transcript,raw);fixture.run();
   assert.equal(fixture.received(),raw);assert.equal(fixture.offset(),Buffer.byteLength(raw));
   const calls=fixture.calls();assert.ok(calls.length>8);
   assert.ok(calls.every(c=>c.bytes<=4*1024*1024));
   assert.ok(calls.slice(0,-1).every(c=>c.note.more===true));assert.equal(calls.at(-1).note.more,false);
   const rows=readFileSync(join(fixture.dir,'rows.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
   assert.equal(rows.length,1);assert.equal(rows[0].response.payload.output.length,2);
  } finally {fixture.close();}
 });
 test(`${repo}: failed send retains offset and retry delivers exact bytes`,()=>{
  const fixture=setup(repo);try {
   const raw=JSON.stringify({type:'user',message:{content:'hello 😀'}})+'\n';
   writeFileSync(fixture.transcript,raw);fixture.mode({fail:true});fixture.run();
   assert.equal(fixture.offset(),0);assert.equal(fixture.received(),'');
   fixture.mode({});fixture.run();assert.equal(fixture.received(),raw);assert.equal(fixture.offset(),Buffer.byteLength(raw));
  } finally {fixture.close();}
 });
 test(`${repo}: lost acknowledgement resumes with 409 without duplicating bytes`,()=>{
  const fixture=setup(repo);try {
   const raw=JSON.stringify({type:'user',message:{content:'hello'}})+'\n';
   writeFileSync(fixture.transcript,raw);fixture.mode({loseAck:true});fixture.run();
   assert.equal(fixture.offset(),0);assert.equal(fixture.received(),raw);
   fixture.run();assert.equal(fixture.received(),raw);assert.equal(fixture.offset(),Buffer.byteLength(raw));
  } finally {fixture.close();}
 });
 test(`${repo}: drain stops at entry size and a later hook sends concurrently appended bytes`,()=>{
  const fixture=setup(repo);try {
   const raw=JSON.stringify({type:'user',message:{content:'initial'}})+'\n';
   const added=JSON.stringify({type:'user',message:{content:'appended during send'}})+'\n';
   writeFileSync(fixture.transcript,raw);fixture.mode({grow:added});fixture.run('SubagentStop');
   assert.equal(fixture.received(),raw);assert.equal(fixture.offset(),Buffer.byteLength(raw));
   fixture.run('SubagentStop');assert.equal(fixture.received(),raw+added);
  } finally {fixture.close();}
 });
 test(`${repo}: repeated conflicts have a bounded retry budget`,()=>{
  const fixture=setup(repo);try {
   writeFileSync(fixture.transcript,'{}\n');fixture.mode({conflict:true});fixture.run();
   assert.equal(fixture.calls().length,8);assert.equal(fixture.offset(),0);
  } finally {fixture.close();}
 });
}

const sessionPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
for (const repo of ['local']) {
 test(`${repo}: real receiver accepts partial lines, enforces byte offsets and validates fragment flags`,async()=>{
  const dir=mkdtempSync(join(tmpdir(), 'raytrace-receiver-'));
  try {
   const source=readFileSync(resolve(root,'proxy/raytace-proxy.mjs'),'utf8');
   const start=source.indexOf('async function appendSandboxTranscript(');
   const end=source.indexOf('\n/**',start);
   const fn=new Function('join','sandboxTranscripts','CLAUDE_SESSION_ID','serially','mkdir','stat','appendFile',
     `${source.slice(start,end)};return appendSandboxTranscript;`)(join,dir,sessionPattern,(_path,job)=>job(),fsPromises.mkdir,fsPromises.stat,fsPromises.appendFile);
   const initial={session_id:session,offset:0,text:'{"value":"😀',more:true};
   const first=await fn('rtp-synthetic',initial);assert.equal(first.status,200);
   assert.equal(first.body.size,Buffer.byteLength(initial.text));
   const duplicate=await fn('rtp-synthetic',initial);assert.equal(duplicate.status,409);assert.equal(duplicate.body.size,first.body.size);
   const tail={session_id:session,offset:first.body.size,text:'"}\n',more:false};
   const final=await fn('rtp-synthetic',tail);assert.equal(final.status,200);
   assert.equal(readFileSync(join(dir,'rtp-synthetic',`${session}.jsonl`),'utf8'),initial.text+tail.text);
   assert.equal((await fn('rtp-synthetic',{...tail,offset:final.body.size,more:'false'})).status,400);
   assert.equal((await fn('rtp-synthetic',{...tail,offset:-1})).status,400);
   assert.equal((await fn('rtp-synthetic',{...tail,session_id:'../../bad'})).status,400);
   // Existing whole-line senders remain accepted without the new flag.
   assert.equal((await fn('rtp-synthetic',{session_id:session,offset:final.body.size,text:'{}\n'})).status,200);
  } finally {rmSync(dir,{recursive:true,force:true});}
 });
 test(`${repo}: actual serialized envelope is bounded and queued metadata is retained`,()=>{
  const fixture=setup(repo);try {
   mkdirSync(fixture.state,{recursive:true});
   const event={id:'synthetic-large-event',detail:'x'.repeat(3_700_000)};
   const queue=join(fixture.state,`${session}.events.jsonl`);
   writeFileSync(queue,JSON.stringify(event)+'\n');
   const raw=JSON.stringify({type:'user',message:{content:'\\'.repeat(400_000)}})+'\n';
   writeFileSync(fixture.transcript,raw);fixture.run();
   assert.equal(fixture.received(),raw);
   const calls=fixture.calls();assert.ok(calls.length>1);assert.ok(calls.every(c=>c.bytes<=4*1024*1024));
   assert.deepEqual(calls[0].note.events,[event]);assert.equal(readFileSync(queue,'utf8'),'');
  } finally {fixture.close();}
 });
}


// Subagents: Claude Code writes each one's calls to <session>/subagents/agent-<id>.jsonl.
const subagentFixture = () => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-subagents-'));
  const home = join(dir, 'home'), state = join(dir, 'offsets');
  const transcript = join(home, '.claude', 'projects', 'test', `${session}.jsonl`);
  const folder = join(home, '.claude', 'projects', 'test', session, 'subagents');
  mkdirSync(folder, { recursive: true }); mkdirSync(join(home, '.raytace'), { recursive: true });
  writeFileSync(join(home, '.raytace', 'sandbox-token'), 'synthetic-token');
  writeFileSync(transcript, JSON.stringify({ type: 'user', sessionId: session, message: { content: 'main' } }) + '\n');
  const source = readFileSync(fileURLToPath(new URL('../worker/sandbox/claude-hook.mjs', import.meta.url)), 'utf8')
    .replace("const home = process.env.HOME || '/home/node';", `const home = ${JSON.stringify(home)};`)
    .replace("const STATE_DIR = '/tmp/raytace-claude';", `const STATE_DIR = ${JSON.stringify(state)};`);
  const hook = join(dir, 'hook.mjs'); writeFileSync(hook, source);
  const preloader = join(dir, 'fake.mjs');
  // A server keeping one file per path+agent; mode.json can make the subagent path 404 (an older RayTrace).
  writeFileSync(preloader, `
import {existsSync,readFileSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
const dir=${JSON.stringify(dir)};
globalThis.fetch=async (url,init)=>{
 const note=JSON.parse(init.body), sub=String(url).endsWith('/raytace/ingest/claude-code/subagent');
 appendFileSync(join(dir,'calls.jsonl'),JSON.stringify({url:String(url),note})+'\\n');
 const mode=existsSync(join(dir,'mode.json'))?JSON.parse(readFileSync(join(dir,'mode.json'),'utf8')):{};
 const answer=(status,body)=>({status,ok:status===200,json:async()=>body});
 if(sub&&mode.old) return answer(404,{error:'Not found'});
 const file=join(dir,'server-'+(sub?'agent-'+note.agent_id:'session')+'.txt');
 const bytes=existsSync(file)?readFileSync(file):Buffer.alloc(0);
 if(note.offset!==bytes.length) return answer(409,{size:bytes.length});
 writeFileSync(file,Buffer.concat([bytes,Buffer.from(note.text)]));
 return answer(200,{size:bytes.length+Buffer.byteLength(note.text)});
};`);
  const line = (agent, text) => JSON.stringify({ type: 'assistant', isSidechain: true, agentId: agent, sessionId: session, requestId: `req_${text}`, message: { id: text, content: [{ type: 'text', text }] } }) + '\n';
  return {
    dir, folder, line,
    run(event = 'Stop') {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preloader).href, hook], {
        input: JSON.stringify({ session_id: session, transcript_path: transcript, hook_event_name: event }), encoding: 'utf8', timeout: 15000, env: { ...process.env, RAYTRACE_STOP_WAIT_MS: '0' } });
      assert.equal(result.status, 0, result.stderr);
    },
    calls() { return existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : []; },
    reset() { rmSync(join(dir, 'calls.jsonl'), { force: true }); },
    received(agent) { const f = join(dir, `server-agent-${agent}.txt`); return existsSync(f) ? readFileSync(f, 'utf8') : ''; },
    mode(value) { writeFileSync(join(dir, 'mode.json'), JSON.stringify(value)); },
    close() { rmSync(dir, { recursive: true, force: true }); },
  };
};

test('a turn that ends sends each subagent transcript on its own path, at its own offset, after the session', () => {
  const f = subagentFixture();
  try {
    const a = f.line('aaa111', 'one'), b = f.line('bbb222', 'two');
    writeFileSync(join(f.folder, 'agent-aaa111.jsonl'), a);
    writeFileSync(join(f.folder, 'agent-bbb222.jsonl'), b);
    writeFileSync(join(f.folder, 'agent-aaa111.meta.json'), '{}');      // not a transcript
    writeFileSync(join(f.folder, 'agent-../x.jsonl'.replace('/', '_')), 'ignored');   // not a safe agent id
    f.run('Stop');
    const calls = f.calls();
    assert.match(calls[0].url, /\/raytace\/ingest\/claude-code$/);               // the session first
    const sub = calls.filter((c) => c.url.endsWith('/raytace/ingest/claude-code/subagent'));
    assert.deepEqual(sub.map((c) => [c.note.agent_id, c.note.session_id, c.note.offset, c.note.hook_event_name]),
      [['aaa111', session, 0, 'Stop'], ['bbb222', session, 0, 'Stop']]);
    assert.equal(f.received('aaa111'), a);
    assert.equal(f.received('bbb222'), b);
    // Only what is new goes next time, from each file's own offset.
    const more = f.line('aaa111', 'three');
    writeFileSync(join(f.folder, 'agent-aaa111.jsonl'), a + more);
    f.reset(); f.run('SubagentStop');
    const next = f.calls().filter((c) => c.url.endsWith('/subagent'));
    assert.deepEqual(next.map((c) => [c.note.agent_id, c.note.offset, c.note.text]), [['aaa111', Buffer.byteLength(a), more]]);
    assert.equal(f.received('aaa111'), a + more);
  } finally { f.close(); }
});

test('subagents are sent only when a turn or subagent ends, and not to a RayTrace that does not take them', () => {
  const f = subagentFixture();
  try {
    writeFileSync(join(f.folder, 'agent-aaa111.jsonl'), f.line('aaa111', 'one'));
    writeFileSync(join(f.folder, 'agent-bbb222.jsonl'), f.line('bbb222', 'two'));
    for (const event of ['PostToolUse', 'UserPromptSubmit']) {
      f.reset(); f.run(event);
      assert.equal(f.calls().filter((c) => c.url.endsWith('/subagent')).length, 0, event);
    }
    // An older RayTrace answers 404 on the subagent path: one try, nothing more, the session still sent.
    f.mode({ old: true }); f.reset(); f.run('Stop');
    const calls = f.calls();
    assert.equal(calls.filter((c) => c.url.endsWith('/subagent')).length, 1);
    assert.ok(calls.some((c) => c.url.endsWith('/raytace/ingest/claude-code')));
    assert.equal(f.received('aaa111'), '');
  } finally { f.close(); }
});

test('Stop hook delivers a final reply flushed right after the initial read (#1015)', () => {
  const fixture = setup('local');
  try {
    const early = JSON.stringify({ type: 'user', sessionId: session, timestamp: '2026-10-28T00:00:00Z', message: { role: 'user', content: 'Start server' } }) + '\n'
      + JSON.stringify({ type: 'assistant', sessionId: session, timestamp: '2026-10-28T00:00:01Z', requestId: 'r1', message: { id: 'm1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm start' } }] } }) + '\n'
      + JSON.stringify({ type: 'user', sessionId: session, timestamp: '2026-10-28T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }) + '\n';
    const reply = JSON.stringify({ type: 'assistant', sessionId: session, timestamp: '2026-10-28T00:00:03Z', requestId: 'r2', message: { id: 'm2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'It is running.' }] } }) + '\n';
    writeFileSync(fixture.transcript, early);
    fixture.mode({ grow: reply });
    fixture.run();
    assert.equal(fixture.received(), early + reply);
    assert.equal(fixture.offset(), Buffer.byteLength(early + reply));
    assert.equal(fixture.calls().at(-1).note.more, false);
  } finally { fixture.close(); }
});

test('Stop hook never sends an unterminated trailing line, and gives up within the wait limit (#1015)', () => {
  const fixture = setup('local');
  try {
    const early = JSON.stringify({ type: 'user', sessionId: session, timestamp: '2026-10-28T00:00:00Z', message: { role: 'user', content: 'Start server' } }) + '\n'
      + JSON.stringify({ type: 'user', sessionId: session, timestamp: '2026-10-28T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }) + '\n';
    const partial = '{"type":"assistant","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"half';
    writeFileSync(fixture.transcript, early);
    fixture.mode({ grow: partial });
    const start = Date.now();
    fixture.run();
    const elapsed = Date.now() - start;
    assert.equal(fixture.received(), early);
    assert.equal(fixture.offset(), Buffer.byteLength(early));
    assert.ok(elapsed < 4000, `expected bounded Stop wait, got ${elapsed}ms`);
  } finally { fixture.close(); }
});

test('Stop hook sees that only a thinking line is present and delivers the following text line (#1015)', () => {
  const fixture = setup('local');
  try {
    const thinking = JSON.stringify({ type: 'user', sessionId: session, timestamp: '2026-10-28T00:00:00Z', message: { role: 'user', content: 'Explain this' } }) + '\n'
      + JSON.stringify({ type: 'assistant', sessionId: session, timestamp: '2026-10-28T00:00:01Z', requestId: 'r1', message: { id: 'm1', role: 'assistant', stop_reason: null, content: [{ type: 'thinking', thinking: 'Checking...' }] } }) + '\n';
    const text = JSON.stringify({ type: 'assistant', sessionId: session, timestamp: '2026-10-28T00:00:02Z', requestId: 'r1', message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Here is the answer.' }] } }) + '\n';
    writeFileSync(fixture.transcript, thinking);
    fixture.mode({ grow: text });
    fixture.run();
    assert.equal(fixture.received(), thinking + text);
    assert.equal(fixture.offset(), Buffer.byteLength(thinking + text));
    assert.equal(fixture.calls().at(-1).note.more, false);
  } finally { fixture.close(); }
});

// What the transcript holds when Stop fires, and what Claude Code writes just after (#1015).
const at = (type, message, extra = {}) => JSON.stringify({ type, sessionId: session, timestamp: '2026-10-28T00:00:00Z', message: { role: type, ...message }, ...extra }) + '\n';
const prompt = at('user', { content: 'Start server' });
const toolCall = at('assistant', { id: 'm1', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm start' } }] }, { requestId: 'r1' });
const toolResult = at('user', { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] });
const finalReply = at('assistant', { id: 'm2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'It is running.' }] }, { requestId: 'r2' });
const texts = (fixture) => fixture.rows().flatMap((row) => row.response.payload.output)
  .flatMap((item) => item.content ?? []).map((block) => block.text).filter(Boolean);
const reports = (fixture) => fixture.calls().flatMap((call) => call.note.events ?? []).filter((event) => event.kind === 'final_reply_missing');
const withFixture = (job) => { const fixture = setup('local'); try { job(fixture); } finally { fixture.close(); } };

test('Stop hook delivers a reply that lands after a plain prompt (#1015)', () => withFixture((fixture) => {
  writeFileSync(fixture.transcript, prompt);
  fixture.mode({ grow: finalReply });
  fixture.run();
  assert.equal(fixture.received(), prompt + finalReply);
  assert.deepEqual(fixture.calls().map((call) => call.note.more), [true, false]);
  assert.ok(texts(fixture).includes('It is running.'));
}));

test('Stop hook looks past metadata lines, however large, to see the reply is missing (#1015)', () => {
  for (const size of [10, 1_200_000]) withFixture((fixture) => {
    const early = prompt + toolCall + toolResult + JSON.stringify({ type: 'progress', data: 'x'.repeat(size) }) + '\n';
    writeFileSync(fixture.transcript, early);
    fixture.mode({ grow: finalReply });
    fixture.run();
    assert.equal(fixture.received(), early + finalReply);
    assert.equal(fixture.calls().at(-1).note.more, false);
    assert.ok(texts(fixture).includes('It is running.'));
  });
});

test('Stop hook does not send or finalize a reply that is half-written at entry until it is whole (#1015)', () => withFixture((fixture) => {
  const early = prompt + toolCall + toolResult, cut = finalReply.length - 40;
  writeFileSync(fixture.transcript, early + finalReply.slice(0, cut));
  fixture.mode({ grow: finalReply.slice(cut) });
  fixture.run();
  assert.equal(fixture.received(), early + finalReply);
  assert.deepEqual(fixture.calls().map((call) => [call.note.text, call.note.more]), [[early, true], [finalReply, false]]);
  assert.ok(texts(fixture).includes('It is running.'));
}));

test('a reply Claude Code holds back until the Stop hook returns is still sent, as the turn\'s end (#1015)', () => {
  for (const said of [undefined, 'It is running.']) withFixture((fixture) => {
    const early = prompt + toolCall + toolResult;
    writeFileSync(fixture.transcript, early);
    assert.equal(fixture.run('Stop', { said, late: finalReply + JSON.stringify({ type: 'system' }) + '\n', wait: 5000 }), true);
    assert.equal(fixture.received(), early + finalReply);          // up to the reply, not what follows it
    const calls = fixture.calls();
    assert.deepEqual(calls.map((call) => call.note.more), [true, false]);
    assert.notEqual(calls[0].pid, calls[1].pid);                   // the hook had returned
    assert.ok(texts(fixture).includes('It is running.'));
  });
});

test('Stop hook waits for the reply Claude Code named, not for text that came before it (#1015)', () => withFixture((fixture) => {
  const between = at('assistant', { id: 'm2', stop_reason: null, content: [{ type: 'text', text: 'Let me think.' }] }, { requestId: 'r2' });
  writeFileSync(fixture.transcript, prompt + between);
  fixture.run('Stop', { said: 'It is running.\n', late: finalReply });
  assert.equal(fixture.received(), prompt + between + finalReply);
  assert.deepEqual(fixture.calls().map((call) => call.note.more), [true, false]);
}));

test('Stop hook finishes at once when Claude Code says the turn has no reply (#1015)', () => withFixture((fixture) => {
  writeFileSync(fixture.transcript, prompt + toolCall + toolResult);
  assert.equal(fixture.run('Stop', { said: '' }), false);
  assert.deepEqual(fixture.calls().map((call) => call.note.more), [false]);
}));

test('the copy a Stop hook leaves behind steps aside when the next prompt comes first (#1015)', () => withFixture((fixture) => {
  const next = JSON.stringify({ type: 'user', sessionId: session, timestamp: new Date(Date.now() + 60_000).toISOString(), message: { role: 'user', content: 'Next' } }) + '\n';
  const early = prompt + toolCall + toolResult;
  writeFileSync(fixture.transcript, early);
  const start = Date.now();
  fixture.run('Stop', { late: next, wait: 10_000 });
  assert.ok(Date.now() - start < 8000);
  assert.equal(fixture.received(), early);
  assert.ok(fixture.calls().every((call) => call.note.more === true));       // nothing of the next turn marked final
  assert.deepEqual(reports(fixture).map((event) => [event.reason, event.server_offset]), [['final_reply_not_flushed', Buffer.byteLength(early)]]);
}));

test('a later Stop sends nothing twice after the copy left behind has finished (#1015)', () => withFixture((fixture) => {
  writeFileSync(fixture.transcript, prompt);
  fixture.run('Stop', { late: finalReply });
  const sent = fixture.calls().length;
  fixture.run('Stop');                                               // everything is there now
  assert.equal(fixture.received(), prompt + finalReply);
  assert.equal(fixture.calls().length, sent + 1);
}));

test('Stop hook leaves a thinking-only reply open, and records it whole once its text lands (#1015)', () => withFixture((fixture) => {
  const thinking = at('assistant', { id: 'm2', stop_reason: null, content: [{ type: 'thinking', thinking: 'Checking...' }] }, { requestId: 'r2' });
  writeFileSync(fixture.transcript, prompt + thinking);
  fixture.run();                                                     // the text never came in time
  assert.ok(fixture.calls().every((call) => call.note.more === true));
  assert.equal(fixture.rows().length, 0);
  fixture.run('Stop', { late: finalReply });
  assert.equal(fixture.received(), prompt + thinking + finalReply);
  assert.equal(fixture.calls().at(-1).note.more, false);
  assert.equal(fixture.rows().at(-1).response.payload.output.length, 2);   // one call: thinking and text
}));

test('a transcript that never stops growing holds up neither the Stop hook nor what it leaves behind (#1015)', () => withFixture((fixture) => {
  writeFileSync(fixture.transcript, prompt);
  const writer = spawn(process.execPath, ['-e', `
    const { appendFileSync } = require('node:fs');
    const line = JSON.stringify({ type: 'progress', data: 'x'.repeat(20000) }) + '\\n';
    setInterval(() => { try { appendFileSync(process.argv[1], line); } catch { process.exit(); } }, 5);
    setTimeout(() => process.exit(), 20000);`, fixture.transcript], { stdio: 'ignore' });
  try {
    while (readFileSync(fixture.transcript).length === prompt.length) { /* until it is writing */ }
    const start = Date.now();
    fixture.run('Stop', { wait: 1000 });
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 1000 && elapsed < 6000, `expected a bounded wait, got ${elapsed}ms`);
    assert.ok(fixture.received().endsWith('\n'));
    assert.equal(fixture.received(), readFileSync(fixture.transcript, 'utf8').slice(0, fixture.received().length));
  } finally { writer.kill(); }
}));

test('Stop hook still records the calls before a tool result when no reply ever comes (#1015)', () => withFixture((fixture) => {
  writeFileSync(fixture.transcript, prompt + toolCall + toolResult);
  fixture.run();
  assert.equal(fixture.calls().at(-1).note.more, false);
  assert.equal(fixture.rows().length, 1);
}));

test('Stop hook leaves nothing behind when the final reply is already there (#1015)', () => withFixture((fixture) => {
  writeFileSync(fixture.transcript, prompt + finalReply + JSON.stringify({ type: 'progress' }) + '\n');
  assert.equal(fixture.run('Stop', { said: 'It is running.' }), false);
  assert.deepEqual(fixture.calls().map((call) => call.note.more), [false]);
}));

test('a final reply that never comes is reported once, at the turn\'s last recorded step (#1015)', () => {
  const t = (seconds) => ({ timestamp: new Date(Date.UTC(2026, 9, 28) + seconds * 1000).toISOString() });
  const asked = at('user', { content: 'Start server' }, t(1));
  const called = at('assistant', { id: 'm1', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] }, { requestId: 'r1', ...t(2) });
  const answered = at('user', { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }, t(3));
  const thinking = at('assistant', { id: 'm2', stop_reason: null, content: [{ type: 'thinking', thinking: '...' }] }, { requestId: 'r2', ...t(4) });
  const cases = [
    ['a tool result last', asked + called + answered, '', 'final_reply_not_flushed', 2],
    ['only the prompt', asked, '', 'final_reply_not_flushed', 1],
    ['thinking last', asked + called + answered + thinking, '', 'final_reply_not_flushed', 2],
    ['a line never finished', asked + called + answered, '{"type":"assistant","message":{"content":[{"type":"text","text":"half', 'partial_line', 2],
    ['1 MB of metadata last', asked + called + answered + JSON.stringify({ type: 'progress', data: 'x'.repeat(1_100_000) }) + '\n', '', 'final_reply_not_flushed', 2],
  ];
  for (const [name, whole, rest, reason, step] of cases) withFixture((fixture) => {
    writeFileSync(fixture.transcript, whole + rest);
    fixture.run('Stop', { wait: 200 });
    assert.deepEqual(reports(fixture).map((event) => [event.reason, event.server_offset, event.recorded_at_ms]),
      [[reason, Buffer.byteLength(whole), Date.parse(t(step).timestamp)]], name);
  });
});

test('no final reply is reported missing when it came, was not expected, or the turn is not over (#1015)', () => {
  const noStop = at('assistant', { id: 'm2', content: [{ type: 'text', text: 'It is running.' }] }, { requestId: 'r2' });
  const cases = [
    ['late', 'Stop', prompt, { late: finalReply }],
    ['there already', 'Stop', prompt + finalReply, {}],
    ['there, with no stop_reason', 'Stop', prompt + noStop, {}],
    ['a turn with no reply', 'Stop', prompt + toolCall + toolResult, { said: '' }],
    ['a subagent finishing mid-tool', 'SubagentStop', prompt + toolCall, {}],
    ['quitting mid-turn', 'SessionEnd', prompt + toolCall + toolResult, {}],
  ];
  for (const [name, event, early, options] of cases) withFixture((fixture) => {
    writeFileSync(fixture.transcript, early);
    fixture.run(event, { wait: 300, ...options });
    assert.deepEqual(reports(fixture), [], name);
  });
});

test('a missing-reply report that does not get through goes with the next hook that does (#1015)', () => withFixture((fixture) => {
  writeFileSync(fixture.transcript, prompt + toolCall + toolResult);
  fixture.run('Stop', { wait: 300, then: { fail: true } });
  const tried = reports(fixture).length;
  fixture.mode({});
  fixture.run('SessionEnd');
  assert.deepEqual(reports(fixture).slice(tried).map((event) => event.server_offset), [Buffer.byteLength(prompt + toolCall + toolResult)]);
}));
