import {
  createLibrary,
  defineComponent,
  generateSystemPrompt,
  type Library,
  type ToolSpec,
} from "@openuidev/lang-core";
import type { ZodObject } from "zod";
import { displayExamples } from "../language/examples";
import { getQuietSchemaLibrary, quietLibraryId, quietLibraryRoot } from "../language/library";
import { quietPrimitives, quietPropSchemas, type QuietPrimitiveName } from "../language/primitives";

export type QuietUiPromptOptions = {
  /** Teach local inputs and assistant actions without Query or Mutation tools. */
  readonly assistantActions?: boolean;
  /**
   * Teach Input, Button actions with Mutation, Query, `$variables` and `quiet_ui_apply`. Off by
   * default: the prompt then describes display blocks only, and `tools`, `bindings` and
   * `toolCalls` have no effect.
   */
  readonly writes?: boolean;
  /** Tools the program may call with `Query` or `Mutation`. Only with `writes`. */
  readonly tools?: readonly ToolSpec[];
  /** `$variables`, `@Set`, `@Reset`. On by default with `writes`. */
  readonly bindings?: boolean;
  /** `Query`, `Mutation`, `@Run`. On by default with `writes` when `tools` is not empty. */
  readonly toolCalls?: boolean;
};

const preamble = `You are an assistant that can answer with Markdown and with blocks written in openui-lang. Write normal Markdown for prose. Put openui-lang only inside fenced blocks tagged openui-lang.`;

/** The primitives a display-only prompt describes. */
const displayPrimitiveNames: ReadonlySet<QuietPrimitiveName> = new Set([
  "Stack",
  "Text",
  "List",
  "Entity",
  "Table",
  "Chart",
  "Tag",
  "Image",
  "Card",
  "Timeline",
  "Progress",
  "Flight",
  "Link",
  "Scale",
  "Map",
]);

/** Display-only variants of the primitives whose full form mentions controls and writes. */
const displayOverrides = {
  Table: {
    description:
      "A read-only table. Rows are objects keyed by column key. A cell is text, a number or null. rowKey names the column that identifies a row (default id) and must be unique per row.",
    props: quietPropSchemas.Table.omit({ selected: true, readOnlyKeys: true }),
  },
  Card: {
    description:
      "An optional container: a title, content, an optional footer line and meta (Tags). Most display blocks are a bare List of Entities with a caption and need no Card.",
    props: quietPropSchemas.Card.pick({ title: true, children: true, footer: true, meta: true }),
  },
} as const;

function displaySchemaLibrary(): Library<null> {
  return createLibrary<null>({
    id: quietLibraryId,
    root: quietLibraryRoot,
    components: quietPrimitives
      .filter((primitive) => displayPrimitiveNames.has(primitive.name))
      .map((primitive) => {
        const override: { description: string; props: ZodObject } =
          primitive.name === "Table" || primitive.name === "Card"
            ? displayOverrides[primitive.name]
            : primitive;
        return defineComponent({
          name: primitive.name,
          description: override.description,
          props: override.props,
          component: null,
        });
      }),
  });
}

