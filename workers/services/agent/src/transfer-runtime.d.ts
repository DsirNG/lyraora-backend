// The runtime provides this module, not Node. Only the private transfer build imports it.
declare module 'cloudflare:workers' {
  export abstract class WorkerEntrypoint<Env> {
    protected readonly env: Env;
  }
}
