import {
  ActionRefused,
  keyboardField,
  selectValues,
  waitForSuggestions,
  refusedInput,
  pointerReachesField,
} from "./form-actions";
import { CredentialRedaction, type CredentialKind } from "./credential-redaction";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  BrowserContext,
  Dialog,
  Download,
  ElementHandle,
  FileChooser,
  Frame,
  Locator,
  Page,
  Request,
  Response,
} from "patchright";
import { errors } from "patchright";
import { z } from "zod";
import { attemptKey, BrowserRecovery } from "./recovery";
import { BrowserCode } from "./code/code";
import {
  codeLocatorSchema,
  locatorReads,
  codeMatcher,
  resolveCodeLocator,
  type CodeLocatorRequest,
} from "./code/code-locators";
import { BrowserTimings } from "./timing";
import type { SiteProcedures } from "./site-procedures";
import { LiveView } from "./live/live-view";
import { Screencast } from "./live/screencast";
import {
  EvidenceRecorder,
  type EncoderBrowser,
  type EvidenceEncoder,
  type EvidenceWindow,
} from "./evidence/recorder";
import { redactAddress, secretForms } from "./evidence/network-log";
import { OwnerControls } from "./live/owner-controls";
import type { LiveFramePreview, OwnerInput } from "@quietlabs/browser-contract";
import { targetFingerprint } from "./target";
import { currentObservedIdentity, sameObservedIdentity } from "./target-identity";
import { ariaEffect, partToShow } from "./observation/aria-changes";
import { CONTROL_ROLES } from "./observation/aria-compact";
import { ariaObservation } from "./observation/aria-observation";
import { keepObservedElements, observedElement } from "./observation/observed-elements";
import { waitForCondition } from "./wait-action";
import { changesLater, textSignature } from "./late-change";
import { animationsEnd } from "./animations";
import { pageQuiet, SCROLL_MAX_MILLISECONDS, watchPage } from "./page-quiet";
import { declineGoogleConsent, presetGoogleConsent } from "./consent";
import {
  classifyChallenge,
  clickVerification,
  waitOutInterstitial,
} from "./observation/verification";
import {
  blockedBy,
  blockedReason,
  detachedBeforeInput,
  elementGone,
  interceptorActsForTarget,
  coverDecoratesField,
  linkOf,
  passiveCoverPoint,
  clickCoveredCentre,
} from "./actionability";
import { elementAtPoint } from "./observation/point";
import { captureVisual, validateVisual } from "./observation/visual";
import { labelScreenshot } from "./observation/visual-labels";
import { failedRequestLines, recordNetworkError, recordResponse } from "./failed-requests";
import { pendingRequestLines } from "./pending-requests";
import { defaultScrubber, type Scrubber } from "../scrubber";
import type { Tracer } from "../tracing";
import { PageShields, type PlaywrightBlocker } from "./page-shields";
import { isTrackerRequest } from "./trackers";
import {
  BrowserFailure,
  BrowserTimeout,
  MAX_ARTIFACT_BYTES,
  MAX_TABS_PER_TASK,
  MAX_TABS_TOTAL,
  DOCUMENT_PARSE_MAX_MILLISECONDS,
  BUSY_SETTLE_MAX_MILLISECONDS,
  SETTLE_MAX_MILLISECONDS,
  SETTLE_QUIET_MILLISECONDS,
  SETTLING_REQUESTS,
  ownerHeld,
  pageKey,
  type Artifact,
  type Tab,
  type Target,
  type Task,
} from "./task";
import { checkFieldFormat, documentOf, findUsernameField } from "./pages";
import {
  clickAt,
  holdAt,
  holdElement,
  clickElement,
  hoverElement,
  move,
  pointerOf,
  typeText,
  wheel,
} from "./human-input";

export { BrowserFailure } from "./task";
import {
  browserTools,
  keepsNothing,
  resolveNamed,
  tagSnapshotRefs,
  type BrowserAccount,
  type BrowserLoginTarget,
  type BrowserNearbyAccount,
  type BrowserAction,
  type BrowserNamedBatchAction,
  type BrowserAccountScope,
  type BrowserHandoff,
  type BrowserArtifact,
  type BrowserCapability,
  type BrowserEvidenceKind,
  type BrowserIdentity,
  type BrowserPaymentCredential,
  type BrowserInput,
  type BrowserObservation,
  type BrowserObserveOptions,
  type BrowserResult,
  type BrowserTab,
  type BrowserToolName,
  type BrowserVariables,
  BROWSER_VARIABLE_REFERENCE,
  browserVariablesSchema,
} from "@quietlabs/browser-contract";

/** A fill's text that names a variable, and one that is nothing but a variable's name. */
const VARIABLE_MENTION = BROWSER_VARIABLE_REFERENCE;
const VARIABLE_ALONE = new RegExp(`^${BROWSER_VARIABLE_REFERENCE.source}$`, "u");

/** Actions that load another document; they stay allowed when a page has stopped making progress. */
const NAVIGATIONS = new Set(["navigate", "back", "forward", "reload"]);
/** Accepted alerts kept for the next result; a page that alerts in a loop says so in a few. */
const MOST_ACCEPTED_DIALOGS = 3;
const PAGE_CRASHED = "The page crashed; reload or navigate.";
/** The actions that bring a crashed tab back. */
const crashRecovery = z.object({
  action: z.object({ type: z.enum(["navigate", "reload"]) }).loose(),
});
/** Failure evidence is saved within this time; a save that takes longer leaves its result alone. */
const EVIDENCE_TIMEOUT_MS = 60_000;

/** Lets go of the target's element, unless the tab's running action is using it. */
function release(tab: Tab, target: Target) {
  if (target.element && tab.dispatching?.element === target.element) {
    tab.dispatching.released = true;
    return;
  }
  void target.element?.dispose().catch(() => {});
}

/** Why a locator that must name one element cannot be acted on. */
function notOneMatch(count: number, visible?: number) {
  if (count === 0)
    return "Locator must resolve to exactly one element; matched 0. Check the name in a fresh browser_observe (search for it), or act on its ref.";
  const shown = visible === undefined ? "" : `, ${visible} of them visible`;
  return `Locator must resolve to exactly one element; matched ${count}${shown}. Refine the locator, as getByRole(role,{name,exact:true}) inside a narrower scope does, or act on the element's ref from browser_observe.`;
}

/** The id of the dialog open now, when it is not the one that was open `before`. */
function openedSince(tab: Tab, before: Tab["dialog"]) {
  return tab.dialog && tab.dialog !== before ? tab.dialog.id : undefined;
}

function batchStepStatus(interruptedBeforeDispatch: boolean, status: BrowserResult["status"]) {
  if (interruptedBeforeDispatch) return "not_run";
  if (status === "succeeded") return "succeeded";
  return status === "uncertain" ? "uncertain" : "failed";
}

/**
 * How long asking whether the page still has the same document may take. A page in the middle
 * of loading another can hold the question for the whole action timeout (17 s for a Google
 * Finance quote page); one that cannot answer this soon is treated as changed.
 */
const DOCUMENT_CHECK_MILLISECONDS = 500;

/** How recently a wait for the network must have ended for a read of the page to skip its own. */
const SETTLED_RECENTLY_MILLISECONDS = 1_500;
/** A document-ready check shorter than this found the document parsed already. */
const PARSED_ALREADY_MILLISECONDS = 30;

/** How often, and how long, a batch step's named element is looked for until it is shown. */
const NAMED_RETRY_MILLISECONDS = 100;
const NAMED_WAIT_MILLISECONDS = 1_500;

