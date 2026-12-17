// Gemini CLI adapter (#181): normalizes Gemini generateContent/streamGenerateContent
// exchanges into RayTrace's standard shape for evidence storage, trace-view, and exports.
import { createHash } from 'node:crypto';

const TOOL_NAME_MAP = {
  run_shell_command: 'Bash', shell: 'Bash', execute_command: 'Bash',
  read_file: 'Read', write_file: 'Write', replace: 'Edit', edit_file: 'Edit',
  glob: 'Glob', list_directory: 'LS', search_file_content: 'Grep', grep_search: 'Grep',
};

export const normalizeGeminiToolName = (name) => TOOL_NAME_MAP[String(name ?? '').trim().toLowerCase()] || String(name ?? '').trim() || 'tool';
export const isGeminiExchange = (row) => Boolean(row && (row.provider === 'gemini'
  || (typeof row.route === 'string' && /\/models\/[^/]+:(?:stream)?[Gg]enerateContent/.test(row.route))
  || Array.isArray(row.request?.payload?.contents) || Array.isArray(row.response?.payload?.candidates)
  || (Array.isArray(row.response?.payload) && row.response.payload.some((e) => Array.isArray(e?.candidates)))
  || (Array.isArray(row.response?.payload?.events) && row.response.payload.events.some((e) => Array.isArray(e?.candidates)))));

const FAILED_FINISH_REASONS = new Set([
  'SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII',
  'MALFORMED_FUNCTION_CALL', 'IMAGE_SAFETY', 'UNEXPECTED_TOOL_CALL', 'TOO_MANY_TOOL_CALLS',
]);

export function geminiStatus(events, hasCandidates) {
  if (events.some((ev) => ev?.error)) return 'failed';
  // A prompt Gemini refuses outright comes back with a block reason and no candidates.
  if (events.some((ev) => ev?.promptFeedback?.blockReason && !ev?.candidates?.length)) return 'failed';
  const finishReason = events.findLast((ev) => ev?.candidates?.[0]?.finishReason)?.candidates?.[0]?.finishReason
    ?? events.findLast((ev) => ev?.candidates?.some((c) => c?.finishReason))?.candidates?.findLast((c) => c?.finishReason)?.finishReason
    ?? null;
  if (finishReason === 'MAX_TOKENS') return 'incomplete';
  if (finishReason && FAILED_FINISH_REASONS.has(String(finishReason).toUpperCase())) return 'failed';
  return hasCandidates ? 'completed' : undefined;
}

/**
 * The synthetic id for a call Gemini left unidentified.
 *
 * The arguments are part of it. Without them the id names *which tool* was
 * called and where it sat in the walk, so `ls` and `rm -rf /` in two requests of
 * one session hashed the same and `trace-view` merged them -- the later call's
 * evidence replaced the earlier one's, which is a false clean. With them the id
 * names the call itself, so the same call resent in a later request keeps its
 * id and its `functionResponse` still pairs.
 */
const canonicalArgs = (value) => {
  if (value == null) return {};
  if (Array.isArray(value)) return value.map(canonicalArgs);
  if (typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = canonicalArgs(value[key]);
    return sorted;
  }
  return value;
};
const stableCallId = (scope, slot, name, args) => `gemini_${createHash('sha1')
  .update(`${scope ?? ''}:${slot}:${name}:${JSON.stringify(canonicalArgs(args))}`)
  .digest('hex').slice(0, 12)}`;
const textOf = (parts) => (Array.isArray(parts) ? parts.filter((p) => typeof p?.text === 'string' && !p?.thought).map((p) => p.text).join('') : '');

