import { markReactive, tagSchemaId } from "@openuidev/lang-core";
import { z } from "zod";
import { entityVariants, gaugeSchema, statusesSchema, swatchStyles } from "./entity-design";
import { flightExtraSchema, flightLegSchema } from "./flight";
import { mapPlaceSchema } from "./map";
import { progressStageSchema } from "./progress";
import { maxSwatches, scaleMarkSchema, swatchSchema } from "./scale";
import { timelineDaySchema } from "./timeline";

/** A value an input can be bound to with a `$variable`. */
const bindingValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
markReactive(bindingValueSchema);

/** A `$variable` that holds a list of strings, such as the selected row keys of a table. */
const stringArrayBindingSchema = z.array(z.string()).optional();
markReactive(stringArrayBindingSchema);

/** A child slot. `validateUiProgram` limits which expressions may fill it. */
const nodeSchema = z.any();
tagSchemaId(nodeSchema, "Node");

/** A table cell: plain text, a number, a boolean, null, or a component node such as a Button. */
const cellSchema = z.any();
tagSchemaId(cellSchema, "Cell");

/** An `Action([...])` expression, or a reference to one. */
const actionExpressionSchema = z.any();
tagSchemaId(actionExpressionSchema, "ActionExpression");

const stackSchema = z.object({
  children: z.array(nodeSchema),
  direction: z.enum(["column", "row"]).default("column"),
  gap: z.enum(["none", "small", "medium", "large"]).default("medium"),
  wrap: z.boolean().default(true),
});

const textSchema = z.object({
  text: z.string(),
  style: z.enum(["body", "title", "caption"]).default("body"),
  tone: z.enum(["normal", "muted", "positive", "negative"]).default("normal"),
  /** Struck through: a value that no longer holds, such as the old time of a moved meeting. */
  strike: z.boolean().default(false),
});

const listSchema = z.object({
  children: z.array(nodeSchema),
  ordered: z.boolean().default(false),
  /** How Entity children lay out. A renderer rule: list stacks, row goes side by side, compact is small. */
  layout: z.enum(["list", "row", "compact"]).default("list"),
  /** One line said once for every item, such as "3 leads · prices exclude delivery". */
  caption: z.string().optional(),
});

const tableSchema = z.object({
  columns: z.array(z.object({ key: z.string(), label: z.string() })),
  rows: z.array(z.record(z.string(), cellSchema)),
  caption: z.string().optional(),
  /** The column key whose value identifies a row. Stable and unique. */
  rowKey: z.string().default("id"),
  /** Row keys the owner picked. Rows get a toggle when this is set. */
  selected: stringArrayBindingSchema,
  /** Row keys whose toggle cannot change. */
  readOnlyKeys: z.array(z.string()).optional(),
});

const inputSchema = z.object({
  name: z.string(),
  value: bindingValueSchema,
  label: z.string(),
  kind: z
    .enum([
      "text",
      "multiline",
      "number",
      "toggle",
      "select",
      "multiselect",
      "date",
      "time",
      "datetime",
    ])
    .default("text"),
  options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  /** The value is the model's guess. It reads as tentative until the owner edits it. */
  guessed: z.boolean().default(false),
  disabled: z.boolean().default(false),
});

const buttonSchema = z.object({
  label: z.string(),
  action: actionExpressionSchema.optional(),
  disabled: z.boolean().default(false),
  tone: z.enum(["normal", "primary", "destructive"]).default("normal"),
  /** Copies this text to the clipboard. Use instead of `action`. */
  copyText: z.string().optional(),
  /** Opens a mail draft in the owner's mail app. It never sends. Use instead of `action`. */
  compose: z.object({ to: z.string(), subject: z.string(), body: z.string() }).optional(),
  /** The block is done once the single Mutation this button runs has fully succeeded. */
  completesBlock: z.boolean().default(false),
});

const imageSchema = z.object({
  source: z.string(),
  alt: z.string(),
  aspectRatio: z.number().optional(),
});

const chartSchema = z.object({
  categories: z.array(z.string()),
  series: z.array(z.object({ name: z.string(), values: z.array(z.number().nullable()) })),
  kind: z.enum(["bar", "line"]).default("bar"),
  title: z.string().optional(),
  highlight: z.object({ category: z.string(), series: z.string() }).optional(),
  /**
   * What the values count: an ISO 4217 currency code such as "USD" or "EUR" draws them as money,
   * any other short unit such as "kg", "h" or "%" follows each number.
   */
  unit: z.string().optional(),
});

