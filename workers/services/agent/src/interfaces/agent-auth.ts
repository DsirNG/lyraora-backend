export interface AgentAuthRepository {
  resolveActiveUser(accessToken: string, admin?: boolean): Promise<number | null | Response>;
}
