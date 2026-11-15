import { z } from "zod";
import { identifierSchema, timestampSchema } from "../shared/fields";
import { lenientEnum } from "../shared/lenient-enum";

export const quietTodoStateSchema = z.enum(["open", "working", "needsYou", "done"]);
/**
 * Who works a new todo: the owner alone, Quiet bringing options for the owner to decide, or
 * Quiet handling it end to end.
 */
export const quietTodoWhoSchema = z.enum(["me", "together", "quiet"]);
/** The owner's own notes on a todo, beyond its one-line text. */
export const quietTodoDescriptionSchema = z.string().trim().max(4_000);
export const quietTodoUpdateInputSchema = z
  .object({
    state: z.enum(["working", "needsYou", "done"]),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const quietTodoSchema = z.object({
  id: identifierSchema,
  text: z.string().trim().min(1).max(1_000),
  /** The owner's notes; absent when they wrote none. */
  description: quietTodoDescriptionSchema.min(1).optional(),
  /** Who works it. Absent on todos created before it was recorded. */
  who: quietTodoWhoSchema.optional(),
  state: quietTodoStateSchema,
  note: z.string().trim().max(500).optional(),
  conversationKey: identifierSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});

export const quietTodosStateSchema = z.array(quietTodoSchema).max(2_000);
export const quietTodoConversationTargetSchema = z.object({
  conversationKey: identifierSchema,
  conversationId: z.number().int().positive().safe(),
});
export const quietTodoCreateResultSchema = z.object({
  id: identifierSchema,
  conversationTarget: quietTodoConversationTargetSchema.optional(),
});
export const quietClientTodoSchema = quietTodoSchema.extend({
  state: lenientEnum(quietTodoStateSchema.options),
  who: lenientEnum(quietTodoWhoSchema.options).optional(),
});

export type QuietTodoWho = z.infer<typeof quietTodoWhoSchema>;
export type QuietTodoUpdateInput = z.infer<typeof quietTodoUpdateInputSchema>;
export type QuietTodo = z.infer<typeof quietTodoSchema>;
export type QuietClientTodo = z.infer<typeof quietClientTodoSchema>;
export type QuietTodoConversationTarget = z.infer<typeof quietTodoConversationTargetSchema>;
