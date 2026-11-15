import { parseExpression, split, tokenize, type ASTNode } from "@openuidev/lang-core";
import { printNode, splitStatements, type UiStatement } from "./program";

/** A caption is one short sentence. Anything longer is prose and belongs in the reply. */
const maxCaptionLength = 120;

function parseStatement(
  statement: Pick<UiStatement, "source">,
): { id: string; expr: ASTNode } | undefined {
  try {
    const [parsed] = split(tokenize(statement.source));
    if (!parsed) return undefined;
    return { id: parsed.id, expr: parseExpression(parsed.tokens) };
  } catch {
    return undefined;
  }
}

function moreThanOneSentence(text: string): boolean {
  return /[.!?…]["')\]]*\s+\S/.test(text);
}

/** The text of a literal, plain `Text` that is prose rather than a one-line caption. */
function proseOf(node: ASTNode | undefined): string | undefined {
  if (node?.k !== "Comp" || node.name !== "Text") return undefined;
  const [text, style, , strike] = node.args;
  if (text?.k !== "Str") return undefined;
  if (strike?.k === "Bool" && strike.v) return undefined;
  const styleName = style?.k === "Str" ? style.v : "body";
  const value = text.v.trim();
  if (value === "") return undefined;
  if (styleName === "body") return value;
  const long = value.length > maxCaptionLength || moreThanOneSentence(value);
  return long ? value : undefined;
}

function references(node: ASTNode, into: Set<string>) {
  switch (node.k) {
    case "Ref":
      into.add(node.n);
      return;
    case "Comp":
      node.args.forEach((arg) => references(arg, into));
      return;
    case "Arr":
      node.els.forEach((element) => references(element, into));
      return;
    case "Obj":
      node.entries.forEach(([, value]) => references(value, into));
      return;
    case "BinOp":
      references(node.left, into);
      references(node.right, into);
      return;
    case "UnaryOp":
      references(node.operand, into);
      return;
    case "Ternary":
      references(node.cond, into);
      references(node.then, into);
      references(node.else, into);
      return;
    case "Member":
      references(node.obj, into);
      return;
    case "Index":
      references(node.obj, into);
      references(node.index, into);
      return;
    case "Assign":
      references(node.value, into);
      return;
    default:
      return;
  }
}

type Lifted = {
  readonly before: readonly string[];
  readonly after: readonly string[];
  /** The statements that remain, or undefined when nothing was lifted. */
  readonly statements: readonly Pick<UiStatement, "id" | "kind" | "source">[] | undefined;
};

function liftProse(statements: readonly Pick<UiStatement, "id" | "kind" | "source">[]): Lifted {
  const none: Lifted = { before: [], after: [], statements: undefined };
  const parsed = statements.map(parseStatement);
  const byId = new Map(parsed.flatMap((entry) => (entry ? [[entry.id, entry.expr] as const] : [])));
  const root = byId.get("root");
  if (root?.k !== "Comp" || root.name !== "Stack") return none;
  const [childrenNode, ...rest] = root.args;
  if (childrenNode?.k !== "Arr") return none;

  const resolve = (node: ASTNode) => (node.k === "Ref" ? byId.get(node.n) : node);
  const children = childrenNode.els;
  const prose = children.map((child) => proseOf(resolve(child)));
  let start = 0;
  while (start < children.length && prose[start] !== undefined) start += 1;
  let end = children.length;
  while (end > start && prose[end - 1] !== undefined) end -= 1;
  if (start === children.length || (start === 0 && end === children.length)) return none;

  const lifted = (from: number, to: number) =>
    prose.slice(from, to).flatMap((text) => (text === undefined ? [] : [text]));
  const rootExpr: ASTNode = {
    ...root,
    args: [{ ...childrenNode, els: children.slice(start, end) }, ...rest],
  };
  byId.set("root", rootExpr);

  const reachable = new Set<string>(["root"]);
  const queue = ["root"];
  while (queue.length > 0) {
    const expr = byId.get(queue.pop() ?? "");
    const found = new Set<string>();
    if (expr) references(expr, found);
    for (const name of found) {
      if (!reachable.has(name) && byId.has(name)) {
        reachable.add(name);
        queue.push(name);
      }
    }
  }

  return {
    before: lifted(0, start),
    after: lifted(end, children.length),
    statements: statements.flatMap((statement, index) => {
      if (statement.id === "root") {
        return [{ ...statement, source: `root = ${printNode(rootExpr)}` }];
      }
      const keep = statement.kind === "state" || reachable.has(statement.id) || !parsed[index];
      return keep ? [statement] : [];
    }),
  };
}

export type SourceProse = {
  readonly before: readonly string[];
  /** The source without the lifted statements. The input when nothing was lifted. */
  readonly source: string;
  readonly after: readonly string[];
};

/**
 * Lifts prose out of the stored source of a display block the runtime already validated. Direct
 * children of the root Stack at its leading and trailing edges that are prose (a body Text, or any
 * Text that is long or has several sentences) become messages of their own, so the block holds
 * only what is drawn. One-line captions, text in the middle and text inside any other component
 * stay. A block that would be left empty is kept as it is.
 */
export function splitSourceProse(source: string): SourceProse {
  const statements = splitStatements(source).map((chunk) => ({
    id: /^\s*(\$?[A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(chunk.text)?.[1] ?? "",
    kind: /^\s*\$/.test(chunk.text) ? ("state" as const) : ("value" as const),
    source: chunk.text,
  }));
  const lifted = liftProse(statements);
  if (!lifted.statements) return { before: [], source, after: [] };
  return {
    before: lifted.before,
    source: lifted.statements.map((statement) => statement.source).join("\n"),
    after: lifted.after,
  };
}
