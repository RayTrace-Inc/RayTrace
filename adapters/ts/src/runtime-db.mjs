/**
 * Reads a collector.py `runtime.db` into an EvidenceBundle: a port of
 * `parse_runtime_db` in adapters/python/raytrace_adapters/evidence.py.
 * Field fallbacks follow Python's `a or b` exactly (an empty string or 0 falls
 * through), because the parsed values are what the seal covers.
 */
import { DatabaseSync } from 'node:sqlite';
import { EvidenceBundle } from './evidence.mjs';
import { pyInt, pyOr, pyStr, pyTruthy } from './pyjson.mjs';

const parseObject = (text) => {
  if (!text) return {};
  try { const value = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; } catch { return {}; }
};
const get = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : null);

/**
 * @param {string} dbPath a runtime.db file (a consistent snapshot, not the live WAL database)
 * @param {object} meta provider, sandboxId, sessionId, containerId, assuranceLevel ('L2'), collectorHealthy (true)
 */
export function parseRuntimeDb(dbPath, { provider, sandboxId, sessionId, containerId, assuranceLevel = 'L2', collectorHealthy = true }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
    const eventCounts = {};
    const execs = [];
    const exits = [];
    const facts = [];
    const foreign = (cid) => pyTruthy(containerId) && pyTruthy(cid) && cid !== containerId;

    if (tables.has('runtime_events')) {
      const cols = new Set(db.prepare('PRAGMA table_info(runtime_events)').all().map((row) => row.name));
      const payloadCol = cols.has('payload') ? 'payload' : cols.has('body') ? 'body' : null;
      for (const row of db.prepare('SELECT * FROM runtime_events ORDER BY id ASC').all()) {
        const kind = pyOr(get(row, 'kind'), 'unknown');
        const payload = payloadCol && pyTruthy(row[payloadCol]) ? parseObject(row[payloadCol]) : {};
        const cid = pyOr(get(row, 'container_id'), get(payload, 'container_id'), '');
        if (foreign(cid)) continue;
        eventCounts[kind] = (eventCounts[kind] ?? 0) + 1;
        // Read only for the two kinds that use them, as in Python, so an odd row of
        // another kind can't fail the whole parse.
        const atNs = () => pyStr(pyOr(get(payload, 'timestamp_ns'), get(payload, 'time_ns'), get(row, 'at_ns'), ''));
        const pid = () => pyInt(pyOr(get(payload, 'pid'), get(row, 'pid'), 0));
        if (kind === 'exec_succeeded') {
          const markers = pyOr(get(payload, 'markers'), {});
          let argv = pyOr(get(payload, 'argv'), []);
          if (typeof argv === 'string') { try { argv = JSON.parse(argv); } catch { argv = [argv]; } }
          execs.push({
            pid: pid(),
            ppid: get(payload, 'ppid'),
            call_id: pyOr(get(markers, 'RAYTRACE_CALL_ID'), get(payload, 'call_id')),
            session_id: pyOr(get(markers, 'RAYTRACE_SESSION'), get(payload, 'session_id')),
            exe: pyStr(pyOr(get(payload, 'executable'), get(payload, 'exe'), get(payload, 'pathname'), '')),
            argv: [...argv].map(pyStr),
            at_ns: atNs(),
          });
        } else if (kind === 'process_exit') {
          exits.push({
            pid: pid(),
            process: pyOr(get(payload, 'process_name'), get(payload, 'proc')),
            exit_code: get(payload, 'exit_code'),
            signal: get(payload, 'signal'),
            at_ns: atNs(),
          });
        }
      }
    }

    if (tables.has('facts')) {
      for (const row of db.prepare('SELECT fact_id, container_id, kind, at_ns, body FROM facts ORDER BY id ASC').all()) {
        if (foreign(pyOr(row.container_id, ''))) continue;
        const body = parseObject(row.body);
        facts.push({
          fact_id: pyStr(row.fact_id),
          kind: pyStr(pyOr(get(body, 'kind'), row.kind)),
          effect: get(body, 'effect'), path: get(body, 'path'), host: get(body, 'host'), ip: get(body, 'ip'),
          port: get(body, 'port'), guard: get(body, 'guard'), certainty: get(body, 'certainty'),
          process: get(body, 'process'), command: get(body, 'command'), pid: get(body, 'pid'), call_id: get(body, 'call_id'),
          count: pyInt(pyOr(get(body, 'count'), 1)),
          raw: body,
        });
      }
    }

    return new EvidenceBundle({
      provider, sandbox_id: sandboxId, session_id: sessionId, container_id: containerId,
      assurance_level: assuranceLevel, collector_healthy: collectorHealthy,
      event_counts: eventCounts, execs, exits, facts,
    });
  } finally {
    db.close();
  }
}
