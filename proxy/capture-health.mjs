import { isSandboxSessionId } from './sandbox-session.mjs';
/** Recording health describes selected events, never certifies completeness. */
export const sourceStreamId = (sandbox, raw) => raw?.source_instance_id && raw?.source_connection_id
  ? `gvisor:${sandbox}:${raw.source_instance_id}:${raw.source_connection_id}` : `gvisor:${sandbox}`;
const GAP_KINDS = ['collection_gap','collection_error','hook_state_reset','final_reply_missing'];
/** The events without each missing reply that arrived after all, and without the note that it did. */
export function withoutRecovered(events) {
  const key=e=>`${e.agent_session_id}\0${e.server_offset}`;
  const recovered=new Set(events.filter(e=>e.kind==='final_reply_recovered').map(key));
  return events.filter(e=>e.kind!=='final_reply_recovered' && !(e.kind==='final_reply_missing' && recovered.has(key(e))));
}
const inWindow = (e, from, to) => Number.isFinite(e.recorded_at_ms)&&e.recorded_at_ms>=from && (e.kind==='collection_gap' && Number.isFinite(e.gap_from_ms) ? e.gap_from_ms : e.recorded_at_ms)<=to;
/** A full disk is reported once as it fills and once when there is room again, so a
 * run between the two met a full disk with no event of its own. True when `e`,
 * the first of them, lasted into from..to. The recording's end closes it too. */
function diskFullDuring(e, events, from, to) {
  const over=Math.min(Infinity,...events.filter(o=>(o.kind==='sandbox_disk_freed'||o.kind==='collector_disconnected')
    && o.source_connection_id===e.source_connection_id && o.source_instance_id===e.source_instance_id && o.recorded_at_ms>=e.recorded_at_ms).map(o=>o.recorded_at_ms));
  return Number.isFinite(e.recorded_at_ms) && e.recorded_at_ms<=to && over>=from;
}
/** An event as listed in `issues`, the same however the watch ended. */
function describeIssue(e) {
  const lost=e.kind==='collector_disconnected' && e.lost_processes>0;
  return {reason:lost?'process_exit_lost':e.kind,eventId:e.event_id,at:e.recorded_at_ms??null,dropped:e.kind==='collection_gap'?e.dropped_delta:null,...(lost?{lostProcesses:e.lost_processes}:{}),...(e.kind==='sandbox_out_of_memory'?{memoryLimitBytes:e.memory_limit_bytes??null,exhausted:e.exhausted??null}:{}),...(e.kind==='hook_state_reset'||e.kind==='final_reply_missing'?{detail:e.reason??null,serverOffset:e.server_offset??null}:{})};
}
// For an adapter marker, timestamps from its collector are comparable even
// if later exports use a different offset to translate that collector's clock.
function adapterWatch({ streams, checkpoints, events, finish, nextRunAt }) {
  const seen = new Set();
  const markers = events.filter(e => e.kind === 'watch_ended')
    .sort((a, b) => a.event_id - b.event_id);
  for (const marker of markers) {
    if (seen.has(marker.watch_end_id)) continue;
    seen.add(marker.watch_end_id);
    // Saved while the clock was unreadable, its time was recorded beside it later.
    const end = marker.recorded_at_ms ?? events.find(e => e.kind === 'watch_end_placed'
      && e.watch_end_id === marker.watch_end_id && e.event_id === marker.event_id)?.recorded_at_ms;
    const rawEnd = marker.received_ms;
    if (!Number.isFinite(end) || !Number.isFinite(rawEnd) || end <= finish
      || (Number.isFinite(nextRunAt) && end >= nextRunAt)) continue;
    const rawFinish = rawEnd - (end - finish);
    const stream = streams.find(s => s.container_id === marker.container_id
      && s.id === marker.source_connection_id && s.collector_id === marker.source_instance_id);
    if (!stream || !Number.isFinite(stream.source_started_ms) || stream.source_started_ms > rawFinish
      || (stream.source_ended_ms !== null && !(stream.source_ended_ms > rawEnd))) continue;
    const onStream = e => e.container_id === marker.container_id
      && e.source_connection_id === marker.source_connection_id && e.source_instance_id === marker.source_instance_id;
    if (events.some(e => onStream(e) && e.kind === 'collector_disconnected' && e.received_ms <= rawEnd)) continue;

    // Hooks and the export report problems of their own, outside the recorder's
    // stream and without its raw time: those are placed by when they were saved.
    const gaps = events.filter(e => GAP_KINDS.includes(e.kind) && (onStream(e)
      ? Number.isFinite(e.received_ms) && e.received_ms > rawFinish && (e.gap_from_ms_source ?? e.received_ms) <= rawEnd
      : inWindow(e, finish + 1, end)));
    if (gaps.length) return { endedAt: end, history: 'gaps_detected', issues: gaps.map(describeIssue) };

    // A restart or overlapping stream is ambiguous. The marker itself is
    // still useful, but only one continuous stream can establish clean coverage.
    const overlapping = streams.some(s => s !== stream && (s.container_id !== marker.container_id
      ? s.started_ms <= end && (s.ended_ms ?? Infinity) >= finish
      : s.collector_id !== stream.collector_id || !Number.isFinite(s.source_started_ms)
        || (s.source_started_ms <= rawEnd && (s.source_ended_ms ?? Infinity) >= rawFinish)));
    const uncertainEvents = events.some(e => {
      if (!GAP_KINDS.includes(e.kind) && !['sandbox_disk_full', 'sandbox_out_of_memory'].includes(e.kind)) return false;
      if (!onStream(e)) return !Number.isFinite(e.recorded_at_ms) || inWindow(e, finish + 1, end);
      if (!Number.isFinite(e.received_ms)) return true;
      if (e.kind === 'sandbox_disk_full') {
        return e.received_ms <= rawEnd && !events.some(other => onStream(other)
          && other.kind === 'sandbox_disk_freed' && other.received_ms >= e.received_ms && other.received_ms <= rawFinish);
      }
      return e.received_ms > rawFinish && (e.gap_from_ms_source ?? e.received_ms) <= rawEnd;
    });
    const readThrough = checkpoints.some(c => c.container_id === marker.container_id
      && c.source_instance_id === marker.source_instance_id && c.cursor >= marker.event_id
      && c.source_forwarded_through_ms > rawEnd);
    const covered = stream.source_open_heartbeat_ms > rawEnd && readThrough && !overlapping && !uncertainEvents;
    return { endedAt: end, history: covered ? 'no_known_gaps' : 'unknown', issues: [] };
  }
  return null;
}

