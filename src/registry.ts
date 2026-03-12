// nano-ai: Provider registry — register/lookup stream functions by API name

import type { EventStream } from "./utils/event-stream.ts";
import type { Model, Context, StreamOptions, StreamEvent, AssistantMessage } from "./types.ts";

export type StreamFn = (
  model: Model, context: Context, options: StreamOptions,
) => EventStream<StreamEvent, AssistantMessage>;

const providers = new Map<string, StreamFn>();

export function registerProvider(api: string, stream: StreamFn): void { providers.set(api, stream); }
export function getProvider(api: string): StreamFn | undefined { return providers.get(api); }
export function clearProviders(): void { providers.clear(); }
