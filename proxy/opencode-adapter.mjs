// OpenCode adapter (#182): OpenCode talks two wire formats, Anthropic Messages
// and OpenAI Chat Completions, so a session's tool calls arrive as `tool_use`
// blocks or as `tool_calls` on a chat message. RayTrace attributes calls it can
// name in its own shape, so this normalizes either into `output` -- the tool
// names are kept as OpenCode sends them, and call-category.mjs and
// file-policy.mjs classify those -- while the original payloads stay for the
// trace reader and the export.
import { normalizeChatCompletion } from './chat-completions.mjs';
import { requestMetrics } from './request-metrics.mjs';

const isAnthropicExchange = (row) => Boolean(row && (row.provider === 'anthropic'
  || (typeof row.route === 'string' && /\/v1\/messages/.test(row.route))
  || row.request?.payload?.system !== undefined
  || (Array.isArray(row.response?.payload?.content) && row.response.payload.type === 'message')
  || (Array.isArray(row.response?.payload?.events) && row.response.payload.events.some((e) => e?.type === 'message_start'))));
const hasChatRoute = (row) => typeof row?.route === 'string' && /\/chat\/completions(?:\b|$)/.test(row.route);
const isChatErrorOrArray = (payload) => Boolean(payload && (
  payload.error
  || (Array.isArray(payload.events) && payload.events.some((event) => event?.type === 'error' || event?.error))
  || (Array.isArray(payload) && payload.some((event) => Array.isArray(event?.choices) || event?.type === 'error' || event?.error))
));
const isChatExchange = (row) => Boolean(row && !isAnthropicExchange(row) && row.provider !== 'gemini'
  && !(typeof row.route === 'string' && /generateContent/.test(row.route))
  && (Array.isArray(row.response?.payload?.choices)
    || (Array.isArray(row.response?.payload?.events) && row.response.payload.events.some((event) => Array.isArray(event?.choices)))
    || (Array.isArray(row.response?.payload) && row.response.payload.some((event) => Array.isArray(event?.choices)))
    || ((hasChatRoute(row) || Array.isArray(row.request?.payload?.messages)) && isChatErrorOrArray(row.response?.payload))));

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((part) => part?.type === 'text' || typeof part?.text === 'string').map((part) => part.text ?? '').join('') : '');

const systemTextOf = (system) => {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) return system.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).filter(Boolean).join('\n') || null;
  return null;
};

export function anthropicStatus(stopReason, hasStreamError, output) {
  if (hasStreamError || stopReason === 'refusal') return 'failed';
  if (stopReason === 'max_tokens' || stopReason === 'pause_turn') return 'incomplete';
  if (stopReason === 'end_turn' || stopReason === 'tool_use' || stopReason === 'stop_sequence') return 'completed';
  return output.length ? 'completed' : undefined;
}

function chatStatus(payload, output) {
  const events = Array.isArray(payload?.events) ? payload.events : [];
  if (payload?.error || events.some((ev) => ev?.type === 'error' || ev?.error)) return 'failed';
  const direct = Array.isArray(payload?.choices) ? payload.choices.find((c) => c?.finish_reason)?.finish_reason : null;
  const streamed = events.findLast((ev) => ev?.choices?.some((c) => c?.finish_reason))?.choices?.findLast((c) => c?.finish_reason)?.finish_reason;
  const reason = direct ?? streamed ?? null;
  if (reason === 'length') return 'incomplete';
  if (reason === 'content_filter') return 'failed';
  if (reason === 'stop' || reason === 'tool_calls' || reason === 'function_call') return 'completed';
  return output.length ? 'completed' : undefined;
}

/** A streamed call's arguments as JSON text. A stream cut short (max_tokens,
 * an error event) leaves its input JSON unfinished: that text is kept as it
 * arrived, as Chat Completions arguments are, rather than failing the whole
 * exchange -- which would drop it at capture and break every read of a store
 * that already holds one. */
function toolArguments(call) {
  if (!call.partial) return JSON.stringify(call.input ?? {});
  try { return JSON.stringify(JSON.parse(call.partial)); } catch { return call.partial; }
}

/** A Messages exchange as a Responses one: content blocks become output items,
 * tool_use becomes function_call, and streamed frames are read the same way, so
 * a call made mid-stream is attributed like one in a whole response. */
