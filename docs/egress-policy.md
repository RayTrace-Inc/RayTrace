# Egress Firewall Policy (`.raytrace/egress.yaml`)

Define outbound domain, IPv4/CIDR, and port rules for agent runs and audit recorded traces against them.

## Schema & Modes

- **`enforce`** (default): `deny` decisions set `would_block: true` and `enforced: true` when evaluating destinations.
- **`audit`**: `deny` decisions record `action: "audit"`, `would_block: true`, and `enforced: false` in `callVerifications[].egress_violations`.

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
