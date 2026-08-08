import OpenAI from "openai";
import { describeOpenAICompatibleError } from "./synth/openaiCompatible.js";

/**
 * Fetch available model ids from an OpenAI-compatible service
 * (GET {baseURL}/models). Backs the settings page dropdown so users can pick
 * a model instead of typing the exact id. Errors are re-thrown with
 * user-facing Chinese messages; the route maps them to HTTP responses.
 */
export async function listModels(requestUrl: string, apiKey: string): Promise<string[]> {
  const client = new OpenAI({
    // Some services list models without auth; the SDK still requires a
    // non-empty key, so fall back to a placeholder when none was entered.
    apiKey: apiKey || "no-key",
    baseURL: requestUrl,
    timeout: 15_000,
    maxRetries: 0,
  });
  try {
    const page = await client.models.list();
    const ids = page.data
      .map((model) => model.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
  } catch (error) {
    throw new Error(describeOpenAICompatibleError(error));
  }
}
