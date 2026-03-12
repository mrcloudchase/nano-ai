// nano-ai: Anthropic provider with SSE streaming, thinking, images, caching, cost tracking

import { createAssistantStream } from "../utils/event-stream.ts";
import { parseStreamingJson } from "../utils/json-parse.ts";
import { registerProvider } from "../registry.ts";
import type {
  Model, Context, StreamOptions, AssistantMessage, StopReason,
  TextContent, ThinkingContent, ImageContent, ToolCall,
  Message, Tool, Usage,
} from "../types.ts";

const API_URL = "https://api.anthropic.com/v1/messages";

// --- Thinking helpers ---

function supportsAdaptiveThinking(modelId: string): boolean {
  return (
    modelId.includes("opus-4-6") || modelId.includes("opus-4.6") ||
    modelId.includes("sonnet-4-6") || modelId.includes("sonnet-4.6")
  );
}

type AnthropicEffort = "low" | "medium" | "high" | "max";

function mapReasoningToEffort(level: StreamOptions["reasoning"], modelId: string): AnthropicEffort {
  switch (level) {
    case "minimal": case "low": return "low";
    case "medium": return "medium";
    case "high": return "high";
    case "xhigh":
      return (modelId.includes("opus-4-6") || modelId.includes("opus-4.6")) ? "max" : "high";
    default: return "high";
  }
}

function defaultThinkingBudget(level: StreamOptions["reasoning"]): number {
  switch (level) {
    case "minimal": return 1024;
    case "low": return 2048;
    case "medium": return 4096;
    case "high": return 8192;
    case "xhigh": return 16384;
    default: return 4096;
  }
}

// --- Cost calculation ---

function calculateCost(model: Model, usage: Usage): void {
  if (!model.cost) return;
  const c = model.cost;
  usage.cost.input = (c.input / 1_000_000) * usage.input;
  usage.cost.output = (c.output / 1_000_000) * usage.output;
  usage.cost.cacheRead = (c.cacheRead / 1_000_000) * usage.cacheRead;
  usage.cost.cacheWrite = (c.cacheWrite / 1_000_000) * usage.cacheWrite;
  usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}

// --- Cache control ---

function getCacheControl(
  cacheRetention?: StreamOptions["cacheRetention"],
): { type: "ephemeral"; ttl?: "1h" } | undefined {
  if (cacheRetention === "none") return undefined;
  const ttl = cacheRetention === "long" ? "1h" : undefined;
  return { type: "ephemeral", ...(ttl && { ttl }) };
}

// --- Message conversion ---

function convertUserContent(
  content: string | (TextContent | ImageContent)[],
): unknown {
  if (typeof content === "string") return content;

  const blocks: unknown[] = [];
  let hasText = false;
  for (const c of content) {
    if (c.type === "text") {
      blocks.push({ type: "text", text: c.text });
      hasText = true;
    } else if (c.type === "image") {
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: c.mimeType, data: c.data },
      });
    }
  }
  // Anthropic requires at least one text block if images are present
  if (!hasText && blocks.length > 0) {
    blocks.unshift({ type: "text", text: "(see attached image)" });
  }
  return blocks;
}

function convertToolResultContent(
  content: (TextContent | ImageContent)[],
): string | unknown[] {
  const hasImages = content.some((c) => c.type === "image");
  if (!hasImages) {
    return content.map((c) => (c as TextContent).text).join("\n");
  }
  return content.map((c) => {
    if (c.type === "text") return { type: "text", text: c.text };
    return {
      type: "image",
      source: { type: "base64", media_type: c.mimeType, data: c.data },
    };
  });
}

