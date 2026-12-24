export class SmsError extends Error {
  readonly status: number;
  readonly data?: unknown;

  constructor(status: number, message: string, data?: unknown) {
    super(message);
    this.name = "SmsError";
    this.status = status;
    if (data !== undefined) this.data = data;
  }
}
