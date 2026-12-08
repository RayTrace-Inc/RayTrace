# Egress Firewall Policy (`.raytrace/egress.yaml`)

Control which outbound domains, IPv4 addresses/CIDRs, and ports an agent in a sandbox can reach.

## Modes

- **`enforce`** (default): `deny` rules block matching lookups/connections (`REFUSED` at the DNS forwarder) and record `enforced: true`.
- **`audit`**: Traffic is allowed through, while destinations that would have been blocked are flagged with `action: "audit"` and `would_block: true` in recorded traces so you can refine a policy from real traffic.

## Example `.raytrace/egress.yaml`

```yaml
version: 1
mode: enforce
default: deny
rules:
  # Model providers
  - action: allow
    domain: api.anthropic.com
    port: 443
  - action: allow
    domain: api.openai.com
    port: 443

  # GitHub & package registries
  - action: allow
    domain: "*.github.com"
    port: 443
  - action: allow
    domain: registry.npmjs.org
    port: 443
  - action: allow
    domain: pypi.org
    port: 443

  # Explicit IP/CIDR block (even above allow rules if placed earlier)
  - action: deny
    cidr: 169.254.169.254/32
    reason: Block cloud metadata endpoint
```

## Rule Evaluation

- Rules are evaluated **top-to-bottom**; first match wins.
- If no rule matches, `default` (`allow` or `deny`) applies.
- `domain: "*.example.com"` matches subdomains such as `api.example.com` and `sub.api.example.com`.
- `cidr` / `ip` accepts IPv4 addresses (`1.2.3.4`) or CIDR blocks (`10.0.0.0/8`).
- `port` / `ports` accepts a port (`443`) or list (`[80, 443]`).