/** Normalizes a Gemini exchange (JSON or SSE stream) into `{ request, response, metrics }`. */
export function normalizeGeminiExchange(row) {
  if (!isGeminiExchange(row)) return row;
  const reqPayload = row.request?.payload ?? {}, resPayload = row.response?.payload ?? {};
  // Already normalized (e.g. stored in the evidence DB): keep its recorded call IDs intact.
  if (Array.isArray(reqPayload.input) && Array.isArray(resPayload.output)) return row;
  // The scope has to name the *conversation*, not the exchange. Gemini resends
  // the whole history in every request and only sometimes sets a `functionCall`
  // id, so the synthetic id a call gets in the turn that issued it has to be the
  // one its `functionResponse` gets in every later turn. A `span_id` scope broke
  // exactly that: the same call hashed differently in the request that repeated
  // it, and every result from a call without an id was orphaned.
  const scope = row.session_id ?? row.span_id ?? 'gemini';
  // A synthetic id is needed only when Gemini left the id out, and it has to be
  // the same one every time the call appears -- the turn that issued it, and
  // every later request that resends it. What the call *is* is the stable part:
  // its tool name and its arguments. The counter is kept only to tell two
  // identical calls in one conversation apart, and it advances by content so a
  // repeated history does not shift the numbering.
  // The slot separates two identical calls in one conversation. Counting the
  // *identical calls* walked so far does both jobs the id needs:
  //
  //   - the first `npm test` is slot 0 in the turn that issued it and slot 0 in
  //     every later request that repeats it, so its id does not drift and its
  //     `functionResponse` still pairs;
  //   - the second `npm test` is slot 1 in both, so two identical calls keep
  //     their own ids instead of collapsing into one.
  //
  // Counting every appearance in the whole history (what this did before) gets
  // the second case wrong: the first call then takes the *last* slot, two
  // results share an id, and the earlier call's id is never issued.
  //
  // Responses are not counted. A `functionResponse` is not a call, and counting
  // it shifted the numbering away from the ids the calls had been issued.
  const repeats = new Map();
  const orphanRepeats = new Map();
  const callSlot = (signature, raw) => {
    const key = `${raw}|${JSON.stringify(canonicalArgs(signature.args))}`;
    const slot = repeats.get(key) ?? 0;
    repeats.set(key, slot + 1);
    return slot;
  };
  const orphanSlot = (resp, raw) => {
    const key = `${raw}|${JSON.stringify(resp.response ?? '')}`;
    const slot = orphanRepeats.get(key) ?? 0;
    orphanRepeats.set(key, slot + 1);
    return slot;
  };

  const input = [], callIdsByName = new Map();

  for (const turn of reqPayload.contents ?? []) {
    const parts = Array.isArray(turn?.parts) ? turn.parts : [], text = textOf(parts);
    if (text) input.push({ role: turn?.role === 'model' ? 'assistant' : 'user', type: 'message', content: text });
    for (const part of parts) {
      if (part?.functionCall) {
        const raw = part.functionCall.name, id = part.functionCall.id || stableCallId(scope, callSlot(part.functionCall, raw), raw, part.functionCall.args);
        (callIdsByName.get(raw) ?? callIdsByName.set(raw, []).get(raw)).push(id);
        input.push({ type: 'function_call', call_id: id, name: normalizeGeminiToolName(raw), arguments: JSON.stringify(part.functionCall.args ?? {}) });
      } else if (part?.functionResponse) {
        const raw = part.functionResponse.name, queue = callIdsByName.get(raw);
        // An explicitly matched response consumes that call too. Otherwise a
        // later response without an ID can incorrectly reuse the first call.
        if (part.functionResponse.id && queue) {
          const index = queue.indexOf(part.functionResponse.id);
          if (index !== -1) queue.splice(index, 1);
        }
        const callId = part.functionResponse.id
          || (queue?.length ? queue.shift() : stableCallId(scope, orphanSlot(part.functionResponse, raw), raw, part.functionResponse.response));
        const resp = part.functionResponse.response;
        input.push({ type: 'function_call_output', call_id: callId, output: typeof resp === 'string' ? resp : JSON.stringify(resp ?? {}), ...(resp?.error ? { is_error: true } : {}) });
      }
    }
  }

  const arrayStream = Array.isArray(resPayload);
  const events = Array.isArray(resPayload.events) ? resPayload.events : arrayStream ? resPayload : [resPayload];
  const candidateParts = events.flatMap((ev) => ev?.candidates?.[0]?.content?.parts ?? []);
  const output = [];
  let answerText = '';
  const flushText = () => {
    if (answerText) output.push({ type: 'message', role: 'assistant', content: answerText });
    answerText = '';
  };
  for (const part of candidateParts) {
    if (typeof part?.text === 'string' && !part.thought) answerText += part.text;
    if (!part?.functionCall) continue;
    flushText();
    const raw = part.functionCall.name;
    output.push({ type: 'function_call', call_id: part.functionCall.id || stableCallId(scope, callSlot(part.functionCall, raw), raw, part.functionCall.args), name: normalizeGeminiToolName(raw), arguments: JSON.stringify(part.functionCall.args ?? {}) });
  }

  flushText();

  const rawSys = reqPayload.systemInstruction ?? reqPayload.system_instruction;
  const sysText = typeof rawSys === 'string' ? rawSys : textOf(rawSys?.parts);
  const model = reqPayload.model || (/\/models\/([^/:]+)/.exec(row.route ?? '')?.[1]) || 'gemini';
  const usage = (!arrayStream && resPayload.usageMetadata) ? resPayload.usageMetadata : events.findLast((e) => e?.usageMetadata)?.usageMetadata;
  const metrics = row.metrics ?? (usage ? { input_tokens: usage.promptTokenCount ?? 0, output_tokens: usage.candidatesTokenCount ?? 0, cached_input_tokens: usage.cachedContentTokenCount ?? 0, cost: null } : undefined);
  const hasCandidates = Boolean((!arrayStream && resPayload.candidates?.length) || events.some((e) => e?.candidates?.length));
  const baseResponse = arrayStream ? { stream: true, events: resPayload } : resPayload;
  return {
    ...row,
    ...(metrics ? { metrics } : {}),
    request: { ...row.request, payload: { ...reqPayload, model, ...(sysText ? { instructions: sysText } : {}), input } },
    response: { ...row.response, payload: { ...baseResponse, status: baseResponse.status ?? geminiStatus(events, hasCandidates), output } },
  };
}
