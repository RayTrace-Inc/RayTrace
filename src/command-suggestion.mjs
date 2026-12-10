/** Prefer a short completion, then the closest command within two edits. */
export function closestCommand(input, commands) {
  if (!input) return undefined;
  const completion = commands.filter((command) => command.startsWith(input) && command.length - input.length <= 2)
    .sort((a, b) => a.length - b.length)[0];
  if (completion) return completion;
  // Two commands can be equally close (`stare` is one edit from both `share`
  // and `start`), and the loop kept whichever came first, so the suggestion a
  // typo produced depended on the order of the command list. Sort the
  // candidates first, so the same input always suggests the same command.
  const nearest = commands
    .filter((command) => Math.abs(command.length - input.length) <= 2)
    .map((command) => ({ command, distance: editDistance(input, command) }))
    .filter((entry) => entry.distance < 3)
    .sort((a, b) => a.distance - b.distance || a.command.localeCompare(b.command));
  return nearest[0]?.command;
}

function editDistance(input, command) {
  let previous = Array.from({ length: command.length + 1 }, (_, i) => i);
  for (let i = 1; i <= input.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= command.length; j += 1) {
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + Number(input[i - 1] !== command[j - 1]));
    }
    previous = current;
  }
  return previous[command.length];
}