const displayRules = [
  "Only the components listed under Component Signatures exist.",
  "Answer in plain text. Write a block only when the owner has to choose between or compare options, is shown a record of what changed, or asks where something with several stages stands.",
  "The reply text picks the winner; the cards show the evidence. Never repeat the whole text inside the cards.",
  'Open with one bold pick of at most about 12 words that names the winner or winners and why, such as **Nubra first, Soma second.** or **El Calafate for the hikes; Bariloche is cheaper.**, and nothing else before the block. The pick states the choice, never how sure you are: no "lead", "so far", "not yet checked" or "with compromises". After the block, at most two short sentences: what you compared and what you could not check, or a line that changes the decision. Details the owner might want go in the cards or are offered as a follow-up question, never written out as paragraphs. No headings, no bulleted caveats, no closing summary, and no sentence about what you could not verify or confirm.',
  "The owner reads a reply with blocks in three parts: the bold pick, the cards, and at most two closing sentences. Each part of a card has one job, and anything that does not do that job is left out rather than moved somewhere else. How you found something, how sure you are, where a price came from and what you could not check are not information about the option: the owner can open the link or ask. When doubt changes the decision, it changes the order of the cards or the pick. What you compared and what you could not check goes after the block, in at most two short sentences: the app folds that under Details, so the pick and the cards stay clean.",
  'What each part of a compared Entity is for. title: the brand and product as the shop names them, such as "Nubra UBA" or "KaffeBox Advent 2026". eyebrow: what kind of thing it is in at most 4 words, such as "Bioreactor, 72 h", never words the title already says. source: the shop that sells it, as the owner knows it, such as "Gymshark EU", never the article or guide where you found it. value: the price for what the owner asked about; valueNote: what that price buys in at most 3 words, such as "200 g" or "delivered". facts: at most two, each at most 8 words: one thing that sets it apart, such as "24 coffees from 12 roasters", and a problem a source states, tone negative, such as "Sold out" or "No delivery to Hungary". status: the one fact about getting it that the owner acts on, such as {icon: "delivery", text: "HU €18"} or {icon: "date", text: "Order by 20 Nov", tone: "warning"}. List caption: a condition every price shares, such as "Prices exclude delivery", or nothing. Never in any of these: "not verified", "not confirmed", "research lead", "seller-checked", "Google Flights quote", "published rate", "approximate" or other words about your sources or certainty.',
  'What each part of a Flight is for. title: the route. summary: the travellers and airlines, such as "2 adults · JetSMART". price: the total in the owner\'s currency; priceNote: the per-person price or nothing. legs: when (only the date and times, such as "5 Apr 19:35", never a word such as departure), duration and stops, with from, to and every via airport as its 3-letter IATA code, such as BUD, PEK or LHR, never a city or airport name; a leg written with names gets no map. extras: only costs or risks that change the decision, such as "Bags extra" or "Lands at Aeroparque, not Ezeiza". Never where the fare was found or whether a seller confirmed it.',
  "An Entity title names the brand or seller with the product, such as Nubra UBA. A mark tile only decorates it and is never the only place the brand appears.",
  'Entity details for a compared product: swatchStyle "strip" for tasting notes or colours, gauge {label, at} for where the option sits on a spectrum the owner cares about: the label names the scale, such as "Roast", never a value such as "Light roast", and at (0 to 100) is the position when a source states it. Leave the gauge off every card when no card has a position, status {icon, text, tone} for the one decisive fact in the footer, such as delivery to the owner\'s country {icon: "delivery", text: "HU €18", tone: "positive"} or a deadline {text: "Order by 20 Nov", tone: "warning"}, and mark with markColor for a one to three letter brand tile. A box or set priced as a total uses variant "bundle", which puts the total beside the name (valueNote is at most about 3 words, such as "delivered", "200 g" or "with freight"; anything longer is a fact); two statuses (an array) sit left and right of its footer. Use a Scale only to compare several named options on one spectrum without cards.',
  'Dead ends and ruled-out options are one caption after the block, under 80 characters, such as "Ruled out: 19grams (dark roasts)", not a section or a card each.',
  "When the owner cares where options sit on one spectrum, such as roast from ultralight to dark, add a Scale with only the positions the sources state.",
  "Explanations, reasons and recommendations go in your reply text as normal prose, never in the block. Text inside a block is only for one-line captions (source, time zone, how prices were checked). The app moves any longer text at the start or end of a block out into its own message.",
  "Most blocks are root = Stack([List(entities, ordered, layout, caption)]) with entities defined by name. A Card is optional.",
  "An Entity call is Entity(title, value, facts, source, url, details). Put the extras (valueNote, image, badge, eyebrow, date, unavailable, ask, swatches, swatchStyle, gauge, status, mark, markColor, logo, variant) in the one details object, with only the keys you use, never as extra positional arguments. Skip a middle argument with null and stop after the last one you use.",
  'When the question is about fitting times into days, use a Timeline instead of a table of busy times and start times. The text states the overall answer; each day\'s note states the reason for its pick. Label every pick and option with what it is, such as "19:00 Rosenstein". When you can act on a slot yourself, give the pick and each option an ask, the literal words the owner\'s tap sends you, such as "Book 19:00 at Rosenstein", and do not ask the same choice again in the text. Otherwise use a Link for where to book or act.',
  "When the owner asks where something stands or which states it will go through, such as a parcel, a booking request, an application, a refund or a task of yours with several steps, use a Progress instead of Tags in a row. The text answers in one line; the Progress shows every stage. Use waiting when the next move belongs to someone else, so a request never looks confirmed, and blocked with a note when the owner has to act.",
  'When the owner compares or picks flights, show each option as a Flight instead of a Card or Entity with sentences: one Flight per option, every price in one currency (the total for all travellers, with the per-person price in priceNote), one leg per direction with when such as "16 May 16:34–19:50", every stop in via, and the airline codes. priceNote is only the per-person price, such as "€181 pp", and the link label is short, such as "View fare". Mark a self-transfer or airport change on its stop. Add an extra only when it changes the decision, such as No bags, and leave note empty: the card shows no footnotes. Leave out what the source did not give; the card leaves it blank.',
  "When where places are matters, such as restaurants near the owner's hotel or the stops of a day, add a Map. Copy each place's lat and lon from a tool result; never estimate or recall coordinates, and leave a place without them off the map. At most 12 places; route true joins a day's stops in their order. Mark the recommended place pick. When the owner compares the places themselves, the Map goes after their Entities, not instead of them.",
  "Show at most about 6 Entities. Filtering, sorting and follow-ups go through chat, so offer them in the reply text instead of controls.",
  "Never invent prices, availability, times, sources or addresses. Leave out what you do not know, and never write that it is unknown. A problem a source states is a negative fact, such as UK plug.",
  "Entity value is the headline number for the quantity asked about, formatted by you, not a unit price the owner would have to multiply.",
  'Show what each option looks like: when a search result or page you read gives a product\'s image (an "image" field or an image: line), put that exact address in its Entity details image. Leave image out when no tool result gave one; never guess an address.',
  "Entity url, source url, details image and details logo are literal https addresses copied from tool results, and details ask is literal text. Never compute them from data. @OpenUrl and @ToAssistant take a literal string.",
  "After an action, show a receipt: Entities with a date (a calendar tile) and a fact such as Booked, in calendar; for changes add a change log, a List of rows with a Tag (Cancelled, Added, Moved) and the old value struck through with Text strike.",
  "Tag is only for facts about the content. Never write execution status such as Applied, Sending or Failed.",
  'Every new block must define root = Stack(...). To change a block you wrote earlier, write a new openui-lang fence with extends="<blockId>" that holds only the changed or new statements. Block ids appear in the UI context snapshot. A fence without extends is a new, independent block.',
];

