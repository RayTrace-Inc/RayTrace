# Egress Firewall Policy (`.raytrace/egress.yaml`)

Define outbound domain, IPv4/CIDR, and port rules in `.raytrace/egress.yaml` for auditing observed network/DNS destinations.

## Schema & Modes

- **`audit`** (default): `deny` decisions record `action: "audit"`, `would_block: true`, and `enforced: false` in `callVerifications[].egress_violations`.
- **`enforce`**: Parses cleanly for future firewall enforcement, emits a validation warning on `policy.warnings`, and still reports `enforced: false` until egress blocking is wired.

```yaml
version: 1
mode: audit
default: deny
rules:
  - action: allow
    domain: api.anthropic.com
    port: 443
  - action: allow
    domain: "*.github.com"
    ports: [80, 443]
  - action: deny
    cidr: 169.254.169.254/32
    reason: Block cloud metadata endpoint
```

Rules evaluate top-to-bottom (first match wins), falling back to `default` (`allow` or `deny`).

## Scope & Unresolved IP Destinations

- **Hosted vs. local storage:** `readTraces()` evaluates `egress_violations` from `db.activityFactsForCalls`, which is currently populated by the hosted Postgres store (`worker/gvisor/evidence-pg.mjs`); local SQLite `openEvidenceStore()` does not store network/DNS facts yet, so `egress_violations` stays `[]` locally.
- **Unresolved IPs under `default: deny`:** Observed network facts are keyed by domain name when DNS lookup resolved the address, and by raw IP otherwise. With `default: deny` and only `domain` allow-rules, any connection the collector could not map to a hostname has `host: null`, does not match domain rules, and falls through to `default: deny`.
