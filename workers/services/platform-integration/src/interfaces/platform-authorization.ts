/** Raised when a platform authorization handoff cannot be completed. */
export class PlatformAuthorizationError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "PlatformAuthorizationError";
  }
}
