import { terminologyError } from "../../../../../integrations/ai/mcp/terminology.mjs";
import { apiFailure, type KpActorBinding } from "./api-contract";

export function checkAgentTerminology(binding: KpActorBinding, state: unknown, saved?: unknown) {
  if (binding.source !== "api") return;
  const message = terminologyError(state, saved);
  if (message) apiFailure("KP_INVALID_TERMINOLOGY", 400, message);
}
