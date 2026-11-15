import addressparser from "nodemailer/lib/addressparser";
import { z } from "zod";

/** One email recipient as a mail header names it: the address, and its display name if any. */
export type EmailMailbox = { name?: string; address: string };

export const EMAIL_DISPLAY_NAME_MAX_LENGTH = 200;
const addressSchema = z.email().max(254);
const CONTROL = /\p{Cc}/u;
/** Bidirectional marks, embeddings, overrides and isolates, which can reorder the name shown. */
const BIDI = /[؜‎‏‪-‮⁦-⁩]/u;
const ANGLE_ADDRESS_AT_END = /<([^<>]*)>$/u;

/** The mailbox `value` names, or why it is not exactly one well-formed recipient. */
function readMailbox(value: string): EmailMailbox | { problem: string } {
  const text = value.trim();
  if (!text) return { problem: "it is empty" };
  if (CONTROL.test(text)) return { problem: "it contains a line break or control character" };
  const entries = addressparser(text);
  const entry = entries[0];
  if (entries.length !== 1 || !entry) return { problem: "give each address as its own entry" };
  if (entry.group !== undefined) return { problem: "address groups are not allowed" };
  const address = entry.address;
  if (!addressSchema.safeParse(address).success)
    return { problem: "expected an address such as name@example.com" };
  if (text === address) return { address };
  if (ANGLE_ADDRESS_AT_END.exec(text)?.[1]?.trim() !== address)
    return { problem: 'write a display name as Name <name@example.com>, with nothing after ">"' };
  const name = entry.name.trim();
  if (!name) return { address };
  const problem = displayNameProblem(name);
  return problem ? { problem } : { name, address };
}

/**
 * Why `name` cannot be a display name, or undefined when it can. It is read in its NFKC form, so
 * a fullwidth or small at-sign (＠, ﹫) or angle bracket that looks like the ASCII one counts as
 * one; the name itself is kept as written.
 */
function displayNameProblem(name: string): string | undefined {
  if (name.length > EMAIL_DISPLAY_NAME_MAX_LENGTH)
    return `the display name is over ${EMAIL_DISPLAY_NAME_MAX_LENGTH} characters`;
  if (CONTROL.test(name)) return "a display name may not contain a line break or control character";
  const plain = name.normalize("NFKC");
  if (plain.includes("@")) return "a display name may not contain an address or @";
  if (/[<>]/u.test(plain)) return 'a display name may not contain "<" or ">"';
  if (name.includes("=?")) return "a display name may not be MIME-encoded";
  if (BIDI.test(name)) return "a display name may not contain text direction controls";
  return undefined;
}

/**
 * A display name the owner sends as, checked by the recipients' rules: trimmed, and refused when
 * it could pass for another address or decode into another name.
 */
export const emailDisplayNameSchema = z
  .string()
  .trim()
  .min(1)
  .superRefine((name, context) => {
    const problem = displayNameProblem(name);
    if (problem) context.addIssue({ code: "custom", message: `"${name}": ${problem}.` });
  });

/** A display name a header may hold unquoted: letters, digits, spaces and RFC 5322 atext. */
const UNQUOTED_NAME = /^[\p{L}\p{M}\p{N} !#$%&'*+\-/=?^_`{|}~]+$/u;

/**
 * A mailbox as a header writes it: `Name <address>`, the name quoted when it holds a comma, a dot
 * or a quote, so `parseEmailMailbox` reads back the same name and address; a bare address alone.
 */
export function formatEmailMailbox(mailbox: EmailMailbox) {
  if (!mailbox.name) return mailbox.address;
  const name = UNQUOTED_NAME.test(mailbox.name)
    ? mailbox.name
    : `"${mailbox.name.replaceAll(/["\\]/gu, (character) => `\\${character}`)}"`;
  return `${name} <${mailbox.address}>`;
}

function problemText(value: string, problem: string) {
  return `"${value}" is not one email recipient: ${problem}.`;
}

/**
 * One RFC 5322 mailbox, `Juniper Court <accounts@junipercourt.com>` or a bare address, read by
 * nodemailer's address parser. That parser repairs what it cannot read, so its result is checked
 * against the text: one mailbox, its address where the text names it, and a display name that
 * cannot pass for another address or decode into another name. Throws with the reason otherwise.
 */
export function parseEmailMailbox(value: string): EmailMailbox {
  const mailbox = readMailbox(value);
  if ("problem" in mailbox) throw new Error(problemText(value, mailbox.problem));
  return mailbox;
}

/** The mailbox, or undefined when `value` is not exactly one well-formed recipient. */
export function safeParseEmailMailbox(value: string): EmailMailbox | undefined {
  const mailbox = readMailbox(value);
  return "problem" in mailbox ? undefined : mailbox;
}

/** A recipient's identity: its bare address, lower-cased; the display name never counts. */
export function emailMailboxIdentity(mailbox: EmailMailbox) {
  return mailbox.address.toLowerCase();
}

/** A recipient field entry: one mailbox, with or without a display name, kept as written. */
export const emailMailboxSchema = z
  .string()
  .max(EMAIL_DISPLAY_NAME_MAX_LENGTH + 300)
  .superRefine((value, context) => {
    const mailbox = readMailbox(value);
    if ("problem" in mailbox)
      context.addIssue({ code: "custom", message: problemText(value, mailbox.problem) });
  });
