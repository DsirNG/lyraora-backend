import { randomBytes } from "node:crypto";
import { hashPassword } from "../services/core/src/password.ts";

// Local D1 smoke fixtures must use the real login flow, not a user gateway session.
export async function localAdmin(account, pepper) {
  if (!pepper) throw new Error("Local admin smoke checks require the Core password pepper and login rate limiter.");
  const password = randomBytes(32).toString("base64url");
  const origin = "http://127.0.0.1:8795";
  return {
    passwordHash: await hashPassword(password, pepper),
    async request(path, method = "GET") {
      const login = await fetch(origin + "/api/admin/auth/login", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "password", account, password }),
      });
      if (!login.ok) throw new Error("Local admin login failed: HTTP " + login.status);
      const { data } = await login.json();
      if (!data?.accessToken) throw new Error("Local admin login returned no session.");
      return fetch(origin + path, { method, redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { authorization: "Bearer " + data.accessToken } });
    },
  };
}
