import {
  createParser,
  evaluate,
  evaluateElementProps,
  stripReactiveAssign,
  type ElementNode,
  type EvaluationContext,
} from "@openuidev/lang-core";
import { z } from "zod";
import { getQuietSchemaLibrary } from "./library";
import { uiUnavailableText } from "../reply/plain-text";
import { chartValueFormat } from "./chart-values";
import { entityView, quietPropSchemas } from "./primitives";
import { gaugeLine, gaugeView, hasPhotoSource, markView, statusViews } from "./entity-design";
import { flightLines, flightView } from "./flight";
import { mapLines, mapView } from "./map";
import { progressLines, progressView } from "./progress";
import { scaleLine, scaleView, swatchViews } from "./scale";
import { formatClock, timelineDayLine, timelineDays } from "./timeline";
import { validateUiProgram, type UiProgram, type UiVariableValue } from "./program";

const emptyUiText = "Interactive content";

export type UiFallbackOptions = {
  /** Labels of `Source` references, resolved by the app from authenticated tool results. */
  readonly entityLabels?: Readonly<Record<string, string>>;
  /** Mark an Entity drawn with a photo, for a reader who judges what the owner saw. */
  readonly photos?: boolean;
};

const scalarSchema = z.union([z.string(), z.number(), z.boolean()]);
const elementSchema = z.object({
  type: z.literal("element"),
  typeName: z.string(),
  props: z.record(z.string(), z.any()),
});

const flightFallbackSchema = quietPropSchemas.Flight.partial().extend({
  legs: z.array(z.unknown()).optional(),
  extras: z.array(z.unknown()).optional(),
});

type TextOptions = UiFallbackOptions & {
  readonly visible?: boolean;
  readonly context?: EvaluationContext;
};

type Evaluated = string | number | boolean | null | undefined | ElementNode | readonly Evaluated[];

/** One compact line: "title - value valueNote - facts - source label (url)". */
function entityLine(props: Readonly<Record<string, Evaluated>>, options: TextOptions): string[] {
  // A skipped optional argument evaluates to null.
  const present = Object.fromEntries(Object.entries(props).filter(([, value]) => value != null));
  const parsed = quietPropSchemas.Entity.partial().safeParse(present).data;
  if (!parsed?.title) return [];
  const entity = entityView({ ...parsed, title: parsed.title });
  const value = [entity.value, entity.valueNote].filter(Boolean).join(" ");
  const price = entity.unavailable ? [value, "(unavailable)"].filter(Boolean).join(" ") : value;
  const source = entity.source
    ? [
        entity.source.label,
        entity.source.url && !options.visible ? `(${entity.source.url})` : undefined,
      ]
        .filter(Boolean)
        .join(" ")
    : "";
  return [
    [
      entity.title,
      ...(options.visible
        ? [
            entity.badge?.text,
            entity.eyebrow,
            entity.date,
            markView(entity.mark, entity.markColor)?.text,
          ]
        : []),
      price,
      [
        ...(entity.facts ?? []).map((fact) => fact.text),
        ...swatchViews(entity.swatches).map((swatch) => swatch.text),
        ...statusViews(entity.status).map((status) => status.text),
        ...[gaugeView(entity.gauge)].flatMap((gauge) => (gauge ? [gaugeLine(gauge)] : [])),
      ].join(", "),
      source,
      ...(options.visible ? [entity.source?.age] : []),
      options.photos && hasPhotoSource(entity.image) ? "[photo]" : undefined,
    ]
      .filter(Boolean)
      .join(" - "),
  ];
}

