import { z } from "zod";
import { parseAriaLine } from "@quietlabs/browser-contract";

/** Transform semantic payloads, leaving refs, states and layout coordinates intact. */
export function redactAria(snapshot: string, redact: (value: string) => string) {
  return snapshot
    .split("\n")
    .map((raw) => {
      const url = /^(\s*- \/url:\s*)(.*)$/.exec(raw);
      if (url) {
        let value = url[2]!;
        if (value.startsWith('"')) value = z.string().parse(JSON.parse(value));
        const sanitized = redact(value);
        return sanitized === value ? raw : `${url[1]}${JSON.stringify(sanitized)}`;
      }
      const parsed = parseAriaLine(raw);
      if (!parsed) {
        return redact(
          raw.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) =>
            JSON.stringify(redact(z.string().parse(JSON.parse(quoted)))),
          ),
        );
      }
      const name = parsed.name === undefined ? undefined : redact(parsed.name);
      const value = parsed.value === undefined ? undefined : redact(parsed.value);
      const attrs = parsed.attrs.map((attr) =>
        attr.startsWith("column=") || attr.startsWith("hint=")
          ? attr.replace(/"((?:[^"\\]|\\.)*)"/g, (quoted) =>
              JSON.stringify(redact(z.string().parse(JSON.parse(quoted)))),
            )
          : attr,
      );
      if (
        name === parsed.name &&
        value === parsed.value &&
        attrs.every((attr, index) => attr === parsed.attrs[index])
      )
        return raw;
      let suffix = raw.endsWith(":") ? ":" : "";
      if (value !== undefined) suffix = `: ${JSON.stringify(value)}`;
      return `${" ".repeat(parsed.indent)}- ${parsed.role}${name === undefined ? "" : ` ${JSON.stringify(name)}`}${attrs.map((attr) => ` [${attr}]`).join("")}${suffix}`;
    })
    .join("\n");
}
