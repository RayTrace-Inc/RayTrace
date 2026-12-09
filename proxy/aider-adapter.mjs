/** Read-time adapter mapping Aider's `replace_lines` calls to RayTrace `Edit` tool calls. */
const AIDER_EDIT_TOOLS = new Set(['replace_lines']);
const CALL_ITEM = /function_call|tool_use|tool_call/i;

function hasAiderToolDefinition(requestPayload) {
  if (!requestPayload || typeof requestPayload !== 'object') return false;
  const tools = Array.isArray(requestPayload.tools) ? requestPayload.tools : [];
  const functions = Array.isArray(requestPayload.functions) ? requestPayload.functions : [];
  return tools.some((tool) => AIDER_EDIT_TOOLS.has(tool?.function?.name ?? tool?.name))
    || functions.some((fn) => AIDER_EDIT_TOOLS.has(fn?.name));
}

export function isAiderExchange(row) {
  if (!row || typeof row !== 'object') return false;
  if (typeof row.route === 'string' && row.route.split('?')[0] !== '/v1/chat/completions') return false;
  return hasAiderToolDefinition(row.request?.payload);
}

function mapEditArguments(raw) {
  if (raw == null) return raw;
  let parsed = raw;
  const asString = typeof raw === 'string';
  if (asString) {
    try { parsed = JSON.parse(raw); } catch { return raw; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
  if (typeof parsed.file_path === 'string' && parsed.file_path) return raw;
  const target = [parsed.path, Array.isArray(parsed.edits) ? parsed.edits[0]?.path : null]
    .find((value) => typeof value === 'string' && value);
  if (!target) return raw;
  const updated = { ...parsed, file_path: target };
  return asString ? JSON.stringify(updated) : updated;
}

export function normalizeAiderExchange(row) {
  if (!isAiderExchange(row)) return row;
  const payload = row.response?.payload;
  if (!payload || typeof payload !== 'object') return row;
  let changed = false;
  const output = Array.isArray(payload.output) ? payload.output.map((item) => {
    if (!CALL_ITEM.test(item?.type || '') || !AIDER_EDIT_TOOLS.has(item.name)) return item;
    changed = true;
    return { ...item, name: 'Edit', arguments: mapEditArguments(item.arguments) };
  }) : payload.output;
  const choices = Array.isArray(payload.choices) ? payload.choices.map((choice) => {
    if (!Array.isArray(choice?.message?.tool_calls)) return choice;
    const tool_calls = choice.message.tool_calls.map((call) => {
      if (!AIDER_EDIT_TOOLS.has(call?.function?.name)) return call;
      changed = true;
      return { ...call, function: { ...call.function, name: 'Edit', arguments: mapEditArguments(call.function.arguments) }, };
    });
    return tool_calls.some((call, index) => call !== choice.message.tool_calls[index])
      ? { ...choice, message: { ...choice.message, tool_calls } } : choice;
  }) : payload.choices;
  const legacyCalls = Array.isArray(payload.choices) && !Array.isArray(payload.output) ? payload.choices.flatMap((choice, index) => {
    const call = choice?.message?.function_call;
    if (!AIDER_EDIT_TOOLS.has(call?.name)) return [];
    changed = true;
    return [{
      type: 'function_call', call_id: `${payload.id || 'aider'}-replace_lines-${index}`,
      name: 'Edit', arguments: mapEditArguments(call.arguments ?? ''),
    }];
  }) : [];
  if (!changed) return row;
  const nextPayload = {
    ...payload,
    ...(choices !== payload.choices ? { choices } : {}),
    ...(output !== payload.output || legacyCalls.length ? { output: [...(output || []), ...legacyCalls] } : {}),
  };
  return { ...row, response: { ...row.response, payload: nextPayload } };
}
