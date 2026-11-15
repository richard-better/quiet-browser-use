import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import {
  QUIET_CONTRACT_VERSION,
  QUIET_MINIMUM_CLIENT_CONTRACT,
  quietAttachmentSchema,
  quietClientCapabilityStateSchema,
  quietClientReplicaOwnerStateSchema,
  quietClientRunSchema,
  quietClientScheduleSchema,
  quietSyncEventSchema,
  quietConnectOfferSchema,
  quietIdeaSchema,
  quietClientTodoSchema,
  quietClientResponsibilitySchema,
  quietRuleSuggestionSchema,
  quietClientSkillProposalSchema,
} from "./public";
import {
  quietClientApprovalSchema,
  quietClientMessageSchema,
  quietClientThreadSchema,
} from "./snapshot";
import { quietClientCommandReceiptSchema } from "../replication/replication";

/**
 * Everything a client parses off the wire while it syncs. A node in these schemas that rejects
 * values it does not know (a strict object, an enum without the lenient fallback, a union keyed
 * by a tag) breaks every client build that predates a runtime adding to it.
 */
const CLIENT_WIRE_SCHEMAS = {
  thread: quietClientThreadSchema,
  message: quietClientMessageSchema,
  run: quietClientRunSchema,
  approval: quietClientApprovalSchema,
  connectOffer: quietConnectOfferSchema,
  schedule: quietClientScheduleSchema,
  attachment: quietAttachmentSchema,
  capability: quietClientCapabilityStateSchema,
  idea: quietIdeaSchema,
  todo: quietClientTodoSchema,
  responsibility: quietClientResponsibilitySchema,
  ruleSuggestion: quietRuleSuggestionSchema,
  skillProposal: quietClientSkillProposalSchema,
  syncEvent: quietSyncEventSchema,
  ownerState: quietClientReplicaOwnerStateSchema,
  receipt: quietClientCommandReceiptSchema,
} satisfies Record<string, z.ZodType>;

const BASELINE_URL = new URL("./client-tolerance.baseline.json", import.meta.url);
const baselineSchema = z.object({
  /** The minimum client contract when the baseline was recorded. */
  minimumClientContract: z.number().int().positive(),
  /** Every closed node, by path, with the members or fields a client accepts there. */
  closed: z.record(z.string(), z.string()),
});

/** The parts of a JSON Schema, as zod writes one for what it accepts, that the audit reads. */
type JsonSchemaNode = {
  $ref?: string;
  enum?: z.core.util.JSONType[];
  const?: z.core.util.JSONType;
  properties?: Record<string, JsonSchemaNode>;
  additionalProperties?: boolean | JsonSchemaNode;
  items?: JsonSchemaNode;
  oneOf?: JsonSchemaNode[];
  anyOf?: JsonSchemaNode[];
  allOf?: JsonSchemaNode[];
  type?: string;
};
const jsonSchemaNodeSchema: z.ZodType<JsonSchemaNode> = z.lazy(() =>
  z.object({
    $ref: z.string().optional(),
    enum: z.array(z.json()).optional(),
    const: z.json().optional(),
    properties: z.record(z.string(), jsonSchemaNodeSchema).optional(),
    additionalProperties: z.union([z.boolean(), jsonSchemaNodeSchema]).optional(),
    items: jsonSchemaNodeSchema.optional(),
    oneOf: z.array(jsonSchemaNodeSchema).optional(),
    anyOf: z.array(jsonSchemaNodeSchema).optional(),
    allOf: z.array(jsonSchemaNodeSchema).optional(),
    type: z.string().optional(),
  }),
);
const jsonSchemaDocumentSchema = z.object({
  $defs: z.record(z.string(), jsonSchemaNodeSchema).optional(),
});

/** The property every option of a union fixes to a constant, if there is one. */
function unionTag(options: JsonSchemaNode[]) {
  const [first] = options;
  return Object.keys(first?.properties ?? {}).find((name) =>
    options.every((option) => option.properties?.[name]?.const !== undefined),
  );
}

/**
 * Lists every node in `root` that rejects values it does not know, with what it accepts. It
 * reads zod's JSON Schema of what the client accepts, in which another root appears as a
 * reference and is audited under its own name.
 */