function transformMessages(
  messages: Message[],
  cacheControl?: { type: "ephemeral"; ttl?: "1h" },
): unknown[] {
  const result: unknown[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    if (msg.role === "user") {
      result.push({ role: "user", content: convertUserContent(msg.content) });
    } else if (msg.role === "toolResult") {
      // Collect consecutive tool results into one user message
      const toolResults: unknown[] = [];
      let j = i;
      while (j < messages.length && messages[j].role === "toolResult") {
        const tr = messages[j] as typeof msg;
        toolResults.push({
          type: "tool_result",
          tool_use_id: tr.toolCallId,
          content: convertToolResultContent(tr.content),
          is_error: tr.isError,
        });
        j++;
      }
      i = j - 1; // outer loop will i++
      result.push({ role: "user", content: toolResults });
    } else if (msg.role === "assistant") {
      const blocks: unknown[] = [];
      for (const b of msg.content) {
        if (b.type === "text") {
          if (b.text.trim().length === 0) continue;
          blocks.push({ type: "text", text: b.text });
        } else if (b.type === "thinking") {
          if (b.redacted) {
            blocks.push({ type: "redacted_thinking", data: b.thinkingSignature! });
            continue;
          }
          if (b.thinking.trim().length === 0) continue;
          if (!b.thinkingSignature || b.thinkingSignature.trim().length === 0) {
            // No signature (e.g. aborted) — send as plain text
            blocks.push({ type: "text", text: b.thinking });
          } else {
            blocks.push({ type: "thinking", thinking: b.thinking, signature: b.thinkingSignature });
          }
        } else if (b.type === "toolCall") {
          blocks.push({ type: "tool_use", id: b.id, name: b.name, input: b.arguments ?? {} });
        }
      }
      if (blocks.length > 0) result.push({ role: "assistant", content: blocks });
    }
  }

  // Add cache_control to last user message for conversation history caching
  if (cacheControl && result.length > 0) {
    const last = result[result.length - 1] as any;
    if (last.role === "user") {
      if (Array.isArray(last.content)) {
        const lastBlock = last.content[last.content.length - 1];
        if (lastBlock) lastBlock.cache_control = cacheControl;
      } else if (typeof last.content === "string") {
        last.content = [{ type: "text", text: last.content, cache_control: cacheControl }];
      }
    }
  }

  return result;
}

function transformTools(tools: Tool[]): unknown[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: {
      type: "object",
      properties: (t.parameters as any).properties || {},
      required: (t.parameters as any).required || [],
    },
  }));
}

// --- Stop reason mapping ---

function mapStopReason(reason: string): StopReason {
  switch (reason) {
    case "end_turn": return "stop";
    case "max_tokens": return "length";
    case "tool_use": return "toolUse";
    case "refusal": case "sensitive": return "error";
    case "pause_turn": case "stop_sequence": return "stop";
    default: return "error";
  }
}

// --- SSE parser ---

function* parseSSE(chunk: string, buffer: { data: string }): Generator<{ event: string; data: string }> {
  buffer.data += chunk;
  const lines = buffer.data.split("\n");
  buffer.data = lines.pop()!; // keep incomplete last line

  let currentEvent = "";
  let dataLines: string[] = [];

  for (const line of lines) {
    // Comments
    if (line.startsWith(":")) continue;

    // Retry field (ignored but consumed)
    if (line.startsWith("retry:")) continue;

    if (line.startsWith("event: ") || line.startsWith("event:")) {
      // New event resets data accumulation
      currentEvent = line.slice(line.indexOf(":") + 1).trim();
      dataLines = [];
      continue;
    }

    if (line.startsWith("data: ") || line.startsWith("data:")) {
      const payload = line.slice(line.indexOf(":") + 1);
      // Strip single leading space per SSE spec
      dataLines.push(payload.startsWith(" ") ? payload.slice(1) : payload);
      continue;
    }

    // Empty line = event dispatch
    if (line.trim() === "" && currentEvent && dataLines.length > 0) {
      yield { event: currentEvent, data: dataLines.join("\n") };
      currentEvent = "";
      dataLines = [];
      continue;
    }
  }
}

// --- Main stream function ---

