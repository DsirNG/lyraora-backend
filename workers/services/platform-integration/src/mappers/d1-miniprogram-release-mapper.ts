import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  CompleteMiniprogramReleaseJobInput,
  CreateMiniprogramReleaseJobInput,
  MiniprogramReleaseJobRow,
  MiniprogramReleaseRepository,
  MiniprogramReleaseSettingsRow,
} from "../interfaces/miniprogram-release-repository.js";

const JOB_SELECT = `SELECT id, action, branch, version, description, robot, status,
  key_claimed_at AS keyClaimedAt, token_expires_at AS tokenExpiresAt,
  github_run_id AS githubRunId, github_run_url AS githubRunUrl,
  qrcode_data_url AS qrcodeDataUrl, qrcode_expires_at AS qrcodeExpiresAt,
  summary, created_by AS createdBy, created_at AS createdAt, completed_at AS completedAt
  FROM miniprogram_release_jobs`;

export class D1MiniprogramReleaseMapper implements MiniprogramReleaseRepository {
  constructor(private readonly db: D1Binding) {}

  async findSettings(): Promise<MiniprogramReleaseSettingsRow | null> {
    const row = await this.db
      .prepare(
        `SELECT appid, github_repo AS githubRepo, github_workflow AS githubWorkflow,
          default_branch AS defaultBranch, default_robot AS defaultRobot,
          callback_base_url AS callbackBaseUrl,
          experience_qrcode_data_url AS experienceQrcodeDataUrl,
          encrypted_private_key AS encryptedPrivateKey,
          encrypted_github_token AS encryptedGithubToken,
          updated_by AS updatedBy, updated_at AS updatedAt
         FROM admin_miniprogram_release_settings WHERE id = 1`,
      )
      .first<MiniprogramReleaseSettingsRow>();
    return row ? { ...row, defaultRobot: Number(row.defaultRobot) } : null;
  }

  async saveSettings(row: MiniprogramReleaseSettingsRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO admin_miniprogram_release_settings(
          id, appid, github_repo, github_workflow, default_branch, default_robot,
          callback_base_url, experience_qrcode_data_url, encrypted_private_key,
          encrypted_github_token, updated_by, updated_at
        ) VALUES(1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          appid = excluded.appid,
          github_repo = excluded.github_repo,
          github_workflow = excluded.github_workflow,
          default_branch = excluded.default_branch,
          default_robot = excluded.default_robot,
          callback_base_url = excluded.callback_base_url,
          experience_qrcode_data_url = excluded.experience_qrcode_data_url,
          encrypted_private_key = excluded.encrypted_private_key,
          encrypted_github_token = excluded.encrypted_github_token,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at`,
      )
      .bind(
        row.appid,
        row.githubRepo,
        row.githubWorkflow,
        row.defaultBranch,
        row.defaultRobot,
        row.callbackBaseUrl,
        row.experienceQrcodeDataUrl,
        row.encryptedPrivateKey,
        row.encryptedGithubToken,
        row.updatedBy,
        row.updatedAt,
      )
      .run();
  }

  async saveGeneratedExperienceQrcodeIfEmpty(
    qrcodeDataUrl: string,
    updatedAt: string,
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE admin_miniprogram_release_settings
         SET experience_qrcode_data_url = ?, updated_at = ?
         WHERE id = 1
           AND (experience_qrcode_data_url IS NULL OR experience_qrcode_data_url = '')`,
      )
      .bind(qrcodeDataUrl, updatedAt)
      .run();
  }

  async createJob(input: CreateMiniprogramReleaseJobInput): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO miniprogram_release_jobs(
          id, action, branch, version, description, robot, status,
          claim_token_hash, token_expires_at, created_by, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?)`,
      )
      .bind(
        input.id,
        input.action,
        input.branch,
        input.version,
        input.description,
        input.robot,
        input.claimTokenHash,
        input.tokenExpiresAt,
        input.createdBy,
        input.createdAt,
      )
      .run();
  }

  async markDispatchFailed(id: string, summary: string, completedAt: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE miniprogram_release_jobs
         SET status = 'FAILED', summary = ?, completed_at = ?
         WHERE id = ? AND status = 'QUEUED'`,
      )
      .bind(summary, completedAt, id)
      .run();
  }

  async findJob(id: string): Promise<MiniprogramReleaseJobRow | null> {
    const row = await this.db
      .prepare(`${JOB_SELECT} WHERE id = ?`)
      .bind(id)
      .first<MiniprogramReleaseJobRow>();
    return row ? { ...row, robot: Number(row.robot) } : null;
  }

  async listJobs(
    limit: number,
    offset: number,
  ): Promise<{ records: MiniprogramReleaseJobRow[]; total: number }> {
    const rows = await this.db.batch([
      this.db
        .prepare(`${JOB_SELECT} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
        .bind(limit, offset),
      this.db.prepare(`SELECT COUNT(*) AS total FROM miniprogram_release_jobs`),
    ]);
    const records = ((rows[0].results ?? []) as unknown as MiniprogramReleaseJobRow[]).map((row) => ({
      ...row,
      robot: Number(row.robot),
    }));
    return {
      records,
      total: Number(rows[1].results?.[0]?.total ?? 0),
    };
  }

  async claimJob(
    id: string,
    claimTokenHash: string,
    now: string,
    githubRunId: string | null,
    githubRunUrl: string | null,
  ): Promise<MiniprogramReleaseJobRow | null> {
    // Atomic single-use claim: once key_claimed_at is set, no second caller can read the private key.
    const result = await this.db
      .prepare(
        `UPDATE miniprogram_release_jobs
         SET status = 'RUNNING',
             key_claimed_at = ?,
             github_run_id = COALESCE(?, github_run_id),
             github_run_url = COALESCE(?, github_run_url)
         WHERE id = ?
           AND claim_token_hash = ?
           AND key_claimed_at IS NULL
           AND status = 'QUEUED'
           AND token_expires_at > ?`,
      )
      .bind(now, githubRunId, githubRunUrl, id, claimTokenHash, now)
      .run();
    if (!Number(result.meta?.changes ?? 0)) return null;
    return this.findJob(id);
  }

  async completeJob(input: CompleteMiniprogramReleaseJobInput): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE miniprogram_release_jobs
         SET status = ?,
             qrcode_data_url = ?,
             qrcode_expires_at = ?,
             summary = ?,
             github_run_id = COALESCE(?, github_run_id),
             github_run_url = COALESCE(?, github_run_url),
             completed_at = ?
         WHERE id = ?
           AND claim_token_hash = ?
           AND status IN ('QUEUED', 'RUNNING')
           AND token_expires_at > ?`,
      )
      .bind(
        input.status,
        input.qrcodeDataUrl,
        input.qrcodeExpiresAt,
        input.summary,
        input.githubRunId,
        input.githubRunUrl,
        input.now,
        input.id,
        input.claimTokenHash,
        input.now,
      )
      .run();
    return Number(result.meta?.changes ?? 0) > 0;
  }
}
