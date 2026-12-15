export interface MailSettings {
  enabled: boolean;
  sender: string;
  encryptedApiKey: string | null;
  updatedBy: number;
  updatedAt: string;
}
export interface MailSettingsRepository {
  find(): Promise<MailSettings | null>;
  save(value: MailSettings): Promise<void>;
  logs(
    start: string,
    end: string,
    size: number,
    offset: number,
  ): Promise<{ records: Record<string, unknown>[]; total: number }>;
  start(id: string, kind: string, recipientHint: string): Promise<void>;
  finish(
    id: string,
    status: "ACCEPTED" | "FAILED" | "UNKNOWN",
    httpStatus: number | null,
  ): Promise<void>;
}