export function captureHealth({sessionId,streams=[],checkpoints=[],events=[],since,until,now=Date.now(),throughWatchEnd=false,nextRunAt=null}) {
  const applicable = isSandboxSessionId(sessionId);
  const base={live:applicable?'unknown':'not_applicable',history:applicable?'unknown':'not_applicable',issues:[],lastHeartbeatAt:null,checkedAt:now,scope:'Selected recorded events; completeness is not certified'};
  if(!applicable) return base;
  const from=Number(since), to=Number(until);
  const scoped=withoutRecovered(events).filter(e=>!e.session_id || e.session_id===sessionId);
  if(throughWatchEnd) {
    const interval = {sessionId,streams,checkpoints,events:scoped,now};
    const run = captureHealth({...interval,since,until});
    const explicit = Number.isFinite(from) && Number.isFinite(to) && from <= to
      ? adapterWatch({streams,checkpoints,events:scoped,finish:to,nextRunAt}) : null;
    if (explicit) return {...run,run:{history:run.history},watch:explicit,checkedInterval:{from,until:explicit.endedAt}};
    // Only streams observing this finish can establish its watch. A later
    // restart in the same project must never extend a previous recording.
    const active=streams.filter(s=>s.started_ms<=to && (s.ended_ms??Infinity)>=to);
    const stop=active.length ? Math.max(...active.map(s=>s.ended_ms??Infinity)) : Infinity;
    const next=Number.isFinite(nextRunAt) ? nextRunAt : Infinity;
    const end=active.length ? Math.min(stop,next) : Infinity;
    const endedAt=Number.isFinite(end) ? end : null;
    const watch={endedAt,history:'unknown',issues:[]};
    // The next run owns its first millisecond. Agent finish belongs to the run.
    const last=end===next ? end-1 : end;
    if(Number.isFinite(from) && from<=to && endedAt!==null && last>to) {
      // The close that ends this watch marks its boundary: no problem inside it.
      // Known by its connection, since its time and the stream's end are converted
      // to this clock separately and can differ. A close with a reason was written
      // for a stopped collector, so its end is only assumed: it always counts.
      // A close that lost open processes also always counts so missing exits
      // never appear as a clean watch.
      const closing=stop<next ? active.filter(s=>s.ended_ms===stop) : [];
      const onClose=e=>closing.some(s=>s.id===e.source_connection_id && s.collector_id===e.source_instance_id);
      const endsWatch=e=>e.kind==='collector_disconnected' && onClose(e);
      // A sandbox that ran out of memory took every process with it: why this
      // watch ended, and never a clean end.
      const ranOut=e=>e.kind==='sandbox_out_of_memory' && onClose(e);
      const inside=scoped.flatMap(e=>ranOut(e) ? [{...e,recorded_at_ms:stop}] : !endsWatch(e) ? [e] : (e.reason || e.lost_processes>0) ? [{...e,recorded_at_ms:stop}] : []);
      const result=captureHealth({...interval,events:inside,since:to+1,until:last});
      watch.history=result.history;
      watch.issues=result.issues;
    }
    return {...run,run:{history:run.history},watch,
      checkedInterval:{from:Number.isFinite(from)?from:null,
        until:Number.isFinite(to)?(endedAt===null?to:Math.max(to,last)):null}};
  }
  const latest=[...checkpoints].sort((a,b)=>(b.checked_at_ms??0)-(a.checked_at_ms??0))[0];
  const current=streams.filter(s=>s.collector_id===latest?.source_instance_id && !s.ended_ms);
  const beat=Math.max(0,...current.map(s=>Number(s.heartbeat_ms)||0));
  base.lastHeartbeatAt=beat||null;
  const described=streams.filter(s=>s.capabilities);
  base.capabilities=described.length?Object.fromEntries(['processes','files','network'].map(key=>[key,described.every(s=>s.capabilities[key]===true)])):null;
  if(latest?.imported || current.some(s=>!s.clock_measured)) base.live='unknown';
  else if(latest?.unavailable || (beat && now-beat>15000)) base.live='not_reporting';
  else if(current.length && beat && now-beat<=15000) base.live=Number(latest?.cursor)<Number(latest?.latest)?'catching_up':'reporting';
  else if(streams.some(s=>!s.ended_ms) && latest?.source_instance_id) base.live='not_reporting';
  else if(streams.length && streams.every(s=>s.ended_ms)) base.live='ended';
  if(!Number.isFinite(from)||!Number.isFinite(to)||to<from) return base;
  const markers=scoped.filter(e=>e.kind==='watch_ended'||e.kind==='watch_end_placed' ? false : e.kind==='sandbox_disk_full' ? diskFullDuring(e,scoped,from,to) : e.kind!=='sandbox_disk_freed' && inWindow(e,from,to));
  base.issues=markers.map(describeIssue);
  if(markers.some(e=>GAP_KINDS.includes(e.kind))) base.history='gaps_detected';
  else {
    const covering=streams.filter(s=>s.clock_measured && s.started_ms<=from && Math.min(s.ended_ms??Infinity,s.heartbeat_ms)>=to);
    // Every stream overlapping the interval must be forwarded through its
    // portion, not just streams that cover the entire interval.
    const overlapping=streams.filter(s=>!Number.isFinite(s.started_ms) || (s.started_ms<=to && (s.ended_ms??s.heartbeat_ms)>=from));
    const synced=covering.length && overlapping.every(s=>s.clock_measured && Number.isFinite(s.started_ms) &&
      Number(s.heartbeat_ms)>=Math.min(to,s.ended_ms??Infinity) &&
      checkpoints.some(c=>c.source_instance_id===s.collector_id && Number(c.forwarded_through_ms)>=Math.min(to,s.ended_ms??Infinity)));
    if(synced && !markers.some(e=>e.kind==='collector_disconnected'||e.kind==='sandbox_out_of_memory')) base.history='no_known_gaps';
  }
  return base;
}