function normalizeMessages(row) {
  const request = row.request?.payload ?? {}, response = row.response?.payload ?? {};
  const frames = Array.isArray(response.events) ? response.events : [response];
  const tools = new Map(), blocks = [], byIndex = new Map();
  let started = null, usage = { ...response.usage }, stopReason = response.stop_reason ?? null, hasStreamError = Boolean(response?.error);
  const appendText = (chunk, index) => {
    const text = chunk ?? '';
    const last = blocks.at(-1);
    if (index === undefined && last?.type === 'text') {
      last.text += text;
      return last;
    }
    const item = { type: 'text', text };
    blocks.push(item);
    if (index !== undefined) byIndex.set(index, item);
    return item;
  };
  const takeBlock = (block, index) => {
    if (block?.type === 'text') {
      appendText(block.text, index);
    } else if (block?.type === 'tool_use') {
      let call = tools.get(block.id);
      if (!call) { call = { type: 'tool_use', id: block.id, name: block.name, input: block.input, partial: '' }; tools.set(block.id, call); blocks.push(call); }
      if (index !== undefined) byIndex.set(index, call);
    }
  };
  for (const frame of frames) {
    if (frame?.type === 'message_start') {
      started = frame.message;
      usage = { ...usage, ...frame.message?.usage };
      if (!stopReason && frame.message?.stop_reason) stopReason = frame.message.stop_reason;
    } else if (frame?.type === 'message_delta') {
      usage = { ...usage, ...frame.usage };
      if (frame.delta?.stop_reason) stopReason = frame.delta.stop_reason;
    } else if (frame?.type === 'error' || frame?.error) {
      hasStreamError = true;
    } else if (frame?.type === 'content_block_start') {
      takeBlock(frame.content_block, frame.index);
    } else if (frame?.type === 'content_block_delta') {
      const block = frame.index !== undefined ? byIndex.get(frame.index) : undefined;
      if (frame.delta?.type === 'text_delta') {
        if (block?.type === 'text') block.text += frame.delta.text ?? '';
        else if (!block) appendText(frame.delta.text, frame.index);
      } else if (frame.delta?.type === 'input_json_delta' && block?.type === 'tool_use') {
        block.partial += frame.delta.partial_json ?? '';
      }
    } else if (Array.isArray(frame?.content)) frame.content.forEach((block) => takeBlock(block));
    else if (typeof frame?.completion === 'string') appendText(frame.completion);
  }
  const output = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text) output.push({ type: 'message', role: 'assistant', content: block.text });
    } else output.push({ type: 'function_call', call_id: block.id, name: block.name, arguments: toolArguments(block), status: 'completed' });
  }
  const model = request.model ?? started?.model ?? response.model;
  const computed = !row.metrics ? requestMetrics({ ...row, provider: row.provider || 'anthropic', response: { ...row.response, payload: { ...response, model, usage } } }) : null;
  const metrics = row.metrics ? null
    : (computed && (computed.cost !== null || computed.cacheRead || computed.cacheWrite)) ? computed
    : (usage.input_tokens ?? usage.output_tokens) === undefined ? null
    : { input: usage.input_tokens ?? null, output: usage.output_tokens ?? null, cost: null };
  const instructions = request.instructions ?? systemTextOf(request.system);
  return {
    ...row,
    ...(metrics && !row.metrics ? { metrics } : {}),
    request: { ...row.request, payload: { ...request, model: request.model ?? started?.model, ...(instructions ? { instructions } : {}), input: Array.isArray(request.messages) ? request.messages : Array.isArray(request.input) ? request.input : [] } },
    response: { ...row.response, payload: { ...response, ...(stopReason ? { stop_reason: stopReason } : {}), status: response.status ?? anthropicStatus(stopReason, hasStreamError, output), output } },
  };
}

/** Normalizes an OpenCode exchange of either wire format; anything else is
 * returned unchanged, so the adapter never rewrites another agent's rows. */
export function normalizeOpenCodeExchange(row) {
  if (!row || row.adapter === 'opencode') return row;
  if (isChatExchange(row)) {
    const rawPayload = Array.isArray(row.response?.payload)
      ? { stream: true, events: row.response.payload }
      : row.response?.payload;
    const normalized = normalizeChatCompletion(rawPayload);
    const request = row.request?.payload ?? {};
    if (!Array.isArray(request.messages) && !Array.isArray(request.input)) return row;
    const output = (normalized?.output ?? []).map((item) => (item.type === 'function_call' ? { ...item, status: 'completed' } : item));
    return { ...row, request: { ...row.request, payload: { ...request, input: request.input ?? request.messages } },
      response: { ...row.response, payload: { ...(normalized ?? (rawPayload && typeof rawPayload === 'object' ? rawPayload : {})), status: normalized?.status ?? chatStatus(rawPayload, output), output } } };
  }
  if (isAnthropicExchange(row) && (Array.isArray(row.request?.payload?.messages) || Array.isArray(row.response?.payload?.content) || Array.isArray(row.response?.payload?.events))) return normalizeMessages(row);
  return row;
}
