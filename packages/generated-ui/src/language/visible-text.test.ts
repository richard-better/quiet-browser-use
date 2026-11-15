import { expect, test } from "bun:test";
import { programVisibleText } from "../index";

test("visible components preserve content omitted from notifications", () => {
  const source = `
$query = "Visible value"
unused = Text("DEAD FACT")
root = Stack([Table([{key: "item", label: "Item"}, {key: "value", label: "Value"}], [{item: Text("Nested row"), value: Entity("Nested entity", "Every 3 hours")}]), Chart(["Monday"], [{name: "Checks", values: [3]}]), Progress("Parcel", [{label: "Ordered", state: "done", detail: "Original detail", events: [{time: "Yesterday", text: "Order confirmed"}]}, {label: "Shipped", state: "current", note: "Wait for delivery"}], "Checked now", {label: "Carrier"}), Entity("Repair", "Daily", [], {label: "Inbox", age: "Today"}, null, {badge: {text: "Active"}, eyebrow: "Collection"}), Card("Controls", [], [], [Text("Metadata")], [Button("Refresh", null, false, "normal", "Copy payload")], [Input("query", $query, "Search")]), Timeline([{date: "2028-05-05", items: [{start: "09:00", end: "10:00", kind: "busy", label: "Repair visit"}]}])])
`;
  const visible = programVisibleText(source);
  for (const text of [
    "Item: Nested row | Value: Nested entity - Every 3 hours",
    "Monday: Checks: 3",
    "Original detail",
    "Yesterday: Order confirmed",
    "Wait for delivery",
    "Checked now",
    "Carrier",
    "Active",
    "Collection",
    "Today",
    "Metadata",
    "Refresh",
    "Search: Visible value",
    "Repair visit",
  ])
    expect(visible).toContain(text);
  expect(visible).not.toContain("DEAD FACT");
  expect(programVisibleText('root = Unknown("INVALID FACT")')).toBe("");
});

test("tables preserve column associations and ignore data the owner cannot see", () => {
  const table = (swapped: boolean) =>
    `root = Table([{key: "owner", label: "Responsibility"}, {key: "schedule", label: "Schedule"}], [{id: "HIDDEN ROW ID", owner: "Parcel", schedule: "${swapped ? "09:00 and 17:00" : "Every 3 hours"}", hidden: "HIDDEN COLUMN"}, {owner: "Repair", schedule: "${swapped ? "Every 3 hours" : "09:00 and 17:00"}"}])`;
  const correct = programVisibleText(table(false));
  const swapped = programVisibleText(table(true));
  expect(correct).toContain("Responsibility: Parcel | Schedule: Every 3 hours");
  expect(swapped).toContain("Responsibility: Parcel | Schedule: 09:00 and 17:00");
  expect(correct).not.toContain("HIDDEN");
});

test("controls expose labels and selected choices without leaking action or option payloads", () => {
  const visible = programVisibleText(`$choice = "INTERNAL OPTION"
root = Card("Choose", [], [], [Text("Metadata")], [Button("Copy", null, false, "normal", "SECRET COPY PAYLOAD")], [Input("choice", $choice, "Schedule", "select", [{label: "Every 3 hours", value: "INTERNAL OPTION"}])])`);
  expect(visible).toContain("Schedule: Every 3 hours");
  expect(visible).toContain("Copy");
  expect(visible).not.toContain("INTERNAL OPTION");
  expect(visible).not.toContain("SECRET COPY PAYLOAD");
});

test("read-only queries use defaults without exposing arguments; invalid or dead content contributes nothing", () => {
  const source = `unused = Text("DEAD FACT")
rows = Query("user_email_read", {query: "HIDDEN ARGUMENT"}, {items: [{subject: "Visible subject"}]})
root = Table([{key: "subject", label: "Subject"}], rows.items)`;
  expect(programVisibleText(source)).toBe("Table\nRow 1: Subject: Visible subject");
  expect(programVisibleText(source + '\nbad = Unknown("INVALID FACT")')).not.toContain(
    "INVALID FACT",
  );
  expect(programVisibleText('root = Stack([Text("Valid sibling"), Unknown("INVALID FACT")])')).toBe(
    "",
  );
  expect(programVisibleText('root = Text("unfinished')).toBe("");
  expect(programVisibleText('root = Text("Old fact", "body", "normal", true)')).toBe("");
});

test("link destinations cannot supply visible evidence", () => {
  const hidden = "https://example.com/Parcel-every-four-hours-until-delivered";
  const source = `root = Stack([Link("Open", "${hidden}"), Entity("Parcel", null, null, {label: "Carrier", url: "${hidden}"}), Flight("Trip", null, null, null, [{label: "Out", from: "VIE", to: "YYC", when: "Monday"}], null, null, {label: "Check fare", url: "${hidden}"})])`;
  const visible = programVisibleText(source);
  for (const label of ["Open", "Parcel", "Carrier", "Trip", "Check fare"])
    expect(visible).toContain(label);
  expect(visible).not.toContain(hidden);
  expect(visible).not.toContain("every-four-hours");
});
