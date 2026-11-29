/** Browse's own MCP text and images, without Quiet's presentation or page-shape assumptions. */
import { jsonSchema, type ModelMessage, type ToolResultPart, type ToolSet } from "ai";
import { z } from "zod";
import type { ToolSurface } from "./surface-journey";
import { KEPT_TEXT, SUPERSEDED } from "./page-history";
import { mcpTool, type McpResult } from "../arms/browse-mcp";

export function browseModelOutput(result: McpResult): ToolResultPart["output"] {
  if (result.isError && result.content.every((part) => part.type === "text"))
    return {
      type: "error-text",
      value: result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
    };
  return {
    type: "content",
    value: result.content.map((part) =>
      part.type === "image"
        ? { type: "file", mediaType: part.mimeType, data: { type: "data", data: part.data } }
        : { type: "text", text: part.text },
    ),
  };
}

/** Only full ARIA reads supersede each other. Compact outlines are lossy, selected excerpts. */
export function trimBrowseHistory(messages: ModelMessage[]): ModelMessage[] {
  const tabs = new Map<string, string>();
  for (const message of messages)
    if (message.role === "assistant" && Array.isArray(message.content))
      for (const part of message.content) {
        if (part.type !== "tool-call" || part.toolName !== "snapshot") continue;
        const input = part.input as Record<string, unknown>;
        if (
          input.tab !== undefined &&
          input.mode === "aria" &&
          !input.find &&
          !input.diff &&
          !input.delta
        )
          tabs.set(
            part.toolCallId,
            JSON.stringify(
              Object.entries(input)
                .filter(([key]) => key !== "timeout")
                .sort(([a], [b]) => a.localeCompare(b)),
            ),
          );
      }
  const seen = new Set<string>();
  return messages
    .toReversed()
    .map((message): ModelMessage => {
      if (message.role !== "tool") return message;
      return {
        ...message,
        content: message.content
          .toReversed()
          .map((part) => {
            if (part.type !== "tool-result") return part;
            const tab = tabs.get(part.toolCallId);
            if (tab === undefined || part.output.type !== "content") return part;
            const superseded = seen.has(tab);
            seen.add(tab);
            if (!superseded) return part;
            return {
              ...part,
              output: {
                ...part.output,
                value: part.output.value.map((item) =>
                  item.type === "text" && item.text.length > KEPT_TEXT
                    ? { type: "text" as const, text: SUPERSEDED }
                    : item,
                ),
              },
            };
          })
          .toReversed(),
      };
    })
    .toReversed();
}

export function browseChangedPage(name: string, input: Record<string, unknown>, result: McpResult) {
  if (result.isError) return true;
  if (name === "navigate" || (name === "tabs" && input.action === "new")) return true;
  // Rust Browse reports movement in its Page: aftermath line, separately from selected output.
  return (
    name === "execute" &&
    result.content.some(
      (part) =>
        part.type === "text" &&
        /^Page: .*?(?:\d+ navigation|\d+ new tab|moved from |the page closed|a dialog opened)/m.test(
          part.text,
        ),
    )
  );
}

export function browseSurface(options: {
  definitions: z.infer<typeof mcpTool>[];
  instructions: string;
  call(name: string, input: Record<string, unknown>): Promise<McpResult>;
  terminal(): string | undefined;
  onResult?(name: string, input: Record<string, unknown>, result: McpResult): Promise<void>;
}): ToolSurface {
  let stopped = false;
  const tools: ToolSet = Object.fromEntries(
    options.definitions.map((definition) => [
      definition.name,
      {
        description: definition.description,
        inputSchema: jsonSchema<Record<string, unknown>>(definition.inputSchema),
        toModelOutput: ({ output }: { output: McpResult }) => browseModelOutput(output),
        async execute(input: Record<string, unknown>) {
          const result: McpResult = stopped
            ? {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "Batch stopped after changed or uncertain state. Observe current state before continuing.",
                  },
                ],
              }
            : await options.call(definition.name, input);
          await options.onResult?.(definition.name, input, result);
          if (browseChangedPage(definition.name, input, result)) stopped = true;
          return result;
        },
      },
    ]),
  );
  return {
    tools,
    guidance: options.instructions,
    trimHistory: trimBrowseHistory,
    endTurn: () => {
      stopped = false;
    },
    terminal: options.terminal,
  };
}
