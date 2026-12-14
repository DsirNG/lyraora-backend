/** Deployment-owned production endpoints shared by the Gateway and the managed probe registry. */
export const sourceAgentOrigin = 'https://dinqor-agent.dinqor.workers.dev';
export const agentProbePaths: ReadonlyMap<string,string> = new Map([
  ['dinqor-agent', '/healthz'],
  ...['storage', 'ppt-renderer', 'document-converter', 'code-sandbox'].map(
    name => [`dinqor-${name}`, `/internal/admin/external-diagnostics/${name}`] as [string, string]),
]);

/** Exact production Worker origin. Reject staging, previews, other hosts and paths. */
export function isolatedAgentOrigin(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const match = /^https:\/\/dinqor-agent\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.workers\.dev$/.exec(raw);
  return !!match && match[0] === raw && !['dinqor', 'dinqor-web', 'dinqor-admin'].includes(match[1]);
}

/** Origin-only change, never a new probe path or a transition between arbitrary hosts. */
export function managedProbeMove(name: string, previous: unknown, next: unknown): boolean {
  const path = agentProbePaths.get(name);
  if (!path || typeof previous !== 'string' || typeof next !== 'string') return false;
  const source = sourceAgentOrigin + path;
  const other = previous === source ? next : next === source ? previous : '';
  return other.endsWith(path) && isolatedAgentOrigin(other.slice(0, -path.length));
}
