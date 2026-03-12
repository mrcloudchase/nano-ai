// nano-ai: Stub OpenAI provider — shows how to add another provider

import { createAssistantStream } from "../utils/event-stream.ts";
import { registerProvider } from "../registry.ts";
import type { Model, Context, StreamOptions } from "../types.ts";

export function streamOpenAI(
  model: Model,
  _context: Context,
  _options: StreamOptions,
) {
  const stream = createAssistantStream();
  stream.push({
    type: "error",
    reason: "error",
    error: {
      role: "assistant", content: [], api: model.api, provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "error", errorMessage: "OpenAI provider not implemented", timestamp: Date.now(),
    },
  });
  stream.end();
  return stream;
}

// Self-register on import
registerProvider("openai-completions", streamOpenAI);
