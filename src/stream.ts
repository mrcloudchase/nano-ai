// nano-ai: Public streaming entry points

import { getProvider } from "./registry.ts";
import type { Model, Context, StreamOptions, AssistantMessage } from "./types.ts";
import type { AssistantMessageEventStream } from "./utils/event-stream.ts";

export function streamSimple(model: Model, context: Context, options: StreamOptions = {}): AssistantMessageEventStream {
  const fn = getProvider(model.api);
  if (!fn) throw new Error(`No provider registered for API: ${model.api}`);
  return fn(model, context, options);
}

export async function complete(model: Model, context: Context, options: StreamOptions = {}): Promise<AssistantMessage> {
  return streamSimple(model, context, options).result();
}