function makeEmptyUsage(): Usage {
  return {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function streamAnthropic(model: Model, context: Context, options: StreamOptions = {}) {
  const stream = createAssistantStream();
  const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!apiKey) { stream.push({ type: "error", reason: "error", error: makeErrorMessage(model, "ANTHROPIC_API_KEY not set") }); stream.end(); return stream; }

  const cacheControl = getCacheControl(options.cacheRetention);

  // Build request body
  const body: Record<string, unknown> = {
    model: model.id,
    max_tokens: options.maxTokens ?? 4096,
    stream: true,
    messages: transformMessages(context.messages, cacheControl),
  };

  // System prompt with cache control
  if (context.systemPrompt) {
    body.system = [
      { type: "text", text: context.systemPrompt, ...(cacheControl ? { cache_control: cacheControl } : {}) },
    ];
  }

  if (context.tools?.length) body.tools = transformTools(context.tools);

  // Thinking / reasoning config
  if (options.reasoning) {
    if (supportsAdaptiveThinking(model.id)) {
      body.thinking = { type: "adaptive" };
      body.output_config = { effort: mapReasoningToEffort(options.reasoning, model.id) };
    } else {
      body.thinking = { type: "enabled", budget_tokens: defaultThinkingBudget(options.reasoning) };
    }
    // Temperature is incompatible with extended thinking
  } else if (options.temperature !== undefined) {
    body.temperature = options.temperature;
  }

  // Beta headers for thinking support
  const betaFeatures: string[] = [];
  if (options.reasoning && !supportsAdaptiveThinking(model.id)) {
    betaFeatures.push("interleaved-thinking-2025-05-14");
  }

  (async () => {
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: makeEmptyUsage(),
      stopReason: "stop",
      timestamp: Date.now(),
    };

    try {
      const res = await fetch(API_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          ...(betaFeatures.length > 0 ? { "anthropic-beta": betaFeatures.join(",") } : {}),
          ...options.headers,
        },
        body: JSON.stringify(body),
        signal: options.signal,
      });

      if (!res.ok) {
        const text = await res.text();
        output.stopReason = "error";
        output.errorMessage = `Anthropic API ${res.status}: ${text}`;
        stream.push({ type: "error", reason: "error", error: output });
        stream.end();
        return;
      }

      stream.push({ type: "start", partial: output });

      // Block state tracking
      type BlockState = {
        apiIndex: number;
        type: string;
        text: string;
        id?: string;
        name?: string;
        json?: string;
        signature?: string;
        redacted?: boolean;
      };
      const blocks = new Map<number, BlockState>();

      // Parse SSE stream
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const sseBuf = { data: "" };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });

        for (const { event: ev, data: rawData } of parseSSE(chunk, sseBuf)) {
          if (rawData === "[DONE]") continue;

          let d: any;
          try { d = JSON.parse(rawData); } catch { continue; }

          if (ev === "message_start") {
            const u = d.message?.usage;
            if (u) {
              output.usage.input = u.input_tokens ?? 0;
              output.usage.output = u.output_tokens ?? 0;
              output.usage.cacheRead = u.cache_read_input_tokens ?? 0;
              output.usage.cacheWrite = u.cache_creation_input_tokens ?? 0;
              output.usage.totalTokens = output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
              calculateCost(model, output.usage);
            }
          } else if (ev === "content_block_start") {
            const b = d.content_block;
            const apiIndex = d.index as number;

            if (b.type === "text") {
              blocks.set(apiIndex, { apiIndex, type: "text", text: "" });
              const block: TextContent = { type: "text", text: "" };
              output.content.push(block);
              stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
            } else if (b.type === "thinking") {
              blocks.set(apiIndex, { apiIndex, type: "thinking", text: "", signature: "" });
              const block: ThinkingContent = { type: "thinking", thinking: "", thinkingSignature: "" };
              output.content.push(block);
              stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
            } else if (b.type === "redacted_thinking") {
              blocks.set(apiIndex, { apiIndex, type: "thinking", text: "[Reasoning redacted]", redacted: true, signature: b.data });
              const block: ThinkingContent = { type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: b.data, redacted: true };
              output.content.push(block);
              stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
            } else if (b.type === "tool_use") {
              blocks.set(apiIndex, { apiIndex, type: "tool_use", text: "", id: b.id, name: b.name, json: "" });
              const block: ToolCall = { type: "toolCall", id: b.id, name: b.name, arguments: {} };
              output.content.push(block);
              stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
            }
          } else if (ev === "content_block_delta") {
            const s = blocks.get(d.index);
            if (!s) continue;
            const contentIndex = findContentIndex(output, d.index, blocks);
            const delta = d.delta;

            if (delta.type === "text_delta") {
              s.text += delta.text;
              const block = output.content[contentIndex] as TextContent;
              if (block) { block.text = s.text; }
              stream.push({ type: "text_delta", contentIndex, delta: delta.text, partial: output });
            } else if (delta.type === "thinking_delta") {
              s.text += delta.thinking;
              const block = output.content[contentIndex] as ThinkingContent;
              if (block) { block.thinking = s.text; }
              stream.push({ type: "thinking_delta", contentIndex, delta: delta.thinking, partial: output });
            } else if (delta.type === "input_json_delta" && s.json !== undefined) {
              s.json += delta.partial_json;
              const block = output.content[contentIndex] as ToolCall;
              if (block) { block.arguments = parseStreamingJson(s.json); }
              stream.push({ type: "toolcall_delta", contentIndex, delta: delta.partial_json, partial: output });
            } else if (delta.type === "signature_delta") {
              s.signature = (s.signature || "") + delta.signature;
              const block = output.content[contentIndex] as ThinkingContent;
              if (block) { block.thinkingSignature = s.signature; }
            }
          } else if (ev === "content_block_stop") {
            const s = blocks.get(d.index);
            if (!s) continue;
            const contentIndex = findContentIndex(output, d.index, blocks);

            if (s.type === "text") {
              stream.push({ type: "text_end", contentIndex, content: s.text, partial: output });
            } else if (s.type === "thinking") {
              stream.push({ type: "thinking_end", contentIndex, content: s.text, partial: output });
            } else if (s.type === "tool_use") {
              const tc = output.content[contentIndex] as ToolCall;
              if (tc) { tc.arguments = parseStreamingJson(s.json ?? ""); }
              stream.push({ type: "toolcall_end", contentIndex, toolCall: tc, partial: output });
            }
            blocks.delete(d.index);
          } else if (ev === "message_delta") {
            if (d.delta?.stop_reason) {
              output.stopReason = mapStopReason(d.delta.stop_reason);
            }
            // Update usage — only if present (preserves message_start values when proxy omits)
            const u = d.usage;
            if (u) {
              if (u.input_tokens != null) output.usage.input = u.input_tokens;
              if (u.output_tokens != null) output.usage.output = u.output_tokens;
              if (u.cache_read_input_tokens != null) output.usage.cacheRead = u.cache_read_input_tokens;
              if (u.cache_creation_input_tokens != null) output.usage.cacheWrite = u.cache_creation_input_tokens;
              output.usage.totalTokens = output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
              calculateCost(model, output.usage);
            }
          }
        }
      }

      if (options.signal?.aborted) {
        throw new Error("Request was aborted");
      }

      const reason = output.stopReason;
      if (reason === "stop" || reason === "length" || reason === "toolUse") {
        stream.push({ type: "done", reason, message: output });
      } else {
        stream.push({ type: "error", reason: reason as "error" | "aborted", error: output });
      }
      stream.end();
    } catch (err) {
      output.stopReason = options.signal?.aborted ? "aborted" : "error";
      output.errorMessage = err instanceof Error ? err.message : String(err);
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}

// Map API block index → output.content index
function findContentIndex(
  output: AssistantMessage,
  apiIndex: number,
  blocks: Map<number, { apiIndex: number }>,
): number {
  // blocks are added in order, so content index = count of blocks with apiIndex <= this one
  let idx = 0;
  for (const [key] of blocks) {
    if (key === apiIndex) return idx;
    idx++;
  }
  return output.content.length - 1;
}

function makeErrorMessage(model: Model, error: string): AssistantMessage {
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider,
    model: model.id, usage: makeEmptyUsage(), stopReason: "error",
    errorMessage: error, timestamp: Date.now(),
  };
}

registerProvider("anthropic-messages", streamAnthropic);
