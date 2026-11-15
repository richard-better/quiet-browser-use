import {
  ACTION_STEPS,
  createParser,
  mergeStatements,
  parseExpression,
  split,
  tokenize,
  type ASTNode,
} from "@openuidev/lang-core";
import { flightExtraKinds, flightTones, maxFlightExtras, maxFlightLegs } from "./flight";
import { mapCoordinateProblem, mapPlaceTones, maxMapPlaces } from "./map";
import { getQuietSchemaLibrary } from "./library";
import { entityDetailKeys, primitivePropNames, quietPrimitives } from "./primitives";
import {
  activeProgressStates,
  maxProgressEvents,
  maxProgressStages,
  progressStates,
} from "./progress";
import { maxTimelineDays, maxTimelineItemsPerDay, timelineItemProblem } from "./timeline";

export type UiLimits = {
  readonly maxSourceBytes: number;
  readonly maxStatements: number;
  readonly maxDepth: number;
  readonly maxCollectionItems: number;
  /** Applies to the persisted `$variable` state; the runtime enforces it when saving. */
  readonly maxStateBytes: number;
};

const defaultUiLimits: UiLimits = {
  maxSourceBytes: 64 * 1024,
  maxStatements: 256,
  maxDepth: 32,
  maxCollectionItems: 1000,
  maxStateBytes: 64 * 1024,
};

/** The one tool name a `Mutation` calls. The batch items name the real tools. */
export const uiBatchTool = "quiet_ui_apply";

/** Most items one batch write may hold. */
export const maxBatchItems = 100;

/** Smallest Query refresh interval, in seconds. */
const minQueryRefreshSeconds = 30;

export type UiDiagnostic = {
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly statementId?: string;
};

export type UiStatement = {
  readonly id: string;
  readonly kind: "value" | "state" | "query" | "mutation";
  /** The statement text as stored. A removed statement is stored as `id = null`. */
  readonly source: string;
};

export type UiVariableValue = string | number | boolean | null | readonly string[];

export type UiVariable = {
  /** Includes the `$`, as the renderer keys state. */
  readonly name: string;
  readonly default: UiVariableValue;
  /** False when the program uses the variable without declaring it. */
  readonly declared: boolean;
};

export type UiBinding = {
  readonly statementId: string;
  readonly kind: "query" | "mutation";
  readonly toolName: string;
};

export type UiProgram = {
  /** `invalid` when no renderable root remains. */
  readonly status: "ready" | "invalid";
  /** The sanitized source. Empty when the input was rejected outright. */
  readonly source: string;
  readonly diagnostics: readonly UiDiagnostic[];
  readonly statements: readonly UiStatement[];
  readonly variables: readonly UiVariable[];
  readonly bindings: readonly UiBinding[];
};

export type ValidateUiProgramOptions = {
  /** The tools a batch item may call. The runtime decides which tools are eligible. */
  readonly allowedMutationTools: Iterable<string>;
  /** Allows `Mutation` and the Buttons that run one. Off by default: display blocks only. */
  readonly writes?: boolean;
  /** Allows `Query`. Off by default. */
  readonly queries?: boolean;
  readonly limits?: Partial<UiLimits>;
};

const identifier = /^[a-z_][A-Za-z0-9_]*$/;
const callHead =
  /^(\s*[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:Query|Mutation)\s*\(\s*)"((?:[^"\\\n]|\\.)*)"/;
