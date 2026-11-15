import { uiAssistantActionTexts } from "./program";
import { describe, expect, test } from "bun:test";
import {
  maxBatchItems,
  mergeUiSource,
  uiBindings,
  uiQueryTools,
  validateUiProgram,
} from "./program";

const options = {
  allowedMutationTools: ["user_email_archive"],
  writes: true,
  queries: true,
};

const inbox = `root = Stack([filter, list, archive])
$search = ""
filter = Input("search", $search, "Filter")
mails = Query("user_email_read", {query: $search}, {rows: [{id: "1", subject: "Hi"}]}, 60)
list = Table([{key: "subject", label: "Subject"}], @Each(mails.rows, "row", {subject: row.subject, act: Button("Archive", Action([@Run(done), @Set($search, row.id)]))}))
done = Mutation("quiet_ui_apply", {each: [{itemKey: $search, toolName: "user_email_archive", arguments: {id: $search}}]})
archive = Button("Refresh", Action([@Run(mails)]))`;

describe("validateUiProgram", () => {
  test("accepts a program and reports bindings, variables and statements", () => {
    const program = validateUiProgram(inbox, options);
    expect(program.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(program.status).toBe("ready");
    expect(program.bindings).toEqual([
      {
        statementId: "mails",
        kind: "query",
        toolName: "user_email_read",
      },
      {
        statementId: "done",
        kind: "mutation",
        toolName: "quiet_ui_apply",
      },
    ]);
    expect(uiBindings(program)).toEqual({
      queries: [{ statementId: "mails", toolName: "user_email_read" }],
      mutations: [{ statementId: "done" }],
    });
    expect(program.variables).toEqual([{ name: "$search", default: "", declared: true }]);
    expect(program.statements.map((s) => [s.id, s.kind])).toEqual([
      ["root", "value"],
      ["$search", "state"],
      ["filter", "value"],
      ["mails", "query"],
      ["list", "value"],
      ["done", "mutation"],
      ["archive", "value"],
    ]);
  });

  test("lists undeclared variables with a null default", () => {
    const program = validateUiProgram(`root = Stack([Input("n", $name, "Name")])`, options);
    expect(program.status).toBe("ready");
    expect(program.variables).toEqual([{ name: "$name", default: null, declared: false }]);
  });

  test("accepts date, time and datetime inputs", () => {
    const program = validateUiProgram(
      `root = Stack([Input("d", $d, "Day", "date"), Input("t", $t, "At", "datetime")])`,
      options,
    );
    expect(program.status).toBe("ready");
  });

  test("rejects an unknown tool and keeps valid siblings", () => {
    const program = validateUiProgram(
      `root = Stack([a, b])
a = Text("kept")
data = Query("delete_everything", {}, {})
b = Text(data.title)`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(program.bindings).toEqual([]);
    expect(
      program.diagnostics.some((d) => d.statementId === "data" && /not a tool/.test(d.message)),
    ).toBe(true);
    expect(program.source).toContain('a = Text("kept")');
  });

  test("a mutation tool is not allowed in Query and the reverse", () => {
    const program = validateUiProgram(
      `root = Stack([Text(q.x), Button("Go", Action([@Run(m)]))])
q = Query("user_email_archive", {}, {})
m = Mutation("user_email_read", {})`,
      options,
    );
    expect(program.bindings).toEqual([]);
    expect(program.source).toContain("q = null");
    expect(program.source).toContain("m = null");
  });

  test("an invalid statement becomes null and statements that ran it cascade", () => {
    const program = validateUiProgram(
      `root = Stack([note, go])
note = Text("ok")
go = Button("Go", Action([@Run(m)]))
m = Mutation("nope", {})`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(program.source).toContain("go = null");
    expect(program.source).toContain('note = Text("ok")');
    expect(program.source).not.toContain("Mutation");
  });

  test("an inline component that depends on a removed statement takes the root with it", () => {
    const program = validateUiProgram(
      `root = Stack([Button("Go", Action([@Run(m)]))])
m = Mutation("nope", {})`,
      options,
    );
    expect(program.status).toBe("invalid");
  });

  test("removes a statement with an unknown component and keeps siblings", () => {
    const program = validateUiProgram(
      `root = Stack([good, bad])
good = Text("fine")
bad = Carousel([good])`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(program.source).toContain("bad = null");
    expect(program.source).toContain('good = Text("fine")');
  });

  test("drops statements whose props fail the schema and keeps siblings", () => {
    const program = validateUiProgram(
      `root = Stack([a, b, c])
a = Chart("x", 3)
b = Text()
c = Text("ok")`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(program.source).toContain("a = null");
    expect(program.source).toContain("b = null");
    expect(program.source).toContain('c = Text("ok")');
  });

  test("defines a missing reference as null", () => {
    const program = validateUiProgram(`root = Stack([missing])`, options);
    expect(program.status).toBe("ready");
    expect(program.source).toContain("missing = null");
  });

  test("is invalid without a root", () => {
    expect(validateUiProgram(`a = Text("x")`, options).status).toBe("invalid");
    expect(validateUiProgram(`root = Carousel([])`, options).status).toBe("invalid");
    expect(validateUiProgram("", options).status).toBe("invalid");
  });

  test("rejects literal bindings, bad children and wrong action slots", () => {
    const program = validateUiProgram(
      `root = Stack([a, b, c, d])
a = Input("x", "literal", "Label")
b = Button("Go", "not an action")
c = Stack([{key: 1}])
d = Text("fine")`,
      options,
    );
    expect(program.source).toContain("a = null");
    expect(program.source).toContain("b = null");
    expect(program.source).toContain("c = null");
    expect(program.source).toContain('d = Text("fine")');
  });

  test("restricts action steps and urls", () => {
    const program = validateUiProgram(
      `root = Stack([a, b, c])
a = Button("x", Action([@OpenUrl("javascript:alert(1)")]))
b = Button("y", Action([@OpenUrl("https://example.com")]))
c = Button("z", Action([@Run(a)]))`,
      options,
    );
    expect(program.source).toContain("a = null");
    expect(program.source).toContain('b = Button("y"');
    expect(program.source).toContain("c = null");
  });

  test("@OpenUrl takes only a literal https address", () => {
    const program = validateUiProgram(
      `root = Stack([a, b, c, d, e, f])
mail = Query("user_email_read", {}, {body: "x"})
a = Button("a", Action([@OpenUrl("https://x/?q=" + mail.body)]))
b = Button("b", Action([@OpenUrl(mail.body)]))
c = Button("c", Action([@OpenUrl("http://example.com")]))
d = Button("d", Action([@OpenUrl("mailto:a@b.c")]))
e = Button("e", Action([@OpenUrl($target)]))
f = Button("f", Action([@OpenUrl("https://example.com/docs")]))`,
      options,
    );
    for (const name of ["a", "b", "c", "d", "e"])
      expect(program.source).toContain(`${name} = null`);
    expect(program.source).toContain('f = Button("f"');
  });

  test("@ToAssistant takes only a literal string", () => {
    const program = validateUiProgram(
      `root = Stack([a, b, c])
mail = Query("user_email_read", {}, {body: "x"})
a = Button("a", Action([@ToAssistant("Summarize this")]))
b = Button("b", Action([@ToAssistant("Reply: " + mail.body)]))
c = Button("c", Action([@ToAssistant($note)]))`,
      options,
    );
    expect(program.source).toContain('a = Button("a"');
    expect(program.source).toContain("b = null");
    expect(program.source).toContain("c = null");
  });

  test("a Query only calls a tool on the static read allowlist", () => {
    expect(uiQueryTools).toContain("user_email_search");
    expect(uiQueryTools).not.toContain("user_email_archive");
    const program = validateUiProgram(
      `$tool = "user_email_read"
root = Stack([Text(a.x), Text(b.x), Text(c.x), Text(d.x)])
a = Query($tool, {}, {})
b = Query("user_email_archive", {}, {})
c = Query("browser_navigate", {}, {})
d = Query("memory_read", {}, {})`,
      options,
    );
    expect(program.bindings.map((b) => b.statementId)).toEqual(["d"]);
    for (const name of ["a", "b", "c"]) expect(program.source).toContain(`${name} = null`);
  });

  test("the Query allowlist does not depend on the options", () => {
    const source = `root = Stack([Text(q.x)])
q = Query("user_email_read", {}, {})`;
    expect(
      validateUiProgram(source, { allowedMutationTools: [], queries: true }).bindings,
    ).toHaveLength(1);
  });

  test("rejects Query nested inside another expression and non-literal tool names", () => {
    const nested = validateUiProgram(
      `root = Stack([Text(Query("user_email_read", {}, {}))])`,
      options,
    );
    expect(nested.status).toBe("invalid");
    const dynamic = validateUiProgram(
      `$t = "user_email_read"
root = Stack([Text(q.x)])
q = Query($t, {}, {})`,
      options,
    );
    expect(dynamic.bindings).toEqual([]);
    expect(dynamic.source).toContain("q = null");
  });

  test("enforces the Query refresh floor", () => {
    const program = validateUiProgram(
      `root = Stack([Text(q.x)])
q = Query("user_email_read", {}, {}, 1)`,
      options,
    );
    expect(program.bindings).toEqual([]);
  });

  test("drops statements the root does not reach", () => {
    const program = validateUiProgram(
      `root = Stack([Text("a")])
spare = Query("user_email_read", {}, {})`,
      options,
    );
    expect(program.bindings).toEqual([]);
    expect(program.statements.map((s) => s.id)).toEqual(["root"]);
  });

  test("strips comments and handles unfinished statements", () => {
    const program = validateUiProgram(
      `root = Stack([a, b]) // layout
a = Text("x # not a comment")
b = Text("unfinished`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(program.source).toContain('a = Text("x # not a comment")');
    expect(program.source).toContain("b = null");
  });

  test("enforces limits", () => {
    expect(validateUiProgram(inbox, { ...options, limits: { maxSourceBytes: 10 } }).status).toBe(
      "invalid",
    );
    expect(validateUiProgram(inbox, { ...options, limits: { maxStatements: 3 } }).status).toBe(
      "invalid",
    );
    const deep = `root = Stack([${"Stack([".repeat(10)}Text("x")${"])".repeat(10)}])`;
    expect(validateUiProgram(deep, { ...options, limits: { maxDepth: 6 } }).status).toBe("invalid");
    expect(validateUiProgram(deep, options).status).toBe("ready");
    const items = Array.from({ length: 5 }, () => 'Text("x")').join(", ");
    const wide = validateUiProgram(`root = Stack([${items}])`, {
      ...options,
      limits: { maxCollectionItems: 4 },
    });
    expect(wide.status).toBe("invalid");
  });

  test("a later definition replaces an earlier one", () => {
    const program = validateUiProgram(
      `root = Stack([a])\na = Text("one")\na = Text("two")`,
      options,
    );
    expect(program.source).toContain('a = Text("two")');
    expect(program.source).not.toContain("one");
  });
});

describe("validateUiProgram v2 primitives", () => {
  const v2Options = { allowedMutationTools: ["quiet_ui_apply"], writes: true, queries: true };
  const errors = (source: string) =>
    validateUiProgram(source, v2Options).diagnostics.filter((d) => d.severity === "error");
  const rejects = (source: string, pattern: RegExp) => {
    const found = errors(source).map((d) => d.message);
    expect(found.some((message) => pattern.test(message))).toBe(true);
  };

  test("accepts a Card with every slot and keeps its Query source reachable", () => {
    const program = validateUiProgram(
      `root = Stack([card])
$q = ""
card = Card("Title", [Text("body"), Tag("Overdue", "warning")], [Text("note", "caption")], [Source("query:mails")], [Button("Go", Action([@Set($q, "x")]), false, "primary")], [Input("q", $q, "Query")])
mails = Query("user_email_search", {query: $q}, {threads: []}, 60)`,
      v2Options,
    );
    expect(program.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(program.status).toBe("ready");
    expect(program.bindings.map((b) => b.statementId)).toEqual(["mails"]);
  });

  test("rejects a non-array Card slot", () => {
    rejects(`root = Stack([Card("T", Text("x"))])`, /array/);
  });

  test("Source query references must name a declared Query", () => {
    rejects(`root = Stack([Source("query:nope")])`, /Query statement/);
    rejects(`root = Stack([s, Source("query:s")])\ns = Text("x")`, /Query statement/);
    const ok = validateUiProgram(`root = Stack([Source("mail:1")])`, v2Options);
    expect(ok.status).toBe("ready");
    expect(ok.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  test("list variables are declared with their defaults", () => {
    const program = validateUiProgram(
      `root = Stack([Table([{key: "n", label: "N"}], [{id: "a", n: "A"}, {id: "b", n: "B"}], "T", "id", $picked)])
$picked = ["a"]`,
      v2Options,
    );
    expect(program.status).toBe("ready");
    expect(program.variables).toEqual([{ name: "$picked", default: ["a"], declared: true }]);
    rejects(`root = Text("x")\n$bad = [1, 2]`, /starts as/);
  });

  test("Table rowKey, selected and readOnlyKeys", () => {
    const table = (rows: string, rest = "") =>
      `root = Stack([Table([{key: "n", label: "N"}], ${rows}, "T"${rest})])\n$picked = ["a"]`;
    rejects(table('[{id: "a", n: "A"}, {id: "a", n: "B"}]'), /unique/);
    rejects(table('[{n: "A"}, {n: "B"}]', ', "id", $picked'), /needs a id value/);
    rejects(table('[{id: "b", n: "A"}]', ', "id", $picked'), /selected row "a"/);
    rejects(table('[{id: "a", n: "A"}]', ', "id", $picked, ["zzz"]'), /readOnlyKeys/);
    expect(errors(table('[{k: "a", n: "A"}, {k: "b", n: "B"}]', ', "k", $picked, ["b"]'))).toEqual(
      [],
    );
    // Rows without ids are fine when nothing needs a key.
    expect(errors(`root = Stack([Table([{key: "n", label: "N"}], [{n: "A"}, {n: "B"}])])`)).toEqual(
      [],
    );
    rejects(`root = Stack([Table([], [], "T", "id", "plain")])`, /binding|\$variable/i);
  });

  test("select and multiselect check options and defaults", () => {
    const input = (
      kind: string,
      initial: string,
      options = '[{label: "A", value: "a"}, {label: "B", value: "b"}]',
    ) => `root = Stack([Input("x", $x, "X", "${kind}", ${options})])\n$x = ${initial}`;
    expect(errors(input("select", '"a"'))).toEqual([]);
    expect(errors(input("select", '""'))).toEqual([]);
    expect(errors(input("multiselect", '["a", "b"]'))).toEqual([]);
    rejects(input("select", '"zzz"'), /not one of its options/);
    rejects(input("multiselect", '["a", "zzz"]'), /not one of its options/);
    rejects(input("multiselect", '"a"'), /list/);
    rejects(input("text", '["a"]'), /multiselect/);
    rejects(`root = Stack([Input("x", $x, "X", "multiselect")])\n$x = []`, /needs options/);
  });

  test("Chart highlight must name a real category and series", () => {
    const chart = (highlight: string) =>
      `root = Stack([Chart(["Mon", "Tue"], [{name: "Sales", values: [1, 2]}], "bar", "T", ${highlight})])`;
    expect(errors(chart('{category: "Tue", series: "Sales"}'))).toEqual([]);
    rejects(chart('{category: "Fri", series: "Sales"}'), /category/);
    rejects(chart('{category: "Tue", series: "Costs"}'), /series/);
    rejects(chart('{category: "Tue"}'), /highlight/);
  });

  test("a Button has exactly one of action, copyText and compose", () => {
    const button = (args: string) =>
      `root = Stack([Button(${args})])\nm = Mutation("quiet_ui_apply", {each: []})`;
    expect(errors(button('"Copy", null, false, "normal", "text"'))).toEqual([]);
    expect(
      errors(button('"Mail", null, false, "normal", null, {to: "a@b.c", subject: "S", body: "B"}')),
    ).toEqual([]);
    rejects(button('"None"'), /exactly one/);
    rejects(button('"Both", Action([@Run(m)]), false, "normal", "text"'), /exactly one/);
    rejects(button('"Mail", null, false, "normal", null, {to: "a@b.c"}'), /compose/);
  });

  test("completesBlock needs an action that runs exactly one Mutation", () => {
    const button = (action: string, completes = "true") =>
      `root = Stack([b])\nb = Button("Apply", ${action}, false, "primary", null, null, ${completes})
m = Mutation("quiet_ui_apply", {each: []})
n = Mutation("quiet_ui_apply", {each: []})
$x = ""`;
    expect(errors(button("Action([@Run(m)])"))).toEqual([]);
    expect(errors(button("Action([@Set($x, 1), @Run(m)])"))).toEqual([]);
    rejects(button("Action([@Run(m), @Run(n)])"), /exactly one Mutation/);
    rejects(button("Action([@Set($x, 1)])"), /exactly one Mutation/);
    rejects(button("Action([@Run(m)])", "$x"), /true or false/);
    expect(errors(button("Action([@Set($x, 1)])", "false"))).toEqual([]);
    rejects(
      `root = Stack([Button("Copy", null, false, "normal", "t", null, true)])`,
      /exactly one Mutation|exactly one of/,
    );
  });
});

describe("validateUiProgram batch writes", () => {
  const batch = (each: string) =>
    `root = Stack([Button("Go", Action([@Run(m)]))])\nm = Mutation("quiet_ui_apply", {each: ${each}})`;
  const item = (key: string, tool = "user_email_archive", args = "{id: 1}") =>
    `{itemKey: ${key}, toolName: "${tool}", arguments: ${args}}`;
  const errors = (source: string) =>
    validateUiProgram(source, options).diagnostics.filter((d) => d.severity === "error");
  const rejects = (source: string, pattern: RegExp) => {
    expect(errors(source).some((d) => pattern.test(d.message))).toBe(true);
  };

  test("accepts literal items, dynamic items and an empty batch", () => {
    expect(errors(batch(`[${item('"a"')}, ${item('"b"')}]`))).toEqual([]);
    expect(errors(batch("[]"))).toEqual([]);
    expect(
      errors(
        `root = Stack([Button("Go", Action([@Run(m)]))])
rows = Query("user_email_search", {}, {threads: []})
m = Mutation("quiet_ui_apply", {each: @Each(rows.threads, "t", {itemKey: t.id, toolName: "user_email_archive", arguments: {id: t.id}})})`,
      ),
    ).toEqual([]);
  });

  test("a Mutation can only call quiet_ui_apply", () => {
    rejects(
      `root = Stack([Button("Go", Action([@Run(m)]))])\nm = Mutation("user_email_archive", {id: 1})`,
      /quiet_ui_apply/,
    );
  });

  test("validates literal items", () => {
    rejects(batch(`[${item('"a"', "send_everything")}]`), /not a tool a batch item/);
    rejects(batch(`[${item('"a"', "quiet_ui_apply")}]`), /not a tool a batch item/);
    rejects(batch(`[${item("1")}]`), /itemKey is text/);
    rejects(batch(`[${item('""')}]`), /itemKey is 1 to 128/);
    rejects(batch(`[${item('"a"', "user_email_archive", '"id"')}]`), /arguments are an object/);
    rejects(batch(`[{itemKey: "a", arguments: {}}]`), /exactly itemKey/);
    rejects(batch(`["a"]`), /object/);
    rejects(batch(`[${item('"a"')}, ${item('"a"')}]`), /used twice/);
    rejects(
      `root = Stack([Button("Go", Action([@Run(m)]))])\nm = Mutation("quiet_ui_apply", {each: [], extra: 1})`,
      /nothing else/,
    );
    rejects(
      `root = Stack([Button("Go", Action([@Run(m)]))])\nm = Mutation("quiet_ui_apply", {})`,
      /nothing else/,
    );
  });

  test("checks the tool of a templated item and caps a literal batch", () => {
    rejects(
      `root = Stack([Button("Go", Action([@Run(m)]))])
rows = Query("user_email_search", {}, {threads: []})
m = Mutation("quiet_ui_apply", {each: @Each(rows.threads, "t", {itemKey: t.id, toolName: "nope", arguments: {}})})`,
      /not a tool a batch item/,
    );
    const many = Array.from({ length: maxBatchItems + 1 }, (_, index) => item(`"k${index}"`));
    rejects(batch(`[${many.join(", ")}]`), /at most 100/);
    expect(errors(batch(`[${many.slice(0, maxBatchItems).join(", ")}]`))).toEqual([]);
  });

  test("a rejected batch cascades like any invalid Mutation", () => {
    const program = validateUiProgram(batch(`[${item("1")}]`), options);
    expect(program.status).toBe("invalid");
    expect(uiBindings(program)).toEqual({ queries: [], mutations: [] });
  });
});

describe("mergeUiSource", () => {
  test("replaces a statement by name and keeps variable values declared", () => {
    const base = validateUiProgram(inbox, options);
    const merged = mergeUiSource(
      base.source,
      `filter = Input("search", $search, "Search these results")`,
      options,
    );
    expect(merged.status).toBe("ready");
    expect(merged.source).toContain("Search these results");
    expect(merged.bindings.map((b) => b.statementId)).toEqual(["mails", "done"]);
    expect(merged.variables).toEqual([{ name: "$search", default: "", declared: true }]);
  });

  test("revalidates the merged result", () => {
    const base = validateUiProgram(inbox, options);
    const merged = mergeUiSource(base.source, `mails = Query("not_allowed", {}, {})`, options);
    expect(merged.status).toBe("ready");
    expect(merged.bindings.map((b) => b.statementId)).toEqual(["done"]);
    expect(merged.source).toContain("mails = null");
  });

  test("removes statements nothing reaches any more", () => {
    const base = validateUiProgram(inbox, options);
    const merged = mergeUiSource(base.source, `root = Stack([filter])`, options);
    expect(merged.statements.map((s) => s.id)).toEqual(["root", "$search", "filter"]);
  });

  test("drops variables nothing references after the merge", () => {
    const base = validateUiProgram(inbox, options);
    const merged = mergeUiSource(base.source, `root = Stack([Text("done")])`, options);
    expect(merged.variables).toEqual([]);
    expect(merged.source).not.toContain("$search");
  });

  test("keeps declared variables that are still referenced and does not touch the parent", () => {
    const base = validateUiProgram(inbox, options);
    const before = base.source;
    const merged = mergeUiSource(base.source, `archive = null`, options);
    expect(merged.variables.map((v) => v.name)).toEqual(["$search"]);
    expect(base.source).toBe(before);
  });
});

describe("Entity validation", () => {
  const validate = (entity: string) => validateUiProgram(`root = Stack([${entity}])`, options);
  const errorsOf = (entity: string) =>
    validate(entity).diagnostics.filter((d) => d.severity === "error");
  const warningsOf = (entity: string) =>
    validate(entity)
      .diagnostics.filter((d) => d.severity === "warning")
      .map((d) => d.message);

  test("accepts a full display card", () => {
    const entity = `Entity("Kettle", "€115", [{text: "UK plug", tone: "negative"}], {label: "eBay", url: "https://ebay.de/x", age: "5h"}, "https://ebay.de/x", {valueNote: "delivered", image: "https://img.example/k.jpg", badge: {text: "Best deal", tone: "positive"}, eyebrow: "Cheapest", date: "2026-10-09", unavailable: false, ask: "More like this"})`;
    const program = validate(entity);
    expect(program.diagnostics).toEqual([]);
    expect(program.source).toContain("Best deal");
  });

  test("accepts null to skip optional arguments", () => {
    expect(
      validate(`Entity("Kettle", null, null, null, null, {unavailable: true})`).diagnostics,
    ).toEqual([]);
  });

  test("drops a bad url and keeps the card", () => {
    for (const url of [`"http://x.com"`, `"javascript:alert(1)"`, `"a" + "b"`]) {
      const program = validate(`Entity("a", "€1", null, null, ${url})`);
      expect(program.status).toBe("ready");
      expect(program.source).toContain('Entity("a", "€1", null, null, null)');
      expect(warningsOf(`Entity("a", "€1", null, null, ${url})`)).toEqual([
        expect.stringContaining("Entity url was dropped"),
      ]);
      expect(errorsOf(`Entity("a", "€1", null, null, ${url})`)).toEqual([]);
    }
  });

  test("drops a bad source url and image but keeps the rest", () => {
    const program = validate(
      `Entity("a", null, null, {label: "x", url: "http://x.com"}, null, {image: "ftp://x", eyebrow: "Cheapest"})`,
    );
    expect(program.source).toContain('{label: "x"}');
    expect(program.source).toContain('{eyebrow: "Cheapest"}');
    expect(program.source).not.toContain("http://x.com");
    expect(program.diagnostics.map((d) => d.severity)).toEqual(["warning", "warning"]);
  });

  test("drops computed url and image inside an Each", () => {
    const program = validateUiProgram(
      `root = Stack([List(@Each(rows, "r", Entity(r.title, null, null, null, r.url, {image: r.image, ask: r.title})))])
rows = [{title: "a", url: "https://x.com/a", image: "https://x.com/a.png"}]`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(program.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(program.source).toContain("Entity(r.title, null, null, null, null, {})");
  });

  test("drops a non-literal ask", () => {
    const entity = `Entity("a", null, null, null, null, {ask: "More " + "like this", eyebrow: "x"})`;
    expect(errorsOf(entity)).toEqual([]);
    expect(validate(entity).source).toContain('{eyebrow: "x"}');
    expect(warningsOf(entity)).toEqual([expect.stringContaining("Entity ask was dropped")]);
  });

  test("allows at most 3 facts and drops the prop beyond that", () => {
    const fact = `{text: "f"}`;
    expect(warningsOf(`Entity("a", null, [${fact}, ${fact}, ${fact}])`)).toEqual([]);
    const four = `Entity("a", "€1", [${fact}, ${fact}, ${fact}, ${fact}])`;
    expect(validate(four).status).toBe("ready");
    expect(validate(four).source).toContain('Entity("a", "€1", null)');
    expect(warningsOf(four)).toEqual([expect.stringContaining("at most 3 facts")]);
  });

  test("date must be an ISO date, otherwise it is dropped", () => {
    expect(warningsOf(`Entity("a", null, null, null, null, {date: "2026-10-09"})`)).toEqual([]);
    for (const date of ["Oct 9", "2026-02-31"]) {
      const entity = `Entity("a", null, null, null, null, {date: "${date}"})`;
      expect(errorsOf(entity)).toEqual([]);
      expect(warningsOf(entity)).toEqual([expect.stringContaining("Entity date was dropped")]);
    }
  });

  test("unknown details keys are dropped with a warning", () => {
    const entity = `Entity("a", null, null, null, null, {eyebrow: "x", price: "€5"})`;
    expect(validate(entity).status).toBe("ready");
    expect(validate(entity).source).toContain('{eyebrow: "x"}');
    expect(warningsOf(entity)).toEqual([expect.stringContaining("price is not a field")]);
  });

  test("details that is not an object is dropped", () => {
    const entity = `Entity("a", null, null, null, null, "Cheapest")`;
    expect(errorsOf(entity)).toEqual([]);
    expect(warningsOf(entity)).toEqual([expect.stringContaining("Entity details was dropped")]);
  });

  test("keeps a card written with the v3 thirteen-argument call and a computed ask", () => {
    const program = validateUiProgram(
      `root = Stack([List([a, b, c], false, "row")])
a = Entity("A", "€1", "delivered", null, null, null, null, null, null, false, "x" + "y", "https://a.example", null)
b = Entity("B", "€2", "delivered", null, null, null, null, null, null, false, null, "https://b.example", null)
c = Entity("C", "€3")`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(program.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(program.statements.map((s) => s.source)).toEqual([
      expect.stringContaining("List([a, b, c]"),
      expect.stringMatching(/^a = Entity\("A", "€1", null, null, null, null\)$/),
      expect.stringMatching(/^b = Entity\("B", "€2", null, null, null, null\)$/),
      'c = Entity("C", "€3")',
    ]);
  });

  test("a missing title is still a hard failure", () => {
    const program = validate(`Entity()`);
    expect(program.diagnostics.some((d) => d.severity === "error")).toBe(true);
  });

  test("rewrites quotes and newlines so the repaired statement still parses", () => {
    const program = validate(
      `Entity("He said \\"hi\\"\\nthere", null, null, null, "http://x.com", {eyebrow: "a\\tb"})`,
    );
    expect(program.status).toBe("ready");
    expect(program.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(program.source).toContain(
      'Entity("He said \\"hi\\"\\nthere", null, null, null, null, {eyebrow: "a\\tb"})',
    );
  });

  test("List takes a layout", () => {
    const program = validateUiProgram(
      `root = Stack([List([Entity("a")], false, "compact")])`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(program.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });
});

describe("display-only validation", () => {
  const display = { allowedMutationTools: ["user_email_archive"] };
  const errors = (source: string, o: Parameters<typeof validateUiProgram>[1] = display) =>
    validateUiProgram(source, o).diagnostics.filter((d) => d.severity === "error");

  test("rejects a Mutation and the Buttons that run it by default", () => {
    const source = `root = Stack([go])
go = Button("Archive", Action([@Run(done)]))
done = Mutation("quiet_ui_apply", {each: [{itemKey: "a", toolName: "user_email_archive", arguments: {}}]})`;
    const program = validateUiProgram(source, display);
    expect(
      program.diagnostics.some((d) => d.severity === "error" && d.message.includes("Writes")),
    ).toBe(true);
    expect(program.bindings).toEqual([]);
    expect(program.source).not.toContain("quiet_ui_apply");
    expect(errors(source, { ...display, writes: true })).toEqual([]);
  });

  test("rejects Query unless queries is set", () => {
    const source = `root = Stack([Text(mails.rows[0].subject)])
mails = Query("user_email_read", {}, {rows: [{subject: "Hi"}]})`;
    expect(errors(source).length).toBeGreaterThan(0);
    expect(errors(source, { ...display, queries: true })).toEqual([]);
    expect(errors(source, { ...display, writes: true })).not.toEqual([]);
  });

  test("keeps display blocks and open and ask actions", () => {
    const source = `root = Stack([List([Entity("A", "€1")]), Button("Open", Action([@OpenUrl("https://example.com")])), Button("More", Action([@ToAssistant("More like this")]))])`;
    const program = validateUiProgram(source, display);
    expect(program.status).toBe("ready");
    expect(program.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });
});

describe("Timeline and Link validation", () => {
  const display = { allowedMutationTools: ["user_email_archive"] };
  const item = (start: string, end: string | null, kind = "busy") =>
    `{start: "${start}", ${end ? `end: "${end}", ` : ""}kind: "${kind}"}`;
  const day = (items: string[], date = "2026-10-13") =>
    `{date: "${date}", items: [${items.join(", ")}], note: "why"}`;
  const timeline = (days: string[]) => `root = Stack([Timeline([${days.join(", ")}], "Slots")])`;
  const errorsOf = (source: string) =>
    validateUiProgram(source, display).diagnostics.filter((d) => d.severity === "error");

  test("accepts a valid timeline and a literal https link", () => {
    const program = validateUiProgram(
      `root = Stack([Timeline([${day([item("10:00", "10:30"), item("17:25", null, "option")])}]), Link("Book", "https://example.com/book")])`,
      display,
    );
    expect(program.diagnostics).toEqual([]);
    expect(program.status).toBe("ready");
  });

  test("rejects bad times, reversed ranges, unknown kinds and bad dates", () => {
    for (const bad of [
      item("25:00", null),
      item("9:00", null),
      item("10:30", "10:00"),
      item("10:00", "10:00"),
      item("10:00", "10:60"),
      item("10:00", null, "best"),
    ]) {
      expect(errorsOf(timeline([day([bad])])).length).toBeGreaterThan(0);
    }
    expect(errorsOf(timeline([day([item("10:00", null)], "2026-13-40")])).length).toBeGreaterThan(
      0,
    );
  });

  test("a pick or an option may carry a literal ask; a busy block or a computed ask may not", () => {
    const asking = (kind: string, ask: string) =>
      `{start: "19:00", end: "21:00", kind: "${kind}", label: "19:00 Rosenstein", ask: ${ask}}`;
    expect(errorsOf(timeline([day([asking("pick", '"Book 19:00 at Rosenstein"')])]))).toEqual([]);
    expect(errorsOf(timeline([day([asking("option", '"Book 20:30"')])]))).toEqual([]);
    expect(errorsOf(timeline([day([asking("busy", '"Move the call"')])]))[0]?.message).toContain(
      "busy item cannot have an ask",
    );
    expect(errorsOf(timeline([day([asking("pick", '"Book " + x')])]))[0]?.message).toContain(
      "ask must be literal text",
    );
  });

  test("limits days and items", () => {
    const days = Array.from({ length: 8 }, (_, index) =>
      day([item("10:00", "11:00")], `2026-10-${String(10 + index)}`),
    );
    expect(errorsOf(timeline(days))[0]?.message).toContain("at most 7 days");
    expect(errorsOf(timeline(days.slice(0, 7)))).toEqual([]);
    const many = Array.from({ length: 41 }, () => item("10:00", "10:30"));
    expect(errorsOf(timeline([day(many)]))[0]?.message).toContain("At most 40");
    expect(errorsOf(timeline([day(many.slice(0, 40))]))).toEqual([]);
  });

  test("drops a Link whose url is not a literal https address and keeps the block", () => {
    for (const url of [
      '"http://example.com"',
      '"javascript:alert(1)"',
      '"https://a.example/" + x',
      "x",
    ]) {
      const program = validateUiProgram(
        `root = Stack([Text("Hi"), Link("Book", ${url})])`,
        display,
      );
      expect(program.status).toBe("ready");
      expect(program.diagnostics).toEqual([
        expect.objectContaining({
          severity: "warning",
          message: expect.stringContaining("Link was dropped"),
        }),
      ]);
      expect(program.source).toContain('Text("Hi")');
      expect(program.source).not.toContain("Link(");
    }
  });
});

describe("Flight validation", () => {
  const display = { allowedMutationTools: [] };
  const leg = `{label: "Out", from: "BUD", to: "YYC", duration: "26h 30m", stops: "1 stop"}`;
  const flight = (legs: string, rest = "") =>
    `root = Stack([Flight("Budapest ⇄ Calgary", null, "€1,140", null, ${legs}${rest})])`;
  const errorsOf = (source: string) =>
    validateUiProgram(source, display).diagnostics.filter((d) => d.severity === "error");

  test("rejects no legs, too many, and an unknown tone or extra kind", () => {
    expect(errorsOf(flight("[]"))[0]?.message).toContain("at least one leg");
    expect(errorsOf(flight(`[${Array(7).fill(leg).join(", ")}]`))[0]?.message).toContain(
      "at most 6 legs",
    );
    expect(
      errorsOf(flight(`[{label: "Out", from: "A", to: "B", durationTone: "slow"}]`))[0]?.message,
    ).toContain('durationTone "slow"');
    expect(errorsOf(flight(`[${leg}]`, `, [{text: "Bag", kind: "maybe"}]`))[0]?.message).toContain(
      'kind "maybe"',
    );
  });

  test("keeps the card and drops a link that is not a literal https address", () => {
    const program = validateUiProgram(
      flight(`[${leg}]`, `, null, null, {label: "Check fare", url: "http://fares.example"}`),
      display,
    );
    expect(program.status).toBe("ready");
    expect(program.diagnostics).toEqual([
      expect.objectContaining({ message: expect.stringContaining("Flight link was dropped") }),
    ]);
    expect(program.source).not.toContain("http://fares.example");
  });
});

describe("Progress validation", () => {
  const display = { allowedMutationTools: [] };
  const progress = (stages: string[]) =>
    `root = Stack([Progress("Parcel", [${stages.join(", ")}], "Checked 09:12", {label: "Carrier", url: "https://carrier.example/t/1"})])`;
  const errorsOf = (source: string) =>
    validateUiProgram(source, display).diagnostics.filter((d) => d.severity === "error");

  test("accepts stages with details, notes and events", () => {
    const program = validateUiProgram(
      progress([
        `{label: "Accepted", state: "done", detail: "Budapest 112", time: "20 Oct, 15:10"}`,
        `{label: "In transit", state: "current", events: [{time: "21 Oct 06:42", text: "Sorted"}]}`,
        `{label: "Delivered"}`,
      ]),
      display,
    );
    expect(program.diagnostics).toEqual([]);
    expect(program.status).toBe("ready");
  });

  test("rejects an unknown state, two active stages, no stages and too many", () => {
    expect(errorsOf(progress([`{label: "A", state: "pending"}`]))[0]?.message).toContain(
      'state "pending"',
    );
    expect(
      errorsOf(progress([`{label: "A", state: "current"}`, `{label: "B", state: "blocked"}`]))[0]
        ?.message,
    ).toContain("At most one Progress stage");
    expect(errorsOf(progress([])).length).toBeGreaterThan(0);
    const stages = Array.from({ length: 9 }, (_, index) => `{label: "S${index}"}`);
    expect(errorsOf(progress(stages))[0]?.message).toContain("at most 8 stages");
    expect(errorsOf(progress(stages.slice(0, 8)))).toEqual([]);
  });

  test("limits the events of a stage", () => {
    const events = (count: number) =>
      Array.from({ length: count }, () => `{time: "06:42", text: "Scan"}`).join(", ");
    expect(
      errorsOf(progress([`{label: "A", state: "current", events: [${events(13)}]}`]))[0]?.message,
    ).toContain("At most 12");
    expect(errorsOf(progress([`{label: "A", state: "current", events: [${events(12)}]}`]))).toEqual(
      [],
    );
  });
});

test("assistant requests remain declared inside conditional content and entity details", () => {
  const program = validateUiProgram(
    `$show = true
root = Stack([$show ? Button("Draft", Action([@ToAssistant(" Draft my reply ")])) : Text("Hidden"), Entity("Invitation", null, null, null, null, {ask: " Ask about this "})])`,
    { allowedMutationTools: [] },
  );
  expect(program.status).toBe("ready");
  expect(uiAssistantActionTexts(program)).toEqual(["Draft my reply", "Ask about this"]);
});
