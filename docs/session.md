---
title: "What a recorded session shows"
description: "What the agent reported, next to what the machine saw."
---

Cloud sessions are at [app.raytracer.si](https://app.raytracer.si). For local sessions, run `raytrace open` to open the dashboard and sign in. If RayTrace is stopped, run `raytrace start` first. The local dashboard is at `http://127.0.0.1:8797` by default. Each prompt has its own page, with links between pages.

The dashboard has two layers. **Tool calls** are what the agent reported: the path from your prompt to the answer, with the command, what the agent says came back, and tokens, time and cost at each step. **Sandbox evidence** is what the machine saw, recorded from outside the agent where it can't be turned off or edited: every process, its real exit code, the files it read or changed, and where it connected.

| Feature | What it does |
|---|---|
| **Prompts** | Every prompt you gave the agent, newest first, with where it ran (your machine, a local sandbox or a cloud sandbox), the model, how many tool calls it took and what it cost. Open one to read the answer and a short recap of the run. |
| **Tool calls** | The path from your prompt to the answer: one divider for each round trip to the model, one row for each tool call it proposed, with the command and what the agent says came back, plus tokens, time and cost at each step. |
| **Sandbox evidence** | What the sandbox itself saw, recorded from outside the agent. Every process in time order, with its real exit code, the files it read or changed, and where it connected, including anything no tool call accounts for. Use it to check "tests pass" against the real exit code, and to catch a script that phoned home or a package you didn't ask for. |
| **Changes** | Every file the prompt changed, with its diff, first for the whole prompt and then step by step. Download it all as one patch and apply it to your own checkout. |
| **Context** | What was in the model's context when it answered: what you said earlier, what the model brought in itself, and what the agent's harness adds to every request. Use it to see whether a wrong answer came from a file that was never read, or was cut off. |
| **Playground** | Pick any step and rerun from there with something changed: a tool result, a file, the model, the message, or a time limit. Each rerun is a fork. Add a check such as `npm test` and every fork is graded pass or fail. |
| **Story** | The short version of a long run: a timeline of only the steps that mattered, the most consequential command pulled out at the top. Worked out from the recording alone, nothing is rerun. |
| **Chain of thought** | For each tool call, the likely causes among what the agent could see, each with a probability from Jev (see [Limitations](/limitations)). Also worked out from the recording alone. |
| **Search** | Search every recorded session at once, failures first. Type free text, or use filters such as `outcome:failed tool:Bash exit:>=1 file:.env`, and summarise with a pipe, such as `stats count by tool`. |
| **Initial scan** (cloud) | When a project goes into a sandbox, every file is rated from 1 to 5 for how risky it is to change, with the reason. You can **restrict** files so the agent can't change them at all. **Alerts** lists what the agent did to those files. |
| **Sandboxes** | Every sandbox, grouped by the machine it runs on, with what was asked in each. Destroyed sandboxes stay listed, because their evidence outlives them. |

These screenshots show the sample shop in the [interactive demo](https://app.raytracer.si/demo).

<Frame caption="Sandbox evidence: each process the sandbox saw run, with its exit code, duration and severity">
  <img className="block dark:hidden" src="/images/sandbox-evidence-light.png" alt="Processes observed in the sandbox with exit codes and durations" />
  <img className="hidden dark:block" src="/images/sandbox-evidence-dark.png" alt="Processes observed in the sandbox with exit codes and durations" />
</Frame>

<Frame caption="The Playground: pick a step, change the message, files, check command or model, and run forks">
  <img className="block dark:hidden" src="/images/playground-light.png" alt="Playground controls for choosing a step and changing the next run" />
  <img className="hidden dark:block" src="/images/playground-dark.png" alt="Playground controls for choosing a step and changing the next run" />
</Frame>

<Frame caption="Chain of thought: a recap of the run and the likely reason for each step">
  <img className="block dark:hidden" src="/images/chain-of-thought-light.png" alt="Chain of thought showing the recap and likely reasons for each step" />
  <img className="hidden dark:block" src="/images/chain-of-thought-dark.png" alt="Chain of thought showing the recap and likely reasons for each step" />
</Frame>

Chain of thought's probabilities, command severity ratings, and the plain-English explanations of what each command did need models you configure yourself. See [Limitations](/limitations). Without those keys, the recorded evidence and the rest of the dashboard still work.

`raytrace report <trace-id>` turns a run into a short pull-request comment: commands with their exit codes, files changed, and cost. See [Report a run on a pull request](/dashboard#report-a-run-on-a-pull-request). The full guide to every page is in [Dashboard](/dashboard).
