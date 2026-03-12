// nano-ai: Package entry point — registers providers, re-exports public API

// Side-effect imports: providers self-register on load
import "./providers/anthropic.ts";
import "./providers/stub-openai.ts";

// Public API
export { streamSimple, complete } from "./stream.ts";
export { registerProvider, getProvider, clearProviders } from "./registry.ts";
export { EventStream, createAssistantStream } from "./utils/event-stream.ts";
export type { AssistantMessageEventStream } from "./utils/event-stream.ts";
export { parseStreamingJson } from "./utils/json-parse.ts";
export type {
  Api,
  Provider,
  ThinkingLevel,
  CacheRetention,
  TextContent,
  ThinkingContent,
  ImageContent,
  ToolCall,
  Usage,
  StopReason,
  Tool,
  UserMessage,
  AssistantMessage,
  ToolResultMessage,
  Message,
  Context,
  StreamOptions,
  StreamEvent,
  Model,
} from "./types.ts";