function lines(value: Evaluated, options: TextOptions): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => lines(item, options));
  const element = elementSchema.safeParse(value);
  if (!element.success) {
    const plain = scalarSchema.safeParse(value);
    return plain.success && String(plain.data) ? [String(plain.data)] : [];
  }
  const { props } = element.data;
  switch (element.data.typeName) {
    case "Text": {
      // Struck-through text no longer holds, so it is not part of the message.
      if (props["strike"] === true) return [];
      // Expressions can evaluate to numbers, which the renderer shows as text.
      const text = scalarSchema.safeParse(props["text"]);
      return text.success && String(text.data) ? [String(text.data)] : [];
    }
    case "Stack":
      return lines(quietPropSchemas.Stack.partial().safeParse(props).data?.children, options);
    case "List": {
      const list = quietPropSchemas.List.partial().safeParse(props).data;
      const items = (list?.children ?? []).flat();
      const itemLines = items.flatMap((item, index) => {
        const itemLines = lines(item, options);
        if (list?.ordered) return itemLines.map((line) => `${index + 1}. ${line}`);
        // An Entity is already one line of its own.
        if (elementSchema.safeParse(item).data?.typeName === "Entity") return itemLines;
        return itemLines.map((line) => `- ${line}`);
      });
      return list?.caption ? [list.caption, ...itemLines] : itemLines;
    }
    case "Table": {
      const table = quietPropSchemas.Table.partial().safeParse(props).data;
      const rows = table?.rows?.length ?? 0;
      const labels = (table?.columns ?? []).map((column) => column.label).filter(Boolean);
      const caption = table?.caption || "Table";
      if (options.visible)
        return [
          caption,
          ...(table?.rows ?? []).map(
            (row, index) =>
              `Row ${index + 1}: ${(table?.columns ?? []).map((column) => `${column.label}: ${lines(row[column.key], options).join("; ")}`).join(" | ")}`,
          ),
        ];
      return [
        `${caption}: ${rows} ${rows === 1 ? "row" : "rows"}${labels.length ? ` (${labels.join(", ")})` : ""}`,
      ];
    }
    case "Chart": {
      // A skipped optional argument, such as a null highlight before the unit, evaluates to null.
      const chart = quietPropSchemas.Chart.partial().safeParse(
        Object.fromEntries(Object.entries(props).filter(([, value]) => value != null)),
      ).data;
      if (options.visible)
        return [
          chart?.title || "Chart",
          ...(chart?.categories ?? []).map(
            (category, index) =>
              `${category}: ${(chart?.series ?? []).map((series) => `${series.name}: ${series.values[index] == null ? "no value" : chartValueFormat(chart?.unit).exact(series.values[index])}`).join("; ")}`,
          ),
        ];
      const names = (chart?.series ?? []).map((series) => series.name).filter(Boolean);
      const unit = chart?.unit ? ` (${chartValueFormat(chart.unit).unit})` : "";
      return [`${chart?.title || "Chart"}${names.length ? `: ${names.join(", ")}` : ""}${unit}`];
    }
    case "Image": {
      const alt = quietPropSchemas.Image.partial().safeParse(props).data?.alt;
      return alt ? [alt] : [];
    }
    case "Card": {
      const title = scalarSchema.safeParse(props["title"]);
      return [
        ...(title.success && String(title.data) ? [String(title.data)] : []),
        ...lines(props["children"], options),
        ...lines(props["footer"], options),
        ...(options.visible
          ? ["meta", "controls", "actions"].flatMap((key) => lines(props[key], options))
          : []),
      ];
    }
    case "Tag": {
      const text = scalarSchema.safeParse(props["text"]);
      return text.success && String(text.data) ? [String(text.data)] : [];
    }
    case "Source": {
      // The app resolves a source label at render time; without one there is nothing to say.
      const reference = quietPropSchemas.Source.partial().safeParse(props).data?.reference;
      const label = reference ? options.entityLabels?.[reference] : undefined;
      return label ? [label] : [];
    }
    case "Entity":
      return entityLine(props, options);
    case "Timeline": {
      const title = scalarSchema.safeParse(props["title"]);
      return [
        ...(title.success && String(title.data) ? [String(title.data)] : []),
        ...timelineDays(z.array(z.unknown()).safeParse(props["days"]).data ?? []).flatMap((day) =>
          options.visible
            ? [
                day.heading,
                ...day.items.map(
                  (item) =>
                    `${item.startText}${item.end === undefined ? "" : ` to ${formatClock(item.end)}`}: ${item.text}`,
                ),
                ...(day.note ? [day.note] : []),
              ]
            : [timelineDayLine(day)],
        ),
      ];
    }
    case "Progress": {
      const title = scalarSchema.safeParse(props["title"]);
      const view = progressView(z.array(z.unknown()).safeParse(props["stages"]).data ?? []);
      let stageLines: string[] = [];
      if (view) {
        stageLines = progressLines(view);
        if (options.visible)
          stageLines = view.stages.map(
            (stage) =>
              `${stage.label} (${stage.state}): ${[stage.detail, stage.time, stage.note, ...stage.events.map((event) => `${event.time}: ${event.text}`)].filter(Boolean).join("; ")}`,
          );
      }
      const present = Object.fromEntries(
        Object.entries(props).filter(([, value]) => value != null),
      );
      return [
        ...(title.success && String(title.data) ? [String(title.data)] : []),
        ...stageLines,
        ...(options.visible
          ? [
              scalarSchema.safeParse(props["asOf"]).data,
              quietPropSchemas.Progress.partial().safeParse(present).data?.source?.label,
            ].filter((text): text is string => Boolean(text))
          : []),
      ];
    }
    case "Flight": {
      // A skipped optional argument evaluates to null; legs and extras are checked one by one.
      const present = Object.fromEntries(
        Object.entries(props).filter(([, value]) => value != null),
      );
      const flight = flightFallbackSchema.safeParse(present).data;
      if (!flight?.title) return [];
      const view = flightView(flight.legs ?? [], flight.extras ?? []);
      const linkDestination = options.visible ? "" : ` (${flight?.link?.url})`;
      const price = [flight.price, flight.priceNote && `(${flight.priceNote})`].filter(Boolean);
      return [
        price.length ? `${flight.title}: ${price.join(" ")}` : flight.title,
        ...(flight.summary ? [flight.summary] : []),
        ...flightLines(view),
        ...(flight.note ? [flight.note] : []),
        ...(flight.link?.label ? [flight.link.label + linkDestination] : []),
      ];
    }
    case "Scale": {
      const scale = quietPropSchemas.Scale.partial().safeParse(
        Object.fromEntries(Object.entries(props).filter(([, value]) => value != null)),
      ).data;
      const view = scaleView(z.array(z.unknown()).safeParse(props["marks"]).data, scale?.colors);
      return view ? [scaleLine(view, scale?.title, scale?.from, scale?.to)] : [];
    }
    case "Map": {
      const title = scalarSchema.safeParse(props["title"]);
      const view = mapView(
        z.array(z.unknown()).safeParse(props["places"]).data,
        props["route"] === true,
      );
      return view
        ? mapLines(view, title.success ? String(title.data) || undefined : undefined)
        : [];
    }
    case "Link": {
      const link = quietPropSchemas.Link.partial().safeParse(props).data;
      if (!link?.label) return [];
      if (options.visible || !link.url) return [link.label];
      return [`${link.label} (${link.url})`];
    }
    case "Button":
      return options.visible
        ? [quietPropSchemas.Button.partial().safeParse(props).data?.label ?? ""].filter(Boolean)
        : [];
    case "Input": {
      if (!options.visible || !options.context) return [];
      const input = quietPropSchemas.Input.omit({ value: true }).partial().safeParse(props).data;
      if (!input?.label) return [];
      const current = z
        .union([scalarSchema, z.array(z.string())])
        .safeParse(stripReactiveAssign(props["value"], options.context));
      const initial = current.success ? current.data : "";
      const values = Array.isArray(initial) ? initial : [initial];
      const choices = input.kind === "select" || input.kind === "multiselect";
      const selected = values.map((value) => {
        if (choices) return input.options?.find((option) => option.value === value)?.label ?? "";
        return String(value);
      });
      return [
        `${input.label}: ${selected.join(", ")}`,
        ...(choices ? (input.options ?? []).map((option) => option.label) : []),
      ];
    }
    default:
      return [];
  }
}

