// Scoped external-service connector interface for local sandboxes (#178).
// Credentials stay on the host; every sandbox call is authenticated by
// sandbox token and recorded without exposing host secrets.

/**
 * Registry of external-service connectors.
 * Each connector implements `{ service, prefix, handle(req, res, ctx) }`.
 */
export function createExternalServiceRegistry(connectors = []) {
  const byService = new Map();
  for (const connector of connectors) {
    if (!connector?.service || typeof connector.handle !== 'function') {
      throw new Error('Connector must define service name and handle(req, res, ctx)');
    }
    byService.set(connector.service, connector);
  }

  function match(pathname) {
    const prefix = '/raytace/external/';
    if (!pathname.startsWith(prefix)) return null;
    const rest = pathname.slice(prefix.length);
    const slash = rest.indexOf('/');
    const service = slash === -1 ? rest : rest.slice(0, slash);
    const subPath = slash === -1 ? '/' : rest.slice(slash);
    const connector = byService.get(service);
    return connector ? { connector, service, subPath } : null;
  }

  return {
    register(connector) {
      byService.set(connector.service, connector);
    },
    list() {
      return [...byService.keys()];
    },
    match,
    async dispatch(req, res, { pathname, sandboxId, sandbox, recordAccess = () => {} }) {
      const hit = match(pathname);
      if (!hit) return false;
      await hit.connector.handle(req, res, {
        service: hit.service,
        subPath: hit.subPath,
        sandboxId,
        sandbox,
        recordAccess: (entry) => recordAccess({
          timestamp: new Date().toISOString(),
          sandbox_id: sandboxId,
          service: hit.service,
          ...entry,
        }),
      });
      return true;
    },
  };
}