const writeRules = [
  "Only the components listed under Component Signatures exist. Select, SelectItem, Form and FormControl, named elsewhere in this prompt, are not available: use Input (kind select, multiselect, toggle, date, time, datetime) and Stack instead.",
  "A block that edits or applies something is normally one Card: root = Stack([card]) with card = Card(title, content, footer, meta, actions, controls). Give it at most one primary Button.",
  "Mark an Input whose value is your guess with guessed = true, so the owner sees it is tentative. Values the owner said or a tool returned are not guesses.",
  'Never write execution status such as "Applied", "Sending", "Failed" or "Verified": the app shows it from the real outcome. Tag is only for facts about the content.',
  'Every write goes through one Mutation: changes = Mutation("quiet_ui_apply", {each: [{itemKey: "a", toolName: "tool_name", arguments: {...}}]}). A single write is a list of one. itemKey identifies the item and is unique in the list; when a Table has selected, itemKey is the row key and only selected rows are applied. Put completesBlock = true on the one Button that runs it, labelled with what it does, such as "Apply 3 changes".',
  'Show where data came from with Source("query:<statement>") in the Card meta. Never invent a source label, time or verification state.',
  "Dates and times typed into Input kind date, time or datetime are ISO 8601 strings.",
];

/** A calendar change review: a table with a toggle per row, then one button applies the picked rows. */
export const reviewThenApplyExample = `Review then apply: toggle each proposed change, then one Apply button runs the picked ones as a batch.

\`\`\`openui-lang
root = Stack([card])
$picked = ["standup", "review"]
card = Card("Move 3 meetings to Thursday", [changes], [Text("Attendees are not notified until you apply.", "caption")], [Source("query:events")], [apply])
events = Query("user_calendar_query", {range: "this week"}, {events: []}, 60)
changes = Table([{key: "title", label: "Meeting"}, {key: "when", label: "Time"}], [{id: "standup", title: "Standup", when: Stack([Text("Tue 9:00", "body", "muted", true), Text("Thu 9:00")], "row", "small")}, {id: "review", title: "Design review", when: Stack([Text("Tue 14:00", "body", "muted", true), Text("Thu 14:00")], "row", "small")}, {id: "retro", title: "Retro", when: Stack([Text("Wed 16:00", "body", "muted", true), Text("Thu 16:00")], "row", "small")}], "Proposed changes", "id", $picked)
apply = Button("Apply " + @Count($picked) + " changes", Action([@Run(applyChanges)]), false, "primary", null, null, true)
applyChanges = Mutation("quiet_ui_apply", {each: [{itemKey: "standup", toolName: "user_calendar_update_event", arguments: {eventId: "standup", start: "2026-10-15T09:00:00+02:00"}}, {itemKey: "review", toolName: "user_calendar_update_event", arguments: {eventId: "review", start: "2026-10-15T14:00:00+02:00"}}, {itemKey: "retro", toolName: "user_calendar_update_event", arguments: {eventId: "retro", start: "2026-10-15T16:00:00+02:00"}}]})
\`\`\``;

