export class SmsError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "SmsError";
    this.status = status;
  }
}
