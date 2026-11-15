import { describe, expect, test } from "bun:test";
import { uiTextFallback } from "./fallback";
import { uiUnavailableText } from "../reply/plain-text";
import { validateUiProgram } from "./program";

const options = {
  allowedMutationTools: ["send"],
  writes: true,
  queries: true,
};

describe("uiTextFallback", () => {
  test("renders text, lists, tables, charts and entities from defaults and saved state", () => {
    const program = validateUiProgram(
      `root = Stack([Text("Inbox", "title"), Text("Search: " + $q), list, table, chart, Tag("Draft"), Button("Send", Action([@Run(m)])), Input("q", $q, "Q")])
$q = "none"
list = List([Text("one"), Text("two")], true)
table = Table([{key: "s", label: "Subject"}, {key: "f", label: "From"}], @Each(mails.rows, "r", {s: r.subject, f: r.from, act: Button("Open", Action([@OpenUrl("https://example.com")]))}), "Mail")
chart = Chart(["a", "b"], [{name: "Count", values: [1, null]}], "bar", "Volume", null, "kg")
mails = Query("user_email_read", {}, {rows: [{subject: "Hi", from: "a"}, {subject: "Yo", from: "b"}]})
m = Mutation("quiet_ui_apply", {each: [{itemKey: "s", toolName: "send", arguments: {}}]})`,
      options,
    );
    expect(program.status).toBe("ready");
    const fallback = uiTextFallback(program, { $q: "invoices" });
    expect(fallback).toBe(
      [
        "Inbox",
        "Search: invoices",
        "1. one",
        "2. two",
        "Mail: 2 rows (Subject, From)",
        "Volume: Count (kg)",
        "Draft",
      ].join("\n"),
    );
  });

  test("reads entities compactly, one per line, and marks unavailable values", () => {
    const program = validateUiProgram(
      `root = Stack([Text("Fares"), fares])
fares = List([Entity("Stagg EKG, white", "€115", [{text: "Used", tone: "muted"}, {text: "UK plug", tone: "negative"}], {label: "Kleinanzeigen", url: "https://example.com/a", age: "2d"}, null, {valueNote: "delivered"}), Entity("Gone fare", "€682", null, {label: "OTA"}, null, {unavailable: true}), Entity("Plain")], false, "row")`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(uiTextFallback(program)).toBe(
      [
        "Fares",
        "Stagg EKG, white - €115 delivered - Used, UK plug - Kleinanzeigen (https://example.com/a)",
        "Gone fare - €682 (unavailable) - OTA",
        "Plain",
      ].join("\n"),
    );
  });

  test("marks an entity's photo only for a reader judging what the owner saw", () => {
    const program = validateUiProgram(
      `root = List([Entity("Boxy tee", "€28", null, {label: "Gymshark"}, null, {image: "https://cdn.example/tee.jpg"}), Entity("Plain tee", "€20")], false, "row")`,
      options,
    );
    expect(uiTextFallback(program)).toBe("Boxy tee - €28 - Gymshark\nPlain tee - €20");
    expect(uiTextFallback(program, {}, { photos: true })).toBe(
      "Boxy tee - €28 - Gymshark - [photo]\nPlain tee - €20",
    );
  });

  test("reads a ranked shortlist with its caption, swatches and a scale", () => {
    const program = validateUiProgram(
      `root = Stack([leads, roast])
leads = List([Entity("Nubra UBA", "€20", [{text: "Hungary delivery not confirmed", tone: "negative"}], null, null, {swatches: [{text: "Raspberry", color: "#d94a6a"}, {text: "Coconut"}]}), Entity("Soma Kenya")], true, "row", "2 leads · prices exclude delivery")
roast = Scale("Roast", [{label: "The Barn", at: 50}, {label: "KaffeBox", at: 22, tone: "pick"}], "Ultralight", "Dark")`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(uiTextFallback(program)).toBe(
      [
        "2 leads · prices exclude delivery",
        "1. Nubra UBA - €20 - Hungary delivery not confirmed, Raspberry, Coconut",
        "2. Soma Kenya",
        "Roast: KaffeBox (pick), The Barn, from Ultralight to Dark",
      ].join("\n"),
    );
  });

  test("reads a design-4 card: status and gauge become text, unknowns stay out", () => {
    const program = validateUiProgram(
      `root = Stack([List([Entity("Soma Kenya", null, null, null, null, {swatchStyle: "strip", swatches: [{text: "Orange"}], status: {icon: "delivery", text: "HU €18", tone: "positive"}, gauge: {label: "Roast"}, mark: "SO"}), Entity("Monteblanco", "€18", null, null, null, {gauge: {label: "Roast", at: 24}, status: [{text: "Arrives by 1 Dec"}, {text: " ", tone: "warning"}]})])])`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(uiTextFallback(program)).toBe(
      [
        "Soma Kenya - Orange, HU €18, Roast",
        "Monteblanco - €18 - Arrives by 1 Dec, Roast, 24 on a scale of 100",
      ].join("\n"),
    );
  });

  test("uses declared defaults when nothing is saved and never calls tools", () => {
    const program = validateUiProgram(
      `root = Stack([Text("Hi " + $name), Text(@Count(mails.rows))])
$name = "there"
mails = Query("user_email_read", {}, {rows: [1, 2, 3]})`,
      options,
    );
    expect(uiTextFallback(program)).toBe("Hi there\n3");
  });

  test("an invalid program reads as unavailable", () => {
    expect(uiTextFallback(validateUiProgram("", options))).toBe(uiUnavailableText);
  });

  test("a program with only controls still has some text", () => {
    const program = validateUiProgram(`root = Stack([Input("q", $q, "Q")])`, options);
    expect(uiTextFallback(program)).toBe("Interactive content");
  });
});

describe("uiTextFallback v2 primitives", () => {
  test("a Card reads as title, content and footer; tags read; struck text and unknown sources do not", () => {
    const program = validateUiProgram(
      `root = Stack([Card("Move 2 meetings", [Text("Standup"), Text("Tue 9:00", "body", "muted", true), Tag("Overdue", "warning"), Source("mail:1")], [Text("Nothing is sent yet.", "caption")], [Source("query:mails")], [Button("Go", null, false, "primary", "text")])])
mails = Query("user_email_search", {}, {threads: []})`,
      options,
    );
    expect(program.status).toBe("ready");
    expect(uiTextFallback(program)).toBe(
      ["Move 2 meetings", "Standup", "Overdue", "Nothing is sent yet."].join("\n"),
    );
    expect(uiTextFallback(program, {}, { entityLabels: { "mail:1": "Re: invoice" } })).toContain(
      "Re: invoice",
    );
  });
});

describe("Timeline and Link fallback", () => {
  test("one line per day with the pick, its note and the other start times", () => {
    const program = validateUiProgram(
      `root = Stack([Timeline([{date: "2026-10-13", note: "55 min after your 16:30 finish", items: [{start: "16:00", end: "16:30", kind: "busy"}, {start: "16:30", kind: "option"}, {start: "17:25", end: "17:55", kind: "pick", label: "17:25 DEXA"}, {start: "18:15", kind: "option"}]}, {date: "2026-10-15", items: [{start: "10:00", end: "11:00", kind: "busy"}]}], "Slots"), Link("Book at Újbuda", "https://clinic.example/book")])`,
      { allowedMutationTools: [] },
    );
    expect(program.status).toBe("ready");
    expect(uiTextFallback(program)).toBe(
      [
        "Slots",
        "Tue 13 Oct: pick 17:25 (55 min after your 16:30 finish); also 16:30, 18:15",
        "Thu 15 Oct: nothing proposed",
        "Book at Újbuda (https://clinic.example/book)",
      ].join("\n"),
    );
  });
});

describe("Progress fallback", () => {
  test("states the step, the current stage with its facts and note, and what comes next", () => {
    const program = validateUiProgram(
      `root = Stack([Progress("DEXA scan", [{label: "Requested", state: "done"}, {label: "Clinic confirms", state: "waiting", detail: "Tue 27 Oct, 16:30", note: "Usually within one working day."}, {label: "Skipped", state: "skipped"}, {label: "Scan"}], "Request sent 10:04")])`,
      { allowedMutationTools: [] },
    );
    expect(program.status).toBe("ready");
    expect(uiTextFallback(program)).toBe(
      [
        "DEXA scan",
        "Step 2 of 4: Clinic confirms - Tue 27 Oct, 16:30",
        "Usually within one working day.",
        "Next: Scan",
      ].join("\n"),
    );
  });
});

describe("Flight fallback", () => {
  test("states the price, each leg, the extras, the note and the link", () => {
    const program = validateUiProgram(
      `root = Stack([Flight("Vienna ⇄ Calgary", "Round trip · 2 adults", "€1,900", "€950 / person", [{label: "Out", from: "VIE", to: "YYC", when: "Mon 10 May", carriers: "Condor, Alaska", duration: "16h 42m", stops: "2 stops", stopsDetail: "FRA, SEA"}, {label: "Return", from: "YYC", to: "VIE", when: "Mon 24 May"}], [{text: "Baggage not verified"}], "Google search price only.", {label: "Check Vienna fare", url: "https://flights.example/vie"})])`,
      { allowedMutationTools: [] },
    );
    expect(program.status).toBe("ready");
    expect(uiTextFallback(program)).toBe(
      [
        "Vienna ⇄ Calgary: €1,900 (€950 / person)",
        "Round trip · 2 adults",
        "Out VIE–YYC: Mon 10 May, Condor, Alaska, 16h 42m, 2 stops · FRA, SEA",
        "Return YYC–VIE: Mon 24 May, not verified",
        "Baggage not verified",
        "Google search price only.",
        "Check Vienna fare (https://flights.example/vie)",
      ].join("\n"),
    );
  });
});
