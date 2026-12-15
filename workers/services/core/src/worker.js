import { WorkerEntrypoint } from 'cloudflare:workers';
import { handleAdminAuth } from './index.ts';
export { default } from './index.ts';

// Cloudflare service binding only. The public Core fetch handler remains service-authenticated.
export class AdminAuthV1 extends WorkerEntrypoint {
  fetch(request) { return handleAdminAuth(request, this.env); }
}
