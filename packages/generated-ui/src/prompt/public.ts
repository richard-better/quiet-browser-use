/**
 * The `./prompt` entry: the system prompt section that teaches a model the Quiet primitives.
 * Only Runtime builds prompts, so apps that render blocks do not load it.
 */
export { quietUiSystemPrompt, type QuietUiPromptOptions } from "./system-prompt";
