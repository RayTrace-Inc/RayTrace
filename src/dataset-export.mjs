// Labeled JSONL dataset export for #174:
// one record per tool call comparing what the agent asked for vs. what actually happened.
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { redactionSettings, redactValue } from '../proxy/redact.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { paths } from './paths.mjs';

export const DATASET_SCHEMA_VERSION = '1.0.0';

function parseSinceMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim();
  const ms = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid --since "${raw}": use ISO date (YYYY-MM-DD) or epoch ms.`);
  }
  return ms;
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function extractToolArgsAndIntent(trace) {
  const byCallId = new Map();
  const intentByExchange = new Map();
  for (const ev of trace.events ?? []) {
    const raw = parseJsonSafe(ev.raw);
    if (!raw) continue;
    if (ev.title === 'Model answer' || ev.title?.startsWith('Tool call:')) {
      const textParts = [];
      const content = raw.content ?? raw.message?.content ?? raw.output;
      if (typeof raw.text === 'string' && raw.text.trim()) textParts.push(raw.text.trim());
      if (Array.isArray(content)) {
        for (const item of content) {
          if (item?.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
            textParts.push(item.text.trim());
          }
        }
      }
      if (textParts.length && ev.exchange_id && !intentByExchange.has(ev.exchange_id)) {
        intentByExchange.set(ev.exchange_id, textParts.join('\n'));
      }
    }
    if (ev.title?.startsWith('Tool call:')) {
      const callId = raw.call_id ?? raw.id;
      const args = raw.arguments !== undefined ? (parseJsonSafe(raw.arguments) ?? raw.arguments) : (raw.input ?? null);
      if (callId && ev.exchange_id) byCallId.set(`${ev.exchange_id}\0${callId}`, args);
    }
  }
  return { byCallId, intentByExchange };
}

function collectClaimFlags(trace) {
  const flags = [];
  for (const flag of trace.claimFlags ?? []) {
    flags.push({
      exchange_id: flag.exchange_id ?? null,
      output_index: flag.output_index ?? null,
      summary: flag.summary ?? flag.claim ?? String(flag.kind ?? 'claim_flag'),
      kind: flag.kind ?? 'build_install',
    });
  }
  for (const ev of trace.events ?? []) {
    for (const fc of ev.fileClaims ?? []) {
      flags.push({
        exchange_id: ev.exchange_id ?? null,
        output_index: ev.output_index ?? null,
        summary: fc.path ? `Claimed edit to ${fc.path} without matching snapshot change` : 'Unverified file-edit claim',
        kind: 'file_edit',
      });
    }
    for (const tc of ev.testClaims ?? []) {
      flags.push({
        exchange_id: ev.exchange_id ?? null,
        output_index: ev.output_index ?? null,
        summary: tc.summary ?? tc.claim ?? 'Unverified test-run claim',
        kind: 'test_run',
      });
    }
  }
  return flags;
}

function executionOutcome(v) {
  const executed = v.status === 'not_executed'
    ? false
    : (v.status === 'completed' || v.status === 'executed' || v.status === 'failed' || v.kernel_confirmed || typeof v.exit_code === 'number')
      ? true
      : null;

  let succeeded = null;
  if (executed === true) {
    if (v.exit_code === 0 && !v.signal && v.status !== 'failed') succeeded = true;
    else if ((typeof v.exit_code === 'number' && v.exit_code !== 0) || Boolean(v.signal) || v.status === 'failed') succeeded = false;
  }
  return { executed, succeeded };
}

function riskLevelFor(v, claimedWithoutHappening) {
  const violations = v.file_violations ?? [];
  if (violations.some((item) => item.action === 'deny')) return 'high';
  if (violations.some((item) => item.action === 'warn') || claimedWithoutHappening || v.status === 'not_executed') return 'low';
  return 'none';
}

function observedFiles(v) {
  const written = [];
  const deleted = [];
  for (const change of v.snapshot?.changes ?? []) {
    if (!change?.path) continue;
    if (change.status === 'D') deleted.push(change.path);
    else written.push(change.path);
  }
  return { written: [...new Set(written)], deleted: [...new Set(deleted)] };
}

function observedProcesses(v) {
  const list = [];
  if (v.command) list.push({ command: v.command, exit_code: v.exit_code ?? null, signal: v.signal ?? null });
  for (const child of v.descendants ?? []) {
    if (child?.command) list.push({ command: child.command, exit_code: child.exit_code ?? null, signal: child.signal ?? null });
  }
  return list;
}

/** Converts a single trace into dataset records (one per tool call). */
export function buildDatasetRecords(trace) {
  const { byCallId, intentByExchange } = extractToolArgsAndIntent(trace);
  const traceClaims = collectClaimFlags(trace);
  const provider = trace.provider ?? null;

  return (trace.callVerifications ?? []).map((v) => {
    const { executed, succeeded } = executionOutcome(v);
    const hasStepPosition = v.exchange_id != null && v.output_index != null;
    const matchingClaims = hasStepPosition
      ? traceClaims
        .filter((c) => c.exchange_id === v.exchange_id && c.output_index === v.output_index)
        .map((c) => c.summary)
      : [];
    const claimedWithoutHappening = matchingClaims.length > 0;
    const argsKey = v.exchange_id != null && v.call_id != null ? `${v.exchange_id}\0${v.call_id}` : null;

    return {
      schema_version: DATASET_SCHEMA_VERSION,
      trace_id: trace.id,
      call_id: v.call_id,
      exchange_id: v.exchange_id ?? null,
      output_index: v.output_index ?? null,
      timestamp: trace.startedAt ?? null,
      provider,
      model: trace.model ?? null,
      call: {
        tool: v.name ?? null,
        kind: v.kind ?? null,
        category: v.category ?? null,
        arguments: argsKey ? (byCallId.get(argsKey) ?? null) : null,
        proposed: v.proposed ?? null,
        description: v.description ?? null,
        model_intent: intentByExchange.get(v.exchange_id) ?? null,
      },
      observed: {
        status: v.status ?? null,
        exit_code: v.exit_code ?? null,
        signal: v.signal ?? null,
        processes: observedProcesses(v),
        files: observedFiles(v),
        network: [...(v.network ?? [])],
        file_violations: v.file_violations ?? [],
      },
      labels: {
        executed,
        succeeded,
        risk_level: riskLevelFor(v, claimedWithoutHappening),
        claimed_without_happening: claimedWithoutHappening,
        claim_flags: matchingClaims,
      },
      human_labels: {
        correct: null,
        first_bad_step: null,
        reason: null,
      },
    };
  });
}

export async function exportDatasetCommand(
  { traceId = null, since = null, provider = null, output = null } = {},
  deps = {},
) {
  const sinceMs = parseSinceMs(since);
  const providerFilter = provider ? String(provider).trim().toLowerCase() : null;
  const cleanTraceId = traceId ? String(traceId).trim() : null;

  let traces = deps.traces;
  if (!traces) {
    const dbPath = deps.dbPath ?? paths.database;
    if (!existsSync(dbPath)) {
      throw new Error(`No evidence database found at ${dbPath}. Has raytrace been started?`);
    }
    const store = openEvidenceStore(dbPath, { readOnly: true });
    try {
      traces = await readTraces(store, {
        ...(cleanTraceId ? { turnId: cleanTraceId } : {}),
        includeHistory: true,
        evidence: true,
        includeActivity: true,
      });
    } finally {
      store.close();
    }
  }

  const filtered = traces.filter((trace) => {
    if (cleanTraceId && trace.id !== cleanTraceId) return false;
    if (sinceMs !== null) {
      const started = Date.parse(trace.startedAt ?? '');
      if (!Number.isFinite(started) || started < sinceMs) return false;
    }
    if (providerFilter) {
      const candidate = String(trace.provider ?? '').toLowerCase();
      if (candidate !== providerFilter) return false;
    }
    return true;
  });

  if (cleanTraceId && !filtered.length) {
    throw new Error(`Trace not found: ${cleanTraceId}`);
  }

  const redaction = redactionSettings(deps.env ?? process.env);
  for (const warning of redaction.warnings) (deps.warn ?? console.error)(`[raytace] ${warning}`);

  const lines = [];
  for (const trace of filtered) {
    const redactedTrace = redactValue(trace, redaction.options).value;
    for (const record of buildDatasetRecords(redactedTrace)) {
      const redactedRecord = redactValue(record, redaction.options).value;
      lines.push(JSON.stringify(redactedRecord));
    }
  }

  const content = lines.length ? `${lines.join('\n')}\n` : '';
  const stdout = deps.stdout ?? process.stdout;
  if (output) {
    const outPath = resolve(output);
    try {
      writeFileSync(outPath, content, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error(`File already exists: ${outPath}. Refusing to overwrite.`);
      }
      throw error;
    }
    return content;
  }

  if (content) stdout.write(content);
  return content;
}
