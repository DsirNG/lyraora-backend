import { WorkerEntrypoint } from "cloudflare:workers";
import admin from "./admin.ts";
export { default } from "./index.ts";

/** Private binding only; the public fetch handler never selects admin policy from request headers. */
export class AdminIngress extends WorkerEntrypoint {
  fetch(request) {
    return admin.fetch(request, { ...this.env, GATEWAY_RATE_LIMITER: this.env.ADMIN_RATE_LIMITER }, this.ctx);
  }
}