/**
 * A plain-text rendering of a program for push, Live Activity and notifications. It reads only
 * the saved `$variable` values and the Query defaults in the source and never runs a tool.
 */
export function uiTextFallback(
  program: UiProgram,
  state: Readonly<Record<string, UiVariableValue>> = {},
  options: UiFallbackOptions = {},
): string {
  return programText(program, state, options);
}

/** Visible initial text only. Validates the whole source and never executes queries or actions. */
export function programVisibleText(source: string): string {
  const program = validateUiProgram(source, { allowedMutationTools: [], queries: true });
  if (
    program.status !== "ready" ||
    program.diagnostics.some((diagnostic) => diagnostic.severity === "error")
  )
    return "";
  return programText(program, {}, { visible: true });
}

function programText(
  program: UiProgram,
  state: Readonly<Record<string, UiVariableValue>>,
  options: TextOptions,
): string {
  if (program.status !== "ready") return options.visible ? "" : uiUnavailableText;
  try {
    const parsed = createParser(getQuietSchemaLibrary().toJSONSchema(), "root").parse(
      program.source,
    );
    if (!parsed.root) return options.visible ? "" : uiUnavailableText;
    const defaults = new Map(parsed.queryStatements.map((query) => [query.statementId, query]));
    const declared = new Map(
      program.variables.map((variable) => [variable.name, variable.default]),
    );
    const context: EvaluationContext = {
      getState: (name) => (name in state ? state[name] : declared.get(name)),
      resolveRef: (name) => {
        const query = defaults.get(name);
        return query?.defaultsAST ? evaluate(query.defaultsAST, context) : undefined;
      },
    };
    const evaluated = evaluateElementProps(parsed.root, {
      ctx: context,
      library: getQuietSchemaLibrary(),
      store: null,
    });
    const result = lines(evaluated, { ...options, context })
      .join("\n")
      .trim();
    return result || (options.visible ? "" : emptyUiText);
  } catch {
    return options.visible ? "" : uiUnavailableText;
  }
}
