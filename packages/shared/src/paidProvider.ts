import type { ServerProvider } from "@t3tools/contracts/server";

const PAID_AUTH_TYPES = new Set(["apikey", "api_key", "api-key", "bedrock", "vertex"]);

/** duHell fork: an instance billed per request (API key, Bedrock, Vertex) instead of a plan. */
export function isPaidProvider(provider: Pick<ServerProvider, "auth">): boolean {
  const type = provider.auth.type?.toLowerCase();
  return type !== undefined && PAID_AUTH_TYPES.has(type);
}
