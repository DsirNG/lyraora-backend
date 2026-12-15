export type MiniprogramReleaseAction = "preview" | "upload";
export type MiniprogramReleaseJobStatus = "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED";

export interface MiniprogramReleaseSettingsRow {
  appid: string;
  githubRepo: string;
  githubWorkflow: string;
  defaultBranch: string;
  defaultRobot: number;
  callbackBaseUrl: string;
  experienceQrcodeDataUrl: string | null;
  encryptedPrivateKey: string | null;
  encryptedGithubToken: string | null;
  updatedBy: number;
  updatedAt: string;
}

export interface MiniprogramReleaseJobRow {
  id: string;
  action: MiniprogramReleaseAction;
  branch: string;
  version: string | null;
  description: string;
  robot: number;
  status: MiniprogramReleaseJobStatus;
  keyClaimedAt: string | null;
  tokenExpiresAt: string;
  githubRunId: string | null;
  githubRunUrl: string | null;
  qrcodeDataUrl: string | null;
  qrcodeExpiresAt: string | null;
  summary: string | null;
  createdBy: number;
  createdAt: string;
  completedAt: string | null;
}

export interface CreateMiniprogramReleaseJobInput {
  id: string;
  action: MiniprogramReleaseAction;
  branch: string;
  version: string | null;
  description: string;
  robot: number;
  claimTokenHash: string;
  tokenExpiresAt: string;
  createdBy: number;
  createdAt: string;
}

export interface CompleteMiniprogramReleaseJobInput {
  id: string;
  claimTokenHash: string;
  now: string;
  status: "SUCCEEDED" | "FAILED";
  qrcodeDataUrl: string | null;
  qrcodeExpiresAt: string | null;
  summary: string | null;
  githubRunId: string | null;
  githubRunUrl: string | null;
}

export interface MiniprogramReleaseRepository {
  findSettings(): Promise<MiniprogramReleaseSettingsRow | null>;
  saveSettings(row: MiniprogramReleaseSettingsRow): Promise<void>;
  saveGeneratedExperienceQrcodeIfEmpty(qrcodeDataUrl: string, updatedAt: string): Promise<void>;
  createJob(input: CreateMiniprogramReleaseJobInput): Promise<void>;
  markDispatchFailed(id: string, summary: string, completedAt: string): Promise<void>;
  findJob(id: string): Promise<MiniprogramReleaseJobRow | null>;
  listJobs(limit: number, offset: number): Promise<{ records: MiniprogramReleaseJobRow[]; total: number }>;
  claimJob(
    id: string,
    claimTokenHash: string,
    now: string,
    githubRunId: string | null,
    githubRunUrl: string | null,
  ): Promise<MiniprogramReleaseJobRow | null>;
  completeJob(input: CompleteMiniprogramReleaseJobInput): Promise<boolean>;
}

export interface TrialQrcodeGenerator {
  generateTrialQrcode(page?: string): Promise<string>;
}

export interface GitHubWorkflowDispatchRequest {
  repo: string;
  workflow: string;
  ref: string;
  token: string;
  inputs: Record<string, string>;
}

export interface GitHubWorkflowDispatcher {
  dispatch(request: GitHubWorkflowDispatchRequest): Promise<void>;
}