// Quiet's persisted language admits these OpenUI expressions independently of upstream exports.
const expressionBuiltinNames: ReadonlySet<string> = new Set([
  "Count",
  "First",
  "Last",
  "Sum",
  "Avg",
  "Min",
  "Max",
  "Sort",
  "Filter",
  "Round",
  "Abs",
  "Floor",
  "Ceil",
  "Each",
]);
const actionStepNames: ReadonlySet<string> = new Set(Object.keys(ACTION_STEPS));
const isoDate = /^(\d{4})-(\d{2})-(\d{2})(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/;
const httpsUrl = /^https:\/\/[^\s]+$/i;

/**
 * The tools a `Query` may call: pure reads of the owner's own data. A static list, so validation
 * gives the same answer everywhere. Anything else is not a valid Query.
 */
export const uiQueryTools: readonly string[] = [
  "user_email_search",
  "user_email_read",
  "user_email_thread",
  "user_calendar_calendars",
  "user_calendar_query",
  "memory_read",
  "document_read",
  "recall",
  "recall_open",
  "skills_list",
];
const queryToolSet: ReadonlySet<string> = new Set(uiQueryTools);

function isIsoDate(text: string): boolean {
  const match = isoDate.exec(text);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

type Chunk = { readonly text: string; readonly complete: boolean };

/** Splits source into statements the way the parser does: strip comments, break at depth-0 newlines. */
export function splitStatements(source: string): Chunk[] {
  const chunks: Chunk[] = [];
  let current = "";
  let depth = 0;
  let quote: string | undefined;
  const flush = (complete: boolean) => {
    if (current.trim() !== "") chunks.push({ text: current.trim(), complete });
    current = "";
  };
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] ?? "";
    if (quote) {
      current += char;
      if (char === "\\" && index + 1 < source.length) {
        current += source[index + 1] ?? "";
        index += 1;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === "#" || (char === "/" && source[index + 1] === "/")) {
      while (index + 1 < source.length && source[index + 1] !== "\n") index += 1;
    } else if (char === "(" || char === "[" || char === "{") {
      depth += 1;
      current += char;
    } else if (char === ")" || char === "]" || char === "}") {
      depth = Math.max(0, depth - 1);
      current += char;
    } else if (char === "\n" && depth === 0) {
      flush(true);
    } else {
      current += char;
    }
  }
  flush(!quote && depth === 0);
  return chunks;
}

type Parsed = {
  id: string;
  kind: UiStatement["kind"];
  text: string;
  /** Right-hand side. */
  expr: ASTNode;
  /** A removed statement, stored as `id = null`. */
  removed: boolean;
};

type Checked = {
  errors: string[];
  /** Optional props that were dropped. The node was changed in place, so its text must be rewritten. */
  warnings: string[];
  refs: Set<string>;
  undeclared: Set<string>;
  stateUses: Set<string>;
  toolName?: string;
};

function isNullStatement(id: string): Parsed {
  return { id, kind: "value", text: `${id} = null`, expr: { k: "Null" }, removed: true };
}

function parseChunk(chunk: Chunk, diagnostics: UiDiagnostic[]): Parsed | undefined {
  const idMatch = /^\s*(\$?[A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(chunk.text);
  const hintId = idMatch?.[1];
  if (!chunk.complete) {
    diagnostics.push({
      severity: "error",
      message: "The statement is unfinished (unclosed string or bracket).",
      statementId: hintId,
    });
    return hintId && !hintId.startsWith("$") ? isNullStatement(hintId) : undefined;
  }
  try {
    const statements = split(tokenize(chunk.text));
    const statement = statements[0];
    if (statements.length !== 1 || !statement) throw new Error("not a single statement");
    const expr = parseExpression(statement.tokens);
    const id = statement.id;
    let kind: UiStatement["kind"] = "value";
    if (id.startsWith("$")) kind = "state";
    else if (expr.k === "Comp" && expr.name === "Query") kind = "query";
    else if (expr.k === "Comp" && expr.name === "Mutation") kind = "mutation";
    return { id, kind, text: chunk.text, expr, removed: false };
  } catch {
    diagnostics.push({
      severity: "error",
      message: "The statement could not be parsed. Write `name = Expression`.",
      statementId: hintId,
    });
    return hintId && !hintId.startsWith("$") ? isNullStatement(hintId) : undefined;
  }
}

type CheckContext = {
  kinds: ReadonlyMap<string, UiStatement["kind"]>;
  exprs: ReadonlyMap<string, ASTNode>;
  limits: UiLimits;
  mutationTools: ReadonlySet<string>;
  writes: boolean;
  queries: boolean;
};

const plainKey = /^[A-Za-z_][A-Za-z0-9_]*$/;

function printString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
}

/** Writes an expression back as openui-lang, for a statement whose optional props were dropped. */
export function printNode(node: ASTNode): string {
  switch (node.k) {
    case "Comp": {
      const at = expressionBuiltinNames.has(node.name) || actionStepNames.has(node.name);
      return `${at ? "@" : ""}${node.name}(${node.args.map(printNode).join(", ")})`;
    }
    case "Str":
      return printString(node.v);
    case "Num":
      return String(node.v);
    case "Bool":
      return node.v ? "true" : "false";
    case "Null":
      return "null";
    case "Arr":
      return `[${node.els.map(printNode).join(", ")}]`;
    case "Obj":
      return `{${node.entries
        .map(
          ([key, value]) => `${plainKey.test(key) ? key : printString(key)}: ${printNode(value)}`,
        )
        .join(", ")}}`;
    case "Ref":
    case "Ph":
    case "StateRef":
    case "RuntimeRef":
      return node.n;
    case "BinOp":
      return `(${printNode(node.left)} ${node.op} ${printNode(node.right)})`;
    case "UnaryOp":
      return `${node.op}${printNode(node.operand)}`;
    case "Ternary":
      return `(${printNode(node.cond)} ? ${printNode(node.then)} : ${printNode(node.else)})`;
    case "Member":
      return `${printNode(node.obj)}.${node.field}`;
    case "Index":
      return `${printNode(node.obj)}[${printNode(node.index)}]`;
    case "Assign":
      return `${node.target} = ${printNode(node.value)}`;
  }
}

function check(statement: Parsed, context: CheckContext): Checked {
  const result: Checked = {
    errors: [],
    warnings: [],
    refs: new Set(),
    undeclared: new Set(),
    stateUses: new Set(),
  };
  const { limits } = context;
  const fail = (message: string) => result.errors.push(message);

  const isActionRef = (node: ASTNode): boolean => {
    if (node.k === "Comp") return node.name === "Action";
    if (node.k !== "Ref") return false;
    const target = context.exprs.get(node.n);
    return target?.k === "Comp" && target.name === "Action";
  };

  const checkNodeItem = (node: ASTNode, locals: ReadonlySet<string>, depth: number): void => {
    switch (node.k) {
      case "Comp":
        if (node.name === "Each") {
          inspect(node, locals, depth);
          const template = node.args[2];
          if (template)
            checkNodeItem(template, new Set([...locals, argString(node.args[1])]), depth);
        } else if (node.name in primitiveByName) {
          inspect(node, locals, depth);
        } else {
          fail(`${node.name} cannot be used as a child.`);
        }
        return;
      case "Ref": {
        inspect(node, locals, depth);
        const kind = context.kinds.get(node.n);
        if (kind === "query" || kind === "mutation" || kind === "state") {
          fail(`${node.n} is data, not a component. Use its fields inside a component.`);
        }
        return;
      }
      case "Ternary":
        inspect(node.cond, locals, depth + 1);
        checkNodeItem(node.then, locals, depth + 1);
        checkNodeItem(node.else, locals, depth + 1);
        return;
      case "Null":
      case "Str":
      case "Num":
        return;
      default:
        fail("A child must be a component, a reference to one, or null.");
    }
  };

  const checkNodeList = (node: ASTNode, locals: ReadonlySet<string>, depth: number): void => {
    switch (node.k) {
      case "Arr":
        inspect(node, locals, depth);
        for (const item of node.els) checkNodeItem(item, locals, depth + 1);
        return;
      case "Comp":
        if (node.name === "Each") {
          checkNodeItem(node, locals, depth);
          return;
        }
        fail("Children must be an array such as [a, b].");
        return;
      case "Ternary":
        inspect(node.cond, locals, depth + 1);
        checkNodeList(node.then, locals, depth + 1);
        checkNodeList(node.else, locals, depth + 1);
        return;
      case "Ref":
        inspect(node, locals, depth);
        return;
      case "Null":
        return;
      default:
        fail("Children must be an array such as [a, b].");
    }
  };

  const checkPrimitive = (
    node: Extract<ASTNode, { k: "Comp" }>,
    locals: ReadonlySet<string>,
    depth: number,
  ): void => {
    const primitive = primitiveByName[node.name];
    if (!primitive) return;
    const names = primitivePropNames(node.name);
    if (node.name === "Entity") repairEntity(node, names);
    if (node.name === "Link" && dropBadLink(node)) return;
    if (node.name === "Flight") repairFlightLink(node, names);
    if (node.name === "Map") repairMapUrls(node, names);
    if (node.args.length > names.length) {
      fail(`${node.name} takes at most ${names.length} arguments, got ${node.args.length}.`);
    }
    node.args.forEach((arg, position) => {
      const prop = names[position];
      if (prop === undefined) return;
      // An optional action or selection can be skipped with null.
      if (arg.k === "Null" && (prop === "action" || prop === "selected")) return;
      const slots: {
        nodeProps: readonly string[];
        actionProps: readonly string[];
        bindingProps: readonly string[];
      } = primitive.slots;
      if (slots.nodeProps.includes(prop)) {
        checkNodeList(arg, locals, depth + 1);
      } else if (slots.actionProps.includes(prop)) {
        if (!isActionRef(arg))
          fail(`${node.name} ${prop} must be Action([...]) or a reference to one.`);
        inspect(arg, locals, depth + 1);
      } else if (slots.bindingProps.includes(prop)) {
        if (arg.k !== "StateRef") {
          fail(
            `${node.name} ${prop} must be a $variable, for example $${node.name.toLowerCase()}.`,
          );
        }
        inspect(arg, locals, depth + 1);
      } else {
        inspect(arg, locals, depth + 1);
      }
    });
    const arg = (prop: string): ASTNode | undefined => {
      const value = node.args[names.indexOf(prop)];
      return value && value.k !== "Null" ? value : undefined;
    };
    switch (node.name) {
      case "Table":
        checkTable(arg);
        break;
      case "Input":
        checkInput(arg);
        break;
      case "Button":
        checkButton(arg);
        break;
      case "Chart":
        checkChart(arg);
        break;
      case "Timeline":
        checkTimeline(arg);
        break;
      case "Progress":
        checkProgress(arg);
        break;
      case "Flight":
        checkFlight(arg);
        break;
      case "Map":
        checkMap(arg);
        break;
      case "Source":
        checkSource(arg("reference"));
        break;
      default:
        break;
    }
  };

  type ArgOf = (prop: string) => ASTNode | undefined;

  const stateDefault = (node: ASTNode | undefined): ASTNode | undefined =>
    node?.k === "StateRef" ? context.exprs.get(node.n) : undefined;

  const checkTable = (arg: ArgOf): void => {
    const rowKeyArg = arg("rowKey");
    if (rowKeyArg && rowKeyArg.k !== "Str") {
      fail('Table rowKey must be a literal column key such as "id".');
      return;
    }
    const rowKey = rowKeyArg?.k === "Str" ? rowKeyArg.v : "id";
    const selected = arg("selected");
    const readOnly = arg("readOnlyKeys");
    const rows = arg("rows");
    let keys: string[] | undefined;
    if (rows?.k === "Arr" && rows.els.every((row) => row.k === "Obj")) {
      const found: string[] = [];
      let complete = true;
      for (const row of rows.els) {
        const value =
          row.k === "Obj" ? row.entries.find(([name]) => name === rowKey)?.[1] : undefined;
        if (value?.k === "Str" || value?.k === "Num") found.push(String(value.v));
        else complete = false;
      }
      if (new Set(found).size !== found.length) {
        fail(`Table rows must have unique ${rowKey} values.`);
      }
      if (complete) keys = found;
      else if (selected || readOnly) {
        fail(`Every row of a Table with selected or readOnlyKeys needs a ${rowKey} value.`);
      }
    }
    const known = keys ? new Set(keys) : undefined;
    const picked = stateDefault(selected);
    if (known && picked?.k === "Arr") {
      for (const item of picked.els) {
        if (item.k === "Str" && !known.has(item.v)) {
          fail(`The selected row "${item.v}" is not a ${rowKey} of any row.`);
        }
      }
    }
    if (known && readOnly?.k === "Arr") {
      for (const item of readOnly.els) {
        if (item.k === "Str" && !known.has(item.v)) {
          fail(`readOnlyKeys names "${item.v}", which is not a ${rowKey} of any row.`);
        }
      }
    }
  };

  const checkInput = (arg: ArgOf): void => {
    const kindArg = arg("kind");
    let kind: string | undefined;
    if (kindArg?.k === "Str") kind = kindArg.v;
    else if (!kindArg) kind = "text";
    const initial = stateDefault(arg("value"));
    if (kind === "multiselect") {
      if (initial && initial.k !== "Arr" && initial.k !== "Null") {
        fail("A multiselect Input needs a $variable that starts as a list, such as [].");
      }
    } else if (initial?.k === "Arr") {
      fail("Only a multiselect Input can use a $variable that holds a list.");
    }
    if (kind !== "select" && kind !== "multiselect") return;
    const options = arg("options");
    if (!options) {
      fail(`A ${kind} Input needs options.`);
      return;
    }
    if (options.k !== "Arr") return;
    const values = new Set<string>();
    for (const option of options.els) {
      const value =
        option.k === "Obj" ? option.entries.find(([name]) => name === "value")?.[1] : undefined;
      if (value?.k === "Str") values.add(value.v);
      else return;
    }
    if (kind === "select" && initial?.k === "Str" && initial.v !== "" && !values.has(initial.v)) {
      fail(`The select starts at "${initial.v}", which is not one of its options.`);
    }
    if (kind === "multiselect" && initial?.k === "Arr") {
      for (const item of initial.els) {
        if (item.k === "Str" && !values.has(item.v)) {
          fail(`The multiselect starts with "${item.v}", which is not one of its options.`);
        }
      }
    }
  };

  const checkButton = (arg: ArgOf): void => {
    const action = arg("action");
    const copyText = arg("copyText");
    const compose = arg("compose");
    const completes = arg("completesBlock");
    const given = [action, copyText, compose].filter((value) => value !== undefined).length;
    if (given !== 1) fail("A Button needs exactly one of action, copyText or compose.");
    if (compose) {
      const names = compose.k === "Obj" ? compose.entries.map(([name]) => name).sort() : [];
      if (names.join(",") !== "body,subject,to") {
        fail(
          'compose is an object with to, subject and body: {to: "a@b.c", subject: "Hi", body: "..."}.',
        );
      }
    }
    if (!completes) return;
    if (completes.k !== "Bool") {
      fail("completesBlock must be true or false.");
    } else if (completes.v && countMutationRuns(action) !== 1) {
      fail("completesBlock needs an action that runs exactly one Mutation.");
    }
  };

  const countMutationRuns = (action: ASTNode | undefined): number => {
    const resolved = action?.k === "Ref" ? context.exprs.get(action.n) : action;
    const steps =
      resolved?.k === "Comp" && resolved.name === "Action" ? resolved.args[0] : undefined;
    if (steps?.k !== "Arr") return 0;
    return steps.els.filter((step) => {
      const target = step.k === "Comp" && step.name === "Run" ? step.args[0] : undefined;
      return target?.k === "Ref" && context.kinds.get(target.n) === "mutation";
    }).length;
  };

  const checkChart = (arg: ArgOf): void => {
    const highlight = arg("highlight");
    if (!highlight) return;
    const entry = (name: string) =>
      highlight.k === "Obj" ? highlight.entries.find(([key]) => key === name)?.[1] : undefined;
    const category = entry("category");
    const series = entry("series");
    if (highlight.k !== "Obj" || category?.k !== "Str" || series?.k !== "Str") {
      fail('highlight is {category: "Mon", series: "Sales"} with literal text.');
      return;
    }
    const categories = arg("categories");
    if (categories?.k === "Arr" && categories.els.every((item) => item.k === "Str")) {
      if (!categories.els.some((item) => item.k === "Str" && item.v === category.v)) {
        fail(`highlight names the category "${category.v}", which the chart does not have.`);
      }
    }
    const list = arg("series");
    if (list?.k === "Arr" && list.els.every((item) => item.k === "Obj")) {
      const names = list.els.map((item) =>
        item.k === "Obj" ? item.entries.find(([key]) => key === "name")?.[1] : undefined,
      );
      if (
        names.every((name) => name?.k === "Str") &&
        !names.some((name) => name?.k === "Str" && name.v === series.v)
      ) {
        fail(`highlight names the series "${series.v}", which the chart does not have.`);
      }
    }
  };

  /**
   * Drops what is wrong with an Entity's optional props and keeps the card: the prop is replaced
   * by null (or removed from its object) and a warning says what was lost. Only the title is
   * required, and a model-written card is worth showing without its extras.
   */
  const repairEntity = (node: Extract<ASTNode, { k: "Comp" }>, names: readonly string[]): void => {
    const warn = (message: string) => result.warnings.push(message);
    if (node.args.length > names.length) {
      warn(`Entity takes at most ${names.length} arguments. The extra ones were dropped.`);
      node.args.length = names.length;
    }
    const drop = (prop: string, message: string) => {
      node.args[names.indexOf(prop)] = { k: "Null" };
      warn(message);
    };
    const prop = (name: string): ASTNode | undefined => {
      const value = node.args[names.indexOf(name)];
      return value && value.k !== "Null" ? value : undefined;
    };
    const unlessHttps = (value: ASTNode | undefined) =>
      value !== undefined && (value.k !== "Str" || !httpsUrl.test(value.v));

    if (unlessHttps(prop("url"))) {
      drop(
        "url",
        'Entity url was dropped: it must be a literal https address such as "https://example.com".',
      );
    }

    const source = prop("source");
    if (source && source.k !== "Obj") {
      drop(
        "source",
        'Entity source was dropped: it is an object such as {label: "Shop", url: "https://example.com"}.',
      );
    } else if (source) {
      const index = source.entries.findIndex(([key]) => key === "url");
      if (index >= 0 && unlessHttps(source.entries[index]?.[1])) {
        source.entries.splice(index, 1);
        warn("Entity source url was dropped: it must be a literal https address.");
      }
    }

    const facts = prop("facts");
    if (facts && facts.k !== "Arr") {
      drop(
        "facts",
        'Entity facts was dropped: it is an array such as [{text: "UK plug", tone: "negative"}].',
      );
    } else if (facts && facts.els.length > 3) {
      drop("facts", "Entity facts was dropped: an Entity has at most 3 facts.");
    }

    const details = prop("details");
    if (details && details.k !== "Obj") {
      drop(
        "details",
        'Entity details was dropped: it is an object such as {badge: {text: "Best deal"}, ask: "More like this"}.',
      );
    } else if (details) {
      const removeEntry = (key: string, message: string) => {
        details.entries = details.entries.filter(([name]) => name !== key);
        warn(message);
      };
      for (const [key, value] of details.entries) {
        if (!entityDetailKeys.includes(key)) {
          removeEntry(
            key,
            `Entity details ${key} is not a field and was dropped. Fields: ${entityDetailKeys.join(", ")}.`,
          );
        } else if (key === "image" && value.k !== "Null" && unlessHttps(value)) {
          removeEntry(key, "Entity image was dropped: it must be a literal https address.");
        } else if (key === "ask" && value.k !== "Null" && value.k !== "Str") {
          removeEntry(key, "Entity ask was dropped: it must be literal text.");
        } else if (
          key === "date" &&
          value.k !== "Null" &&
          (value.k !== "Str" || !isIsoDate(value.v))
        ) {
          removeEntry(
            key,
            'Entity date was dropped: it must be literal ISO date text such as "2026-10-09".',
          );
        }
      }
    }
  };

  /**
   * A Link without a literal https address is dropped, not the block around it: the node becomes
   * null in place and a warning says why. Returns whether it was dropped.
   */
  const dropBadLink = (node: Extract<ASTNode, { k: "Comp" }>): boolean => {
    const url = node.args[1];
    if (url?.k === "Str" && httpsUrl.test(url.v)) return false;
    Object.assign(node, { k: "Null" });
    result.warnings.push(
      'Link was dropped: its url must be a literal https address such as "https://example.com".',
    );
    return true;
  };

  /** A Flight keeps its card when its link has no literal https address; the link is dropped. */
  const repairFlightLink = (
    node: Extract<ASTNode, { k: "Comp" }>,
    names: readonly string[],
  ): void => {
    const index = names.indexOf("link");
    const link = node.args[index];
    if (!link || link.k === "Null") return;
    const url = link.k === "Obj" ? link.entries.find(([key]) => key === "url")?.[1] : undefined;
    if (url?.k === "Str" && httpsUrl.test(url.v)) return;
    node.args[index] = { k: "Null" };
    result.warnings.push(
      'Flight link was dropped: it is {label, url} with a literal https address such as "https://example.com".',
    );
  };

  /** Checks the literal legs and extras of a Flight. Computed ones are checked at render time. */
  const checkFlight = (arg: ArgOf): void => {
    const field = (node: ASTNode, key: string): ASTNode | undefined =>
      node.k === "Obj" ? node.entries.find(([name]) => name === key)?.[1] : undefined;
    const checkEnum = (value: ASTNode | undefined, where: string, allowed: readonly string[]) => {
      if (value?.k === "Str" && !allowed.includes(value.v)) {
        fail(`${where} "${value.v}" must be one of ${allowed.join(", ")}.`);
      }
    };
    const legs = arg("legs");
    if (legs?.k === "Arr") {
      if (legs.els.length === 0) fail("A Flight needs at least one leg.");
      if (legs.els.length > maxFlightLegs) {
        fail(`A Flight shows at most ${maxFlightLegs} legs, got ${legs.els.length}.`);
      }
      legs.els.forEach((leg, index) => {
        checkEnum(field(leg, "durationTone"), `Flight leg ${index + 1} durationTone`, flightTones);
      });
    }
    const extras = arg("extras");
    if (extras?.k === "Arr") {
      if (extras.els.length > maxFlightExtras) {
        fail(`A Flight shows at most ${maxFlightExtras} extras, got ${extras.els.length}.`);
      }
      extras.els.forEach((extra, index) => {
        checkEnum(field(extra, "kind"), `Flight extra ${index + 1} kind`, flightExtraKinds);
      });
    }
  };

  /** A Map keeps a place whose url is no literal https address; the url is dropped. */
  const repairMapUrls = (node: Extract<ASTNode, { k: "Comp" }>, names: readonly string[]): void => {
    const places = node.args[names.indexOf("places")];
    if (places?.k !== "Arr") return;
    places.els.forEach((place, index) => {
      if (place.k !== "Obj") return;
      const url = place.entries.find(([key]) => key === "url")?.[1];
      if (!url || url.k === "Null" || (url.k === "Str" && httpsUrl.test(url.v))) return;
      place.entries = place.entries.filter(([key]) => key !== "url");
      result.warnings.push(
        `Map place ${index + 1} url was dropped: it must be a literal https address such as "https://example.com".`,
      );
    });
  };

  const knownMapTones: ReadonlySet<string> = new Set(mapPlaceTones);
  /** Checks the literal places of a Map. Computed places are checked at render time. */
  const checkMap = (arg: ArgOf): void => {
    const places = arg("places");
    if (places?.k !== "Arr") return;
    if (places.els.length === 0) fail("A Map needs at least one place.");
    if (places.els.length > maxMapPlaces) {
      fail(`A Map shows at most ${maxMapPlaces} places, got ${places.els.length}.`);
    }
    const field = (node: ASTNode, key: string): ASTNode | undefined =>
      node.k === "Obj" ? node.entries.find(([name]) => name === key)?.[1] : undefined;
    /** A literal number, negative ones included; undefined for anything computed. */
    const literalNumber = (node: ASTNode | undefined): number | undefined => {
      if (node?.k === "Num") return node.v;
      if (node?.k === "UnaryOp" && node.op === "-" && node.operand.k === "Num")
        return -node.operand.v;
      return undefined;
    };
    places.els.forEach((place, index) => {
      const where = `Map place ${index + 1}`;
      if (place.k !== "Obj") return;
      const tone = field(place, "tone");
      if (tone?.k === "Str" && !knownMapTones.has(tone.v)) {
        fail(`${where} tone "${tone.v}" must be one of ${mapPlaceTones.join(", ")}.`);
      }
      const lat = field(place, "lat");
      const lon = field(place, "lon");
      if (lat === undefined || lon === undefined) {
        fail(`${where} needs lat and lon copied from a tool result.`);
        return;
      }
      if (lat.k === "Str" || lon.k === "Str") {
        fail(`${where} lat and lon are numbers such as 47.4979, not text.`);
        return;
      }
      const [latitude, longitude] = [literalNumber(lat), literalNumber(lon)];
      if (latitude === undefined || longitude === undefined) return;
      const problem = mapCoordinateProblem(latitude, longitude);
      if (problem) fail(`${where} ${problem}`);
    });
  };

  /** Checks the literal days and items of a Timeline. Computed days are checked at render time. */
  const checkTimeline = (arg: ArgOf): void => {
    const days = arg("days");
    if (days?.k !== "Arr") return;
    if (days.els.length > maxTimelineDays) {
      fail(`A Timeline shows at most ${maxTimelineDays} days, got ${days.els.length}.`);
    }
    const field = (node: ASTNode, key: string): ASTNode | undefined =>
      node.k === "Obj" ? node.entries.find(([name]) => name === key)?.[1] : undefined;
    days.els.forEach((day, index) => {
      const where = `Timeline day ${index + 1}`;
      if (day.k !== "Obj") return;
      const date = field(day, "date");
      if (date?.k === "Str" && !isIsoDate(date.v)) {
        fail(`${where} date must be ISO date text such as "2026-10-13".`);
      }
      const items = field(day, "items");
      if (items?.k !== "Arr") return;
      if (items.els.length > maxTimelineItemsPerDay) {
        fail(`${where} has ${items.els.length} items. At most ${maxTimelineItemsPerDay}.`);
      }
      for (const item of items.els) {
        if (item.k !== "Obj") continue;
        const start = field(item, "start");
        const end = field(item, "end");
        const kind = field(item, "kind");
        if (kind?.k === "Str" && !["busy", "pick", "option"].includes(kind.v)) {
          fail(`${where} kind "${kind.v}" must be busy, pick or option.`);
        }
        const ask = field(item, "ask");
        if (ask !== undefined && ask.k !== "Str" && ask.k !== "Null") {
          fail(`${where} ask must be literal text.`);
        }
        if (ask?.k === "Str" && kind?.k === "Str" && kind.v === "busy") {
          fail(`${where} busy item cannot have an ask; only a pick or an option acts.`);
        }
        if (start?.k !== "Str" || (end !== undefined && end.k !== "Str" && end.k !== "Null"))
          continue;
        const problem = timelineItemProblem({
          start: start.v,
          end: end?.k === "Str" ? end.v : undefined,
        });
        if (problem) fail(`${where} item: ${problem}`);
      }
    });
  };

  const knownProgressStates: ReadonlySet<string> = new Set(progressStates);
  const activeStates: ReadonlySet<string> = new Set(activeProgressStates);
  /** Checks the literal stages of a Progress. Computed stages are checked at render time. */
  const checkProgress = (arg: ArgOf): void => {
    const stages = arg("stages");
    if (stages?.k !== "Arr") return;
    if (stages.els.length === 0) fail("A Progress needs at least one stage.");
    if (stages.els.length > maxProgressStages) {
      fail(`A Progress shows at most ${maxProgressStages} stages, got ${stages.els.length}.`);
    }
    const field = (node: ASTNode, key: string): ASTNode | undefined =>
      node.k === "Obj" ? node.entries.find(([name]) => name === key)?.[1] : undefined;
    const states: string[] = [];
    stages.els.forEach((stage, index) => {
      const where = `Progress stage ${index + 1}`;
      const state = field(stage, "state");
      if (state?.k === "Str") {
        if (!knownProgressStates.has(state.v)) {
          fail(`${where} state "${state.v}" must be one of ${progressStates.join(", ")}.`);
        }
        states.push(state.v);
      }
      const events = field(stage, "events");
      if (events?.k === "Arr" && events.els.length > maxProgressEvents) {
        fail(`${where} has ${events.els.length} events. At most ${maxProgressEvents}.`);
      }
    });
    const active = states.filter((state) => activeStates.has(state));
    if (active.length > 1) {
      fail(
        `At most one Progress stage is current, waiting or blocked, got ${active.length}. Mark finished stages done and later ones upcoming.`,
      );
    }
  };

  const checkSource = (reference: ASTNode | undefined): void => {
    if (reference?.k !== "Str" || !reference.v.startsWith("query:")) return;
    const id = reference.v.slice("query:".length);
    if (context.kinds.get(id) === "query") result.refs.add(id);
    else fail(`Source("${reference.v}") must name a Query statement of this block.`);
  };

  const checkAction = (
    node: Extract<ASTNode, { k: "Comp" }>,
    locals: ReadonlySet<string>,
    depth: number,
  ): void => {
    const steps = node.args[0];
    if (node.args.length !== 1 || steps?.k !== "Arr") {
      fail("Action takes one array of steps: Action([@Run(m), @Reset($x)]).");
      return;
    }
    for (const step of steps.els) {
      if (step.k !== "Comp" || !actionStepNames.has(step.name)) {
        fail("An Action step must be @Run, @Set, @Reset, @ToAssistant or @OpenUrl.");
        continue;
      }
      switch (step.name) {
        case "Run": {
          const target = step.args[0];
          const kind = target?.k === "Ref" ? context.kinds.get(target.n) : undefined;
          if (kind === "mutation" && !context.writes) {
            fail("Writes are not available here: a Button cannot run a Mutation.");
          } else if (
            step.args.length !== 1 ||
            target?.k !== "Ref" ||
            (kind !== "query" && kind !== "mutation")
          ) {
            fail("@Run takes the name of a Query or Mutation statement.");
          } else {
            result.refs.add(target.n);
          }
          break;
        }
        case "Set":
          {
            const [target, value] = step.args;
            if (step.args.length !== 2 || target?.k !== "StateRef" || !value) {
              fail("@Set takes a $variable and a value: @Set($x, value).");
            } else {
              result.stateUses.add(target.n);
              inspect(value, locals, depth + 1);
            }
          }
          break;
        case "Reset":
          for (const target of step.args) {
            if (target.k === "StateRef") result.stateUses.add(target.n);
            else fail("@Reset takes $variables.");
          }
          break;
        case "OpenUrl": {
          const url = step.args[0];
          if (step.args.length !== 1 || url?.k !== "Str" || !httpsUrl.test(url.v)) {
            fail(
              '@OpenUrl takes one literal https address, such as @OpenUrl("https://example.com").',
            );
          }
          break;
        }
        case "ToAssistant": {
          const text = step.args[0];
          if (step.args.length !== 1 || text?.k !== "Str") {
            fail("@ToAssistant takes one literal text.");
          }
          break;
        }
        default:
          for (const arg of step.args) inspect(arg, locals, depth + 1);
      }
    }
  };

  const checkBatchItem = (item: ASTNode, keys: Set<string> | undefined): void => {
    if (item.k !== "Obj") {
      fail("Each batch item is an object {itemKey, toolName, arguments}.");
      return;
    }
    const names = item.entries.map(([name]) => name).sort();
    if (names.join(",") !== "arguments,itemKey,toolName") {
      fail("Each batch item has exactly itemKey, toolName and arguments.");
      return;
    }
    const field = (name: string) => item.entries.find(([key]) => key === name)?.[1];
    const key = field("itemKey");
    if (key?.k === "Str") {
      if (key.v === "" || key.v.length > 128) {
        fail("An itemKey is 1 to 128 characters.");
      } else if (keys?.has(key.v)) {
        fail(`The itemKey "${key.v}" is used twice in one batch.`);
      } else {
        keys?.add(key.v);
      }
    } else if (key && (key.k === "Num" || key.k === "Bool" || key.k === "Null")) {
      fail("An itemKey is text.");
    }
    const tool = field("toolName");
    if (tool?.k !== "Str") {
      fail("An item's toolName is a literal tool name.");
    } else if (tool.v === uiBatchTool || !context.mutationTools.has(tool.v)) {
      fail(`${tool.v} is not a tool a batch item can call here.`);
    }
    const args = field("arguments");
    if (args && (args.k === "Str" || args.k === "Num" || args.k === "Bool" || args.k === "Null")) {
      fail("An item's arguments are an object.");
    }
  };

  const checkBatch = (arg: ASTNode | undefined): void => {
    if (arg?.k !== "Obj") return;
    const names = arg.entries.map(([name]) => name);
    const each = arg.entries.find(([name]) => name === "each")?.[1];
    if (names.length !== 1 || !each) {
      fail("A batch is {each: [...]} and nothing else.");
      return;
    }
    if (each.k === "Arr") {
      if (each.els.length > maxBatchItems) {
        fail(`A batch holds at most ${maxBatchItems} items.`);
        return;
      }
      const keys = new Set<string>();
      for (const item of each.els) checkBatchItem(item, keys);
    } else if (each.k === "Comp" && each.name === "Each") {
      const template = each.args[2];
      if (template?.k === "Obj") checkBatchItem(template, undefined);
    } else if (each.k !== "Ref" && each.k !== "Member" && each.k !== "Ternary") {
      fail("A batch's each is a list of items.");
    }
  };

  const inspect = (node: ASTNode, locals: ReadonlySet<string>, depth: number): void => {
    if (depth > limits.maxDepth) {
      fail(`The expression is nested deeper than ${limits.maxDepth} levels.`);
      return;
    }
    switch (node.k) {
      case "Comp": {
        const { name } = node;
        if (name === "Query" || name === "Mutation") {
          fail(`${name} must be the whole statement: data = ${name}("tool", {...}).`);
        } else if (name === "Action") {
          checkAction(node, locals, depth);
        } else if (actionStepNames.has(name)) {
          fail(`@${name} only works inside Action([...]).`);
        } else if (name === "Each") {
          const [list, varName, template] = node.args;
          if (node.args.length !== 3 || !list || varName?.k !== "Str" || !template) {
            fail('@Each takes (array, "item", template).');
          } else {
            inspect(list, locals, depth + 1);
            inspect(template, new Set([...locals, varName.v]), depth + 1);
          }
        } else if (name in primitiveByName) {
          checkPrimitive(node, locals, depth);
        } else if (expressionBuiltinNames.has(name)) {
          for (const arg of node.args) inspect(arg, locals, depth + 1);
        } else {
          fail(
            `${name} is not a component. Available: ${quietPrimitives.map((p) => p.name).join(", ")}.`,
          );
        }
        return;
      }
      case "Arr":
        if (node.els.length > limits.maxCollectionItems) {
          fail(`An array holds more than ${limits.maxCollectionItems} items.`);
          return;
        }
        for (const element of node.els) inspect(element, locals, depth + 1);
        return;
      case "Obj":
        if (node.entries.length > limits.maxCollectionItems) {
          fail(`An object holds more than ${limits.maxCollectionItems} entries.`);
          return;
        }
        for (const [, value] of node.entries) inspect(value, locals, depth + 1);
        return;
      case "Ref":
        if (locals.has(node.n)) return;
        if (context.kinds.has(node.n)) result.refs.add(node.n);
        else if (identifier.test(node.n)) result.undeclared.add(node.n);
        else fail(`${node.n} is not defined.`);
        return;
      case "StateRef":
        result.stateUses.add(node.n);
        return;
      case "BinOp":
        inspect(node.left, locals, depth + 1);
        inspect(node.right, locals, depth + 1);
        return;
      case "UnaryOp":
        inspect(node.operand, locals, depth + 1);
        return;
      case "Ternary":
        inspect(node.cond, locals, depth + 1);
        inspect(node.then, locals, depth + 1);
        inspect(node.else, locals, depth + 1);
        return;
      case "Member":
        inspect(node.obj, locals, depth + 1);
        return;
      case "Index":
        inspect(node.obj, locals, depth + 1);
        inspect(node.index, locals, depth + 1);
        return;
      case "Assign":
        fail("Assignment only works inside Action([@Set($x, value)]).");
        return;
      default:
        return;
    }
  };

  if (statement.removed) return result;
  if (!statement.id.startsWith("$") && !identifier.test(statement.id)) {
    fail(`${statement.id} is not a valid statement name. Use lowercase names such as results.`);
    return result;
  }

  if (statement.kind === "state") {
    const init = statement.expr;
    const isList = init.k === "Arr" && init.els.every((item) => item.k === "Str");
    if (init.k !== "Str" && init.k !== "Num" && init.k !== "Bool" && init.k !== "Null" && !isList) {
      fail("A $variable starts as a string, number, boolean, null or a list of strings.");
    }
    return result;
  }

  if (statement.kind === "query" || statement.kind === "mutation") {
    const call = statement.expr;
    if (call.k !== "Comp") return result;
    const head = callHead.exec(statement.text);
    const toolArg = call.args[0];
    const label = statement.kind === "query" ? "Query" : "Mutation";
    if (statement.kind === "mutation" && !context.writes) {
      fail("Writes are not available here: answer with display blocks and no Mutation.");
      return result;
    }
    if (statement.kind === "query" && !context.queries) {
      fail("Queries are not available here: write the values you have into the blocks.");
      return result;
    }
    if (!head || toolArg?.k !== "Str") {
      fail(`${label} needs a double-quoted tool name as its first argument.`);
    } else if (statement.kind === "mutation" && toolArg.v !== uiBatchTool) {
      fail(
        `A Mutation calls "${uiBatchTool}" and lists the writes: Mutation("${uiBatchTool}", {each: [{itemKey, toolName, arguments}]}).`,
      );
    } else if (statement.kind === "query" && !queryToolSet.has(toolArg.v)) {
      fail(`${toolArg.v} is not a tool Query can call here.`);
    } else {
      result.toolName = toolArg.v;
    }
    if (statement.kind === "mutation") checkBatch(call.args[1]);
    const maxArgs = statement.kind === "query" ? 4 : 2;
    if (call.args.length > maxArgs) fail(`${label} takes at most ${maxArgs} arguments.`);
    for (const [position, arg] of call.args.slice(1).entries()) {
      const isRefresh = statement.kind === "query" && position === 2;
      if (isRefresh) {
        if (arg.k !== "Num" || arg.v < minQueryRefreshSeconds) {
          fail(
            `A Query refresh interval is a number of at least ${minQueryRefreshSeconds} seconds.`,
          );
        }
      } else if (position === 0 && arg.k !== "Obj") {
        fail(`${label} arguments must be an object such as {id: $id}.`);
      } else {
        inspect(arg, new Set(), 1);
      }
    }
    return result;
  }

  inspect(statement.expr, new Set(), 0);
  return result;
}

function argString(node: ASTNode | undefined): string {
  return node?.k === "Str" ? node.v : "";
}

const primitiveByName: Record<string, (typeof quietPrimitives)[number]> = Object.fromEntries(
  quietPrimitives.map((primitive) => [primitive.name, primitive]),
);

function invalidProgram(message: string): UiProgram {
  return {
    status: "invalid",
    source: "",
    diagnostics: [{ severity: "error", message }],
    statements: [],
    variables: [],
    bindings: [],
  };
}

function literalDefault(node: ASTNode): UiVariableValue {
  if (node.k === "Arr") {
    return node.els.flatMap((item) => (item.k === "Str" ? [item.v] : []));
  }
  return node.k === "Str" || node.k === "Num" || node.k === "Bool" ? node.v : null;
}

/**
 * Validates a program before it is stored or run. It drops statements that break the rules and
 * replaces them with `name = null`, so the rest of the program keeps working. The program is
 * `invalid` when no renderable root remains.
 */
export function validateUiProgram(source: string, options: ValidateUiProgramOptions): UiProgram {
  return validate(source, options, false);
}

function validate(
  source: string,
  options: ValidateUiProgramOptions,
  dropUnusedVariables: boolean,
): UiProgram {
  const limits: UiLimits = { ...defaultUiLimits, ...options.limits };
  if (new TextEncoder().encode(source).length > limits.maxSourceBytes) {
    return invalidProgram(`The program is larger than ${limits.maxSourceBytes} bytes.`);
  }
  const chunks = splitStatements(source);
  if (chunks.length > limits.maxStatements) {
    return invalidProgram(`The program has more than ${limits.maxStatements} statements.`);
  }
  const diagnostics: UiDiagnostic[] = [];
  const mutationTools = new Set(options.allowedMutationTools);

  const byId = new Map<string, Parsed>();
  for (const chunk of chunks) {
    const parsed = parseChunk(chunk, diagnostics);
    if (!parsed) continue;
    if (byId.has(parsed.id)) {
      diagnostics.push({
        severity: "warning",
        message: `${parsed.id} is defined more than once. The last definition wins.`,
        statementId: parsed.id,
      });
      byId.delete(parsed.id);
    }
    byId.set(parsed.id, parsed);
  }

  const context = (): CheckContext => ({
    kinds: new Map([...byId].map(([id, s]) => [id, s.kind])),
    exprs: new Map([...byId].map(([id, s]) => [id, s.expr])),
    limits,
    mutationTools,
    writes: options.writes ?? false,
    queries: options.queries ?? false,
  });

  // Define names that are used but never defined as null, so references do not dangle.
  const undeclared = new Set<string>();
  for (const statement of byId.values()) {
    // Checking repairs the expression in place, so the settle pass below must see it untouched.
    const probe = { ...statement, expr: structuredClone(statement.expr) };
    for (const name of check(probe, context()).undeclared) undeclared.add(name);
  }
  for (const name of undeclared) {
    if (byId.has(name)) continue;
    diagnostics.push({
      severity: "warning",
      message: `${name} is used but never defined. It was defined as null.`,
      statementId: name,
    });
    byId.set(name, isNullStatement(name));
  }

  const results = new Map<string, Checked>();
  const settle = () => {
    for (let round = 0; round < 12; round += 1) {
      let changed = false;
      const ctx = context();
      for (const statement of Array.from(byId.values())) {
        const checked = check(statement, ctx);
        results.set(statement.id, checked);
        if (checked.errors.length === 0 && checked.warnings.length > 0) {
          for (const message of checked.warnings) {
            diagnostics.push({ severity: "warning", message, statementId: statement.id });
          }
          statement.text = `${statement.id} = ${printNode(statement.expr)}`;
          changed = true;
        }
        if (checked.errors.length > 0) {
          for (const message of checked.errors) {
            diagnostics.push({ severity: "error", message, statementId: statement.id });
          }
          if (statement.kind === "state") byId.delete(statement.id);
          else byId.set(statement.id, isNullStatement(statement.id));
          changed = true;
        }
      }
      if (!changed) return;
    }
  };

  const parser = createParser(getQuietSchemaLibrary().toJSONSchema(), "root");
  let incomplete = false;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    settle();
    const rootStatement = byId.get("root");
    if (!rootStatement || rootStatement.removed) break;
    const parsed = parser.parse([...byId.values()].map((s) => s.text).join("\n"));
    incomplete = parsed.meta.incomplete;
    const failing = new Set<string>();
    for (const error of parsed.meta.errors) {
      const id = error.statementId;
      const statement = id ? byId.get(id) : undefined;
      if (statement && !statement.removed) {
        failing.add(statement.id);
        diagnostics.push({ severity: "error", message: error.message, statementId: statement.id });
      } else {
        diagnostics.push({ severity: "warning", message: error.message, statementId: id });
      }
    }
    if (failing.size === 0) break;
    for (const id of failing) {
      const statement = byId.get(id);
      if (statement) byId.set(id, isNullStatement(id));
    }
  }

  const root = byId.get("root");
  const rootExpr = root?.expr;
  const hasRoot =
    root !== undefined &&
    !root.removed &&
    rootExpr?.k === "Comp" &&
    rootExpr.name in primitiveByName;
  if (!hasRoot) {
    diagnostics.push({
      severity: "error",
      message: "The program needs root = Stack([...]) that survives validation.",
      statementId: "root",
    });
    return {
      status: "invalid",
      source: [...byId.values()].map((s) => s.text).join("\n"),
      diagnostics,
      statements: [],
      variables: [],
      bindings: [],
    };
  }
  if (incomplete) {
    diagnostics.push({ severity: "warning", message: "The program ends mid-statement." });
  }

  // Keep what the root reaches. $variables always stay.
  const reachable = new Set<string>(["root"]);
  const queue = ["root"];
  while (queue.length > 0) {
    const id = queue.pop() ?? "";
    for (const ref of results.get(id)?.refs ?? []) {
      if (!reachable.has(ref) && byId.has(ref)) {
        reachable.add(ref);
        queue.push(ref);
      }
    }
  }
  for (const statement of Array.from(byId.values())) {
    if (statement.kind === "state" || reachable.has(statement.id)) continue;
    byId.delete(statement.id);
    diagnostics.push({
      severity: "warning",
      message: `${statement.id} is not used by root and was dropped.`,
      statementId: statement.id,
    });
  }

  if (dropUnusedVariables) {
    const used = new Set<string>();
    for (const statement of byId.values()) {
      if (statement.kind === "state") continue;
      for (const name of results.get(statement.id)?.stateUses ?? []) used.add(name);
    }
    for (const statement of Array.from(byId.values())) {
      if (statement.kind === "state" && !used.has(statement.id)) byId.delete(statement.id);
    }
  }

  const statements: UiStatement[] = [];
  const bindings: UiBinding[] = [];
  const variables = new Map<string, UiVariable>();
  for (const statement of byId.values()) {
    statements.push({ id: statement.id, kind: statement.kind, source: statement.text });
    if (statement.kind === "state") {
      variables.set(statement.id, {
        name: statement.id,
        default: literalDefault(statement.expr),
        declared: true,
      });
    }
    const toolName = results.get(statement.id)?.toolName;
    if (toolName && (statement.kind === "query" || statement.kind === "mutation")) {
      bindings.push({
        statementId: statement.id,
        kind: statement.kind,
        toolName,
      });
    }
  }
  for (const statement of byId.values()) {
    for (const name of results.get(statement.id)?.stateUses ?? []) {
      if (!variables.has(name)) variables.set(name, { name, default: null, declared: false });
    }
  }

  return {
    status: "ready",
    source: statements.map((s) => s.source).join("\n"),
    diagnostics,
    statements,
    variables: [...variables.values()],
    bindings,
  };
}

/**
 * Builds the program of a new block that `extends` a parent: the patch's statements replace the
 * parent's by name, and `$variables` nothing references any more are dropped. The parent is not
 * changed.
 */
export function mergeUiSource(
  parentSource: string,
  patchSource: string,
  options: ValidateUiProgramOptions,
): UiProgram {
  return validate(mergeStatements(parentSource, patchSource, "root"), options, true);
}

/** The Queries and batch Mutations a program declares, for the client that wires them up. */
export type UiBindings = {
  readonly queries: readonly { readonly statementId: string; readonly toolName: string }[];
  readonly mutations: readonly { readonly statementId: string }[];
};

export function uiBindings(program: Pick<UiProgram, "bindings">): UiBindings {
  return {
    queries: program.bindings.flatMap((binding) =>
      binding.kind === "query"
        ? [{ statementId: binding.statementId, toolName: binding.toolName }]
        : [],
    ),
    mutations: program.bindings.flatMap((binding) =>
      binding.kind === "mutation" ? [{ statementId: binding.statementId }] : [],
    ),
  };
}

/** Literal assistant requests declared by a validated program, normalized for the controller. */
export function uiAssistantActionTexts(program: UiProgram) {
  const messages = new Set<string>();
  const expressions = split(tokenize(program.source)).map((statement) => ({
    id: statement.id,
    node: parseExpression(statement.tokens),
  }));
  const add = (value: string) => {
    const text = value.trim();
    if (!text || text.length > 2000)
      throw new Error("Assistant actions must contain 1 to 2000 characters.");
    messages.add(text);
  };
  const visit = (node: ASTNode) => {
    if (node.k === "Comp") {
      if (node.name === "ToAssistant" && node.args[0]?.k === "Str") add(node.args[0].v);
      const details = node.name === "Entity" ? node.args[5] : undefined;
      if (details?.k === "Obj") {
        const ask = details.entries.find(([key]) => key === "ask")?.[1];
        if (ask?.k === "Str") add(ask.v);
      }
      node.args.forEach(visit);
    } else if (node.k === "Arr") node.els.forEach(visit);
    else if (node.k === "Obj") node.entries.forEach(([, value]) => visit(value));
    else if (node.k === "Ternary") {
      visit(node.then);
      visit(node.else);
    }
  };
  for (const { node } of expressions) visit(node);
  return [...messages];
}
