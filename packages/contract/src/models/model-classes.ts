import { z } from "zod";

/** The fields of a model catalog entry that name the model a class points at. */
type CatalogModel = { id?: string; name?: string; model?: string; provider?: string };

export const MODEL_CLASS_IDS = ["fast", "standard", "deep", "xdeep"] as const;

export type ModelClassID = (typeof MODEL_CLASS_IDS)[number];
export type ModelTarget = { model: string; provider?: string; reasoning?: string };

/**
 * The classes the owner has set. Every class but Quick is optional (#142): a stock install has
 * one model, so four classes that all resolve to it are noise the owner has to read past. The
 * others appear once the owner points them at something.
 */
export type ModelClassSettings = {
  fast?: ModelTarget;
  standard?: ModelTarget;
  deep?: ModelTarget;
  xdeep?: ModelTarget;
};

/**
 * The Runtime's "provider/model" name. A model id can itself contain slashes
 * ("@cf/zai-org/glm-5.3"), so a named provider always prefixes it.
 */
export function qualifiedModel(model: string, provider?: string | null) {
  return provider ? `${provider}/${model}` : model;
}

/** Remove optional fields whose undefined values cannot cross the JSON command boundary. */
export function normalizeModelTarget(target: ModelTarget): ModelTarget {
  const model = target.model.trim();
  const provider = target.provider?.trim();
  const reasoning = target.reasoning?.trim();
  const normalized: ModelTarget = { model };
  if (provider) normalized.provider = provider;
  if (reasoning) normalized.reasoning = reasoning;
  return normalized;
}

export function normalizeModelClasses(classes: ModelClassSettings | undefined): ModelClassSettings {
  const normalized: ModelClassSettings = {};
  for (const id of MODEL_CLASS_IDS) {
    const target = classes?.[id];
    if (target) normalized[id] = normalizeModelTarget(target);
  }
  return normalized;
}

/** The class a stock install sets, and what a thread falls back to when its own class is unset. */
export const DEFAULT_MODEL_CLASS: ModelClassID = "fast";

export const MODEL_CLASS_DETAILS = {
  fast: { label: "Quick", description: "Quick, efficient side work" },
  standard: { label: "Balanced", description: "Everyday and background work" },
  deep: { label: "Deep", description: "Reasoning, planning, and synthesis" },
  xdeep: { label: "Thorough", description: "Complex problems and extended reasoning" },
} satisfies Record<ModelClassID, { description: string; label: string }>;

const targetSchema = z.object({
  model: z.string().trim().min(1),
  provider: z.string().trim().min(1).optional(),
  reasoning: z.string().trim().min(1).optional(),
});
const settingsSchema = z.object({
  fast: targetSchema.optional(),
  standard: targetSchema.optional(),
  deep: targetSchema.optional(),
  xdeep: targetSchema.optional(),
});

export const configuredModelClasses = settingsSchema.catch({}).parse;
export const configuredModelTarget = targetSchema.optional().catch(undefined).parse;

/**
 * The classes to show and run. Only what the owner saved, plus Quick, which always has a model
 * so a new install has something to run before the owner has chosen anything. Nothing is
 * inferred for the other three: an unset Deep used to become whichever catalog model happened to
 * match /pro/, which is a choice the owner never made.
 */
export function resolveModelClasses(
  configured: ModelClassSettings | undefined,
  defaultTarget: ModelTarget,
): ModelClassSettings {
  const saved = normalizeModelClasses(configuredModelClasses(configured));
  const classes: ModelClassSettings = {
    fast: saved.fast ?? normalizeModelTarget(defaultTarget),
  };
  for (const id of MODEL_CLASS_IDS) {
    const target = saved[id];
    if (target) classes[id] = target;
  }
  return classes;
}

/** The classes that have a model, in display order. */
export function setModelClasses(classes: ModelClassSettings): ModelClassID[] {
  return MODEL_CLASS_IDS.filter((id) => Boolean(classes[id]?.model));
}

/**
 * The class a thread or schedule actually runs under. A stored class the owner has since
 * cleared falls back to the owner's default, and then to whatever is set, so work that named
 * "Deep" a month ago still runs instead of failing on a class that no longer exists.
 */
export function effectiveModelClass(
  classes: ModelClassSettings,
  named: ModelClassID | undefined,
  ownerDefault: ModelClassID | undefined = DEFAULT_MODEL_CLASS,
): ModelClassID | undefined {
  const set = setModelClasses(classes);
  if (named && set.includes(named)) return named;
  if (ownerDefault && set.includes(ownerDefault)) return ownerDefault;
  return set[0];
}

/**
 * Whether a saved target is still in the catalog. A class keeps pointing at a model whose key the
 * owner removed, so settings can say so instead of showing it as usable. An empty catalog has not
 * loaded yet and proves nothing, so every target counts as available then.
 */
export function modelTargetAvailable(models: readonly CatalogModel[], target: ModelTarget) {
  if (!models.length) return true;
  return models.some(
    (option) =>
      (option.model || option.id || option.name) === target.model &&
      (!target.provider || option.provider === target.provider),
  );
}

/** The catalog's display name for a saved target, when the target is still in the catalog. */
export function modelTargetName(models: readonly CatalogModel[], target: ModelTarget) {
  return models.find(
    (option) =>
      (option.model || option.id || option.name) === target.model &&
      (!target.provider || option.provider === target.provider),
  )?.name;
}

export function modelClassForTarget(
  classes: ModelClassSettings | undefined,
  target: ModelTarget,
): ModelClassID | undefined {
  if (!classes || !target.model) return undefined;
  const order: ModelClassID[] = ["standard", "fast", "deep", "xdeep"];
  return order.find((id) => {
    const candidate = classes[id];
    return candidate ? modelTargetsMatch(candidate, target) : false;
  });
}

export function modelTargetsMatch(left: ModelTarget, right: ModelTarget) {
  return (
    left.model === right.model &&
    (!left.provider || !right.provider || left.provider === right.provider) &&
    (!left.reasoning || !right.reasoning || left.reasoning === right.reasoning)
  );
}

export function withModelClassReasoning(
  classes: ModelClassSettings,
  id: ModelClassID,
  reasoning: string,
) {
  const target = classes[id];
  if (!target) return classes;
  return { ...classes, [id]: { ...target, reasoning } } satisfies ModelClassSettings;
}
