export function reasoningDetailsBody(text: string) {
  return text
    .trim()
    .replace(/^(?:#{1,6}[\t ]+[^\r\n]+|\*\*[^\r\n]+?\*\*|__[^\r\n]+?__)[\t ]*(?:\r?\n|$)/, "")
    .trimStart();
}
