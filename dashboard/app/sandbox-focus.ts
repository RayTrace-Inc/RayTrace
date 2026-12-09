export type FocusableCommand = {
  event_id: number;
  parent_event_id?: number | null;
  attribution?: {
    call_id?: string | null;
    parent_call_id?: string | null;
  } | null;
};

/** Finds the command row matching `focusCall` across both root and nested child processes. */
export function resolveFocusTarget<T extends FocusableCommand>(commands: readonly T[], focusCall: string | null | undefined): T | null {
  if (!focusCall) return null;
  return commands.find((command) => command.attribution?.call_id === focusCall)
    ?? commands.find((command) => command.attribution?.parent_call_id === focusCall)
    ?? null;
}

/** Collects all ancestor `event_id`s that must be expanded to reveal `target` in the process tree. */
export function ancestorEventIds<T extends FocusableCommand>(commands: readonly T[], target: T | null): number[] {
  if (!target) return [];
  const byId = new Map(commands.map((command) => [command.event_id, command]));
  const ancestors: number[] = [];
  const seen = new Set<number>([target.event_id]);
  let parentId = target.parent_event_id ?? null;
  while (parentId != null && !seen.has(parentId)) {
    const parent = byId.get(parentId);
    if (!parent) break;
    seen.add(parentId);
    ancestors.push(parentId);
    parentId = parent.parent_event_id ?? null;
  }
  return ancestors;
}