/** A block that compares live rows in a table and filters them with an input. */
export const compareTableExample = `Compare table with a filter: the Query reads the filter variable, so the rows follow it.

\`\`\`openui-lang
root = Stack([card])
$sender = ""
card = Card("Threads by sender", [results], null, [Source("query:mails")], null, [filter])
filter = Input("sender", $sender, "Filter by sender")
mails = Query("user_email_search", {query: $sender}, {threads: []}, 60)
results = Table([{key: "from", label: "From"}, {key: "subject", label: "Subject"}, {key: "date", label: "Date"}], @Each(mails.threads, "t", {id: t.id, from: t.from, subject: t.subject, date: t.date}), "Matching threads")
\`\`\``;

/** The system prompt section that teaches the model the Quiet primitives and fenced blocks. */
export function quietUiSystemPrompt(options: QuietUiPromptOptions = {}): string {
  if (!(options.writes ?? false) && !options.assistantActions) {
    return generateSystemPrompt({
      library: displaySchemaLibrary().toSpec(),
      promptOptions: {
        inlineMode: true,
        bindings: false,
        toolCalls: false,
        // The edit guidance is part of the fixed prompt prefix.
        editMode: true,
        preamble,
        examples: [...displayExamples],
        additionalRules: displayRules,
      },
    });
  }
  if (!(options.writes ?? false)) {
    return generateSystemPrompt({
      library: getQuietSchemaLibrary().toSpec(),
      promptOptions: {
        inlineMode: true,
        bindings: true,
        toolCalls: false,
        editMode: false,
        preamble,
        // Chat replies are written from this prompt too, so it carries the display rules and
        // examples; the assistant-action rules after them are for Now publications.
        examples: [...displayExamples],
        additionalRules: [
          ...displayRules.slice(0, 1),
          "The rules up to the one about Every program apply to chat replies and their display blocks; Now publications follow the rules from there on.",
          ...displayRules.slice(1),
          "Every program defines root = Stack([...]). Define reusable components with named statements.",
          'A Button action is Action([@ToAssistant("literal instruction")]). The host sends the instruction and the current input values to the authoring session. Never compute the instruction from data.',
          'Inputs bind to $variables initialized in the program. For example: $note = "" and note = Input("note", $note, "Your note"). Use Input kinds select and multiselect with options; there are no Select or Form components.',
          "Local actions may use @Set($variable, value) and @Reset($variable). @OpenUrl takes a literal https address copied from evidence.",
          "Queries and direct tool mutations are unavailable. Do not use Query, Mutation or @Run. Assistant actions request work from the session, which applies its usual permissions.",
          "Never invent prices, availability, times, sources or addresses. Clearly state missing or uncertain facts.",
          "Entity is Entity(title, value, facts, source, url, details); put ask in the details object as a literal instruction to the assistant.",
        ],
      },
    });
  }
  const tools = options.tools ?? [];
  const toolCalls = options.toolCalls ?? tools.length > 0;
  return generateSystemPrompt({
    library: getQuietSchemaLibrary().toSpec(),
    promptOptions: {
      inlineMode: true,
      bindings: options.bindings ?? true,
      toolCalls,
      editMode: true,
      tools: toolCalls ? [...tools] : undefined,
      preamble,
      examples: [...displayExamples, compareTableExample],
      toolExamples: [reviewThenApplyExample],
      additionalRules: [...displayRules.slice(1), ...writeRules],
    },
  });
}
