import { describe, expect, test } from "bun:test";
import { displayExamples } from "../language/examples";
import { scanOpenUiFences } from "../reply/fences";
import { validateUiProgram } from "../language/program";
import { compareTableExample, quietUiSystemPrompt, reviewThenApplyExample } from "./system-prompt";

describe("quiet prompt", () => {
  test("assistant-action authoring exposes inputs without declaring callable mutation tools", () => {
    const prompt = quietUiSystemPrompt({
      assistantActions: true,
      writes: false,
      tools: [{ name: "user_email_send", inputSchema: {}, outputSchema: {} }],
    });
    expect(prompt).toContain("Button(");
    expect(prompt).toContain("Input(");
    expect(prompt).toContain("@ToAssistant");
    expect(prompt).toContain("Do not use Query, Mutation or @Run");
    expect(prompt).not.toContain("user_email_send");
    const source = `root = Stack([note, reply])
$note = ""
note = Input("note", $note, "Your note")
reply = Button("Reply", Action([@ToAssistant("Reply with my note")]))`;
    expect(
      validateUiProgram(source, { writes: false, queries: false, allowedMutationTools: [] }).status,
    ).toBe("ready");
  });

  test("the prompt teaches fenced blocks, bindings and tools", () => {
    const prompt = quietUiSystemPrompt({
      writes: true,
      tools: [
        {
          name: "user_email_read",
          description: "Read email",
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    expect(prompt).toContain("```openui-lang");
    expect(prompt).toContain("Inline Mode");
    expect(prompt).toContain("Edit Mode");
    expect(prompt).toContain("Query(");
    expect(prompt).toContain("user_email_read");
    expect(prompt).toContain("Input (kind select");
    expect(prompt).not.toContain("Your ENTIRE response");
    expect(prompt).toContain('extends="<blockId>"');
    expect(prompt).toContain("Review then apply");
    expect(prompt).toContain("quiet_ui_apply");
    expect(prompt).toContain("guessed = true");
    expect(prompt).toContain("Answer in plain text");
    expect(prompt).toContain("Never write execution status");
    expect(prompt).toContain("Compare table with a filter");
  });

  test("the examples are valid programs", () => {
    for (const example of [reviewThenApplyExample, compareTableExample, ...displayExamples]) {
      const [block] = scanOpenUiFences(example).filter((s) => s.kind === "openui");
      expect(block?.kind).toBe("openui");
      const program = validateUiProgram(block?.kind === "openui" ? block.source : "", {
        allowedMutationTools: ["user_calendar_update_event"],
        writes: true,
        queries: true,
      });
      expect(program.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(program.status).toBe("ready");
    }
  });

  test("without tools the prompt has no Query section", () => {
    const prompt = quietUiSystemPrompt({ writes: true });
    expect(prompt).not.toContain("## Query");
    expect(prompt).toContain("$variables");
  });
});

describe("display-first prompt", () => {
  const prompt = quietUiSystemPrompt();

  test("describes display primitives and none of the write surface", () => {
    for (const name of [
      "Stack(",
      "Text(",
      "List(",
      "Entity(",
      "Table(",
      "Chart(",
      "Tag(",
      "Image(",
      "Card(",
      "Timeline(",
      "Link(",
      "Map(",
    ]) {
      expect(prompt).toContain(name);
    }
    for (const gone of [
      "Input(",
      "Button(",
      "Source(",
      "Mutation",
      "Query",
      "quiet_ui_apply",
      "$variable",
      "guessed",
      "@Run",
      "@Set",
    ]) {
      expect(prompt).not.toContain(gone);
    }
    expect(prompt).toContain("@ToAssistant");
    expect(prompt).toContain("@OpenUrl");
    expect(prompt).toContain('extends="<blockId>"');
  });

  test("asks for coordinates copied from tool results on a Map", () => {
    expect(prompt).toContain("never estimate or recall coordinates");
    expect(prompt).toContain("At most 12 places");
  });

  test("teaches the Entity call shape with a details object", () => {
    expect(prompt).toContain("Entity(title, value, facts, source, url, details)");
    expect(prompt).not.toContain("argument slots");
  });

  test("teaches the display rules", () => {
    expect(prompt).toContain("Answer in plain text");
    expect(prompt).toContain("choose between or compare options");
    expect(prompt).toContain("picks the winner");
    expect(prompt).toContain("at most about 6 Entities");
    expect(prompt).toContain("Never invent prices, availability, times, sources");
    expect(prompt).toContain("Leave out what you do not know");
    expect(prompt).toContain("What each part of a compared Entity is for");
    expect(prompt).toContain("What each part of a Flight is for");
    expect(prompt).toContain("Cancelled, Added, Moved");
    expect(prompt).toContain("Text strike");
  });

  test("keeps the reply text short and the gauge and valueNote honest", () => {
    expect(prompt).toContain("bold pick of at most about 12 words");
    expect(prompt).toContain("only when it changes the decision");
    expect(prompt).toContain("follow-up question");
    expect(prompt).toContain("label names the scale");
    expect(prompt).toContain("Leave the gauge off every card when no card has a position");
    expect(prompt).toContain("valueNote is at most about 3 words");
  });

  test("teaches Timeline and Link", () => {
    expect(prompt).toContain("Timeline(");
    expect(prompt).toContain("Link(");
    expect(prompt).toContain("fitting times into days");
    expect(prompt).toContain("each day's note states the reason for its pick");
  });

  test("teaches Progress for where something stands", () => {
    expect(prompt).toContain("Progress(");
    expect(prompt).toContain("where something stands");
    expect(prompt).toContain("never write Pending");
    expect(prompt).toContain("Parcel tracking");
    expect(prompt).toContain("Booking request");
  });

  test("teaches Flight for comparing flight options", () => {
    expect(prompt).toContain("Flight(");
    expect(prompt).toContain("show each option as a Flight");
    expect(prompt).toContain("every price in one currency");
    expect(prompt).toContain("Flight options");
  });

  test("the examples are the display ones", () => {
    expect(displayExamples).toHaveLength(14);
    for (const title of [
      "Used kettles",
      "Clinics",
      "Products",
      "Flights",
      "Receipt",
      "DEXA",
      "DEXA slots on one day",
      "Parcel just posted",
      "Parcel tracking",
      "Booking request",
      "Flight options",
      "Where places are",
    ]) {
      expect(prompt).toContain(title);
    }
    expect(prompt).toContain("UK plug");
    expect(prompt).toContain("Best deal");
    expect(prompt).not.toContain("Review then apply");
  });

  test("display examples validate with the default display-only options", () => {
    for (const example of displayExamples) {
      const [block] = scanOpenUiFences(example).filter((s) => s.kind === "openui");
      const program = validateUiProgram(block?.kind === "openui" ? block.source : "", {
        allowedMutationTools: [],
      });
      expect(program.diagnostics).toEqual([]);
      expect(program.status).toBe("ready");
    }
  });

  test("writes keeps display guidance and adds the write surface", () => {
    const withWrites = quietUiSystemPrompt({ writes: true });
    expect(withWrites).toContain("Used kettles");
    expect(withWrites).toContain("Review then apply");
    expect(withWrites).toContain("Input(");
    expect(withWrites).toContain("Mutation");
  });
});
