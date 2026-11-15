const PREFIX = "quiet-attachment:";

export function quietAttachmentPath(id: string) {
  return `${PREFIX}${id}`;
}

export function quietAttachmentId(path: string) {
  if (!path.startsWith(PREFIX)) return undefined;
  const id = path.slice(PREFIX.length);
  return !id || id.includes("/") || id.length > 512 ? undefined : id;
}