/** The rarely used Entity fields, as one object so the call keeps a short positional prefix. */
const entityDetailsSchema = z.object({
  /** Qualifies the value, such as "delivered" or "for 31". */
  valueNote: z.string().optional(),
  /** A literal https address. Renderers draw no image until an image proxy exists. */
  image: z.string().optional(),
  badge: z
    .object({
      text: z.string(),
      tone: z.enum(["normal", "positive", "warning", "negative"]).default("normal"),
    })
    .optional(),
  eyebrow: z.string().optional(),
  /** An ISO date. Renders as a calendar tile instead of an image. */
  date: z.string().optional(),
  /** Strikes the value through. */
  unavailable: z.boolean().optional(),
  /** Literal text sent to the assistant when the card is tapped or long-pressed. */
  ask: z.string().optional(),
  /** Tasting notes or colours as dots with a word, such as {text: "Raspberry", color: "#d94a6a"}. */
  swatches: z.array(swatchSchema).max(maxSwatches).optional(),
  /** dots (default) draws a dot per note; strip draws one colour strip with the words under it. */
  swatchStyle: z.enum(swatchStyles).optional(),
  /** A bar with a marker for one option position, such as {label: "Roast", at: 24}. Faded without at. */
  gauge: gaugeSchema.optional(),
  /** The one decisive fact, or two for a footer with one on each side. warning is amber with a "!". */
  status: statusesSchema.optional(),
  /** One to three letters for the brand tile (more are cut), such as "NU". */
  mark: z.string().optional(),
  /** A hex colour for the brand tile. */
  markColor: z.string().optional(),
  /** A literal https address of the brand logo. Drawn in place of the mark once logos load. */
  logo: z.string().optional(),
  /** product (default): the price sits in its own row. bundle: a wide photo with the total beside the name. */
  variant: z.enum(entityVariants).optional(),
});

/** The keys an Entity `details` object may hold. */
export const entityDetailKeys: readonly string[] = entityDetailsSchema.keyof().options;

const entitySchema = z.object({
  title: z.string(),
  /** The headline number, formatted by the model, such as "€115". */
  value: z.string().optional(),
  facts: z
    .array(
      z.object({
        text: z.string(),
        tone: z.enum(["normal", "muted", "negative"]).default("normal"),
      }),
    )
    .max(3)
    .optional(),
  source: z
    .object({
      label: z.string(),
      url: z.string().optional(),
      age: z.string().optional(),
    })
    .optional(),
  /** A literal https address, the destination of Open. */
  url: z.string().optional(),
  details: entityDetailsSchema.optional(),
});

const cardSchema = z.object({
  title: z.string(),
  children: z.array(nodeSchema),
  footer: z.array(nodeSchema).optional(),
  meta: z.array(nodeSchema).optional(),
  actions: z.array(nodeSchema).optional(),
  controls: z.array(nodeSchema).optional(),
});

const sourceSchema = z.object({ reference: z.string() });

const tagSchema = z.object({
  text: z.string(),
  tone: z.enum(["normal", "muted", "positive", "negative", "warning"]).default("normal"),
});

const timelineSchema = z.object({
  days: z.array(timelineDaySchema),
  title: z.string().optional(),
});

const progressSchema = z.object({
  title: z.string(),
  stages: z.array(progressStageSchema),
  /** Where the facts were read and when, such as "Checked 19:17" or "Zalando email, 07:58". */
  asOf: z.string().optional(),
  /** Where the owner follows or acts on it. url is a literal https address. */
  source: z.object({ label: z.string(), url: z.string().optional() }).optional(),
});

const flightSchema = z.object({
  /** The route, such as "Budapest ⇄ Calgary". */
  title: z.string(),
  /** Trip type, travellers and airlines, such as "Round trip · 2 adults · Wizz Air + WestJet". */
  summary: z.string().optional(),
  /** The total for every traveller, formatted by the model in the owner's currency. */
  price: z.string().optional(),
  /** Qualifies the price, such as "€570 / person · 445,040 Ft". */
  priceNote: z.string().optional(),
  legs: z.array(flightLegSchema),
  /** Bags and costs the fare leaves out, one per line. */
  extras: z.array(flightExtraSchema).optional(),
  /** One line on how the price was checked and what it does not cover. */
  note: z.string().optional(),
  /** Where the owner checks or books the fare. url is a literal https address. */
  link: z.object({ label: z.string(), url: z.string() }).optional(),
  /** The airline codes of the option in order, such as ["W6", "WS"]. */
  airlines: z.array(z.string()).max(4).optional(),
});

