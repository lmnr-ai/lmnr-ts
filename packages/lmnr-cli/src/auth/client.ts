import { LaminarClient } from "@lmnr-ai/client";

import { resolveAuth } from "./resolve";
import { type AuthInputs } from "./types";

/**
 * Build a LaminarClient for CLI commands. Auth is user-token only: the bearer
 * is the stored BetterAuth access JWT (auto-refreshed near expiry) and requests
 * go to `/v1/*` with the resolved project in `x-lmnr-project-id`.
 */
export async function buildLaminarClient(
  opts: AuthInputs,
): Promise<LaminarClient> {
  const auth = await resolveAuth(opts);
  return new LaminarClient({
    baseUrl: auth.baseUrl,
    port: auth.port,
    // User-token auth → sends the resolved project in the x-lmnr-project-id header.
    auth: { type: "userToken", token: auth.bearer, projectId: auth.projectId },
  });
}
