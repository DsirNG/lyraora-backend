export interface AgentImageTask {
  userId: number;
  conversationId: number;
  runVersion: number;
  /** Tool executed by this durable task; defaults to image_generate for pre-existing tasks. */
  tool?: "image_generate" | "image_edit";
  /** Stable per-tool-call identifier so multiple image calls in one turn get independent DO storage. */
  invocationId?: string;
  /** Resolved owned media asset ID when tool is image_edit. */
  imageAssetId?: number;
  singleProviderAttempt?: boolean;
  args: unknown;
  deferTurnCompletion?: boolean;
  /** When true, a failed generation records a recoverable tool_result instead of failing the entire turn. */
  allowRecoverableFailure?: boolean;
}

export interface AgentImageTaskPort {
  start(task: AgentImageTask): Promise<void>;
}

export interface AgentImageTaskNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface AgentImageTaskStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}