const scaleSchema = z.object({
  /** What the scale measures, such as "Roast, from what each seller lists". */
  title: z.string(),
  marks: z.array(scaleMarkSchema),
  /** The start and end of the scale, such as "Ultralight" and "Dark". */
  from: z.string().optional(),
  to: z.string().optional(),
  /** Hex colours for the track from start to end, such as a roast from pale to dark. */
  colors: z.array(z.string()).optional(),
});

const mapSchema = z.object({
  places: z.array(mapPlaceSchema),
  /** What the places are, such as "Dinner near your hotel". */
  title: z.string().optional(),
  /** Joins the places with a line in their order, such as a walking day. */
  route: z.boolean().optional(),
});

const linkSchema = z.object({
  label: z.string(),
  /** A literal https address. */
  url: z.string(),
});

/** Prop schemas by primitive name, for code that reads evaluated props. */
export const quietPropSchemas = {
  Stack: stackSchema,
  Text: textSchema,
  List: listSchema,
  Table: tableSchema,
  Input: inputSchema,
  Button: buttonSchema,
  Image: imageSchema,
  Chart: chartSchema,
  Entity: entitySchema,
  Card: cardSchema,
  Source: sourceSchema,
  Tag: tagSchema,
  Timeline: timelineSchema,
  Progress: progressSchema,
  Flight: flightSchema,
  Link: linkSchema,
  Scale: scaleSchema,
  Map: mapSchema,
} as const;

/** How `validateUiProgram` treats a positional argument of a primitive. */
export type QuietPrimitiveSlots = {
  /** Props that hold child nodes. */
  readonly nodeProps: readonly string[];
  /** Props that hold an `Action(...)`. */
  readonly actionProps: readonly string[];
  /** Props that must be a `$variable` so the control is interactive. */
  readonly bindingProps: readonly string[];
};

const noSlots: QuietPrimitiveSlots = {
  nodeProps: [],
  actionProps: [],
  bindingProps: [],
};

/**
 * The primitives, in prompt order. Positional argument order is the key order of each Zod object,
 * so reordering props is a breaking change for stored programs.
 */
