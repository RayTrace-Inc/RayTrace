# Egress Firewall Policy (`.raytrace/egress.yaml`)

Define outbound domain, IPv4/CIDR, and port rules in `.raytrace/egress.yaml` for auditing observed network/DNS destinations.

## Schema & Modes

- **`audit`** (default): `deny` decisions record `action: "audit"`, `would_block: true`, and `enforced: false` in `callVerifications[].egress_violations`.
- **`enforce`**: the sandbox firewall blocks what the policy denies — inside a local sandbox. Elsewhere (a hosted or remote run has no such firewall) the mode still emits a `policy.warnings` entry and every violation reports `enforced: false`.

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
address is judged as `ip:port`, so it matches no `domain` rule and falls through to `default`.

## Enforcement (local sandboxes)

`POST /raytace/sandboxes/<id>/egress` hands the policy to `worker/sandbox/network.py`, which puts it
in the VM's `DOCKER-USER` chain: `allow` becomes `ACCEPT`, `default: deny` appends a `REJECT` below
the resolver and bridge a sandbox needs. Only IPv4 ranges and ports are enforced exactly; a `domain`
rule uses the addresses the resolver saw that name answer with (a name no lookup answered is
reported as `missing_hosts`, IPv6 as `unsupported`, never guessed at). `enforced: true` needs the
VM's report (`/run/raytace/egress-applied.json`) to carry the sha of exactly the rules the CLI would
write for this policy now — the mode alone is not evidence. A connection the firewall refused is
recorded as `refused_by_policy` and surfaced as `egress_refused`.
