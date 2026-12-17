const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('') : '');

/** Adapt a Chat Completions response for RayTrace's Responses-shaped trace
 * reader. Preserve the original payload alongside the derived output. */
export function normalizeChatCompletion(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  let message = choices.find((choice) => choice?.index === 0)?.message ?? choices[0]?.message;
  if (!message && Array.isArray(payload.events)) {
    let text = '';
    const tools = [];
    const activeByIndex = new Map();
    for (const event of payload.events) {
      const choice = Array.isArray(event?.choices) ? event.choices.find((item) => item && (item.index === 0 || item.index == null)) : null;
      const delta = choice?.delta;
      if (!delta) continue;
      text += textOf(delta.content);
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (!call) continue;
        const idx = call.index == null ? 0 : call.index;
        if (!Number.isInteger(idx) || idx < 0) continue;
        let current = activeByIndex.get(idx);
        if (!current || (typeof call.id === 'string' && call.id && current.id && call.id !== current.id)) {
          current = { index: idx, order: tools.length, id: '', name: '', arguments: '' };
          tools.push(current);
          activeByIndex.set(idx, current);
        }
        if (typeof call.id === 'string' && call.id && !current.id) current.id = call.id;
        if (typeof call.function?.name === 'string' && call.function.name && current.name !== call.function.name) {
          current.name += call.function.name;
        }
        if (typeof call.function?.arguments === 'string') current.arguments += call.function.arguments;
      }
    }
    message = {
      content: text,
      tool_calls: tools
        .sort((a, b) => a.index - b.index || a.order - b.order)
        .map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })),
    };
  }
  if (!message) return payload;
  const output = [];
  const text = textOf(message.content);
  if (text) output.push({ type: 'message', role: 'assistant', content: text });
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    if ((call?.type != null && call.type !== 'function') || !call.id || !call.function?.name) continue;
    output.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments ?? '' });
  }
  return { ...payload, output };
}