/** An address's origin and path, without the query and fragment a page rewrites in place. */
function pathOf(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

/** How recent a pending request must be to count as the page still loading during a wait. */
const STILL_NETWORK_MILLISECONDS = 15_000;

function formatIdentity(identity: { role: string; name: string } | null) {
  if (!identity) return "<no accessible element>";
  const name = identity.name.length > 120 ? `${identity.name.slice(0, 117)}...` : identity.name;
  return `${identity.role} ${JSON.stringify(name)}`;
}

/** A listed login; `revision` stays with the host and the runtime, not the model. */
export type ListedAccount = BrowserAccount & { revision: string };
export type AccountRecord = ListedAccount & {
  password: string;
  origin: string;
  login?: { username: string; password: string; submit: string };
  verification?: { selector: string; text: string };
};
/** What the model sees of a login: its handle, name, username and level. */
const modelAccount = ({ id, label, username, access }: BrowserAccount): BrowserAccount => ({
  id,
  label,
  username,
  access,
});
export type CredentialAccess = {
  list(taskId: string, identity: BrowserIdentity, origin: string): Promise<ListedAccount[]>;
  /** Logins saved for another address of this site, which never fill here. */
  nearby?(
    taskId: string,
    identity: BrowserIdentity,
    origin: string,
  ): Promise<BrowserNearbyAccount[]>;
  read(
    taskId: string,
    identity: BrowserIdentity,
    origin: string,
    accountId: string,
    revision: string,
  ): Promise<AccountRecord>;
};
/**
 * How a context the task opens is set up. `timeZone` is the owner's IANA zone, which the
 * context's pages run in; undefined, they run in the browser host's own zone.
 */
export type BrowserContextOptions = { timeZone?: string };
/**
 * Where a task's pages live: the browser context for an identity on a site, held for the task
 * until it is released. `options` apply when the context is opened; a context the task already
 * holds keeps the options it was opened with.
 */
export type BrowserSessions = {
  acquire(
    taskId: string,
    identity: BrowserIdentity,
    scope: BrowserAccountScope,
    options?: BrowserContextOptions,
  ): Promise<BrowserContext>;
  /** Ends every context the task holds. */
  release(taskId: string): Promise<void>;
};
export type BrowserModuleOptions = {
  /** Receives a span for each tool call and each of its stages; absent, no spans. */
  tracer?: Tracer;
  /** Shorter quiet windows for local actions without new network activity. */
  adaptiveSettle?: boolean;
  procedures?: SiteProcedures;
  sessions: BrowserSessions;
  credentials: CredentialAccess;
  artifactDirectory: string;
  onHandoff(request: BrowserHandoff): Promise<void>;
  timeoutMs?: number;
  /** Blocks ads and trackers in the sessions' contexts; the owner's own Chrome is never filtered. */
  adBlocker?: PlaywrightBlocker;
  /**
   * Moves the pointer and types the way a person does (curved paths, paced keys, eased scrolls).
   * By default batches use direct clicks and unpaced keys. True paces batches too.
   * False uses Playwright's direct input, including fill instead of individual keys.
   */
  humanInput?: boolean;
  /** Encodes failure recordings. Tests substitute it to read the frames a recording was made from. */
  evidenceEncoder?: EvidenceEncoder;
  /**
   * Starts the headless browser failure recordings are encoded in, apart from the browser the
   * tasks use. Without it, failure evidence keeps its network log and no video.
   */
  evidenceBrowser?: () => Promise<EncoderBrowser>;
  /**
   * Scrubs credentials from the request URLs and header values the browser reports: failed
   * requests a model reads and the network log of failure evidence. Absent, `defaultScrubber`.
   */
  scrubber?: Scrubber;
};

/** Owns task authority and browser behavior; callers never receive a driver object. */
/** Actions whose page may answer a moment after it is quiet, as a picker that closes does. */
const ANSWERED_INPUT = new Set<BrowserAction["type"]>([
  "click",
  "visual_click",
  "visual_drag",
  "drag",
  "press",
  "select",
  "check",
  "fill",
  "hover",
  "upload",
  "dialog",
]);

export class BrowserModule {
  private readonly code = new BrowserCode();
  private readonly timings: BrowserTimings;
  private readonly screencast = new Screencast();
  private readonly live = new LiveView(this.screencast);
  private readonly recorder: EvidenceRecorder<Task>;
  private readonly ownerControls = new OwnerControls();
  private readonly pageOwners = new WeakMap<Page, string>();
  private readonly shields: PageShields;
  private readonly tasks = new Map<string, Task>();
  private readonly observationPolicies = new WeakMap<BrowserObservation, number>();
  private readonly codePolicies = new WeakMap<NonNullable<BrowserResult["code"]>, number>();
  private readonly timeout: number;
  /**
   * How long an element must take to become usable before an action gives up. Most that are not
   * usable within 2 s never will be: they sit in a closed menu or under a banner, and failing
   * fast with the reason lets the model open the menu instead. Page loads keep `timeout`.
   */
  private readonly actionability: number;
  private readonly humanInput: boolean;
  private readonly scrubber: Scrubber;

  constructor(private readonly options: BrowserModuleOptions) {
    this.scrubber = options.scrubber ?? defaultScrubber;
    this.timeout = options.timeoutMs ?? 5000;
    this.actionability = Math.min(this.timeout, 2000);
    this.humanInput = options.humanInput ?? true;
    this.shields = new PageShields(options);
    this.timings = new BrowserTimings(options.tracer);
    this.recorder = new EvidenceRecorder<Task>({
      screencast: this.screencast,
      openEncoderBrowser: options.evidenceBrowser,
      store: (task, file) => this.keep(task, file),
      discard: (task, artifact) => this.discardEvidence(task, artifact),
      documentOf: (page) => documentOf(page, this.timeout),
      encode: options.evidenceEncoder,
      scrubber: this.scrubber,
    });
  }

  bind(
    taskId: string,
    identities: readonly BrowserIdentity[],
    options: BrowserContextOptions = {},
  ): BrowserCapability {
    if (this.tasks.has(taskId)) throw new Error("Task browser is already bound.");
    const task: Task = {
      id: taskId,
      identities: new Set(identities),
      timeZone: options.timeZone,
      tabs: new Map(),
      artifacts: new Map(),
      downloads: new Set(),
      downloadErrors: [],
      secrets: new CredentialRedaction(),
      variables: new Map(),
      closed: false,
      disposing: false,
      evidence: new Map(),
    };
    this.tasks.set(taskId, task);
    return {
      execute: async (name, input, signal) =>
        this.publish(
          task,
          await this.timings.run(() => this.execute(task, name, input, signal), name, signal),
        ),
      setVariables: async (variables) => this.setVariables(taskId, variables),
    };
  }

  /**
   * Keeps the owner's values a fill types for `%name%`, from a trusted internal caller, in place of
   * the task's earlier ones. Each value is a secret from now on, so nothing the browser returns or
   * saves shows it, and a model only ever writes its name.
   */
  setVariables(taskId: string, variables: BrowserVariables) {
    const task = this.requireTask(taskId);
    if (task.closed) throw new BrowserFailure("Task browser is closed.");
    const parsed = browserVariablesSchema.parse(variables);
    for (const { value } of Object.values(parsed)) this.registerSecret(task, value, "value");
    task.variables = new Map(Object.entries(parsed));
  }

  /**
   * The text a fill types: the task's value when the text is exactly one `%name%`, else the text as
   * written. A value fills its field alone: text the model wrote beside it could join it to other
   * characters, which is how a partial value would leak, so a fill mixing a name with anything
   * else is refused. A task without variables types its text as written.
   */
  private substitute(task: Task, text: string) {
    if (task.variables.size === 0 || !VARIABLE_MENTION.test(text)) return { text };
    const names = () => [...task.variables.keys()].map((known) => `%${known}%`).join(", ");
    const name = VARIABLE_ALONE.exec(text)?.[1];
    if (!name)
      throw new BrowserFailure(
        `A variable fills its field alone: write exactly one of ${names()} as the whole text, with nothing before or after it. Nothing was typed.`,
      );
    const variable = task.variables.get(name);
    if (!variable)
      throw new BrowserFailure(
        `No variable is named %${name}%; nothing was typed. The variables are ${names()}.`,
      );
    return { text: variable.value, variable: { name, origins: variable.origins } };
  }

  private publish(task: Task, result: BrowserResult): BrowserResult {
    const staleObservation =
      result.observation !== undefined &&
      this.observationPolicies.get(result.observation) !== task.secrets.revision;
    const staleCode =
      result.code !== undefined && this.codePolicies.get(result.code) !== task.secrets.revision;
    const shown: BrowserResult = { ...result };
    if (shown.message) shown.message = this.redact(task, shown.message);
    if (shown.batch)
      shown.batch = {
        ...shown.batch,
        steps: shown.batch.steps.map((step) => ({
          ...step,
          message: step.message === undefined ? undefined : this.redact(task, step.message),
        })),
      };
    // A download's name is the site's, and a model reads it.
    if (shown.artifacts)
      shown.artifacts = shown.artifacts.map((artifact) => ({
        ...artifact,
        name: this.scrubber.scrubText(this.redact(task, artifact.name)),
      }));
    if (shown.tabs)
      shown.tabs = shown.tabs.map((tab) => ({
        ...tab,
        title: this.redact(task, tab.title),
        url: this.redact(task, tab.url),
      }));
    if (shown.handoff)
      shown.handoff = {
        ...shown.handoff,
        url: this.redact(task, shown.handoff.url),
        reason: this.redact(task, shown.handoff.reason),
      };
    if (staleObservation || staleCode) {
      shown.observation = staleObservation ? undefined : result.observation;
      shown.code = staleCode ? undefined : result.code;
      shown.message =
        "Credential policy changed before results were returned. Observe the tab again.";
    }
    if (task.secrets.size > 0 && ["failed", "uncertain", "needs_owner"].includes(shown.status))
      shown.message = [shown.message, "Browser evidence is unavailable after credential entry."]
        .filter(Boolean)
        .join(" ");
    return shown;
  }

  private captured(task: Task, observation: BrowserObservation) {
    this.observationPolicies.set(observation, task.secrets.revision);
    return observation;
  }

  async close() {
    await Promise.all([...this.tasks.keys()].map((id) => this.dispose(id)));
    await this.recorder.close();
  }

  private ownedArtifact(taskId: string, artifactId: string) {
    const task = this.tasks.get(taskId);
    const artifact = task?.artifacts.get(artifactId);
    if (!task || !artifact) throw new BrowserFailure("Artifact is not owned by this task.");
    if (artifact.evidence && artifact.credentialRevision !== task.secrets.revision)
      throw new BrowserFailure("Evidence predates the current credential policy.");
    return { task, artifact };
  }

  async readArtifact(taskId: string, artifactId: string): Promise<Buffer> {
    const { artifact } = this.ownedArtifact(taskId, artifactId);
    const bytes = await readFile(artifact.path);
    this.ownedArtifact(taskId, artifactId);
    return bytes;
  }

  artifactMetadata(taskId: string, artifactId: string) {
    const { task, artifact } = this.ownedArtifact(taskId, artifactId);
    return {
      artifact: {
        id: artifact.id,
        kind: artifact.evidence ?? ("download" as const),
        size: artifact.size,
      },
      evidenceRevoked: task.secrets.size > 0,
    };
  }

  /**
   * Fills an approved one-use card through a trusted internal caller. Card data
   * is never accepted by a model-facing browser action or returned in a result.
   */
  async fillPaymentCredential(
    taskId: string,
    tabId: string,
    expectedOrigin: string,
    credential: BrowserPaymentCredential,
  ): Promise<void> {
    const task = this.requireTask(taskId);
    const tab = this.requireTab(task, tabId);
    await this.exclusive(tab, async () => {
      this.checkControl(task, tab);
      let origin: string;
      try {
        const expected = new URL(expectedOrigin);
        if (
          expected.protocol !== "https:" &&
          !(
            expected.protocol === "http:" &&
            ["127.0.0.1", "localhost", "[::1]"].includes(expected.hostname)
          )
        )
          throw new Error();
        origin = expected.origin;
      } catch {
        throw new BrowserFailure("Payment destination is invalid.");
      }
      if (new URL(tab.page.url()).origin !== origin)
        throw new BrowserFailure("Payment destination changed.");
      if (
        credential.type !== "card" ||
        !/^\d{12,19}$/.test(credential.number) ||
        !/^\d{3,4}$/.test(credential.cvc) ||
        !Number.isInteger(credential.exp_month) ||
        credential.exp_month < 1 ||
        credential.exp_month > 12 ||
        !Number.isInteger(credential.exp_year) ||
        credential.exp_year < 2000 ||
        credential.exp_year > 9999
      )
        throw new BrowserFailure("Payment credential is invalid.");
      const required = [
        tab.page.locator(
          'input[autocomplete="cc-number"]:visible,input[name*="cardnumber" i]:visible,input[id*="cardnumber" i]:visible',
        ),
        tab.page.locator(
          'input[autocomplete="cc-exp"]:visible,input[name*="exp" i]:visible,input[id*="exp" i]:visible',
        ),
        tab.page.locator(
          'input[autocomplete="cc-csc"]:visible,input[name*="cvc" i]:visible,input[name*="cvv" i]:visible,input[id*="cvc" i]:visible,input[id*="cvv" i]:visible',
        ),
      ];
      if ((await Promise.all(required.map((field) => field.count()))).some((count) => count !== 1))
        throw new BrowserFailure("Payment fields were not uniquely identified.");
      this.registerSecret(task, credential.number, "pan");
      this.registerSecret(task, credential.cvc);
      this.registerSecret(
        task,
        `${String(credential.exp_month).padStart(2, "0")}/${credential.exp_year}`,
        "expiry",
      );
      this.registerSecret(
        task,
        `${String(credential.exp_month).padStart(2, "0")}/${String(credential.exp_year).slice(-2)}`,
        "expiry",
      );
      const values = [
        credential.number,
        `${String(credential.exp_month).padStart(2, "0")}/${credential.exp_year}`,
        credential.cvc,
      ];
      const sensitive = this.recorder.beginSensitive(tab);
      try {
        for (let index = 0; index < required.length; index++) {
          this.checkControl(task, tab);
          if (new URL(tab.page.url()).origin !== origin)
            throw new BrowserFailure("Payment destination changed.");
          await required[index]!.fill(values[index]!);
          await sensitive.typed();
        }
        const billing = credential.billing_address;
        if (billing) {
          const optional: Array<[string, string | undefined]> = [
            ['input[autocomplete="cc-name"]:visible', billing.name],
            ['input[autocomplete="postal-code"]:visible', billing.postal_code],
            ['select[autocomplete="country"]:visible', billing.country],
          ];
          for (const [selector, value] of optional) {
            if (!value) continue;
            const field = tab.page.locator(selector);
            if ((await field.count()) === 1) {
              this.registerSecret(task, value);
              this.checkControl(task, tab);
              if (new URL(tab.page.url()).origin !== origin)
                throw new BrowserFailure("Payment destination changed.");
              if (selector.startsWith("select")) await field.selectOption(value);
              else await field.fill(value);
              await sensitive.typed();
            }
          }
        }
        this.checkControl(task, tab);
        if (new URL(tab.page.url()).origin !== origin)
          throw new BrowserFailure("Payment destination changed.");
      } finally {
        sensitive.release();
      }
    });
  }

  /** Writes a finished evidence file as a task artifact, in the same directory and mode as downloads. */
  private async keep(
    task: Task,
    file: { name: string; bytes: Buffer; mediaType: string; evidence: BrowserEvidenceKind },
  ): Promise<BrowserArtifact> {
    if (task.closed) throw new BrowserFailure("Task browser is closed.");
    const id = randomUUID();
    await mkdir(this.options.artifactDirectory, { recursive: true, mode: 0o700 });
    const path = join(this.options.artifactDirectory, id);
    await writeFile(path, file.bytes, { mode: 0o600, flag: "wx" });
    if (task.closed) {
      await rm(path, { force: true });
      throw new BrowserFailure("Task browser is closed.");
    }
    const artifact: Artifact = {
      id,
      name: file.name,
      size: file.bytes.length,
      path,
      mediaType: file.mediaType,
      evidence: file.evidence,
      credentialRevision: task.secrets.revision,
    };
    task.artifacts.set(id, artifact);
    return {
      id,
      name: artifact.name,
      size: artifact.size,
      mediaType: artifact.mediaType,
      evidence: artifact.evidence,
    };
  }

  /** Removes an evidence file that was stored for a save its caller had already abandoned. */
  private async discardEvidence(task: Task, artifact: BrowserArtifact): Promise<void> {
    const stored = task.artifacts.get(artifact.id);
    task.artifacts.delete(artifact.id);
    if (stored) await rm(stored.path, { force: true });
  }

  async importArtifact(
    taskId: string,
    input: { id: string; name: string; bytes: Buffer },
  ): Promise<BrowserArtifact> {
    const task = this.requireTask(taskId);
    if (task.closed) throw new BrowserFailure("Task browser is closed.");
    const id = z.string().uuid().parse(input.id);
    const name = z.string().min(1).max(1000).parse(input.name);
    if (input.bytes.length > MAX_ARTIFACT_BYTES)
      throw new BrowserFailure("Upload exceeds artifact size limit.");
    const existing = task.artifacts.get(id);
    if (existing) {
      if (existing.name !== name || !(await readFile(existing.path)).equals(input.bytes))
        throw new BrowserFailure("Artifact identity is already used for different content.");
      return { id, name, size: existing.size };
    }
    await mkdir(this.options.artifactDirectory, { recursive: true, mode: 0o700 });
    const path = join(
      this.options.artifactDirectory,
      createHash("sha256")
        .update(JSON.stringify([taskId, id]))
        .digest("hex"),
    );
    await writeFile(path, input.bytes, { mode: 0o600, flag: "wx" });
    if (task.closed) {
      await rm(path, { force: true });
      throw new BrowserFailure("Task browser is closed.");
    }
    const artifact = { id, name, size: input.bytes.length, path };
    task.artifacts.set(id, artifact);
    return { id, name, size: artifact.size };
  }

  async liveTabs(taskId: string) {
    const task = this.requireTask(taskId);
    const tabs = await Promise.all(
      [...task.tabs.values()]
        .filter((tab) => !tab.page.isClosed() && tab.control !== "released")
        .map(async (tab) => ({
          id: tab.id,
          title: await tab.page.title().catch(() => tab.title),
          url: tab.page.url(),
          identity: tab.identity,
          control: tab.control,
          generation: tab.generation,
          active: task.activeTab === tab.id,
        })),
    );
    return { tabs, handoffs: this.handoffs(taskId) };
  }

  async liveFrame(taskId: string, tabId: string, after?: string, preview?: LiveFramePreview) {
    const task = this.requireTask(taskId);
    const tab = this.requireTab(task, tabId);
    const available = () =>
      !task.closed &&
      !tab.page.isClosed() &&
      tab.control !== "released" &&
      this.pageOwners.get(tab.page) === task.id;
    if (!available()) throw new BrowserFailure("Tab is unavailable.");
    const frame = preview
      ? await this.live.preview(tab.page, () => tab.generation, preview)
      : await this.live.frame(tab.page, () => tab.generation, after);
    if (!available()) throw new BrowserFailure("Tab is unavailable.");
    return frame;
  }

  takeControl(taskId: string, tabId: string) {
    return this.takeover(taskId, tabId, "Owner took control from the live browser view.");
  }

  async liveInput(
    taskId: string,
    tabId: string,
    generation: number,
    frame: string,
    input: OwnerInput,
  ) {
    const task = this.requireTask(taskId);
    const tab = this.requireTab(task, tabId);
    return this.exclusive(tab, () => {
      // Before dispatch: a refused input may still have reached the page.
      this.recorder.ownerInput(tab);
      return this.live.input(tab.page, generation, frame, input, () =>
        this.checkOwner(task, tab, generation),
      );
    });
  }

  async ownerSnapshot(taskId: string, tabId: string, generation: number) {
    const task = this.requireTask(taskId);
    const tab = this.requireTab(task, tabId);
    return this.exclusive(tab, () =>
      this.ownerControls.snapshot(tab.page, () => this.checkOwner(task, tab, generation)),
    );
  }

  async ownerInput(
    taskId: string,
    tabId: string,
    generation: number,
    snapshot: string,
    input: OwnerInput,
  ) {
    const task = this.requireTask(taskId);
    const tab = this.requireTab(task, tabId);
    return this.exclusive(tab, () => {
      // Before dispatch: a refused input may still have reached the page.
      this.recorder.ownerInput(tab);
      return this.ownerControls.input(tab.page, snapshot, input, () =>
        this.checkOwner(task, tab, generation),
      );
    });
  }

  private checkOwner(task: Task, tab: Tab, generation: number) {
    if (
      task.closed ||
      tab.page.isClosed() ||
      tab.control !== "owner" ||
      tab.generation !== generation
    )
      throw new BrowserFailure("Owner control is unavailable or stale.");
  }

  async resume(taskId: string, tabId: string, generation?: number) {
    const task = this.requireTask(taskId);
    const tab = this.requireTab(task, tabId);
    const observation = await this.exclusive(tab, async () => {
      if (generation !== undefined && generation !== tab.generation)
        throw new BrowserFailure("Owner control generation is stale.");
      if (tab.control !== "owner") throw new BrowserFailure("Tab is not held by the owner.");
      this.invalidate(tab);
      tab.control = "agent";
      try {
        const observation = await this.observe(task, tab);
        tab.handoff = undefined;
        tab.recovery.resume();
        this.recorder.track(task, tab);
        await this.recorder.resume(tab);
        return observation;
      } catch (error) {
        // A tab that closed, or a task that finished, while resuming stays released.
        if (tab.control === "agent" && !task.closed && !tab.page.isClosed()) {
          tab.control = "owner";
          this.invalidate(tab);
        }
        throw error;
      }
    });
    if (this.observationPolicies.get(observation) !== task.secrets.revision)
      throw new BrowserFailure(
        "Credential policy changed before observation returned. Observe again.",
      );
    return observation;
  }

  async takeover(taskId: string, tabId: string, reason: string): Promise<BrowserHandoff> {
    const task = this.requireTask(taskId);
    const tab = this.requireTab(task, tabId);
    if (task.closed || tab.control === "released") throw new BrowserFailure("Tab is unavailable.");
    if (tab.handoff) return tab.handoff;
    tab.control = "pausing";
    this.invalidate(tab);
    this.recorder.pause(tab);
    const handoff: BrowserHandoff = {
      id: randomUUID(),
      generation: ++tab.generation,
      taskId,
      tab: tabId,
      url: tab.page.url(),
      identity: tab.identity,
      accountScope: tab.accountScope,
      reason,
    };
    tab.handoff = handoff;
    // Completes in the tab's queue, after the agent's work drains, and only if nothing released
    // the tab or replaced this handoff meanwhile.
    return await this.exclusive(tab, async () => {
      if (
        task.closed ||
        tab.page.isClosed() ||
        tab.control !== "pausing" ||
        tab.handoff !== handoff
      ) {
        if (tab.handoff === handoff) tab.handoff = undefined;
        throw new BrowserFailure("Tab was released during takeover.");
      }
      tab.control = "owner";
      await tab.page.bringToFront();
      await this.options.onHandoff(handoff);
      return handoff;
    });
  }

  /**
   * Takes back a tab the owner holds, whether or not they used it. Runs in the tab's queue, so
   * owner input that arrived first lands completely before it, and owner input after it finds a
   * new generation under agent control and is refused as not dispatched.
   */
  private async reclaim(task: Task, tab: Tab): Promise<BrowserResult> {
    return await this.exclusive(tab, async () => {
      if (task.closed) throw new BrowserFailure("Task browser is closed.");
      if (tab.page.isClosed()) throw new BrowserFailure("Tab was closed.");
      if (tab.control === "agent")
        throw new BrowserFailure(
          `Quiet already controls tab ${tab.id}; there is nothing to reclaim.`,
        );
      if (tab.control === "released")
        throw new BrowserFailure("Tab is not available to this task.");
      if (tab.control === "pausing")
        throw new BrowserFailure(`Tab ${tab.id} is still being handed to the owner.`);
      this.invalidate(tab);
      tab.control = "agent";
      // Owner views and input bound to the handoff are now stale.
      tab.generation++;
      tab.handoff = undefined;
      tab.recovery.resume();
      task.activeTab = tab.id;
      this.recorder.track(task, tab);
      await this.recorder.resume(tab);
      const taken = `Quiet took back tab ${tab.id} from the owner. Agent actions on it are available again.`;
      try {
        const observation = await this.observe(task, tab);
        return { status: "succeeded", tab: tab.id, observation, message: taken };
      } catch (error) {
        return {
          status: "succeeded",
          tab: tab.id,
          message: `${taken} Its page could not be read yet (${error instanceof BrowserFailure ? this.redact(task, error.message) : "observation failed"}); observe it before acting.`,
        };
      }
    });
  }

  handoffs(taskId: string): BrowserHandoff[] {
    return [...this.requireTask(taskId).tabs.values()].flatMap((tab) =>
      tab.handoff ? [tab.handoff] : [],
    );
  }

  async finish(taskId: string) {
    const task = this.requireTask(taskId);
    task.closed = true;
    for (const tab of task.tabs.values()) {
      // A tab still being handed over never reaches the owner once the task has ended.
      if (tab.control === "pausing") tab.handoff = undefined;
      if (tab.control === "agent" || tab.control === "pausing") tab.control = "released";
      this.invalidate(tab);
      await this.live.forget(tab.page);
      await this.recorder.forget(tab.page);
    }
    await Promise.all(
      [...task.tabs.values()].map((tab) => this.code.dispose(`${task.id}:${tab.id}`)),
    );
    await Promise.all([...task.tabs.values()].map((tab) => tab.tail));
    await Promise.all(
      [...task.tabs.values()]
        .filter((tab) => tab.control === "released")
        .map((tab) => tab.page.close().catch(() => {})),
    );
    await Promise.all(task.downloads);
    if (![...task.tabs.values()].some((tab) => tab.control === "owner" && !tab.page.isClosed())) {
      await this.options.sessions.release(taskId);
    }
  }

  async dispose(taskId: string) {
    const task = this.requireTask(taskId);
    task.disposing = true;
    for (const controller of task.evidence.values())
      controller.abort(new Error("Task browser is being discarded."));
    // Closing its pages first ends what still runs in them, such as a navigation to a server
    // that never answers, which finishing would otherwise wait out.
    await Promise.all([...task.tabs.values()].map((tab) => tab.page.close().catch(() => {})));
    if (!task.closed) await this.finish(taskId);
    for (const tab of task.tabs.values()) {
      tab.detachListeners?.();
      if (this.pageOwners.get(tab.page) === task.id) {
        this.ownerControls.forget(tab.page);
        await this.live.forget(tab.page);
        this.pageOwners.delete(tab.page);
      }
    }
    await this.options.sessions.release(taskId);
    await Promise.allSettled(task.evidence.keys());
    for (const artifact of task.artifacts.values()) await rm(artifact.path, { force: true });
    for (const tab of task.tabs.values()) this.options.procedures?.forget(tab.id);
    task.variables.clear();
    task.secrets.clear();
    this.tasks.delete(taskId);
  }

  private requireTask(id: string) {
    const task = this.tasks.get(id);
    if (!task) throw new BrowserFailure("Task browser is unavailable.");
    return task;
  }

  /**
   * Closes the least recently used tabs so one more can open within the per-task and service-wide
   * limits. Each tab is a renderer process holding a page's memory, and a task that opens page
   * after page without closing any would otherwise grow the browser until its machine fails. Only
   * idle tabs the agent controls are closed; the owner's and busy ones stay.
   */
  private async makeRoom(task: Task) {
    const open = (candidate: Task) =>
      [...candidate.tabs.values()].filter(
        (tab) => !tab.page.isClosed() && tab.control !== "released",
      );
    const closable = (tab: Tab) =>
      tab.control === "agent" && tab.running === 0 && tab.id !== task.activeTab;
    const evicted: string[] = [];
    const evict = async (candidates: Tab[], excess: number) => {
      for (const tab of candidates
        .filter(closable)
        .sort((a, b) => a.usedAt - b.usedAt)
        .slice(0, Math.max(0, excess))) {
        evicted.push(tab.id);
        await tab.page.close().catch(() => {});
      }
    };
    await evict(open(task), open(task).length + 1 - MAX_TABS_PER_TASK);
    const all = [...this.tasks.values()].flatMap(open);
    await evict(all, all.length + 1 - MAX_TABS_TOTAL);
    return evicted;
  }

  private requireTab(task: Task, id: string) {
    const tab = task.tabs.get(id);
    if (!tab || tab.page.isClosed()) throw new BrowserFailure("Tab is not available to this task.");
    this.timings.browser(tab.page.context().browser()?.version());
    return tab;
  }

  private invalidate(tab: Tab, keepTag = false) {
    if (!keepTag) tab.tag = undefined;
    // A chooser is answered only by the agent that saw it open, on the page it saw.
    tab.fileChooser = undefined;
    tab.revision++;
    tab.visual = undefined;
    for (const target of tab.targets.values()) release(tab, target);
    tab.targets.clear();
  }

  /**
   * After the page may have changed within its document, as after an action: refs stay, since
   * each names the same element for the document's life and its next use checks the element
   * still has the role and name it was observed with. Held element handles, scroll regions and
   * screenshots do not stay.
   */
  private unsettle(tab: Tab) {
    tab.revision++;
    tab.visual = undefined;
    for (const [ref, target] of tab.targets) {
      if (target.kind === "region" || !target.aria) {
        release(tab, target);
        tab.targets.delete(ref);
      } else {
        release(tab, target);
        Object.assign(target, { element: undefined, fingerprint: null, revision: tab.revision });
      }
    }
  }

  private checkControl(task: Task, tab: Tab, signal?: AbortSignal) {
    if (task.closed) throw new BrowserFailure("Task browser is closed.");
    if (signal?.aborted)
      throw new BrowserFailure("Browser operation was cancelled before dispatch.");
    if (tab.control !== "agent") throw new BrowserFailure(ownerHeld(tab));
    if (tab.page.isClosed()) throw new BrowserFailure("Tab was closed.");
    if (tab.crashed) throw new BrowserFailure(PAGE_CRASHED);
  }

  private async exclusive<T>(tab: Tab, operation: () => Promise<T>): Promise<T> {
    const previous = tab.tail;
    let release = () => {};
    tab.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await this.timings.measure("queue", () => previous);
    tab.running++;
    tab.usedAt = Date.now();
    try {
      return await operation();
    } finally {
      tab.running--;
      tab.usedAt = Date.now();
      release();
    }
  }

  private async context(task: Task, identity: BrowserIdentity, scope: BrowserAccountScope) {
    if (!task.identities.has(identity))
      throw new BrowserFailure("This task is not authorized for that identity.");
    if (scope.account) {
      const accounts = await this.options.credentials.list(task.id, identity, scope.origin);
      if (identity === "temporary" || !accounts.some((account) => account.id === scope.account))
        throw new BrowserFailure("Account is not authorized for this identity and site.");
    }
    const context = await this.options.sessions.acquire(task.id, identity, scope, {
      timeZone: task.timeZone,
    });
    await this.shields.protect(context);
    return context;
  }

  private register(
    task: Task,
    page: Page,
    identity: BrowserIdentity,
    accountScope?: BrowserAccountScope,
    opener?: string,
  ): Tab {
    const owner = this.pageOwners.get(page);
    if (owner && owner !== task.id) throw new BrowserFailure("This tab belongs to another task.");
    this.pageOwners.set(page, task.id);
    this.timings.browser(page.context().browser()?.version());
    const existing = [...task.tabs.values()].find((tab) => tab.page === page);
    if (existing) {
      if (
        existing.identity !== identity ||
        existing.accountScope?.origin !== accountScope?.origin ||
        existing.accountScope?.account !== accountScope?.account
      )
        throw new BrowserFailure("This tab already has different identity or account metadata.");
      return existing;
    }
    const tab: Tab = {
      id: randomUUID(),
      page,
      identity,
      accountScope,
      recovery: new BrowserRecovery(),
      generation: 0,
      title: "",
      control: "agent",
      revision: 0,
      targets: new Map(),
      tail: Promise.resolve(),
      accountProof: null,
      network: {
        pending: new Map(),
        activity: 0,
        responded: new Map(),
        committed: 0,
        navigationRequested: 0,
        failed: new Map(),
      },
      regionScrolls: 0,
      interruptions: 0,
      acceptedDialogs: [],
      opener,
      usedAt: Date.now(),
      running: 0,
    };
    task.tabs.set(tab.id, tab);
    task.activeTab = tab.id;
    this.attach(task, tab);
    return tab;
  }

  /** Follows what the tab's page does: its documents, requests, pop-ups, downloads and dialogs. */
  private attach(task: Task, tab: Tab) {
    const { page, identity, accountScope } = tab;
    page.setDefaultTimeout(this.timeout);
    page.setDefaultNavigationTimeout(this.timeout);
    const navigated = (frame: Frame) => {
      // A chooser belongs to the document whose input opened it.
      if (tab.fileChooser?.frame === frame) tab.fileChooser = undefined;
      // Ad and widget frames navigate on their own all the time. A ref in a frame that did is
      // caught when it is used, since the element it names is gone from the fresh snapshot.
      if (frame !== page.mainFrame()) return;
      // A new document drops the tag when it is next observed or a ref is used.
      tab.network.committed = performance.now();
      // A page loading anew is waited for in full until it shows it never goes quiet.
      tab.network.busy = false;
      tab.fileChooser = undefined;
      this.unsettle(tab);
      if (tab.accountProof && new URL(frame.url()).origin !== tab.accountProof.origin)
        tab.accountProof = null;
    };
    const closed = () => {
      tab.interruptions++;
      this.invalidate(tab);
      tab.control = "released";
      tab.handoff = undefined;
      this.pageOwners.delete(page);
      void this.recorder.forget(page);
      if (task.activeTab === tab.id)
        task.activeTab = [...task.tabs.values()].find(
          (other) => !other.page.isClosed() && other.control !== "released",
        )?.id;
      void this.live.forget(page);
      void this.code.dispose(`${task.id}:${tab.id}`);
    };
    const popupOpened = (popup: Page) => {
      tab.interruptions++;
      this.unsettle(tab);
      if (task.closed || tab.control !== "agent") {
        void popup.close().catch(() => {});
        return;
      }
      this.register(task, popup, identity, accountScope, tab.id);
    };
    const downloaded = (download: Download) => {
      tab.interruptions++;
      this.invalidate(tab);
      if (task.closed || tab.control !== "agent") {
        void download.cancel();
        return;
      }
      const origin = new URL(tab.page.url()).origin;
      const account = this.currentAccount(tab);
      const save = (async () => {
        const id = randomUUID();
        const path = join(this.options.artifactDirectory, id);
        const deadline = setTimeout(() => {
          void download.cancel();
        }, this.timeout * 6);
        try {
          await mkdir(this.options.artifactDirectory, { recursive: true, mode: 0o700 });
          await download.saveAs(path);
          const { size } = await stat(path);
          if (size > MAX_ARTIFACT_BYTES)
            throw new BrowserFailure("Download exceeds artifact size limit.");
          const provenance = {
            tab: tab.id,
            origin,
            account: await account,
            sha256: createHash("sha256")
              .update(await readFile(path))
              .digest("hex"),
          };
          task.artifacts.set(id, {
            id,
            name: download.suggestedFilename(),
            size,
            path,
            provenance,
          });
        } catch {
          await rm(path, { force: true }).catch(() => {});
          task.downloadErrors.push("A task download could not be saved.");
        } finally {
          clearTimeout(deadline);
        }
      })();
      task.downloads.add(save);
      void save.finally(() => task.downloads.delete(save));
    };
    const dialogOpened = (value: Dialog) => {
      // An alert only tells, and the document stays as it was; leaving a page the agent asked to
      // leave is what its navigation meant. Both are accepted here and reported in the result.
      // A confirm or prompt asks for a decision, which stays the agent's or the owner's.
      if (
        !task.closed &&
        tab.control === "agent" &&
        (value.type() === "alert" || (value.type() === "beforeunload" && tab.leaving))
      ) {
        tab.acceptedDialogs.push({ type: value.type(), message: value.message() });
        if (tab.acceptedDialogs.length > MOST_ACCEPTED_DIALOGS) tab.acceptedDialogs.shift();
        void value.accept().catch(() => {});
        return;
      }
      tab.interruptions++;
      this.invalidate(tab);
      tab.dialog = { id: randomUUID(), value };
    };
    const requested = (request: Request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        tab.network.navigationRequested = performance.now();
        tab.network.failed.clear();
        tab.httpStatus = undefined;
      }
      if (!SETTLING_REQUESTS.has(request.resourceType())) return;
      // A tracker's ping never shows on the page; a click through an ad's redirect still loads one.
      if (!request.isNavigationRequest() && isTrackerRequest(request.url())) return;
      tab.network.activity = performance.now();
      tab.network.pending.set(request, tab.network.activity);
    };
    const responded = (response: Response) => {
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame())
        tab.httpStatus = response.status();
      if (tab.network.pending.has(request)) tab.network.responded.set(request, performance.now());
      recordResponse(tab.network.failed, request, response.status(), this.scrubber);
    };
    const answered = (request: Request) => {
      tab.network.responded.delete(request);
      if (tab.network.pending.delete(request)) tab.network.activity = performance.now();
    };
    const failed = (request: Request) => {
      answered(request);
      recordNetworkError(tab.network.failed, request, request.failure()?.errorText, this.scrubber);
    };
    const chooserOpened = (value: FileChooser) => {
      if (task.closed || tab.control !== "agent") return;
      const opening = async () => {
        const frame = await value.element().ownerFrame();
        if (!frame) return undefined;
        chooser.frame = frame;
        return {
          frame,
          origin: new URL(frame.url()).origin,
          document: await documentOf(frame, this.timeout),
        };
      };
      const chooser: NonNullable<Tab["fileChooser"]> = {
        id: randomUUID(),
        value,
        opener: Promise.resolve(undefined),
      };
      chooser.opener = opening().catch(() => undefined);
      tab.fileChooser = chooser;
    };
    const rendererCrashed = () => {
      tab.crashed = true;
      tab.interruptions++;
      this.invalidate(tab);
    };
    // One table for attaching and detaching, so every listener added is the one removed.
    const listeners = [
      ["framenavigated", navigated],
      ["request", requested],
      ["response", responded],
      ["requestfinished", answered],
      ["requestfailed", failed],
      ["close", closed],
      ["popup", popupOpened],
      ["download", downloaded],
      ["dialog", dialogOpened],
      ["crash", rendererCrashed],
      ["filechooser", chooserOpened],
    ] as const;
    for (const [event, listener] of listeners) page.on(event as "close", listener as () => void);
    tab.detachListeners = () => {
      for (const [event, listener] of listeners) page.off(event as "close", listener as () => void);
    };
    this.recorder.track(task, tab);
  }

  /**
   * Puts a fresh page in the same context under a tab whose page crashed. A crashed page fails
   * every navigation, so a reload or navigation the agent asks for starts over in the new one.
   */
  private async revive(task: Task, tab: Tab) {
    const crashed = tab.page;
    const page = await crashed.context().newPage();
    await this.shields.ready(page);
    tab.detachListeners?.();
    this.pageOwners.delete(crashed);
    this.ownerControls.forget(crashed);
    // A crashed page answers no protocol call, so what still streams from it is let go, not awaited.
    void this.recorder.forget(crashed);
    void this.live.forget(crashed);
    void crashed.close().catch(() => {});
    this.pageOwners.set(page, task.id);
    Object.assign(tab, {
      page,
      crashed: false,
      dialog: undefined,
      fileChooser: undefined,
      heldDispatch: undefined,
      previousText: undefined,
      previousWhole: undefined,
      shownPage: undefined,
      document: undefined,
      httpStatus: undefined,
      network: {
        pending: new Map(),
        activity: 0,
        responded: new Map(),
        committed: 0,
        failed: new Map(),
      },
    });
    this.invalidate(tab);
    this.attach(task, tab);
  }

  private redact(task: Task, value: string) {
    return task.secrets.redact(value);
  }

  /**
   * Lines that name request addresses, as a model reads them: a page can write a typed value into
   * an address in any encoding, so each encoded form is redacted as the network log does.
   */
  private redactAddresses(task: Task, lines: string[]) {
    const forms = secretForms(task.secrets.networkValues());
    return lines.map((line) => this.redact(task, redactAddress(line, forms)));
  }

  private registerSecret(task: Task, value: string, kind: CredentialKind = "text") {
    if (!task.secrets.add(value, kind)) return;
    for (const tab of task.tabs.values()) {
      tab.previousText = undefined;
      tab.previousWhole = undefined;
      tab.visual = undefined;
      tab.title = this.redact(task, tab.title);
    }
    this.recorder.credentialsChanged(task);
  }

  private async drainDownloads(task: Task, tab: Tab, signal?: AbortSignal) {
    let settledRevision = tab.revision;
    for (;;) {
      this.checkControl(task, tab, signal);
      const saves = Promise.all(task.downloads);
      if (signal) {
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(new BrowserFailure("Browser action was interrupted."));
          signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          await Promise.race([saves, aborted]);
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort);
        }
      } else await saves;
      this.checkControl(task, tab, signal);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (settledRevision === tab.revision && task.downloads.size === 0) return;
      settledRevision = tab.revision;
    }
  }

  /**
   * Start a fresh quiet window after input so late requests can deliver their results.
   * For a read without intervening input, `again` reuses a quiet window and `recent` also
   * reuses a recent timeout on the same document. Explicit waits supply their own timeout.
   */
  private async settle(
    tab: Tab,
    signal?: AbortSignal,
    {
      timeout,
      again,
      localSince,
      reveal,
    }: { timeout?: number; again?: true | "recent"; localSince?: number; reveal?: boolean } = {},
  ) {
    const started = performance.now();
    const { quietAt, settledAt } = tab.network;
    if (
      again &&
      quietAt !== undefined &&
      tab.network.pending.size === 0 &&
      tab.network.activity <= quietAt
    )
      return true;
    // A page that polls never goes quiet: one that has just been waited for, out to the limit,
    // is read as it is rather than waited for again (each result on Google Flights' results page
    // waited twice, 1 s each). A document loaded since, or parsed only now, is waited for: its
    // own scripts start the fetches that fill it.
    if (
      again === "recent" &&
      settledAt !== undefined &&
      started - settledAt < SETTLED_RECENTLY_MILLISECONDS &&
      tab.network.committed <= settledAt
    )
      return false;
    for (const [request, began] of tab.network.pending)
      if (
        ["fetch", "xhr"].includes(request.resourceType()) &&
        started - began > SETTLE_MAX_MILLISECONDS
      )
        tab.network.pending.delete(request);
    const limit =
      timeout ?? (tab.network.busy ? BUSY_SETTLE_MAX_MILLISECONDS : SETTLE_MAX_MILLISECONDS);
    for (;;) {
      const now = performance.now();
      const local = localSince !== undefined && tab.network.committed < localSince;
      // Only reveals get a shorter idle window by default. A click may start a delayed request.
      const windowMs =
        local && (reveal || this.options.adaptiveSettle) && tab.network.activity < localSince
          ? 40
          : SETTLE_QUIET_MILLISECONDS;
      const quiet =
        tab.network.pending.size === 0 && now - Math.max(started, tab.network.activity) >= windowMs;
      if (quiet) {
        tab.network.quietAt = now;
        tab.network.settledAt = now;
        tab.network.busy = false;
        return true;
      }
      if (tab.dialog || tab.page.isClosed() || tab.crashed || signal?.aborted) return false;
      // After a timeout, a polling page may never give us a full quiet window.
      // Return the observation between requests without declaring the page quiet.
      const pollingGap =
        timeout === undefined &&
        tab.network.busy &&
        now - started >= (local ? 1 : 2) * SETTLE_QUIET_MILLISECONDS &&
        tab.network.pending.size === 0 &&
        now - tab.network.activity >= 20;
      if (pollingGap || now - started >= limit) {
        tab.network.settledAt = now;
        tab.network.busy = true;
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /**
   * Waits for the effect of input: the network going quiet, then the page drawing what it
   * fetched and ending the scrolls the input started, then the animations it started. The
   * drawing waits only for the time the network left of its cap, so a page never waits longer
   * than before for both. A warning for the result when the page was still scrolling.
   */
  private async settleInput(tab: Tab, signal?: AbortSignal, localSince?: number, reveal = false) {
    const started = performance.now();
    const cap = tab.network.busy ? BUSY_SETTLE_MAX_MILLISECONDS : SETTLE_MAX_MILLISECONDS;
    const remaining = () => cap - (performance.now() - started);
    const quiet = await this.settle(tab, signal, { localSince, reveal });
    const activity = tab.network.activity;
    if (tab.dialog || tab.page.isClosed() || signal?.aborted) return undefined;
    let { scrolling } = await pageQuiet(tab.page, remaining());
    // A timer or scroll handler can start a request while the DOM is settling.
    // Spend only the original budget and never restart a timed-out polling wait.
    if (quiet && !scrolling && tab.network.activity > activity && remaining() > 0) {
      await this.settle(tab, signal, { timeout: remaining() });
      if (tab.dialog || tab.page.isClosed() || signal?.aborted) return undefined;
      ({ scrolling } = await pageQuiet(tab.page, remaining()));
    }
    if (!tab.dialog) await animationsEnd(tab.page);
    return scrolling
      ? `The page was still scrolling ${SCROLL_MAX_MILLISECONDS / 1000} s after the action, so positions and screenshots may still change. Observe again before acting on where things are.`
      : undefined;
  }

  /**
   * Runs an action's driver calls until they finish or a native dialog opens. The dialog holds
   * the input that opened it, so the call cannot return before the dialog is resolved and would
   * otherwise wait out the action timeout. Once one opens this fails at once, as that timeout
   * would, and leaves the call to finish in `tab.heldDispatch`.
   */
  private async untilDialog(tab: Tab, dispatch: () => Promise<void>) {
    const opened = Promise.withResolvers<"dialog">();
    // Only a dialog that waits for an answer holds the input; one accepted at once does not.
    const dialogOpened = () => {
      if (tab.dialog) opened.resolve("dialog");
    };
    tab.page.on("dialog", dialogOpened);
    const call = dispatch();
    try {
      if ((await Promise.race([call, opened.promise])) !== "dialog") return;
    } finally {
      tab.page.off("dialog", dialogOpened);
    }
    const held: Promise<void> = call
      .catch(() => {})
      .finally(() => {
        if (tab.heldDispatch === held) tab.heldDispatch = undefined;
      });
    tab.heldDispatch = held;
    throw new BrowserFailure("A dialog opened during the action.");
  }

  /**
   * Waits for input a dialog held to finish, once nothing holds it any more. A dialog that opens
   * meanwhile holds it again, and is the next action's to resolve.
   */
  private async finishHeldDispatch(tab: Tab) {
    const held = tab.heldDispatch;
    if (!held || tab.dialog) return;
    const opened = Promise.withResolvers<void>();
    const dialogOpened = () => {
      if (tab.dialog) opened.resolve();
    };
    tab.page.on("dialog", dialogOpened);
    try {
      await Promise.race([held, opened.promise]);
    } finally {
      tab.page.off("dialog", dialogOpened);
    }
  }

  private async describe(task: Task, tab: Tab): Promise<BrowserTab> {
    return {
      id: tab.id,
      identity: tab.identity,
      accountScope: tab.accountScope,
      url: this.redact(task, tab.page.url()),
      title: tab.dialog ? tab.title : this.redact(task, await tab.page.title()),
      control: tab.control,
      active: task.activeTab === tab.id,
      opener: tab.opener,
    };
  }

  /**
   * What a visual click at a point of the current screenshot would land on, read without
   * observing the page again, so the screenshot stays good for that click.
   */
  private async pointAt(
    task: Task,
    tab: Tab,
    at: { screenshot: string; x: number; y: number },
  ): Promise<BrowserResult> {
    const visual = tab.visual;
    if (!visual || visual.screenshot.id !== at.screenshot)
      throw new BrowserFailure("Screenshot is stale. Observe again.");
    if (at.x >= visual.screenshot.width || at.y >= visual.screenshot.height)
      throw new BrowserFailure("The point is outside the screenshot.");
    const found = tab.tag ? await elementAtPoint(tab.page, at.x, at.y) : undefined;
    const elements = found
      ? [
          {
            ref: `${tab.tag}:${found.ref}`,
            role: found.role,
            name: this.redact(task, found.name),
          },
        ]
      : [];
    return {
      status: "succeeded",
      tab: tab.id,
      observation: this.captured(task, {
        id: randomBytes(12).toString("base64url"),
        url: this.redact(task, tab.page.url()),
        title: this.redact(task, tab.title),
        text: elements.length
          ? `- ${elements[0]!.role} "${elements[0]!.name}" [ref=${elements[0]!.ref}]`
          : "No element the snapshot shows is under the point.",
        elements,
      }),
    };
  }

  /**
   * The page after an action. A page can answer an action a moment after it is quiet: Google
   * Flights closes its date picker about 340 ms after its Done button is clicked, with no request
   * and no change between its button's ripple at 40 ms and the close, so the result read
   * "Nothing on the page changed" and the agent pressed Enter to close it again (batch
   * 2026-12-08T07-53-23.663Z). A result that shows no change watches the page's text a while
   * longer, and reads the page again once it changes, or once the page starts loading another
   * document: a script that navigates a moment after the click, as a router does after its own
   * checks, can start after a short quiet window ends, and its navigation ends the watch's read of
   * the old document without a change.
   */
  private async observeResult(
    task: Task,
    tab: Tab,
    after: { target?: string } | undefined,
    /** The last action: only input the page answers, not a scroll or a wait, is watched. */
    action: BrowserAction | undefined,
    targetReady = false,
  ) {
    // A native dialog holds the page's scripts, and is itself what the action did.
    const before =
      tab.dialog || !action || !ANSWERED_INPUT.has(action.type)
        ? undefined
        : await textSignature(tab.page);
    const observing = performance.now();
    const observation = await this.observe(task, tab, undefined, after, targetReady);
    if (observation.effect?.kind !== "unchanged" || before === undefined || tab.dialog)
      return observation;
    const changed =
      (await changesLater(tab.page, before)) || tab.network.navigationRequested >= observing;
    if (!changed || tab.dialog) return observation;
    await this.timings.measure("settle", () => this.settle(tab));
    return this.observe(task, tab, undefined, after);
  }

  private async observe(
    task: Task,
    tab: Tab,
    options = browserTools.browser_observe.schema.parse({ tab: tab.id }),
    /** Set when the observation is an action's result: the aria ref of the element it acted on. */
    after?: { target?: string },
    targetReady = false,
  ): Promise<BrowserObservation> {
    this.checkControl(task, tab);
    // A target narrows the snapshot to one element's subtree; it must be a current ref.
    const aria = options.target ? this.current(tab, options.target).aria : undefined;
    if (options.target && !aria)
      throw new BrowserFailure("Target is not an element of the page. Observe the tab again.");
    const root = aria;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (!tab.dialog) {
          const parsing = performance.now();
          await this.timings.measure("documentReady", () => this.documentReady(task, tab));
          // DOMContentLoaded handlers can start the fetch that renders the result. Observing is
          // no action, so a page already found quiet with no request since needs no new window,
          // nor does one just waited for whose document was parsed already.
          const parsed = performance.now() - parsing < PARSED_ALREADY_MILLISECONDS;
          // A search reads the page as it is for text in it, as the finish check does for an
          // answer's values on a page the agent has just read; it waits for no network.
          if (!targetReady && !(options.search && parsed))
            await this.timings.measure("settle", () =>
              this.settle(tab, undefined, { again: parsed ? "recent" : true }),
            );
        }
        const observation = await this.timings.measure("observation", () =>
          this.captureObservation(task, tab, options, root, after),
        );
        if (this.observationPolicies.get(observation) !== task.secrets.revision)
          throw new BrowserFailure("Credential policy changed while observing. Observe again.");
        this.options.procedures?.observe(tab.id, observation);
        return observation;
      } catch (error) {
        this.invalidate(tab);
        this.checkControl(task, tab);
        if (tab.page.isClosed() || attempt === 2 || root) throw error;
      }
    }
    throw new BrowserFailure("Page could not be observed.");
  }

  /**
   * Waits until the main frame shows the document a navigation is loading, never the previous
   * one, and for that document to be parsed. A document that is committed but never finishes
   * (a body that keeps streaming, a parser-blocking script that hangs) is observed as it stands
   * after a short grace instead of failing the observation.
   */
  private async documentReady(task: Task, tab: Tab) {
    // A same-URL submission can still be awaiting its new document when the action settles.
    const deadline = performance.now() + this.timeout;
    const uncommitted = () =>
      [...tab.network.pending.keys()].some((request) => {
        if (!request.isNavigationRequest() || request.frame() !== tab.page.mainFrame())
          return false;
        const answered = tab.network.responded.get(request);
        return answered === undefined || tab.network.committed < answered;
      });
    while (uncommitted()) {
      this.checkControl(task, tab);
      if (performance.now() >= deadline)
        throw new BrowserTimeout("The new document is still loading. Observe again.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await this.parsed(tab);
  }

  /**
   * Waits for the main frame's document to be parsed, but only until a short grace after it
   * committed. Heavy pages hold DOMContentLoaded back for long and some never reach it (a body
   * that keeps streaming, a parser-blocking script that hangs); the settle and observation that
   * follow read whatever has loaded. The grace is anchored at the commit, so the waits of one
   * operation do not add up.
   */
  private async parsed(tab: Tab) {
    const remaining = tab.network.committed + DOCUMENT_PARSE_MAX_MILLISECONDS - performance.now();
    await tab.page
      .waitForLoadState("domcontentloaded", { timeout: Math.max(1, remaining) })
      .catch((error) => {
        if (!(error instanceof errors.TimeoutError)) throw error;
      });
  }

  /** Waits for a navigation to reach the new page, then for its document to be parsed. */
  private async loaded(tab: Tab, navigation: Promise<unknown>) {
    await navigation;
    await this.parsed(tab).catch(() => {});
  }

  private async captureObservation(
    task: Task,
    tab: Tab,
    options: BrowserObserveOptions,
    /** The aria ref of an element to read only the subtree of. */
    root?: string,
    after?: { target?: string },
  ): Promise<BrowserObservation> {
    const id = randomBytes(12).toString("base64url");
    if (tab.dialog) return this.dialogObservation(task, tab, id);
    // A dialog that opens while the page is read, as a timer's does, holds the page's scripts and
    // the read with them until it is answered; it is what the page shows then.
    const opened = Promise.withResolvers<void>();
    const dialogOpened = () => {
      if (tab.dialog) opened.resolve();
    };
    tab.page.on("dialog", dialogOpened);
    const reading = this.readPage(task, tab, options, id, root, after);
    try {
      const read = await Promise.race([reading, opened.promise]);
      if (read) return read;
    } finally {
      tab.page.off("dialog", dialogOpened);
    }
    void reading.catch(() => {});
    return this.dialogObservation(task, tab, id);
  }

  private dialogObservation(task: Task, tab: Tab, id: string) {
    const dialog = tab.dialog!;
    return this.captured(task, {
      id,
      url: this.redact(task, tab.page.url()),
      title: tab.title,
      text: "Browser dialog requires a grounded dialog action or owner help.",
      elements: [],
      dialog: {
        id: dialog.id,
        type: dialog.value.type(),
        message: this.redact(task, dialog.value.message()),
        defaultValue: this.redact(task, dialog.value.defaultValue()),
      },
    });
  }

  private async readPage(
    task: Task,
    tab: Tab,
    options: BrowserObserveOptions,
    id: string,
    root?: string,
    after?: { target?: string },
  ): Promise<BrowserObservation> {
    // The tag stands while the document does, so the refs the model holds stay valid alongside the
    // new ones; a new document starts a new tag and the old refs go with it.
    const document = await documentOf(tab.page, this.timeout);
    if (tab.tag && document !== tab.document) this.invalidate(tab);
    const fresh = !tab.tag;
    if (fresh) this.invalidate(tab);
    const revision = tab.revision;
    const credentialRevision = task.secrets.revision;
    const before = tab.previousWhole;
    let effect: BrowserObservation["effect"];
    // An action's result reads what it changed against the whole page before it, and shows the
    // part where the change is, or else the part with the element it acted on.
    const choose = after
      ? (whole: string, starts: number[]) => {
          // A document id that cannot be read is no sign of a new page; the diff tells.
          if (!before || (document !== undefined && before.document !== document)) {
            if (before) effect = { kind: "navigated" };
            return 0;
          }
          const { added, ...read } = ariaEffect(before.text, whole);
          effect = read;
          return partToShow({
            lines: whole.split("\n"),
            starts,
            added,
            target: after.target,
            last: tab.shownPage ?? 0,
          });
        }
      : undefined;
    const {
      refs,
      verification,
      whole,
      page: shownPage,
      ...captured
    } = await ariaObservation(tab.page, options, root, (value) => this.redact(task, value), choose);
    // A read a dialog or a new document overtook is not the page's, nor a baseline for the next.
    if (tab.revision !== revision)
      throw new BrowserFailure("Page changed while observing. Observe again.");
    if (whole) tab.previousWhole = { document, text: whole };
    if (whole && !options.search) tab.shownPage = shownPage;
    await keepObservedElements(tab.page);
    const url = this.redact(task, tab.page.url());
    const title = this.redact(task, await tab.page.title());
    tab.title = title;
    if (options.screenshot || options.labels) {
      const visual = await captureVisual(tab.page, task.secrets.patterns());
      if (options.labels) {
        const controls = refs
          .filter(({ role }) => CONTROL_ROLES.has(role))
          .map(({ ref, role, name }) => ({ ref, role, name: this.redact(task, name) }));
        visual.labeled = await labelScreenshot(tab.page, visual.screenshot, controls);
      }
      tab.visual = visual;
    }
    this.checkControl(task, tab);
    if (credentialRevision !== task.secrets.revision)
      throw new BrowserFailure("Credential policy changed while observing. Observe again.");
    if (tab.revision !== revision)
      throw new BrowserFailure("Page changed while observing. Observe again.");
    const scope = JSON.stringify([options.page, options.target, options.search, options.full]);
    const previous = tab.previousText;
    const comparable = previous?.url === url && previous.scope === scope;
    const baselineMatches = comparable && options.baseline === previous.id;
    // Text identity is comparable only while the same refs remain actionable.
    const textUnchangedFrom =
      !fresh &&
      !options.full &&
      (!options.baseline || baselineMatches) &&
      comparable &&
      previous.text === captured.text
        ? previous.id
        : undefined;
    let changes: BrowserObservation["changes"];
    if (baselineMatches) {
      const before = previous.text.split("\n"),
        after = captured.text.split("\n");
      let prefix = 0,
        suffix = 0;
      while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix])
        prefix++;
      while (
        suffix < before.length - prefix &&
        suffix < after.length - prefix &&
        before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
      )
        suffix++;
      changes = {
        baseline: previous.id,
        added: after.slice(prefix, after.length - suffix),
        removed: before.slice(prefix, before.length - suffix),
      };
    }
    if (!textUnchangedFrom) tab.previousText = { id, url, scope, text: captured.text };
    // Refs carry a tag naming the tab and document they were read in, so one only acts there. A
    // new document, a handoff or a release drops the tag; actions and observations keep it, so
    // every ref the model holds stays usable while its element does.
    const tag = tab.tag ?? randomBytes(3).toString("base64url");
    tab.tag = tag;
    tab.document = document;
    const widgets = new Map(verification.map((widget) => [widget.ref, widget.provider]));
    for (const { ref, role, name } of refs) {
      const replaced = tab.targets.get(`${tag}:${ref}`);
      if (replaced) release(tab, replaced);
      tab.targets.set(`${tag}:${ref}`, {
        verification: widgets.get(ref),
        aria: widgets.has(ref) ? undefined : ref,
        observed: widgets.has(ref) ? undefined : { role, name },
        revision,
        fingerprint: null,
        kind: "control",
      });
    }
    const tagged = (text: string) => tagSnapshotRefs(text, tag);
    return this.captured(task, {
      ...captured,
      id,
      url,
      title,
      elements: captured.elements.map((element) => ({ ...element, ref: `${tag}:${element.ref}` })),
      screenshot: tab.visual && {
        ...tab.visual.screenshot,
        ...(tab.visual.labeled
          ? {
              data: tab.visual.labeled.data,
              labels: tab.visual.labeled.labels.map((label) => ({
                ...label,
                ref: `${tag}:${label.ref}`,
              })),
            }
          : {}),
      },
      failedRequests: tab.network.failed.size
        ? this.redactAddresses(task, failedRequestLines(tab.network.failed))
        : undefined,
      ...this.stillLoading(task, tab),
      ...(await this.shownChooser(task, tab)),
      text: tagged(captured.text),
      ...(effect
        ? {
            effect: {
              ...effect,
              ...(effect.changed ? { changed: tagged(effect.changed) } : {}),
              ...(effect.removed ? { removed: effect.removed.map(tagged) } : {}),
            },
          }
        : {}),
      ...(shownPage ? { page: shownPage } : {}),
      textUnchangedFrom,
      changes: changes && {
        ...changes,
        added: changes.added.map(tagged),
        removed: changes.removed.map(tagged),
      },
      resyncRequired: options.baseline ? !baselineMatches : undefined,
    });
  }

  /** The file chooser the page waits on, with the origin of a frame other than the page's. */
  private async shownChooser(
    task: Task,
    tab: Tab,
  ): Promise<Pick<BrowserObservation, "fileChooser">> {
    const chooser = tab.fileChooser;
    if (!chooser) return {};
    const opener = await chooser.opener;
    const origin =
      opener && opener.origin !== new URL(tab.page.url()).origin ? opener.origin : undefined;
    return {
      fileChooser: {
        id: chooser.id,
        multiple: chooser.value.isMultiple(),
        ...(origin ? { origin: this.redact(task, origin) } : {}),
      },
    };
  }

  /**
   * Whether a task file may go into the chooser the upload names: one the page's own document, or
   * a frame of the page's own origin, opened and still shows. A frame of another site never
   * receives one, whatever it asks for.
   */
  private async checkChooser(tab: Tab, id: string) {
    const chooser = tab.fileChooser;
    if (chooser?.id !== id)
      throw new BrowserFailure("File chooser is stale or was answered. Observe again.");
    const opener = await chooser.opener;
    const page = tab.page;
    if (
      !opener ||
      opener.frame.isDetached() ||
      (opener.frame !== page.mainFrame() && opener.origin !== new URL(page.url()).origin)
    )
      throw new BrowserFailure(
        "This file chooser was opened by another site's frame; task files go only to the page's own.",
      );
    if (
      opener.document === undefined ||
      (await documentOf(opener.frame, this.timeout)) !== opener.document
    ) {
      if (tab.fileChooser === chooser) tab.fileChooser = undefined;
      throw new BrowserFailure("File chooser is stale: its page loaded anew. Observe again.");
    }
    return chooser;
  }

  /**
   * The requests a page was still waiting on when the last settle gave up, so a model reading a
   * page that had not finished loading knows the missing part may still come.
   */
  private stillLoading(task: Task, tab: Tab): Pick<BrowserObservation, "settled" | "pending"> {
    if (!tab.network.busy) return {};
    const pending = pendingRequestLines(
      tab.network.pending,
      this.scrubber,
      performance.now(),
      STILL_NETWORK_MILLISECONDS,
    );
    return pending.length ? { settled: false, pending: this.redactAddresses(task, pending) } : {};
  }

  private destination(url: string) {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
      throw new BrowserFailure("Use an HTTP(S) URL without embedded credentials.");
    return parsed.href;
  }

  /** The ref's record, when it belongs to the tab's latest observation. */
  private current(tab: Tab, ref: string) {
    const target = tab.targets.get(ref);
    if (!target || target.revision !== tab.revision)
      throw new BrowserFailure(
        `Target ${JSON.stringify(ref)} is stale or was not found. Observe the tab again.`,
        "stale_target",
      );
    return target;
  }

  private async targetSuggestions(tab: Tab, query: string) {
    const words = query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    const candidates = [...tab.targets].filter(
      ([, target]) => target.revision === tab.revision && target.observed,
    );
    const score = ([ref, target]: (typeof candidates)[number]) =>
      words.reduce(
        (sum, word) =>
          sum +
          (`${ref} ${target.observed!.role} ${target.observed!.name}`.toLowerCase().includes(word)
            ? 1
            : 0),
        0,
      );
    candidates.sort((a, b) => score(b) - score(a));
    const matches = candidates.filter((candidate) => score(candidate) > 0);
    const near: typeof candidates = [];
    for (const candidate of matches.length ? matches : candidates) {
      try {
        await this.target(tab, candidate[0]);
        near.push(candidate);
        if (near.length === 5) break;
      } catch {}
    }
    return near.length
      ? ` Current targets: ${near.map(([ref, target]) => `${target.observed!.role} ${JSON.stringify(target.observed!.name)} [ref=${ref}]`).join("; ")}.`
      : "";
  }

  private async target(tab: Tab, ref: string, forWait = false) {
    const target = this.current(tab, ref);
    // A new document numbers its elements afresh, so an old ref could name a different one.
    if (tab.document === undefined || (await documentOf(tab.page, this.timeout)) !== tab.document) {
      this.invalidate(tab);
      throw new BrowserFailure(
        "Target is stale: the page loaded anew. Observe the tab again.",
        "stale_target",
      );
    }
    if (forWait) {
      // Waiting reads the observed node even while it has no accessible identity, as when hidden.
      const element =
        target.element ?? (target.aria ? await observedElement(tab.page, target.aria) : null);
      if (!element)
        throw new BrowserFailure("Target is no longer on the page. Observe again.", "stale_target");
      target.element = element;
      return element;
    }
    if (!target.element) {
      // An aria ref is resolved on first use from the elements the observation recorded, and then
      // held, so a later check sees the same node.
      const element = target.aria ? await observedElement(tab.page, target.aria) : null;
      if (!element || target.revision !== tab.revision) {
        await element?.dispose().catch(() => {});
        throw new BrowserFailure(
          "Target is no longer on the page. Observe the tab again.",
          "stale_target",
        );
      }
      // A page can reuse an element for something else, as virtualized lists do: the ref must
      // still name what the model saw.
      if (target.observed) {
        const now = await currentObservedIdentity(tab.page, element);
        if (!now || !sameObservedIdentity(target.observed, now)) {
          await element.dispose().catch(() => {});
          throw new BrowserFailure(
            `Target changed since it was observed: observed ${formatIdentity(target.observed)}; current ${formatIdentity(now)}. Observe the tab again.`,
            "stale_target",
          );
        }
      }
      target.element = element;
      target.fingerprint = await targetFingerprint(element);
      if (target.fingerprint === null)
        throw new BrowserFailure(
          "Target is no longer on the page. Observe the tab again.",
          "stale_target",
        );
      return element;
    }
    if (
      (await targetFingerprint(target.element)) !== target.fingerprint ||
      target.fingerprint === null
    )
      throw new BrowserFailure("Target is stale. Observe the tab again.", "stale_target");
    return target.element;
  }

  /** Presses at `from`, moves with the button held and releases at `to`. */
  private async dragBetween(
    page: Page,
    from: { x: number; y: number },
    to: { x: number; y: number },
    guard: () => void,
    signal?: AbortSignal,
  ) {
    if (this.humanInput) await move(page, pointerOf(page), from, guard, signal);
    else await page.mouse.move(from.x, from.y);
    guard();
    await page.mouse.down();
    try {
      guard();
      if (this.humanInput) await move(page, from, to, guard, signal);
      else await page.mouse.move(to.x, to.y, { steps: 10 });
      guard();
    } finally {
      await page.mouse.up();
    }
  }

  private async perform(
    task: Task,
    tab: Tab,
    action: BrowserAction,
    signal?: AbortSignal,
    observeAfter = true,
    batch?: { nextNamed: boolean },
  ): Promise<BrowserResult> {
    const fastBatch = batch !== undefined && this.options.humanInput === undefined;
    const page = tab.page;
    const revision = tab.revision;
    const interruptions = tab.interruptions;
    const documentBefore = tab.document;
    const tabsBefore = new Set(task.tabs.keys());
    // The model writes `%name%`. Its value takes the name's place only once the target's frames
    // are known to be on the value's sites, just before anything reads the text to type.
    const typed = action.type === "fill" ? this.substitute(task, action.text) : undefined;
    const variable = typed?.variable;
    /** The target's frame and each frame above it, which a bound value's origins must all cover. */
    const frames: Frame[] = [];
    /**
     * A value bound to origins is typed only into a frame on one of them, inside frames that are
     * too: an allowed page can embed another site's frame, and a frame's site can change mid-typing.
     */
    const checkBound = (typing: boolean) => {
      const origins = variable?.origins;
      if (!origins) return;
      const outside = (frames.length ? frames.map((frame) => frame.url()) : [page.url()])
        .map((url) => new URL(url).origin)
        .find((origin) => !origins.includes(origin));
      if (outside !== undefined)
        throw new BrowserFailure(
          `%${variable!.name}% may not be typed into a page or frame on ${outside}; ${typing ? "typing stopped" : "nothing was typed"}.`,
        );
    };
    const artifactsBefore = new Set(task.artifacts.keys());
    /** Set when the address asked for answered with a file, which the browser saved. */
    let navigatedToFile = false;
    if ("screenshot" in action) {
      try {
        await validateVisual(
          page,
          tab.visual,
          action.screenshot,
          action.type === "visual_click" ? [action] : [action.from, action.to],
        );
      } catch (error) {
        throw new BrowserFailure(
          error instanceof Error ? this.redact(task, error.message) : "Screenshot is stale.",
        );
      }
      if (revision !== tab.revision)
        throw new BrowserFailure("Screenshot is stale. Observe again.");
    }
    if (tab.dialog && action.type !== "dialog")
      throw new BrowserFailure("Resolve the observed dialog before further actions.");
    if (action.type === "dialog" && tab.dialog?.id !== action.dialog)
      throw new BrowserFailure("Dialog is stale. Observe again.");
    /** The open chooser an upload names, as checked before dispatch. */
    const checkedChooser =
      action.type === "upload" && action.chooser
        ? await this.checkChooser(tab, action.chooser)
        : undefined;
    if (action.type !== "dialog") await this.finishHeldDispatch(tab);
    let target: ElementHandle | undefined;
    // A verification widget has no element to resolve: its click is one real click on its box.
    const verification =
      "target" in action && action.target
        ? this.current(tab, action.target).verification
        : undefined;
    if (verification) {
      if (action.type !== "click" && !(action.type === "check" && action.checked))
        throw new BrowserFailure("A verification widget can only be clicked or checked.");
      if (tab.document === undefined || (await documentOf(page, this.timeout)) !== tab.document) {
        this.invalidate(tab);
        throw new BrowserFailure(
          "Target is stale: the page loaded anew. Observe the tab again.",
          "stale_target",
        );
      }
    }
    /** Where a click on a covered link goes instead of clicking. */
    let followLink: string | undefined;
    let dispatchCoveredClick = false;
    let retryCoveredClick = false;
    let coveredClickRecipient: string | undefined;
    /** A field under its own icon, which typing reaches without the pointer. */
    let decoratedField = false;
    const keyboardTarget: { element: ElementHandle | null } = { element: null };
    let coveredPoint: { x: number; y: number } | undefined;
    if ("target" in action && action.target && !verification) {
      const reference = action.target;
      target = await this.timings.measure("actionability", async () => {
        const target = await this.target(tab, reference, action.type === "wait");
        if (tab.targets.get(reference)?.kind === "region" && action.type !== "scroll")
          throw new BrowserFailure(
            "This reference is for inspection or scrolling. For visual controls, observe screenshot:true and use visual_click with screenshot, x and y.",
          );
        try {
          // Trial performs visibility, enabled, stability and hit-target checks without input.
          if (action.type === "fill") keyboardTarget.element = await keyboardField(target);
          if (action.type === "select" || action.type === "check" || keyboardTarget.element) {
            await target.waitForElementState("visible", { timeout: this.actionability });
            await target.waitForElementState("enabled", { timeout: this.actionability });
          } else if (
            action.type !== "upload" &&
            action.type !== "wait" &&
            action.type !== "scroll" &&
            action.type !== "reveal"
          )
            await target.click({ trial: true, timeout: this.actionability });
          if (action.type === "fill" && !keyboardTarget.element)
            await target.waitForElementState("editable", { timeout: this.actionability });
        } catch (thrown) {
          const error = thrown instanceof Error ? thrown : new Error(String(thrown));
          if (elementGone(error))
            throw new BrowserFailure(
              "The element went away before the action reached it, as when the page re-renders or loads anew; nothing was done. Observe again and act on a fresh ref.",
              "stale_target",
            );
          // An item in a menu that opens on hover is covered or hidden, but a link goes where
          // the click would have gone.
          // Only when the element is covered or hidden: a slow page is no reason to open a link
          // in this tab that would have opened a popup.
          const blocked = blockedBy(error);
          if (
            action.type === "click" &&
            blocked === "covered" &&
            (await interceptorActsForTarget(target, error))
          ) {
            dispatchCoveredClick = true;
          }
          if (action.type === "click" && blocked === "covered" && !dispatchCoveredClick)
            coveredPoint = await passiveCoverPoint(target);
          const link =
            !dispatchCoveredClick &&
            !coveredPoint &&
            action.type === "click" &&
            (blocked === "covered" || blocked === "hidden")
              ? await linkOf(target, page.url())
              : undefined;
          // Typing and pressing a key reach the field without the pointer.
          if (
            (action.type === "fill" || action.type === "press") &&
            blocked === "covered" &&
            (await coverDecoratesField(target))
          ) {
            if (action.type === "fill")
              await target.waitForElementState("editable", { timeout: this.actionability });
            decoratedField = true;
          }
          if (!link && !dispatchCoveredClick && !coveredPoint && !decoratedField) {
            if (
              action.type === "click" &&
              blocked === "covered" &&
              tab.recovery.retryCoveredClick(attemptKey(action))
            )
              retryCoveredClick = true;
            else throw new BrowserFailure(refusedInput(error) ?? blockedReason(error));
          }
          if (link) followLink = this.destination(link);
        }
        await this.target(tab, reference, action.type === "wait");
        return target;
      });
    }
    // Where a drag drops is a ref like its source, held to what was observed in the same way.
    let dropTarget: ElementHandle | undefined;
    if (action.type === "drag") {
      if (action.to === action.target)
        throw new BrowserFailure("Drag onto a different element than the one dragged.");
      if (this.current(tab, action.to).verification)
        throw new BrowserFailure("A verification widget can only be clicked or checked.");
      dropTarget = await this.target(tab, action.to);
    }
    // The page can move on while the action runs, as a site's own history update does; the handle
    // the action holds stays usable until the action is done with it.
    const dispatching = { element: target, released: false };
    tab.dispatching = dispatching;
    /** The element acted on, which the result shows when the action changed nothing else. */
    const acted =
      "target" in action && action.target ? tab.targets.get(action.target)?.aria : undefined;
    try {
      this.checkControl(task, tab, signal);
      let scroll: BrowserResult["scroll"];
      let artifact: Artifact | undefined;
      if (action.type === "upload") {
        artifact = task.artifacts.get(action.artifact);
        if (!artifact) throw new BrowserFailure("Artifact is not owned by this task.");
      }
      if (action.type === "navigate") this.destination(action.url);
      if (action.type === "fill") {
        if (variable?.origins) {
          let frame = await (keyboardTarget.element ?? target)?.ownerFrame();
          if (!frame)
            throw new BrowserFailure("Target is no longer on the page. Observe the tab again.");
          for (; frame; frame = frame.parentFrame()) frames.push(frame);
          checkBound(false);
        }
        action = { ...action, text: typed!.text };
        await checkFieldFormat(target!, action.text);
      }
      const filledFingerprint =
        !observeAfter && action.type === "fill"
          ? await targetFingerprint(target!, action.text)
          : undefined;
      const upload = artifact
        ? {
            name: artifact.name,
            mimeType: "application/octet-stream",
            buffer: await this.readArtifact(task.id, artifact.id),
          }
        : undefined;
      this.checkControl(task, tab, signal);
      // A page that only rewrote its address within its document, as a search form does on each
      // change, keeps its elements, and the target is checked again below; a new document, a
      // popup, a download or a dialog is a page to read again.
      if (
        revision !== tab.revision &&
        (tab.interruptions !== interruptions ||
          documentBefore === undefined ||
          (await documentOf(page, DOCUMENT_CHECK_MILLISECONDS)) !== documentBefore)
      )
        throw new BrowserFailure("Page changed before dispatch. Observe again.", "stale_target");
      if ("target" in action && action.target && !verification)
        await this.target(tab, action.target, action.type === "wait");
      if (action.type === "drag") await this.target(tab, action.to);
      this.checkControl(task, tab, signal);
      checkBound(false);
      const guard = () => {
        this.checkControl(task, tab, signal);
        checkBound(true);
      };
      try {
        const inPage = !["navigate", "back", "forward", "reload", "wait", "dialog"].includes(
          action.type,
        );
        // Nodes the input changes at once count towards the quiet window that follows it.
        if (inPage && !tab.dialog) await watchPage(page);
        const localSince = inPage ? performance.now() : undefined;
        let stillScrolling: string | undefined;
        /** Which of several texts a wait found. */
        let waited: string | undefined;
        const dispatch = async () => {
          switch (action.type) {
            case "navigate":
              await presetGoogleConsent(page.context(), action.url);
              try {
                await this.loaded(tab, page.goto(action.url, { waitUntil: "commit" }));
              } catch (error) {
                // The address answers with a file: no page loads, and the download saves it.
                if (!(error instanceof Error && error.message.includes("Download is starting")))
                  throw error;
                navigatedToFile = true;
              }
              break;
            case "back":
              await this.loaded(tab, page.goBack({ waitUntil: "commit" }));
              break;
            case "forward":
              await this.loaded(tab, page.goForward({ waitUntil: "commit" }));
              break;
            case "reload":
              await this.loaded(tab, page.reload({ waitUntil: "commit" }));
              break;
            case "click":
              if (action.holdMs !== undefined) {
                // A hold is the press itself: a click sent some other way would not be one.
                if (verification || followLink || dispatchCoveredClick || retryCoveredClick)
                  throw new ActionRefused(
                    "This element cannot be pressed and held where it is; nothing was pressed. Observe screenshot:true and hold it with visual_click and holdMs.",
                  );
                if (coveredPoint)
                  await holdAt(page, coveredPoint, action.holdMs, guard, signal, this.humanInput);
                else
                  await holdElement(page, target!, action.holdMs, guard, signal, this.humanInput);
                break;
              }
              if (verification) {
                if (!(await clickVerification(page, verification)))
                  throw new BrowserFailure(
                    "The verification widget is no longer on the page. Observe the tab again.",
                    "stale_target",
                  );
              } else if (followLink)
                await this.loaded(tab, page.goto(followLink, { waitUntil: "commit" }));
              // The click is dispatched either way; waiting here for a navigation it started
              // (a popup's, say) only turns a slow page into an uncertain result. The settle and
              // the observation after it are what verify the effect.
              else if (dispatchCoveredClick)
                await target!.evaluate((node) => {
                  if (node instanceof HTMLElement) node.click();
                });
              else if (retryCoveredClick)
                coveredClickRecipient = await clickCoveredCentre(page, target!, guard);
              else if (coveredPoint) await page.mouse.click(coveredPoint.x, coveredPoint.y);
              else if (this.humanInput)
                await clickElement(page, target!, guard, signal, { paced: !fastBatch });
              else await target!.click({ noWaitAfter: true });
              break;
            case "check":
              if (verification) {
                if (!(await clickVerification(page, verification)))
                  throw new BrowserFailure(
                    "The verification widget is no longer on the page. Observe again.",
                    "stale_target",
                  );
                break;
              }
              try {
                await target!.setChecked(action.checked, { timeout: this.actionability });
              } catch (error) {
                if (!(error instanceof Error)) throw error;
                if (
                  blockedBy(error) === "covered" &&
                  (await interceptorActsForTarget(target!, error))
                )
                  await target!.setChecked(action.checked, { force: true });
                else if (blockedBy(error)) throw new ActionRefused(blockedReason(error));
                else throw error;
              }
              break;
            case "fill":
              if (keyboardTarget.element) {
                await keyboardTarget.element.click({ noWaitAfter: true });
                await keyboardTarget.element.focus();
                const plainEditor = await keyboardTarget.element.evaluate(
                  (node) =>
                    node instanceof HTMLElement &&
                    node.isContentEditable &&
                    node.getAttribute("role") !== "spinbutton" &&
                    !node.querySelector('[role="spinbutton"]'),
                );
                if (plainEditor) {
                  guard();
                  await page.keyboard.press("ControlOrMeta+A");
                  guard();
                  await page.keyboard.press("Backspace");
                }
                for (const character of action.text) {
                  guard();
                  await page.keyboard.type(character);
                }
                break;
              }
              if (
                !(
                  this.humanInput &&
                  (await pointerReachesField(target!)) &&
                  (await typeText(page, target!, action.text, guard, signal, {
                    followOverlay: true,
                    paced: !fastBatch,
                  }))
                )
              )
                await target!.fill(action.text);
              else await target!.dispatchEvent("change");
              break;
            case "select":
              await selectValues(target!, action.values);
              break;
            case "hover":
              if (this.humanInput) await hoverElement(page, target!, guard, signal);
              else await target!.hover();
              break;
            case "reveal":
              await target!.scrollIntoViewIfNeeded();
              break;
            case "press":
              // Like a click, the key's effect is checked afterwards; waiting here for a page it
              // started loading would fail a slow search as if the key had not been pressed.
              if (target) await target.press(action.key, { noWaitAfter: true });
              else await page.keyboard.press(action.key);
              break;
            case "upload":
              if (!target) {
                // The chooser a click opened earlier, which the page waits on.
                const chooser = checkedChooser!;
                // A chooser the page opened since the check is not the one the model chose.
                if (tab.fileChooser !== chooser || chooser.id !== action.chooser)
                  throw new ActionRefused("File chooser is stale or was answered. Observe again.");
                await chooser.value.setFiles(upload!);
                if (tab.fileChooser === chooser) tab.fileChooser = undefined;
              } else if (
                await target.evaluate(
                  (node) => node instanceof HTMLInputElement && node.type === "file",
                )
              )
                await target.setInputFiles(upload!);
              else {
                const chooser = page.waitForEvent("filechooser", { timeout: this.timeout });
                // Attach a rejection handler before clicking so a refused click cannot leak a rejection.
                void chooser.catch(() => {});
                await target.click({ noWaitAfter: true, timeout: this.actionability });
                const selected = await chooser;
                guard();
                // A chooser some other frame opened meanwhile is not what the model clicked.
                if ((await selected.element().ownerFrame()) !== (await target.ownerFrame()))
                  throw new ActionRefused(
                    "The file chooser that opened belongs to another frame than the element clicked, so no file was given to it.",
                  );
                await selected.setFiles(upload!);
                if (tab.fileChooser?.value === selected) tab.fileChooser = undefined;
              }
              break;
            case "visual_click":
              if (action.holdMs !== undefined)
                await holdAt(page, action, action.holdMs, guard, signal, this.humanInput);
              else if (this.humanInput) await clickAt(page, action, guard, signal);
              else await page.mouse.click(action.x, action.y);
              break;
            case "visual_drag":
              await this.dragBetween(page, action.from, action.to, guard, signal);
              break;
            case "drag": {
              // The drop element first, so scrolling the source into view keeps both in view
              // where they fit together.
              await dropTarget!.scrollIntoViewIfNeeded({ timeout: this.actionability });
              await target!.scrollIntoViewIfNeeded({ timeout: this.actionability });
              const [from, to, view] = await Promise.all([
                target!.boundingBox(),
                dropTarget!.boundingBox(),
                page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
              ]);
              const centre = (box: { x: number; y: number; width: number; height: number }) => ({
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
              });
              const shown = (point: { x: number; y: number }) =>
                point.x >= 0 && point.y >= 0 && point.x < view.width && point.y < view.height;
              if (!from || !to || !shown(centre(from)) || !shown(centre(to)))
                throw new ActionRefused(
                  "The element and where it goes do not fit in the view together; nothing was dragged. Scroll so both show, or drag on a screenshot with visual_drag.",
                );
              await this.dragBetween(page, centre(from), centre(to), guard, signal);
              break;
            }
            case "dialog": {
              const dialog = tab.dialog!;
              if (action.accept) await dialog.value.accept(action.promptText);
              else await dialog.value.dismiss();
              if (tab.dialog === dialog) tab.dialog = undefined;
              // Resolving the dialog continues the action that opened it.
              await this.finishHeldDispatch(tab);
              break;
            }
            case "scroll":
              if (target) {
                const moved = await target.evaluate(
                  (node, delta) => {
                    if (!(node instanceof Element)) return false;
                    const before = node.scrollTop;
                    node.scrollBy({ top: delta, behavior: "instant" });
                    return node.scrollTop !== before;
                  },
                  action.direction === "down" ? action.pixels : -action.pixels,
                );
                if (moved) tab.regionScrolls++;
                break;
              }
              if (this.humanInput) {
                await move(page, pointerOf(page), { x: 1, y: 1 }, guard, signal);
                await wheel(
                  page,
                  { x: 0, y: action.direction === "down" ? action.pixels : -action.pixels },
                  guard,
                  signal,
                );
                break;
              }
              await page.mouse.move(1, 1);
              this.checkControl(task, tab, signal);
              await page.mouse.wheel(
                0,
                action.direction === "down" ? action.pixels : -action.pixels,
              );
              break;
            case "wait":
              waited = await waitForCondition(
                page,
                action,
                target,
                this.timeout,
                guard,
                (timeout) => this.settle(tab, signal, { timeout }),
                () => {
                  // A request pending for long is a long poll or a stream, not the page loading.
                  const now = performance.now();
                  const loading = [...tab.network.pending.values()].some(
                    (began) => now - began < STILL_NETWORK_MILLISECONDS,
                  );
                  return loading ? 0 : now - tab.network.activity;
                },
              );
              break;
          }
        };
        // The page may ask to confirm leaving it; leaving is what the agent asked for.
        tab.leaving = NAVIGATIONS.has(action.type);
        try {
          await this.timings.measure(NAVIGATIONS.has(action.type) ? "navigation" : "action", () =>
            action.type === "dialog" ? dispatch() : this.untilDialog(tab, dispatch),
          );
        } finally {
          tab.leaving = false;
        }
        this.checkControl(task, tab, signal);
        // A named next step already waits for its own visible target, including custom suggestions.
        if (action.type === "fill" && !batch?.nextNamed) await waitForSuggestions(target!);
        if (observeAfter) this.unsettle(tab);
        else {
          tab.visual = undefined;
          if (action.type === "fill" && filledFingerprint && tab.revision === revision) {
            const reference = tab.targets.get(action.target);
            if (reference) reference.fingerprint = filledFingerprint;
          }
        }
        await this.drainDownloads(task, tab, signal);
        // A successful positive wait already saw the requested content. Keep the network
        // state intact so later observations still wait for any outstanding work.
        const targetReady =
          action.type === "wait" &&
          ((!!action.text && !action.gone) ||
            action.state === "visible" ||
            action.state === "checked" ||
            action.state === "enabled");
        if (observeAfter && !targetReady)
          stillScrolling = await this.timings.measure("settle", () =>
            this.settleInput(tab, signal, localSince, action.type === "reveal"),
          );
        if (action.type === "scroll") {
          // Wheel dispatch returns before Chromium applies the scroll on its next frame.
          if (!target)
            await page.evaluate(
              () =>
                new Promise<void>((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
                ),
            );
          const geometry = (node: Node | null) => {
            const root =
              (node instanceof Element ? node : null) ??
              document.scrollingElement ??
              document.documentElement;
            const scrollY = root.scrollTop;
            const scrollHeight = root.scrollHeight;
            const viewportHeight = node instanceof Element ? root.clientHeight : innerHeight;
            return {
              scrollY,
              scrollHeight,
              viewportHeight,
              atBottom: scrollY + viewportHeight >= scrollHeight - 1,
            };
          };
          scroll = target ? await target.evaluate(geometry) : await page.evaluate(geometry, null);
        }
        const popup = task.activeTab !== tab.id ? task.tabs.get(task.activeTab ?? "") : undefined;
        const resultTab = popup?.opener === tab.id && !tabsBefore.has(popup.id) ? popup : tab;
        if (observeAfter && resultTab !== tab) await this.settle(resultTab, signal);
        const consentDeclined = await this.timings.measure("verification", async () => {
          if (resultTab.dialog) return false;
          await waitOutInterstitial(resultTab.page, resultTab.httpStatus, this.timeout, guard);
          return declineGoogleConsent(resultTab.page, this.humanInput, guard, signal);
        });
        if (consentDeclined && observeAfter)
          await this.timings.measure("settle", () => this.settle(resultTab, signal));
        // A popup is a page of its own; on the same tab the result reads what the action changed.
        const observation = observeAfter
          ? await this.observeResult(
              task,
              resultTab,
              resultTab === tab ? { target: acted } : undefined,
              action,
              targetReady && resultTab === tab && !consentDeclined,
            )
          : undefined;
        await this.drainDownloads(task, tab, signal);
        const downloadError = task.downloadErrors.splice(0).join(" ");
        return {
          status: downloadError ? "uncertain" : "succeeded",
          scroll,
          tab: resultTab.id,
          observation,
          artifacts: this.artifacts(task),
          message:
            [
              downloadError,
              waited,
              stillScrolling,
              coveredClickRecipient
                ? `After two covered-click refusals, clicked the target's centre with the pointer. The click reached ${coveredClickRecipient}.`
                : undefined,
              resultTab !== tab ? "Opened and followed the new tab." : undefined,
              ...tab.acceptedDialogs
                .splice(0)
                .map(({ type, message }) =>
                  type === "alert"
                    ? `The page showed an alert, which the browser accepted: ${JSON.stringify(this.redact(task, message.slice(0, 300)))}.`
                    : "The page asked to confirm leaving it; the browser confirmed, since you asked to navigate.",
                ),
              navigatedToFile
                ? `The address downloaded ${
                    [...task.artifacts.values()]
                      .filter((saved) => !artifactsBefore.has(saved.id))
                      .map((saved) => saved.name)
                      .join(", ") || "a file"
                  } instead of opening a page, and saved it as a task artifact.`
                : undefined,
              consentDeclined
                ? "Declined Google's cookie consent page (Reject all), which went on to the site."
                : undefined,
            ]
              .filter(Boolean)
              .join(" ") || undefined,
        };
      } catch (error) {
        this.invalidate(tab);
        if (tab.crashed) throw new BrowserFailure(PAGE_CRASHED);
        if (error instanceof ActionRefused) throw error;
        if (error instanceof Error && refusedInput(error))
          throw new BrowserFailure(refusedInput(error)!);
        // Playwright checks a click's, hover's, selection's or key press's element is attached
        // before it sends anything, so an element that went away got no input.
        if (
          ["click", "hover", "select", "press"].includes(action.type) &&
          target !== undefined &&
          error instanceof Error &&
          detachedBeforeInput(error)
        )
          throw new BrowserFailure(
            "The element went away before the action reached it, as when the page re-renders; nothing was done. Observe again and act on a fresh ref.",
            "stale_target",
          );
        return {
          status: "uncertain",
          tab: tab.id,
          message:
            "The operation was dispatched but completion could not be verified. Observe its effects before deciding whether to retry.",
        };
      }
    } finally {
      await keyboardTarget.element?.dispose().catch(() => {});
      if (tab.dispatching === dispatching) tab.dispatching = undefined;
      if (dispatching.released) void target?.dispose().catch(() => {});
    }
  }

  /**
   * The ref of the element `named` names in the page now, read without waiting for the network.
   * The step before it has only dispatched, so a menu it opens may not be drawn yet or still be
   * moving into place, and a page
   * can keep a hidden copy of it meanwhile (Google Flights' trip-type options): an element is
   * taken once it is visible, and the page is read again every `NAMED_RETRY_MILLISECONDS` until
   * `NAMED_WAIT_MILLISECONDS`. The page's diff baseline is left as the batch found it, so the
   * batch's result says what the whole batch changed.
   */
  private async findNamed(
    task: Task,
    tab: Tab,
    named: BrowserNamedBatchAction["named"],
    typing: boolean,
    signal: AbortSignal,
  ): Promise<{ ref: string; role: string; name: string } | { error: string; missing: boolean }> {
    const deadline = performance.now() + NAMED_WAIT_MILLISECONDS;
    // The batch's steps were chosen for the document it started on; a new one is not looked in.
    const anew = async () =>
      tab.document === undefined ||
      (await documentOf(tab.page, DOCUMENT_CHECK_MILLISECONDS)) !== tab.document;
    // A menu still animating open moves under the pointer, and a click there closed it (Google
    // Flights' trip type): its element is found once the animation has ended. A field to type
    // into is only focused, wherever it is.
    if (!tab.dialog && !typing) await animationsEnd(tab.page);
    let error = "";
    for (let attempt = 0; ; attempt++) {
      if (attempt) await sleep(NAMED_RETRY_MILLISECONDS, undefined, { signal });
      if (await anew().catch(() => true))
        return { error: "The page loaded a new document.", missing: false };
      const baseline = {
        whole: tab.previousWhole,
        text: tab.previousText,
        shown: tab.shownPage,
      };
      let whole = "";
      try {
        await this.timings.measure("observation", () =>
          this.captureObservation(
            task,
            tab,
            browserTools.browser_observe.schema.parse({ tab: tab.id }),
          ),
        );
        whole = tab.previousWhole?.text ?? "";
      } catch (failure) {
        // A page that rewrote itself while it was read is read again, until the deadline.
        if (!(failure instanceof BrowserFailure) || performance.now() >= deadline) throw failure;
        error = "The page kept changing while it was read.";
        continue;
      } finally {
        tab.previousWhole = baseline.whole;
        tab.previousText = baseline.text;
        tab.shownPage = baseline.shown;
      }
      const found = resolveNamed([whole], named, typing);
      if ("ref" in found) {
        const element = await observedElement(tab.page, found.ref).catch(() => null);
        const visible = (await element?.isVisible().catch(() => false)) ?? false;
        await element?.dispose().catch(() => {});
        if (visible) return { ...found, ref: `${tab.tag}:${found.ref}` };
        error = `The element ${named.role ? `${named.role} ` : ""}${JSON.stringify(named.name)} is not shown on the page.`;
      } else {
        error = found.error;
        if (!error.startsWith("No element")) break;
      }
      if (performance.now() >= deadline) break;
    }
    return { error, missing: error.startsWith("No element") };
  }

  private async performBatch(
    task: Task,
    tab: Tab,
    steps: (BrowserAction | BrowserNamedBatchAction)[],
    signal?: AbortSignal,
  ): Promise<BrowserResult> {
    const deadline = AbortSignal.timeout(60_000);
    const batchSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const batch: NonNullable<BrowserResult["batch"]> = {
      completed: 0,
      steps: steps.map((_, index) => ({ index, status: "not_run" })),
    };
    let status: BrowserResult["status"] = "succeeded";
    let message: string | undefined;
    // A page that rewrites its address within its document, as Google Flights does on each change
    // to its form, keeps its refs; a new document, another path, a popup, a dialog or a download
    // needs fresh state.
    const startDocument = tab.document;
    const startPath = pathOf(tab.page.url());
    const moved = async () =>
      tab.page.isClosed() ||
      pathOf(tab.page.url()) !== startPath ||
      (startDocument !== undefined &&
        (await documentOf(tab.page, DOCUMENT_CHECK_MILLISECONDS)) !== startDocument);
    const startInterruptions = tab.interruptions;
    const startArtifacts = task.artifacts.size;
    /** Whether the steps so far left the page needing fresh state. */
    const interrupted = async () =>
      Boolean(tab.dialog) ||
      tab.interruptions !== startInterruptions ||
      task.artifacts.size !== startArtifacts ||
      (await this.timings.measure("verification", moved));
    let last: BrowserAction | undefined;
    for (const [index, step] of steps.entries()) {
      let result: BrowserResult;
      let interruptedBeforeDispatch = false;
      let completed: ((result: BrowserResult) => void) | undefined;
      try {
        this.checkControl(task, tab, batchSignal);
        // A popup, download or dialog can arrive a moment after the step that caused it.
        // A page that cannot say whether it changed is treated as changed.
        if (index > 0 && (await interrupted().catch(() => true))) {
          interruptedBeforeDispatch = true;
          throw new BrowserFailure(
            "The page changed after the preceding step. Observe fresh state before continuing.",
          );
        }
        const next = steps[index + 1];
        const submit = step.type === "fill" && next?.type === "press" && next.key === "Enter";
        /** The step on the element `named` finds now, held to `plain`'s rule; skip when missing. */
        const onNamed = async (
          named: BrowserNamedBatchAction["named"],
        ): Promise<BrowserAction | { skip: string }> => {
          const found = await this.findNamed(task, tab, named, step.type === "fill", batchSignal);
          if ("error" in found) {
            if (found.missing && named.optional) return { skip: found.error };
            throw new BrowserFailure(found.error);
          }
          // Finding it read the page again: anything it shows now must still be the batch's page.
          if (await interrupted().catch(() => true)) {
            interruptedBeforeDispatch = true;
            throw new BrowserFailure(
              "The page changed after the preceding step. Observe fresh state before continuing.",
            );
          }
          if (
            named.plain &&
            (found.role === "link" ||
              !keepsNothing(
                { type: step.type === "fill" ? "type" : step.type, ...(submit ? { submit } : {}) },
                found,
              ))
          ) {
            interruptedBeforeDispatch = true;
            throw new BrowserFailure(
              `${found.role} ${JSON.stringify(found.name)} may keep something on the site or open a page, so it needs a step of its own with its check.`,
            );
          }
          const { named: _named, ...rest } = step as BrowserNamedBatchAction;
          return { ...rest, target: found.ref } as BrowserAction;
        };
        const dispatch = async (action: BrowserAction) => {
          // Checked again with no wait before the step, whose own check catches anything later.
          if (index > 0 && (tab.dialog || tab.interruptions !== startInterruptions)) {
            interruptedBeforeDispatch = true;
            throw new BrowserFailure(
              "The page changed after the preceding step. Observe fresh state before continuing.",
            );
          }
          completed = this.options.procedures?.prepare(tab.id, action, this.artifacts(task));
          last = action;
          return this.perform(task, tab, action, batchSignal, false, {
            nextNamed: !!next && "named" in next,
          });
        };
        const action = "named" in step ? await onNamed(step.named) : step;
        if ("skip" in action) {
          batch.steps[index] = {
            index,
            status: "succeeded",
            message: `Skipped: ${this.redact(task, action.skip)}`,
          };
          batch.completed++;
          continue;
        }
        try {
          result = await dispatch(action);
        } catch (error) {
          // A page that redraws its form as it is filled replaces an element between finding it
          // and the step reaching it; nothing was done, so a named step is tried once more on the
          // element its name finds now. A ref names that one element, never its replacement.
          if (
            !(error instanceof BrowserFailure) ||
            error.failureCode !== "stale_target" ||
            batchSignal.aborted ||
            (await interrupted().catch(() => true))
          )
            throw error;
          const again =
            "named" in step ? await onNamed({ ...step.named, optional: false }) : undefined;
          if (!again || "skip" in again) throw error;
          result = await dispatch(again);
        }
      } catch (error) {
        interruptedBeforeDispatch ||=
          batchSignal.aborted ||
          task.closed ||
          tab.control !== "agent" ||
          tab.interruptions !== startInterruptions;
        result = {
          status: "failed",
          message:
            error instanceof BrowserFailure
              ? this.redact(task, error.message)
              : "Browser action failed before dispatch. Observe current state.",
        };
      }
      completed?.(result);
      const stepStatus = batchStepStatus(interruptedBeforeDispatch, result.status);
      batch.steps[index] = {
        index,
        status: stepStatus,
        message: result.message,
        scroll: result.scroll,
      };
      if (stepStatus !== "succeeded") {
        status = stepStatus === "uncertain" ? "uncertain" : "failed";
        message = `Batch stopped at step ${index + 1}. ${result.message ?? "Action failed."} Later steps were not run.`;
        break;
      }
      batch.completed++;
      if (index + 1 < steps.length && (await interrupted().catch(() => true))) {
        status = "failed";
        message = `Batch stopped after step ${index + 1} because navigation, a popup, a dialog or a download requires fresh state. Later steps were not run.`;
        break;
      }
    }
    // Never race the sequence with a timeout: retain its lock until dispatched input settles.
    this.unsettle(tab);
    let observation: BrowserObservation | undefined;
    const popup = task.activeTab !== tab.id ? task.tabs.get(task.activeTab ?? "") : undefined;
    const resultTab = popup?.opener === tab.id ? popup : tab;
    if (resultTab !== tab)
      message = [message, "Opened and followed the new tab."].filter(Boolean).join(" ");
    try {
      this.checkControl(task, tab, batchSignal);
      const stillScrolling = await this.timings.measure("settle", () =>
        this.settleInput(resultTab, batchSignal),
      );
      if (stillScrolling) message = [message, stillScrolling].filter(Boolean).join(" ");
      this.checkControl(task, tab, batchSignal);
      observation = await this.observeResult(
        task,
        resultTab,
        resultTab === tab
          ? {
              target:
                last && "target" in last && last.target
                  ? tab.targets.get(last.target)?.aria
                  : undefined,
            }
          : undefined,
        last,
      );
      await this.drainDownloads(task, tab, batchSignal);
    } catch {
      if (status === "succeeded") {
        status = "uncertain";
        message =
          "The actions completed, but final state could not be observed. Inspect their effects before further input.";
      }
    }
    return {
      status,
      message,
      tab: resultTab.id,
      batch,
      observation,
      artifacts: this.artifacts(task),
    };
  }

  private async groundedAction(
    task: Task,
    tab: Tab,
    name: "browser_act" | "browser_batch",
    input: BrowserInput,
    signal?: AbortSignal,
    observeAfter = true,
    /** What makes this attempt the same as an earlier one, when the action's target does not. */
    key?: string,
  ): Promise<BrowserResult> {
    const id = tab.id;
    const parsed =
      name === "browser_act"
        ? browserTools.browser_act.schema.transform(({ action }) => [action]).safeParse(input)
        : browserTools.browser_batch.schema.transform(({ actions }) => actions).safeParse(input);
    const first = parsed.success && parsed.data.length === 1 ? parsed.data[0] : undefined;
    const fields =
      typeof input === "object" && input !== null && !Array.isArray(input) ? input : {};
    const attempt =
      key ??
      attemptKey(
        parsed.success
          ? name === "browser_act"
            ? parsed.data[0]
            : parsed.data
          : (fields.action ?? fields.actions),
      );
    const blocker = tab.recovery.beforeAction(
      attempt,
      parsed.success && NAVIGATIONS.has(parsed.data[0]!.type),
      first?.type === "dialog" ? first.dialog : undefined,
    );
    if (blocker) return { ...blocker, tab: id };
    if (!parsed.success) {
      tab.recovery.result(attempt, "failed", false);
      return {
        status: "failed",
        tab: id,
        message: this.redact(
          task,
          parsed.error.issues
            .map((issue) => issue.message)
            .join(" ")
            .slice(0, 1000),
        ),
      };
    }
    const action = parsed.data[0]!;
    const before = await this.progress(task, tab);
    const dialogBefore = tab.dialog;
    // browser_act's schema has no named steps; only a batch's may.
    const completed =
      name === "browser_act"
        ? this.options.procedures?.prepare(tab.id, action as BrowserAction, this.artifacts(task))
        : undefined;
    let result: BrowserResult;
    try {
      result =
        name === "browser_act"
          ? await this.perform(task, tab, action as BrowserAction, signal, observeAfter)
          : await this.performBatch(task, tab, parsed.data, signal);
    } catch (error) {
      result = {
        status: "failed",
        tab: id,
        failureCode: error instanceof BrowserFailure ? error.failureCode : undefined,
        message:
          error instanceof BrowserFailure
            ? this.redact(task, error.message)
            : "Browser action failed before dispatch. Observe current state.",
      };
    }
    if (result.failureCode === "stale_target" && "target" in action && action.target)
      result.message =
        (result.message ?? "Target is stale.") + (await this.targetSuggestions(tab, action.target));
    const after = await this.progress(task, tab);
    completed?.(result);
    if (observeAfter)
      tab.recovery.result(
        attempt,
        result.status,
        before !== after,
        result.failureCode,
        openedSince(tab, dialogBefore),
      );
    return result;
  }

  /**
   * The task's tab already showing this page under the same identity and account, preferring the
   * active tab. A tab counts while it still shows the page it was opened for, even after a redirect.
   */
  private openPage(task: Task, identity: BrowserIdentity, scope: BrowserAccountScope, url: string) {
    const requested = pageKey(url);
    const matches = [...task.tabs.values()].filter((tab) => {
      if (tab.page.isClosed() || tab.control === "released") return false;
      if (
        tab.identity !== identity ||
        tab.accountScope?.origin !== scope.origin ||
        tab.accountScope?.account !== scope.account
      )
        return false;
      const current = pageKey(tab.page.url());
      return (
        current === requested ||
        (tab.opened?.requested === requested && tab.opened.landed === current)
      );
    });
    return matches.find((tab) => tab.id === task.activeTab) ?? matches[0];
  }

  /** Opening a page that is already open continues in its tab instead of loading a duplicate. */
  private async continueOpen(task: Task, tab: Tab, signal?: AbortSignal): Promise<BrowserResult> {
    return await this.exclusive(tab, async () => {
      task.activeTab = tab.id;
      if (tab.control !== "agent")
        return {
          status: "needs_owner",
          tab: tab.id,
          handoff: tab.handoff,
          message: `This page is already open in tab ${tab.id}; do not open another copy unless the owner asks for one. ${ownerHeld(tab)}`,
        };
      this.checkControl(task, tab, signal);
      await tab.page.bringToFront();
      const observation = await this.observe(task, tab);
      tab.recovery.observed();
      return {
        status: "succeeded",
        tab: tab.id,
        observation,
        artifacts: this.artifacts(task),
        message: `This page was already open, so this continues in tab ${tab.id} where it was left. Use newTab:true only if a separate copy is needed.`,
      };
    });
  }

  /**
   * What an action must change to count as progress. A document observation reads the same text
   * wherever the page is scrolled, so the scroll position is part of it. Page scripts cannot run
   * while a dialog is open, and the dialog itself is the change then.
   */
  private async progress(task: Task, tab: Tab) {
    const offset = tab.dialog
      ? tab.dialog.id
      : await tab.page.evaluate(() => [window.scrollX, window.scrollY]).catch(() => null);
    return JSON.stringify([
      tab.page.url(),
      tab.previousText?.text,
      task.artifacts.size,
      offset,
      tab.regionScrolls,
    ]);
  }

  private async codeLocator(
    task: Task,
    tab: Tab,
    request: CodeLocatorRequest,
    signal: AbortSignal,
  ): Promise<{ result: BrowserResult; changed: boolean }> {
    const read = (output: BrowserInput) => {
      this.checkControl(task, tab, signal);
      return {
        result: { status: "succeeded" as const, tab: tab.id, code: { output, calls: [] } },
        changed: false,
      };
    };
    if (request.method === "waitForTimeout") {
      await sleep(request.timeout, undefined, { signal });
      return read(null);
    }
    // An open dialog blocks the page's scripts, so a locator read or action would wait forever.
    if (tab.dialog)
      throw new BrowserFailure(
        "Resolve the observed dialog with browser.act({type:'dialog'}) before further page calls.",
      );
    if (request.method === "title") return read(this.redact(task, await tab.page.title()));
    if (request.method === "waitForURL") {
      await tab.page.waitForURL(codeMatcher(request.url), { timeout: request.timeout });
      return read(null);
    }
    if (request.method === "waitForLoadState") {
      await tab.page.waitForLoadState(request.state, { timeout: request.timeout });
      return read(null);
    }
    if (!("selectors" in request)) {
      let action: BrowserAction;
      if (request.method === "goto") action = { type: "navigate", url: request.url };
      else if (request.method === "goBack") action = { type: "back" };
      else if (request.method === "goForward") action = { type: "forward" };
      else action = { type: "reload" };
      const before = tab.page.url();
      const result = await this.groundedAction(
        task,
        tab,
        "browser_act",
        { tab: tab.id, action },
        signal,
        false,
      );
      return { result, changed: before !== tab.page.url() };
    }
    const locator = resolveCodeLocator(tab.page, request.selectors);
    if (request.method === "waitFor") {
      await locator.waitFor({ state: request.state, timeout: request.timeout });
      return read(null);
    }
    const count = await locator.count();
    this.checkControl(task, tab, signal);
    if (request.method === "count") return read(count);
    if (request.method === "allTextContents" || request.method === "allInnerTexts") {
      if (count > 2000)
        throw new BrowserFailure("Narrow this locator before reading more than 2000 elements.");
      return read(task.secrets.redactParts(await locator[request.method]()));
    }
    if (request.method === "textContent") {
      if (count !== 1) throw new BrowserFailure(notOneMatch(count));
      const value = await locator.textContent();
      return read(value === null ? null : this.redact(task, value));
    }
    if (request.method === "isVisible") return read(await locator.isVisible());
    if (
      ["inputValue", "getAttribute", "isChecked", "isEnabled", "boundingBox"].includes(
        request.method,
      )
    ) {
      if (count !== 1) throw new BrowserFailure(notOneMatch(count));
      switch (request.method) {
        case "inputValue":
          return read(this.redact(task, await locator.inputValue()));
        case "getAttribute": {
          const value = await locator.getAttribute(request.name);
          return read(value === null ? null : this.redact(task, value));
        }
        case "isChecked":
          return read(await locator.isChecked());
        case "isEnabled":
          return read(await locator.isEnabled());
        case "boundingBox":
          return read(await locator.boundingBox());
      }
    }
    const first = await this.locatorAction(task, tab, request, locator, signal);
    // A locator names what to act on, not one element: when the element it found went away
    // before the action reached it, as when the page re-rendered, it is found again, once.
    if (first.result.status !== "failed" || first.result.failureCode !== "stale_target")
      return first;
    await this.documentReady(task, tab);
    return await this.locatorAction(task, tab, request, locator, signal);
  }

  /**
   * Acts on the one element the locator matches; among several, on the one a person could see
   * and use, when only one is visible, as a page's hidden copy of a menu or a closed sheet's.
   * `dragTo` holds the element its other locator matches the same way.
   */
  private async locatorAction(
    task: Task,
    tab: Tab,
    request: Extract<CodeLocatorRequest, { selectors: unknown }>,
    locator: Locator,
    signal: AbortSignal,
  ): Promise<{ result: BrowserResult; changed: boolean }> {
    const one = async (locator: Locator) => {
      const count = await locator.count();
      if (count === 1) return locator;
      const visible: number[] = [];
      for (let index = 0; index < Math.min(count, 20); index++)
        if (await locator.nth(index).isVisible()) visible.push(index);
      if (visible.length !== 1 || count > 20)
        throw new BrowserFailure(notOneMatch(count, visible.length));
      return locator.nth(visible[0]!);
    };
    const located = [await one(locator)];
    if (request.method === "dragTo")
      located.push(await one(resolveCodeLocator(tab.page, request.to)));
    this.checkControl(task, tab, signal);
    const revision = tab.revision;
    const held: { ref: string; element: ElementHandle; fingerprint: string | null }[] = [];
    try {
      for (const found of located) {
        const element = await found.elementHandle({ timeout: this.timeout });
        if (!element) throw new BrowserFailure("Locator target is no longer available.");
        const ref = randomBytes(12).toString("base64url") + ".l";
        held.push({ ref, element, fingerprint: await targetFingerprint(element) });
      }
      this.checkControl(task, tab, signal);
      if (revision !== tab.revision || held.some((entry) => entry.fingerprint === null))
        throw new BrowserFailure(
          "Page changed during locator resolution. Observe again.",
          "stale_target",
        );
      for (const { ref, element, fingerprint } of held)
        tab.targets.set(ref, { element, revision, fingerprint, kind: "control" });
      const target = held[0]!.ref;
      let action: BrowserAction;
      if (request.method === "fill") action = { type: "fill", target, text: request.text };
      else if (request.method === "press") action = { type: "press", target, key: request.key };
      else if (request.method === "selectOption")
        action = { type: "select", target, values: request.values };
      else if (request.method === "dragTo") action = { type: "drag", target, to: held[1]!.ref };
      else action = { type: "click", target };
      const result = await this.groundedAction(
        task,
        tab,
        "browser_act",
        { tab: tab.id, action },
        signal,
        false,
        // The target is a fresh handle each time; the locator is what a retry repeats.
        attemptKey(request),
      );
      const after = await targetFingerprint(held[0]!.element).catch(() => null);
      return {
        result,
        changed: result.status === "succeeded" && held[0]!.fingerprint !== after,
      };
    } finally {
      for (const { ref, element } of held) {
        tab.targets.delete(ref);
        await element.dispose().catch(() => {});
      }
    }
  }

  private async runCode(
    task: Task,
    tab: Tab,
    source: string,
    signal?: AbortSignal,
    includeObservation = false,
  ): Promise<BrowserResult> {
    const credentialRevision = task.secrets.revision;
    const checkPolicy = () => {
      if (credentialRevision !== task.secrets.revision)
        throw new BrowserFailure("Credential policy changed during browser code. Observe again.");
    };
    const deadline = AbortSignal.timeout(60_000);
    const runSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const calls: NonNullable<BrowserResult["code"]>["calls"] = [];
    let actions = 0,
      reads = 0;
    let latest: BrowserResult | undefined;
    let latestObservation: BrowserObservation | undefined;
    let halted = false;
    let facadeDirty = false;
    let facadeChanged = false;
    let facadeDispatched = false;
    let facadeStatus: BrowserResult["status"] | undefined;
    let facadeAttempt = "";
    const facadeBefore = await this.progress(task, tab);
    const dialogBefore = tab.dialog;
    const generation = tab.generation;
    const execution = await this.code.run(
      `${task.id}:${tab.id}`,
      source,
      async (name, input) => {
        checkPolicy();
        this.checkControl(task, tab, runSignal);
        if (halted || tab.generation !== generation)
          throw new BrowserFailure("Browser code stopped. Inspect its receipts before continuing.");
        if (
          name !== "browser_observe" &&
          name !== "browser_act" &&
          name !== "browser_batch" &&
          name !== "browser_locator"
        )
          throw new BrowserFailure("Browser code can only observe and act on its selected tab.");
        const options = z.record(z.string(), z.json()).parse(input);
        if (Object.hasOwn(options, "tab"))
          throw new BrowserFailure("Browser code cannot select another tab.");
        const scoped = { ...options, tab: tab.id };
        let result: BrowserResult;
        if (name === "browser_locator") {
          const request = codeLocatorSchema.parse(options);
          if (locatorReads.has(request.method)) {
            if (++reads > 40) throw new BrowserFailure("Browser code exceeded its 40-read budget.");
          } else {
            if (++actions > 20)
              throw new BrowserFailure("Browser code exceeded its 20-action budget.");
            facadeDirty = true;
            facadeAttempt = attemptKey(request);
          }
          try {
            const executed = await this.codeLocator(task, tab, request, runSignal);
            result = executed.result;
            facadeChanged ||= executed.changed;
          } catch (failure) {
            result = {
              status: "failed",
              tab: tab.id,
              message:
                failure instanceof Error
                  ? this.redact(task, failure.message)
                  : "Locator resolution failed before dispatch.",
            };
          }
          if (!locatorReads.has(request.method)) {
            facadeStatus = result.status;
            facadeDispatched ||= result.status === "succeeded" || result.status === "uncertain";
          }
        } else if (name === "browser_observe") {
          const parsed = browserTools.browser_observe.schema.parse(scoped);
          if (++reads > 40) throw new BrowserFailure("Browser code exceeded its 40-read budget.");
          result = {
            status: "succeeded",
            tab: tab.id,
            observation: await this.observe(task, tab, parsed),
          };
          tab.recovery.observed();
          facadeDirty = false;
        } else {
          let count = 1;
          if (name === "browser_batch")
            count = browserTools.browser_batch.schema.parse(scoped).actions.length;
          else browserTools.browser_act.schema.parse(scoped);
          actions += count;
          if (actions > 20) throw new BrowserFailure("Browser code exceeded its 20-action budget.");
          result = await this.groundedAction(task, tab, name, scoped, runSignal);
        }
        checkPolicy();
        calls.push({ name, status: result.status, batch: result.batch, message: result.message });
        latest = result;
        if (result.observation) {
          latestObservation = result.observation;
          facadeDirty = false;
        }
        if (result.status !== "succeeded") {
          halted = true;
          throw new BrowserFailure(
            result.message ?? "Browser operation stopped. Inspect the execution receipt.",
          );
        }
        return result;
      },
      {
        signal: runSignal,
        url: () => {
          checkPolicy();
          this.checkControl(task, tab, runSignal);
          if (halted || tab.generation !== generation)
            throw new BrowserFailure(
              "Browser code stopped. Inspect its receipts before continuing.",
            );
          return this.redact(task, tab.page.url());
        },
      },
    );
    if (facadeDirty || (includeObservation && !latestObservation)) {
      try {
        checkPolicy();
        this.checkControl(task, tab, runSignal);
        latestObservation = await this.observe(task, tab);
      } catch {
        latestObservation = undefined;
        if (!latest || latest.status === "succeeded")
          latest = {
            ...latest,
            status: facadeDispatched ? "uncertain" : "failed",
            message: facadeDispatched
              ? "Facade actions completed but final state could not be observed."
              : "Requested final state could not be observed.",
          };
      }
    }
    if (facadeStatus) {
      const after = await this.progress(task, tab);
      tab.recovery.result(
        facadeAttempt,
        latest?.status === "uncertain" ? "uncertain" : facadeStatus,
        facadeChanged || facadeBefore !== after,
        undefined,
        openedSince(tab, dialogBefore),
      );
    }
    const errorMessage =
      execution.message ?? (latest?.status !== "succeeded" ? latest?.message : undefined);
    const error = errorMessage ? this.redact(task, errorMessage) : undefined;
    let status: BrowserResult["status"] = error ? "failed" : "succeeded";
    if (latest && latest.status !== "succeeded") status = latest.status;
    const code = { output: execution.output, calls, error };
    this.codePolicies.set(code, credentialRevision);
    return {
      status,
      message: error,
      tab: tab.id,
      observation: latestObservation,
      artifacts: this.artifacts(task),
      code,
    };
  }

  private artifacts(task: Task): BrowserArtifact[] {
    const listed = [...task.artifacts.values()].filter((artifact) => !artifact.evidence);
    return listed.map(({ id, name, size, provenance, mediaType }) => {
      const artifact: BrowserArtifact = { id, name: this.redact(task, name), size, provenance };
      if (mediaType) artifact.mediaType = mediaType;
      return artifact;
    });
  }

  private async currentAccount(tab: Tab) {
    const proof = tab.accountProof;
    if (!proof || new URL(tab.page.url()).origin !== proof.origin) return null;
    try {
      const marker = tab.page.locator(proof.selector);
      return (await marker.isVisible()) && (await marker.innerText()).trim() === proof.text
        ? proof.id
        : null;
    } catch {
      return null;
    }
  }

  private async nearbyAccounts(task: Task, tab: Tab) {
    if (tab.identity === "temporary") return [];
    const origin = new URL(this.destination(tab.page.url())).origin;
    return (await this.options.credentials.nearby?.(task.id, tab.identity, origin)) ?? [];
  }

  private async accounts(task: Task, tab: Tab) {
    const origin = new URL(this.destination(tab.page.url())).origin;
    if (tab.identity === "temporary") return [];
    const scope = tab.accountScope;
    if (scope && scope.origin !== origin) return [];
    const accounts = await this.options.credentials.list(task.id, tab.identity, origin);
    return scope?.account ? accounts.filter((account) => account.id === scope.account) : accounts;
  }

  /**
   * The login a sign-in on this tab would use, for the runtime to approve. Without a single login
   * it answers what the agent should do next, and no approval is needed for that.
   */
  private async loginTarget(task: Task, tab: Tab, accountId?: string): Promise<BrowserResult> {
    const accounts = await this.accounts(task, tab);
    let account: (typeof accounts)[number] | undefined;
    if (accountId) account = accounts.find((item) => item.id === accountId);
    else if (accounts.length === 1) account = accounts[0];
    if (!account) {
      if (accountId)
        throw new BrowserFailure("Account is not authorized for this site and identity.");
      return accounts.length
        ? { status: "account_selection_required", accounts: accounts.map(modelAccount) }
        : { status: "needs_owner", message: "No account is available for this site and identity." };
    }
    if (tab.accountScope?.account && tab.accountScope.account !== account.id)
      throw new BrowserFailure("Open a separate tab for the selected account.");
    const loginTarget: BrowserLoginTarget = {
      account: account.id,
      label: account.label,
      username: account.username,
      access: account.access,
      origin: new URL(tab.page.url()).origin,
      revision: account.revision,
    };
    return { status: "succeeded", tab: tab.id, loginTarget };
  }

  /** Fills exactly the target the runtime had approved, or nothing. */
  private async fillLogin(
    task: Task,
    tab: Tab,
    target: { account: string; origin: string; revision: string },
    signal?: AbortSignal,
  ): Promise<BrowserResult> {
    const origin = new URL(tab.page.url()).origin;
    if (origin !== target.origin) throw new BrowserFailure("Authentication destination changed.");
    const current = async () =>
      (await this.accounts(task, tab)).find(
        (item) => item.id === target.account && item.revision === target.revision,
      );
    const account = await current();
    if (!account) throw new BrowserFailure("This login changed since it was approved. Ask again.");
    if (tab.accountScope?.account && tab.accountScope.account !== account.id)
      throw new BrowserFailure("Open a separate tab for the selected account.");
    const record = await this.options.credentials.read(
      task.id,
      tab.identity,
      origin,
      account.id,
      target.revision,
    );
    if (record.origin !== origin || new URL(tab.page.url()).origin !== origin)
      throw new BrowserFailure("Authentication destination changed.");
    if (record.id !== account.id || record.username !== account.username)
      throw new BrowserFailure("Account identity changed. Discover accounts again.");
    if (tab.accountScope) tab.accountScope.account = account.id;
    if (record.verification) {
      tab.accountProof = { id: account.id, origin, ...record.verification };
      if (await this.currentAccount(tab))
        return {
          status: "succeeded",
          tab: tab.id,
          signedInAs: account.id,
          observation: await this.observe(task, tab),
        };
    }
    this.registerSecret(task, record.password);
    const password = tab.page.locator(record.login?.password ?? 'input[type="password"]:visible');
    // A sign-in page may still be rendering its form when the fill is asked for; give the
    // password field a moment to appear before deciding the flow needs the owner.
    await password
      .first()
      .waitFor({ state: "visible", timeout: this.actionability })
      .catch(() => {});
    const username = record.login
      ? tab.page.locator(record.login.username)
      : await findUsernameField(tab.page, password);
    const submit = record.login
      ? tab.page.locator(record.login.submit)
      : tab.page.getByRole("button", { name: /^(sign in|log in|login)$/i });
    if (
      (await username.count()) !== 1 ||
      (await password.count()) !== 1 ||
      (await submit.count()) !== 1
    )
      return { status: "needs_owner", message: "This sign-in flow needs owner assistance." };
    const [usernameField, passwordField, submitButton] = await Promise.all([
      username.elementHandle(),
      password.elementHandle(),
      submit.elementHandle(),
    ]);
    const handles = [usernameField, passwordField, submitButton];
    const sensitive = this.recorder.beginSensitive(tab);
    try {
      if (!usernameField || !passwordField || !submitButton)
        throw new BrowserFailure("Sign-in fields changed. Observe again.");
      await this.timings.measure("actionability", async () => {
        await usernameField.click({ trial: true });
        await passwordField.click({ trial: true });
        await submitButton.click({ trial: true });
      });
      // The form can take a while to respond, and the owner can change the login meanwhile.
      const stillApproved = async () => {
        if (!(await current()))
          throw new BrowserFailure("This login changed since it was approved. Ask again.");
      };
      await stillApproved();
      this.checkControl(task, tab, signal);
      if (new URL(tab.page.url()).origin !== origin)
        throw new BrowserFailure("Authentication destination changed.");
      // Typing stops when the tab is taken or the page leaves the origin, not only between fields.
      const typingGuard = () => {
        this.checkControl(task, tab, signal);
        if (new URL(tab.page.url()).origin !== origin)
          throw new BrowserFailure("Authentication destination changed.");
      };
      const enter = async (field: ElementHandle, text: string) => {
        if (!(this.humanInput && (await typeText(tab.page, field, text, typingGuard, signal))))
          await field.fill(text);
        await sensitive.typed();
      };
      try {
        await this.timings.measure("action", () => enter(usernameField, record.username));
        this.checkControl(task, tab, signal);
        if (new URL(tab.page.url()).origin !== origin)
          throw new BrowserFailure("Authentication destination changed.");
        await stillApproved();
        await this.timings.measure("action", () => enter(passwordField, record.password));
        this.checkControl(task, tab, signal);
        if (new URL(tab.page.url()).origin !== origin)
          throw new BrowserFailure("Authentication destination changed.");
        await this.timings.measure("action", () =>
          this.humanInput
            ? clickElement(tab.page, submitButton, typingGuard, signal, { noWaitAfter: false })
            : submitButton.click(),
        );
        this.invalidate(tab);
        if (!record.verification)
          return {
            status: "uncertain",
            tab: tab.id,
            message:
              "Sign-in was submitted, but account identity has not been verified. Observe the page or request owner help.",
            signedInAs: null,
          };
        const expected = record.verification;
        const verified = await this.timings.measure("verification", async () => {
          const verification = tab.page.locator(expected.selector);
          await verification.waitFor({ state: "visible" });
          return (
            new URL(tab.page.url()).origin === origin &&
            (await verification.innerText()).trim() === expected.text
          );
        });
        if (!verified)
          return {
            status: "uncertain",
            tab: tab.id,
            signedInAs: null,
            message: "The expected account identity was not verified.",
          };
        tab.accountProof = { id: account.id, origin, ...record.verification };
        return {
          status: "succeeded",
          tab: tab.id,
          signedInAs: account.id,
          observation: await this.observe(task, tab),
        };
      } catch {
        this.invalidate(tab);
        const challenge = await tab.page
          .locator('input[autocomplete="one-time-code"],input[name="otp"]')
          .first()
          .isVisible()
          .catch(() => false);
        if (challenge)
          return {
            status: "needs_owner",
            tab: tab.id,
            signedInAs: null,
            message:
              "Complete the site's verification code in the owner view, then return control to Quiet.",
          };
        return {
          status: "uncertain",
          tab: tab.id,
          signedInAs: null,
          message:
            "Sign-in was interrupted or requires additional verification. Observe the page before continuing.",
        };
      }
    } finally {
      sensitive.release();
      await Promise.all(handles.map((handle) => handle?.dispose().catch(() => {})));
    }
  }

  private async execute(
    task: Task,
    name: BrowserToolName,
    input: BrowserInput,
    signal?: AbortSignal,
  ): Promise<BrowserResult> {
    const result = await this.dispatch(task, name, input, signal);
    const tab = result.tab ? task.tabs.get(result.tab) : undefined;
    if (tab && tab.control === "agent" && !tab.dialog && !tab.page.isClosed()) {
      result.httpStatus = tab.httpStatus;
      result.challenge = await classifyChallenge(tab.page, tab.httpStatus);
    }
    return this.withEvidence(task, result);
  }

  /**
   * Saves the failure evidence of a tab-scoped result and returns the result with the new artifacts.
   * A handoff passes the window it froze before control moved, since the owner may hold the tab by
   * the time the save runs. Evidence never changes the outcome: a save that throws or runs past
   * `EVIDENCE_TIMEOUT_MS` leaves the result as it was.
   */
  private async withEvidence(
    task: Task,
    result: BrowserResult,
    frozen?: EvidenceWindow,
  ): Promise<BrowserResult> {
    const failed = result.status === "failed" || result.status === "uncertain";
    const tab = result.tab ? task.tabs.get(result.tab) : undefined;
    if (!tab || task.disposing || (!frozen && !failed)) return result;
    let reason: "handoff" | "uncertain" | "failed" = "failed";
    if (frozen) reason = "handoff";
    else if (result.status === "uncertain") reason = "uncertain";
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("Failure evidence timed out."));
      }, EVIDENCE_TIMEOUT_MS);
    });
    const saved = this.recorder.save(task, tab, frozen, reason, controller.signal);
    task.evidence.set(saved, controller);
    try {
      const artifacts = await Promise.race([saved, timeout]);
      return artifacts.length
        ? { ...result, artifacts: [...(result.artifacts ?? []), ...artifacts] }
        : result;
    } catch {
      return result;
    } finally {
      clearTimeout(timer);
      void saved.catch(() => {}).finally(() => task.evidence.delete(saved));
    }
  }

  private async dispatch(
    task: Task,
    name: BrowserToolName,
    input: BrowserInput,
    signal?: AbortSignal,
  ): Promise<BrowserResult> {
    try {
      if (task.closed) throw new BrowserFailure("Task browser is closed.");
      if (signal?.aborted)
        throw new BrowserFailure("Browser operation was cancelled before dispatch.");
      const requestedTab = z.object({ tab: z.string() }).safeParse(input);
      if (requestedTab.success && task.tabs.has(requestedTab.data.tab))
        task.activeTab = requestedTab.data.tab;
      if (name === "browser_open") {
        const { identity, url, account, newTab } = browserTools.browser_open.schema.parse(input);
        this.destination(url);
        const accountScope = { origin: new URL(url).origin, account };
        const open = newTab ? undefined : this.openPage(task, identity, accountScope, url);
        if (open) return await this.continueOpen(task, open, signal);
        const context = await this.timings.measure("acquisition", () =>
          this.context(task, identity, accountScope),
        );
        if (task.closed || signal?.aborted)
          throw new BrowserFailure("Browser operation was cancelled before dispatch.");
        const evicted = await this.makeRoom(task);
        const page = await this.timings.measure("acquisition", async () => {
          const page = await context.newPage();
          await this.shields.ready(page);
          return page;
        });
        if (task.closed || signal?.aborted) {
          await page.close();
          throw new BrowserFailure("Browser operation was cancelled before dispatch.");
        }
        const tab = this.register(task, page, identity, accountScope);
        const result = await this.exclusive(tab, async () => {
          const result = await this.perform(task, tab, { type: "navigate", url }, signal);
          tab.opened = { requested: pageKey(url), landed: pageKey(tab.page.url()) };
          return result;
        });
        return evicted.length
          ? {
              ...result,
              message: [
                result.message,
                `Closed the least recently used tab${evicted.length > 1 ? "s" : ""} ${evicted.join(", ")} to stay within the browser's tab limit; open the page again if you still need it.`,
              ]
                .filter(Boolean)
                .join(" "),
            }
          : result;
      }
      if (name === "browser_tabs") {
        browserTools.browser_tabs.schema.parse(input);
        await Promise.all(task.downloads);
        const tabs = await Promise.all(
          [...task.tabs.values()]
            .filter((tab) => !tab.page.isClosed())
            .map((tab) => this.describe(task, tab)),
        );
        const message = task.downloadErrors.splice(0).join(" ");
        return {
          status: message ? "failed" : "succeeded",
          tabs,
          artifacts: this.artifacts(task),
          message,
        };
      }
      if (name === "browser_reclaim") {
        const { tab: id } = browserTools.browser_reclaim.schema.parse(input);
        return await this.reclaim(task, this.requireTab(task, id));
      }
      if (name === "browser_handoff") {
        const { tab: id, reason } = browserTools.browser_handoff.schema.parse(input);
        const tab = this.requireTab(task, id);
        this.checkControl(task, tab, signal);
        // The owner is told what the reason says the page shows, so the agent must have seen it.
        if (!tab.tag)
          throw new BrowserFailure(
            `Tab ${tab.id} has not been observed since its page last changed, so nothing was handed over. Observe it with browser_observe, then hand it over again with a reason that says what the page shows and what the owner must do.`,
          );
        // Frozen before takeover changes control, so the window is the agent's own.
        const frozen = this.recorder.freeze(tab);
        const handoff = await this.takeover(task.id, tab.id, reason);
        return this.withEvidence(
          task,
          {
            status: "needs_owner",
            tab: tab.id,
            message: "Owner control was requested. Agent actions are paused.",
            handoff,
          },
          frozen,
        );
      }
      const { tab: id } = z.object({ tab: z.string() }).parse(input);
      const tab = this.requireTab(task, id);
      const result = await this.exclusive<BrowserResult>(tab, async () => {
        // A reload or navigation is how a crashed page comes back; a reload loads its address anew.
        const recovery = tab.crashed && name === "browser_act" && crashRecovery.safeParse(input);
        if (recovery && recovery.success && tab.control === "agent") {
          const address = tab.page.url();
          await this.revive(task, tab);
          if (recovery.data.action.type === "reload")
            input = { tab: id, action: { type: "navigate", url: address } };
        }
        this.checkControl(task, tab, signal);
        switch (name) {
          case "browser_observe": {
            const options = browserTools.browser_observe.schema.parse(input);
            if (options.at) return await this.pointAt(task, tab, options.at);
            const observation = await this.observe(task, tab, options);
            tab.recovery.observed();
            return { status: "succeeded", tab: id, observation };
          }
          case "browser_act":
          case "browser_batch":
            return await this.groundedAction(task, tab, name, input, signal);
          case "browser_run":
            return await this.runCode(
              task,
              tab,
              browserTools.browser_run.schema.parse(input).code,
              signal,
              browserTools.browser_run.schema.parse(input).includeObservation,
            );
          case "browser_procedure": {
            const request = browserTools.browser_procedure.schema.parse(input);
            const procedures = this.options.procedures;
            const account = await this.currentAccount(tab);
            if (
              !procedures ||
              !account ||
              !(await this.accounts(task, tab)).some((item) => item.id === account)
            )
              return {
                status: "failed",
                tab: id,
                message:
                  "Procedures require an available store and a currently verified, granted account. Authenticate before reusing site knowledge.",
              };
            if (request.operation === "lookup")
              return {
                status: "succeeded",
                tab: id,
                procedure: await procedures.lookup(
                  id,
                  tab.accountScope ? { ...tab.accountScope, identity: tab.identity } : undefined,
                  account,
                  request.name,
                ),
              };
            const artifact = task.artifacts.get(request.artifact);
            if (!artifact)
              return {
                status: "failed",
                tab: id,
                message: "Completion artifact is not owned by this task.",
              };
            return {
              status: "succeeded",
              tab: id,
              procedure: await procedures.record(
                task.id,
                id,
                tab.accountScope ? { ...tab.accountScope, identity: tab.identity } : undefined,
                account,
                request.name,
                artifact,
              ),
            };
          }
          case "browser_accounts":
            browserTools.browser_accounts.schema.parse(input);
            return {
              status: "succeeded",
              accounts: (await this.accounts(task, tab)).map(modelAccount),
              nearbyAccounts: await this.nearbyAccounts(task, tab),
              signedInAs: await this.currentAccount(tab),
            };
          case "browser_login_target":
            return await this.loginTarget(
              task,
              tab,
              browserTools.browser_login_target.schema.parse(input).account,
            );
          case "browser_authenticate": {
            // A sign-in fills only through `browser_fill_login`, with an approved target.
            const { account } = browserTools.browser_authenticate.schema.parse(input);
            const answer = await this.loginTarget(task, tab, account);
            return answer.loginTarget
              ? { status: "failed", tab: id, message: "This sign-in was not approved." }
              : answer;
          }
          case "browser_fill_login":
            return await this.fillLogin(
              task,
              tab,
              browserTools.browser_fill_login.schema.parse(input).target,
              signal,
            );
          case "browser_release": {
            const { disposition } = browserTools.browser_release.schema.parse(input);
            if (disposition === "deliverable")
              return { status: "needs_owner", tab: id, message: "Task deliverable" };
            tab.control = "released";
            this.invalidate(tab);
            await tab.page.close();
            return { status: "succeeded", tab: id };
          }
        }
      });
      if (result.status === "needs_owner") {
        const frozen = this.recorder.freeze(tab);
        const handoff = await this.takeover(
          task.id,
          tab.id,
          result.message ?? "Owner assistance required",
        );
        return this.withEvidence(
          task,
          {
            ...result,
            status: name === "browser_release" ? "succeeded" : result.status,
            handoff,
          },
          frozen,
        );
      }
      return result;
    } catch (error) {
      this.timings.failed(error);
      return {
        status: "failed",
        failureCode: error instanceof BrowserFailure ? error.failureCode : undefined,
        message:
          error instanceof BrowserFailure
            ? this.redact(task, error.message)
            : "Browser operation could not be completed. Observe the page and use current targets.",
      };
    }
  }
}