export const quietPrimitives = [
  {
    name: "Stack",
    description:
      "Lays children out in a column or a row. Use it as the root and to group related content.",
    props: stackSchema,
    slots: { ...noSlots, nodeProps: ["children"] },
  },
  {
    name: "Text",
    description:
      "A run of text. Use style title for headings and caption for small print. strike marks a value that no longer holds.",
    props: textSchema,
    slots: noSlots,
  },
  {
    name: "List",
    description:
      'A bulleted or numbered list. Each child is one item. For Entity children, layout picks the arrangement: "list" (default) stacks rows in one ruled box, for when a line of text decides; "row" puts the cards side by side; "compact" shows a name, one number and a source. ordered numbers a ranked shortlist. caption is one line said once for every item, such as "3 leads · none confirmed ultralight · prices exclude delivery".',
    props: listSchema,
    slots: { ...noSlots, nodeProps: ["children"] },
  },
  {
    name: "Table",
    description:
      "A table. Rows are objects keyed by column key. A cell is text, a number, null, or a component such as a Button or Input, for example per row with @Each. rowKey names the column that identifies a row (default id) and must be unique per row. selected is a $variable holding a list of row keys: the table then shows a toggle on each row. readOnlyKeys lists row keys whose toggle cannot change.",
    props: tableSchema,
    slots: { ...noSlots, bindingProps: ["selected"] },
  },
  {
    name: "Input",
    description:
      "A labelled control bound to a $variable. Kinds: text, multiline, number, toggle (boolean), select (needs options; four or fewer options show as a segmented control), multiselect (needs options; the $variable holds a list of the chosen values), date (ISO 8601 date string), time (ISO 8601 time string), datetime (ISO 8601 date and time string). Set guessed to true when the value is your guess rather than something the owner said or a tool returned. disabled stops edits.",
    props: inputSchema,
    slots: { ...noSlots, bindingProps: ["value"] },
  },
  {
    name: "Button",
    description:
      "A button. Give exactly one of action (an Action([...]) that runs), copyText (copies text to the clipboard) or compose (opens a mail draft with to, subject and body in the owner's mail app; it never sends). Mutations that change something outside this UI can need the owner's approval first. completesBlock marks the block as done once the one Mutation this button runs has fully succeeded.",
    props: buttonSchema,
    slots: { ...noSlots, actionProps: ["action"] },
  },
  {
    name: "Image",
    description: "An image with alt text. External addresses are shown as links.",
    props: imageSchema,
    slots: noSlots,
  },
  {
    name: "Chart",
    description:
      'A bar or line chart. Each series has one value per category, or null for a gap. highlight emphasizes one category of one series and labels its values. unit is what the values count: an ISO currency code such as "USD" or "EUR" for money, or a short unit such as "kg", "h" or "%"; leave it out for plain counts.',
    props: chartSchema,
    slots: noSlots,
  },
  {
    name: "Entity",
    description:
      'A display card for one thing the answer is about, such as a listing, clinic, product, fare or appointment. Arguments in order: title, value (the headline number for the quantity asked about, formatted by you, such as "€115"), facts (at most 3 of {text, tone: normal|muted|negative}; a problem is negative), source ({label, url, age}), url (literal https address opened by Open), details. Skip an argument you do not need with null, or stop after the last one you use. details is one object holding only the extras you need: {valueNote: "delivered", image: literal https address, badge: {text, tone: normal|positive|warning|negative}, eyebrow: "Cheapest", date: ISO date that shows a calendar tile instead of an image, unavailable: true strikes the value, ask: literal text sent to the assistant when the card is tapped, swatches: tasting notes or colours as [{text: "Raspberry", color: "#d94a6a"}], at most 5, swatchStyle: "strip" draws them as one colour strip with the words under it, gauge: {label: "Roast", at: 0 to 100, colors} a bar with a marker for where this option sits on a spectrum the owner cares about (leave at out when unknown, the bar fades), status: {icon: delivery|stock|date|none, text: "HU €18", tone: positive|normal|muted|warning} the one decisive fact in the card footer, or two of them in an array, warning is amber, mark: "NU" and markColor: "#1d1d1f" a brand tile of one to three letters, logo: literal https address, variant: "bundle" for a box or set whose value is a total shown beside the name}. Leave out whatever is unknown: the card draws it blank. url, source url, image, logo and ask must be literal text, never computed from data. Never invent prices, availability, times or sources.',
    props: entitySchema,
    slots: noSlots,
  },
  {
    name: "Card",
    description:
      "The container of a block: a title, content, an optional footer line, meta (Source and Tag), controls (Inputs that tune the content) and actions (Buttons). A block is normally one Card with at most one primary Button.",
    props: cardSchema,
    slots: {
      ...noSlots,
      nodeProps: ["children", "footer", "meta", "actions", "controls"],
    },
  },
  {
    name: "Source",
    description:
      'Where the data came from. Pass "query:<statement>" for a Query you declared, or a reference from a tool result. The app shows the label, link, time and whether it was verified; you do not write them.',
    props: sourceSchema,
    slots: noSlots,
  },
  {
    name: "Tag",
    description:
      "A short label for a fact about the content, such as Overdue or New. Never use it for status of running, applying or verifying: the app shows that.",
    props: tagSchema,
    slots: noSlots,
  },
  {
    name: "Timeline",
    description:
      'Draws candidate times against the calendar on a time axis, one day per entry of days: {date: ISO date, items: [{start: "HH:MM", end: "HH:MM", kind: busy|pick|option, label}], note}. Use it when the question is about fitting times into days, instead of a table of busy times and start times. busy is time already taken, pick is the best slot of that day (at most one), option is another possible slot; end is optional for an option that is only a start time. note is one line giving the reason for the pick, such as "55 min after your 16:30 finish". Give at most 7 days and 40 items per day. 24-hour times, same timezone for all.',
    props: timelineSchema,
    slots: noSlots,
  },
  {
    name: "Progress",
    description:
      'Where something stands across a fixed set of stages, such as a parcel, a booking request, an application, a refund or your own multi-step task. Arguments in order: title, stages, asOf (where the facts were read and when, such as "Checked 19:17"), source ({label, url}: where the owner follows it, url a literal https address). A stage is {label, state, detail, time, note, events}. state is done, current (in progress), waiting (the next move belongs to someone else, such as a clinic confirming), blocked (it needs the owner; note says why and by when), skipped (no longer applies, such as delivery when picking up) or upcoming (the default). At most one stage is current, waiting or blocked. List every stage, including future ones, by name only: never write Pending and never predict a time the source did not give. Put individual scans or updates in the events of that stage as {time, text}, so the stages stay few. Give at most 8 stages.',
    props: progressSchema,
    slots: noSlots,
  },
  {
    name: "Flight",
    description:
      'One flight option the owner compares or books: a card with the route, the total, a row per leg and what the fare leaves out. Arguments in order: title (the route, such as "Budapest ⇄ Calgary"), summary ("Round trip · 2 adults · Wizz Air + WestJet"), price (the total for every traveller in one currency, formatted by you, such as "€1,140"), priceNote ("€570 / person · 445,040 Ft"), legs, extras, note, link ({label, url}: where to check or book, url a literal https address), airlines (IATA codes in order, such as ["W6", "WS"]). A leg is {label: "Out", from: "BUD", to: "YYC", when: "16 May", carriers: "Wizz Air, WestJet", duration: "26h 30m", durationTone: normal|positive|warning, via: [{airport: "KEF", selfTransfer: true}] with one entry per stop in order ([] for a direct flight; changeTo: "LTN" when the next flight leaves from another airport)}. Leave out what the source did not give: a leg without duration and via is drawn blank. An extra is {text, kind: included|excluded|extra|unknown, warning}, such as {text: "No checked bag", kind: "excluded", warning: true}. note is one line on how the price was checked and what it does not cover. Give at most 6 legs and 6 extras.',
    props: flightSchema,
    slots: noSlots,
  },
  {
    name: "Link",
    description:
      'A standalone external link such as "Book at Újbuda", for pointing to where the owner can act. url must be a literal https address copied from a tool result, never computed from data.',
    props: linkSchema,
    slots: noSlots,
  },
  {
    name: "Scale",
    description:
      'Places options along one spectrum the owner cares about, such as roast from ultralight to dark, or spice, noise or difficulty. Arguments in order: title ("Roast, from what each seller lists"), marks, from ("Ultralight"), to ("Dark"), colors (2 to 5 hex colours for the track from start to end). A mark is {label: "KaffeBox · light filter", at: 0 to 100, tone: pick|normal|warning}: pick for the recommended option, warning for one that misses what the owner wants. Give at most 6 marks, and only positions the sources support.',
    props: scaleSchema,
    slots: noSlots,
  },
  {
    name: "Map",
    description:
      'Shows where places are on a map, such as restaurants near a hotel or the stops of a day. Arguments in order: places, title ("Dinner near Hotel Clark"), route (true joins the places with a line in their order, such as a walking day). A place is {name, lat, lon, label: "4 min walk", tone: pick|normal|warning, url: literal https address}: pick for the recommended place, warning for one that misses what the owner wants. lat and lon are numbers copied from a tool result, never estimated or recalled. Give at most 12 places.',
    props: mapSchema,
    slots: noSlots,
  },
] as const;

export type QuietPrimitive = (typeof quietPrimitives)[number];
export type QuietPrimitiveName = QuietPrimitive["name"];

/** The props a renderer for primitive `Name` receives. */
export type QuietPropsOf<Name extends QuietPrimitiveName> = z.infer<
  Extract<QuietPrimitive, { name: Name }>["props"]
>;

/** Positional prop names of a primitive. */
export function primitivePropNames(name: string): string[] {
  const primitive = quietPrimitives.find((candidate) => candidate.name === name);
  return primitive ? [...primitive.props.keyof().options] : [];
}

type EntityProps = z.infer<typeof entitySchema>;

/** An Entity with its `details` folded into the top level, for renderers and the text fallback. */
export type QuietEntityView = Omit<EntityProps, "details"> & z.infer<typeof entityDetailsSchema>;

/** Flattens `details` into the Entity props. A skipped (null) argument reads as absent. */
export function entityView(props: EntityProps): QuietEntityView {
  const { details, ...rest } = props;
  return { ...rest, ...details };
}
