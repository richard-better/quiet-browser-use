import { z } from "zod";

/** The most stages one Progress draws. */
export const maxProgressStages = 8;
/** The most events one stage holds. */
export const maxProgressEvents = 12;
/** A bar with more stages than this drops the labels and shows "Next: …" instead. */
export const maxBarLabels = 4;

export const progressStates = [
  "done",
  "current",
  "waiting",
  "blocked",
  "skipped",
  "upcoming",
] as const;
export type ProgressState = (typeof progressStates)[number];

/** The states of the stage where things stand now. At most one stage has one of them. */
export const activeProgressStates: readonly ProgressState[] = ["current", "waiting", "blocked"];

const progressEventSchema = z.object({
  /** When it happened, as the source wrote it, such as "21 Oct 06:42". */
  time: z.string(),
  text: z.string(),
});

export const progressStageSchema = z.object({
  label: z.string(),
  state: z.enum(progressStates).default("upcoming"),
  /** Where or what, such as "Budapest sorting centre". */
  detail: z.string().optional(),
  /** When, as the source wrote it, such as "Today, 06:42". */
  time: z.string().optional(),
  /** One plain sentence: what the owner is waiting for, or why a blocked stage stopped. */
  note: z.string().optional(),
  /** Individual updates under this stage, newest first, so the stages stay few. */
  events: z.array(progressEventSchema).optional(),
});

type ProgressEventView = z.infer<typeof progressEventSchema>;

export type ProgressStageView = {
  readonly label: string;
  readonly state: ProgressState;
  readonly detail: string | undefined;
  readonly time: string | undefined;
  readonly note: string | undefined;
  readonly events: readonly ProgressEventView[];
};

/**
 * How a Progress lays out where there is room for both. compact: the stages on one line, with
 * only the current stage's facts. detailed: one stage per row with its facts, note and events.
 */
export type ProgressLayout = "compact" | "detailed";

export type ProgressView = {
  readonly stages: readonly ProgressStageView[];
  /** The index of the stage where things stand: the active one, else the last when complete. */
  readonly currentIndex: number;
  /** Every stage is done or skipped. */
  readonly complete: boolean;
  /** "Step 2 of 4", or "Complete". */
  readonly stepLabel: string;
  /** The detail and time of the current stage: "Budapest sorting centre · Today, 06:42". */
  readonly currentSummary: string;
  /** The label of the next stage that is not skipped, when there is one. */
  readonly next: string | undefined;
  /** detailed when stages other than the current one carry facts, or any stage has events. */
  readonly layout: ProgressLayout;
};

function optionalText(text: string | undefined): string | undefined {
  return text?.trim() ? text.trim() : undefined;
}

/**
 * The valid stages of a Progress and where things stand. A stage that cannot be drawn is left out,
 * so a renderer never has to guess; the validator reports such stages before a block is stored.
 */
export function progressView(stages: readonly unknown[]): ProgressView | undefined {
  const views = stages.slice(0, maxProgressStages).flatMap((raw): ProgressStageView[] => {
    const stage = progressStageSchema.safeParse(raw).data;
    if (!stage?.label.trim()) return [];
    return [
      {
        label: stage.label.trim(),
        state: stage.state,
        detail: optionalText(stage.detail),
        time: optionalText(stage.time),
        note: optionalText(stage.note),
        events: (stage.events ?? []).slice(0, maxProgressEvents),
      },
    ];
  });
  if (views.length === 0) return undefined;
  const complete = views.every((stage) => stage.state === "done" || stage.state === "skipped");
  const active = views.findIndex((stage) => activeProgressStates.includes(stage.state));
  // Without an active stage, things stand at the first stage not yet done.
  const firstOpen = views.findIndex((stage) => stage.state === "upcoming");
  let currentIndex;
  if (complete) currentIndex = views.length - 1;
  else if (active >= 0) currentIndex = active;
  else currentIndex = Math.max(firstOpen, 0);
  const current = views[currentIndex];
  const next = complete
    ? undefined
    : views.slice(currentIndex + 1).find((stage) => stage.state !== "skipped")?.label;
  const hasHistory = views.some(
    (stage, index) =>
      stage.events.length > 0 ||
      (index !== currentIndex && Boolean(stage.detail ?? stage.time ?? stage.note)),
  );
  return {
    stages: views,
    currentIndex,
    complete,
    stepLabel: complete ? "Complete" : `Step ${currentIndex + 1} of ${views.length}`,
    currentSummary: [current?.detail, current?.time].filter(Boolean).join(" · "),
    next,
    layout: hasHistory ? "detailed" : "compact",
  };
}

/** The text fallback of a Progress: the step, the current stage and its facts. */
export function progressLines(view: ProgressView): string[] {
  const current = view.stages[view.currentIndex];
  if (!current) return [];
  const facts = [current.detail, current.time].filter(Boolean).join(", ");
  return [
    `${view.stepLabel}: ${current.label}${facts ? ` - ${facts}` : ""}`,
    ...(current.note ? [current.note] : []),
    ...(view.next ? [`Next: ${view.next}`] : []),
  ];
}
