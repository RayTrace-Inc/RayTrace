// Gemini CLI adapter (#181): normalizes Gemini generateContent/streamGenerateContent
// requests and responses into RayTrace's standard exchange/tool-call shape so
// prompts, tool calls, tool results, and token counts work across trace-view and exports.
import { createHash } from 'node:crypto';

const TOOL_NAME_MAP = {
  run_shell_command: 'Bash',
  shell: 'Bash',
  execute_command: 'Bash',
  read_file: 'Read',
  write_file: 'Write',
  replace: 'Edit',
  edit_file: 'Edit',
  glob: 'Glob',
  list_directory: 'LS',
  search_file_content: 'Grep',
  grep_search: 'Grep',
};

export function normalizeGeminiToolName(name) {
  const clean = String(name ?? '').trim();
  if (!clean) return 'tool';
  return TOOL_NAME_MAP[clean.toLowerCase()] ?? clean;
}

export function isGeminiExchange(row) {
  if (!row) return false;
  if (row.provider === 'gemini') return true;
  if (typeof row.route === 'string' && /\/models\/[^/]+:(?:stream)?[Gg]enerateContent/.test(row.route)) return true;
  return Array.isArray(row.request?.payload?.contents) || Array.isArray(row.response?.payload?.candidates);
}

function stableCallId(spanId, index, name) {
  const hex = createHash('sha1').update(`${spanId ?? ''}:${index}:${name}`).digest('hex').slice(0, 12);
  return `gemini_${hex}`;
}

function extractTextParts(parts) {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => typeof p?.text === 'string' && !p?.thought)
    .map((p) => p.text)
    .join('');
}

/** Normalizes a Gemini exchange row into standard `{ request, response, metrics }` fields. */
export function normalizeGeminiExchange(row) {
  if (!isGeminiExchange(row)) return row;
  const reqPayload = row.request?.payload ?? {};
  const resPayload = row.response?.payload ?? {};
  const spanId = row.span_id ?? 'gemini';

  const input = [];
  const callIdsByName = new Map();
  let callCounter = 0;

  for (const turn of reqPayload.contents ?? []) {
    const role = turn?.role === 'model' ? 'assistant' : 'user';
    const parts = Array.isArray(turn?.parts) ? turn.parts : [];
    const text = extractTextParts(parts);
    if (text) input.push({ role, type: 'message', content: text });

    for (const part of parts) {
      if (part?.functionCall) {
        const rawName = part.functionCall.name;
        const id = part.functionCall.id || stableCallId(spanId, callCounter++, rawName);
        if (!callIdsByName.has(rawName)) callIdsByName.set(rawName, []);
        callIdsByName.get(rawName).push(id);
      } else if (part?.functionResponse) {
        const rawName = part.functionResponse.name;
        const queue = callIdsByName.get(rawName);
        const callId = part.functionResponse.id || (queue?.length ? queue.shift() : stableCallId(spanId, callCounter++, rawName));
        const resp = part.functionResponse.response;
        const output = typeof resp === 'string' ? resp : JSON.stringify(resp ?? {});
        input.push({
          type: 'function_call_output',
          call_id: callId,
          output,
          ...(resp?.error ? { is_error: true } : {}),
        });
      }
    }
  }

  const output = [];
  const candidateParts = resPayload.candidates?.[0]?.content?.parts ?? [];
  const answerText = extractTextParts(candidateParts);
  if (answerText) {
    output.push({ type: 'message', role: 'assistant', content: answerText });
  }
  for (const part of candidateParts) {
    if (!part?.functionCall) continue;
    const rawName = part.functionCall.name;
    const callId = part.functionCall.id || stableCallId(spanId, callCounter++, rawName);
    output.push({
      type: 'function_call',
      call_id: callId,
      name: normalizeGeminiToolName(rawName),
      arguments: JSON.stringify(part.functionCall.args ?? {}),
    });
  }

  const sysText = extractTextParts(reqPayload.systemInstruction?.parts);
  const model = reqPayload.model || (/\/models\/([^/:]+)/.exec(row.route ?? '')?.[1]) || 'gemini';
  const usage = resPayload.usageMetadata;
  const metrics = row.metrics ?? (usage ? {
    input_tokens: usage.promptTokenCount ?? 0,
    output_tokens: usage.candidatesTokenCount ?? 0,
    cached_input_tokens: usage.cachedContentTokenCount ?? 0,
    cost: null,
  } : undefined);

  return {
    ...row,
    ...(metrics ? { metrics } : {}),
    request: {
      ...row.request,
      payload: {
        ...reqPayload,
        model,
        ...(sysText ? { instructions: sysText } : {}),
        input,
      },
    },
    response: {
      ...row.response,
      payload: {
        ...resPayload,
        status: resPayload.status ?? (resPayload.candidates?.length ? 'completed' : undefined),
        output,
      },
    },
  };
}
