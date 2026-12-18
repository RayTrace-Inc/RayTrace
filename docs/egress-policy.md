---
title: "Egress firewall policy"
description: "Control where a sandbox can connect with .raytrace/egress.yaml."
---

Define outbound domain, IPv4/CIDR, and port rules in `.raytrace/egress.yaml` for auditing observed network/DNS destinations.

## Schema & Modes

- **`audit`** (default): `deny` decisions record `action: "audit"`, `would_block: true`, and `enforced: false` in `callVerifications[].egress_violations`.
- **`enforce`**: audited for now. The mode is reported and warns on `policy.warnings`; every violation still reports `enforced: false` until a firewall holds the same rules.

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

## Where the facts come from

Both stores answer `activityFactsForCalls`: the hosted Postgres one, and the local SQLite one,
which keeps what the sandbox's engine recorded (`engine.py` draws a `network` fact per connection
and a `dns` fact per lookup; `viewer.py` `/facts` serves them; the proxy polls it and stores rows
as append-only `activity_fact` events).

**Only connections are judged**: a lookup is how one gets its name, carries no port, and
`default: deny` would flag it merely because a port-scoped allow cannot match it. An unresolved
address is judged as `ip:port`. It matches no hostname or wildcard `domain` rule, only a `cidr`
rule that covers it or a `domain` written as that IPv4 address (such as `domain: 169.254.169.254`,
which also matches `::ffff:169.254.169.254`). Otherwise it falls through to `default`.

A connection a sandbox's own firewall refused is recorded as `refused_by_policy` and surfaced as
`egress_refused` — evidence that a rule acted, not a prediction that one would.
