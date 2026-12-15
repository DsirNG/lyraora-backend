import type { D1Binding } from "@dinqor/worker-runtime";
import { handleLogs, type LogAuth } from "./controllers/log-controller.js";
import { D1LogStore } from "./mappers/d1-log-store.js";
import { LogService } from "./services/log-service.js";

type Env = LogAuth & { DB:D1Binding };
const logs = (env:Env) => new LogService(new D1LogStore(env.DB));
export default {
  fetch(request: Request, env:Env) { return handleLogs(request,env,logs(env)); },
  async scheduled(_event:unknown,env:Env) { await logs(env).clear({olderThanHours:168}); },
};
