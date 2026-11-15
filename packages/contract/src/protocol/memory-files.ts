import { z } from "zod";

/** Repository-relative memory locations; naming conventions apply only when creating agent files. */
export function isMemoryFilePath(path: string) {
  return (
    (path === "USER.source.md" ||
      path === "USER.md" ||
      path === "questions.md" ||
      path.startsWith("memories/")) &&
    !path.includes("\0") &&
    !path.split("/").some((part) => !part || part === "." || part === "..")
  );
}
export const memoryFilePathSchema = z
  .string()
  .refine(isMemoryFilePath, "Unsafe memory document path.");
