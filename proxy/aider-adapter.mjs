/** Adapt Aider's OpenAI function-call edits to RayTrace tool calls. */
const AIDER_EDIT_TOOLS = new Set(['replace_lines']);

export function normalizeAiderExchange(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const mapName = (name) => AIDER_EDIT_TOOLS.has(name) ? 'Edit' : name;
  let changed = false;
  const output = Array.isArray(payload.output) ? payload.output.map((item) => {
    if (!/function_call|tool_use|tool_call/i.test(item?.type || '') || !AIDER_EDIT_TOOLS.has(item.name)) return item;
    changed = true;
    return { ...item, name: mapName(item.name) };
  }) : payload.output;
  if (!Array.isArray(payload.choices)) return changed ? { ...payload, output } : payload;
  const choices = payload.choices.map((choice) => {
    if (!Array.isArray(choice?.message?.tool_calls)) return choice;
    const tool_calls = choice.message.tool_calls.map((call) => {
      if (!AIDER_EDIT_TOOLS.has(call?.function?.name)) return call;
      changed = true;
      return { ...call, function: { ...call.function, name: 'Edit' } };
    });
    return tool_calls.some((call, index) => call !== choice.message.tool_calls[index])
      ? { ...choice, message: { ...choice.message, tool_calls } } : choice;
  });
  const legacyCalls = payload.choices.flatMap((choice, index) => {
    const call = choice?.message?.function_call;
    if (!AIDER_EDIT_TOOLS.has(call?.name)) return [];
    changed = true;
    return [{ type: 'function_call', call_id: `${payload.id || 'aider'}-replace_lines-${index}`,
      name: 'Edit', arguments: call.arguments ?? '' }];
  });
  return changed ? { ...payload, choices,
    ...(output !== payload.output || legacyCalls.length ? { output: [...(output || []), ...legacyCalls] } : {}) } : payload;
}
