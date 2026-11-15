import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MODEL_CLASS,
  effectiveModelClass,
  modelClassForTarget,
  modelTargetAvailable,
  modelTargetName,
  normalizeModelClasses,
  normalizeModelTarget,
  resolveModelClasses,
  setModelClasses,
  withModelClassReasoning,
} from "./model-classes";

const models = [
  { id: "flash", model: "flash", name: "Gemini Flash", provider: "google" },
  { id: "sol", model: "sol", name: "GPT Sol", provider: "openai" },
  { id: "opus", model: "opus", name: "Claude Opus", provider: "anthropic" },
  { id: "vision", model: "vision", name: "Vision", provider: "openai" },
];

describe("model class settings", () => {
  test("omits undefined optional fields before saving JSON settings", () => {
    expect(normalizeModelTarget({ model: "  flash ", provider: undefined })).toEqual({
      model: "flash",
    });
    expect(
      normalizeModelClasses({
        fast: { model: "flash", provider: undefined, reasoning: undefined },
      }),
    ).toEqual({ fast: { model: "flash" } });
  });

  test("a new owner has Quick alone, pointing at the default model", () => {
    expect(resolveModelClasses(undefined, { model: "flash", provider: "google" })).toEqual({
      fast: { model: "flash", provider: "google" },
    });
  });

  test("an unset class stays unset instead of being guessed from the catalog", () => {
    const classes = resolveModelClasses(
      { deep: { model: "opus", provider: "anthropic" } },
      { model: "flash", provider: "google" },
    );
    expect(setModelClasses(classes)).toEqual(["fast", "deep"]);
    expect(classes.standard).toBeUndefined();
    expect(classes.xdeep).toBeUndefined();
  });

  test("a saved Quick wins over the default model", () => {
    const classes = resolveModelClasses(
      { fast: { model: "sol", provider: "openai", reasoning: "low" } },
      { model: "flash", provider: "google" },
    );
    expect(classes.fast).toEqual({ model: "sol", provider: "openai", reasoning: "low" });
  });

  test("distinguishes classes that use the same model with different reasoning", () => {
    const classes = resolveModelClasses(
      {
        fast: { model: "sol", provider: "openai", reasoning: "low" },
        standard: { model: "sol", provider: "openai", reasoning: "high" },
      },
      { model: "sol", provider: "openai" },
    );

    expect(
      modelClassForTarget(classes, { model: "sol", provider: "openai", reasoning: "low" }),
    ).toBe("fast");
    expect(
      modelClassForTarget(classes, { model: "sol", provider: "openai", reasoning: "high" }),
    ).toBe("standard");

    expect(withModelClassReasoning(classes, "fast", "medium")).toMatchObject({
      fast: { model: "sol", provider: "openai", reasoning: "medium" },
      standard: { model: "sol", provider: "openai", reasoning: "high" },
    });
  });

  test("reasoning cannot be written onto a class the owner has not set", () => {
    const classes = resolveModelClasses(undefined, { model: "flash", provider: "google" });
    expect(withModelClassReasoning(classes, "deep", "high")).toEqual(classes);
  });
});

describe("effectiveModelClass", () => {
  const classes = resolveModelClasses(
    { deep: { model: "opus", provider: "anthropic" } },
    { model: "flash", provider: "google" },
  );

  test("runs the class a session named while it is still set", () => {
    expect(effectiveModelClass(classes, "deep")).toBe("deep");
  });

  test("falls back to the owner's default when the named class was cleared", () => {
    expect(effectiveModelClass(classes, "xdeep")).toBe(DEFAULT_MODEL_CLASS);
  });

  test("falls back to whatever is set when the owner's default was cleared too", () => {
    const deepOnly = { deep: { model: "opus", provider: "anthropic" } };
    expect(effectiveModelClass(deepOnly, "xdeep", "standard")).toBe("deep");
  });

  test("reports nothing when no class has a model", () => {
    expect(effectiveModelClass({}, "fast")).toBeUndefined();
  });
});

describe("modelTargetAvailable", () => {
  test("finds a saved target in the catalog by model and provider", () => {
    expect(modelTargetAvailable(models, { model: "sol", provider: "openai" })).toBe(true);
    expect(modelTargetAvailable(models, { model: "sol" })).toBe(true);
    expect(modelTargetAvailable(models, { model: "sol", provider: "google" })).toBe(false);
    expect(modelTargetAvailable(models, { model: "removed", provider: "opencode" })).toBe(false);
  });

  test("treats every target as available until the catalog has loaded", () => {
    expect(modelTargetAvailable([], { model: "removed", provider: "opencode" })).toBe(true);
  });
});

test("a saved target is named the way the catalog names it", () => {
  expect(modelTargetName(models, { model: "sol", provider: "openai" })).toBe("GPT Sol");
  expect(modelTargetName(models, { model: "sol", provider: "google" })).toBeUndefined();
  expect(modelTargetName(models, { model: "gone" })).toBeUndefined();
});