function closedNodes(name: string, root: z.ZodType, roots: Record<string, z.ZodType>) {
  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of Object.entries(roots)) registry.add(schema, { id });
  const document = z.toJSONSchema(root, {
    io: "input",
    metadata: registry,
    unrepresentable: "any",
  });
  const definitions = jsonSchemaDocumentSchema.parse(document).$defs ?? {};
  const closed: Record<string, string> = {};
  const visit = (node: JsonSchemaNode, path: string, followed: ReadonlySet<string>) => {
    if (node.$ref) {
      const target = node.$ref.replace("#/$defs/", "");
      // A reference to another root is audited there, and z.json() refers to itself.
      if ((target !== name && target in roots) || followed.has(target)) return;
      const definition = definitions[target];
      if (definition) visit(definition, path, new Set(followed).add(target));
      return;
    }
    if (node.enum) closed[path] = `enum ${node.enum.map(String).join("|")}`;
    if (node.properties) {
      if (node.additionalProperties === false)
        closed[path] = `strict ${Object.keys(node.properties).sort().join(",")}`;
      for (const [key, value] of Object.entries(node.properties))
        visit(value, `${path}.${key}`, followed);
    }
    if (node.additionalProperties instanceof Object)
      visit(node.additionalProperties, `${path}{}`, followed);
    if (node.items) visit(node.items, `${path}[]`, followed);
    for (const part of node.allOf ?? []) visit(part, path, followed);
    const options = (node.oneOf ?? node.anyOf ?? []).filter(({ type }) => type !== "null");
    const tag = options.length > 1 ? unionTag(options) : undefined;
    if (tag) {
      const values = options.map((option) => String(option.properties?.[tag]?.const));
      closed[path] = `union(${tag}) ${values.join("|")}`;
      options.forEach((option, index) => visit(option, `${path}<${values[index]}>`, followed));
    } else if (options.length === 1 && options[0]) visit(options[0], path, followed);
    else options.forEach((option, index) => visit(option, `${path}|${index}`, followed));
  };
  visit(jsonSchemaNodeSchema.parse(document), name, new Set());
  return closed;
}

/** The members or fields a closed node accepts, from its description. */
function accepted(description: string) {
  return new Set(description.slice(description.indexOf(" ") + 1).split(/[|,]/u));
}

test("client wire schemas only reject what older clients already could not read", () => {
  const current: Record<string, string> = {};
  for (const [name, schema] of Object.entries(CLIENT_WIRE_SCHEMAS))
    Object.assign(current, closedNodes(name, schema, CLIENT_WIRE_SCHEMAS));
  const sorted = Object.fromEntries(
    Object.entries(current).sort(([left], [right]) => left.localeCompare(right)),
  );

  if (process.env.QUIET_UPDATE_CLIENT_TOLERANCE_BASELINE === "1") {
    const baseline = {
      minimumClientContract: QUIET_MINIMUM_CLIENT_CONTRACT,
      closed: sorted,
    };
    writeFileSync(BASELINE_URL, `${JSON.stringify(baseline, null, 2)}\n`);
    return;
  }

  const baseline = baselineSchema.parse(JSON.parse(readFileSync(BASELINE_URL, "utf8")));
  const breaking: string[] = [];
  const unrecorded: string[] = [];
  for (const [path, description] of Object.entries(sorted)) {
    const recorded = baseline.closed[path];
    if (recorded === undefined) unrecorded.push(`${path}: ${description}`);
    else if (recorded !== description) {
      const before = accepted(recorded);
      const added = [...accepted(description)].filter((member) => !before.has(member));
      if (added.length > 0 && recorded.split(" ")[0] === description.split(" ")[0])
        breaking.push(`${path}: adds ${added.join(", ")}`);
      else unrecorded.push(`${path}: ${recorded} -> ${description}`);
    }
  }
  const stale = Object.keys(baseline.closed).filter((path) => !(path in sorted));
  const contractRaised = QUIET_MINIMUM_CLIENT_CONTRACT > baseline.minimumClientContract;

  const update =
    "Then run `QUIET_UPDATE_CLIENT_TOLERANCE_BASELINE=1 bun test src/protocol/client-tolerance.test.ts` in packages/contract.";
  expect(
    contractRaised ? [] : breaking,
    `A runtime that sends these breaks every client older than this change. Make the client ` +
      `field tolerant (lenientEnum, a non-strict object, records read one at a time), or raise ` +
      `QUIET_CONTRACT_VERSION and QUIET_MINIMUM_CLIENT_CONTRACT (now ${QUIET_CONTRACT_VERSION} ` +
      `and ${QUIET_MINIMUM_CLIENT_CONTRACT}) so older clients ask for an update. ${update}`,
  ).toEqual([]);
  expect(
    [...unrecorded, ...(contractRaised ? breaking : [])],
    `These client fields reject values they do not know, so a runtime can never extend them ` +
      `without breaking older clients. Prefer a tolerant schema; if the field is truly closed, ` +
      `record it. ${update}`,
  ).toEqual([]);
  expect(stale, `These recorded closed fields are gone or tolerant now. ${update}`).toEqual([]);
  expect(baseline.minimumClientContract, `The minimum client contract changed. ${update}`).toBe(
    QUIET_MINIMUM_CLIENT_CONTRACT,
  );
});

test("the audit sees closed enums, strict objects and tagged unions, and skips tolerant fields", () => {
  const nested = z.object({ id: z.string() }).strict();
  const record = z.object({
    lenient: z.string().transform((value) => value),
    status: z.enum(["done", "failed"]),
    note: z.enum(["kept"]).nullable().optional(),
    detail: nested,
    other: nested,
    data: z.json(),
    card: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("email") }),
      z.object({ kind: z.literal("event") }),
    ]),
  });
  expect(closedNodes("record", record, { record, nested })).toEqual({
    "record.status": "enum done|failed",
    "record.note": "enum kept",
    "record.card": "union(kind) email|event",
  });
  expect(closedNodes("nested", nested, { record, nested })).toEqual({
    nested: "strict id",
  });
});
