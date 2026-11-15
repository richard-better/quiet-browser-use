const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
/** A mail submission, draft upload or mailbox change reaches the provider; personal-data allows
 * it four minutes before closing the request. */
const EMAIL_SUBMISSION_TIMEOUT_MS = 240_000;
import {
  pushForwardResultSchema,
  pushLinkStateSchema,
  pushRelayLiveActivitiesRequestSchema,
  pushRelayRequestSchema,
  type PushRelayLiveActivitiesRequest,
  type PushRelayRequest,
} from "@quietlabs/contract/push";
import {
  calendarEventCreateInputSchema,
  calendarEventDeleteInputSchema,
  calendarEventUpdateInputSchema,
  calendarEventWriteSchema,
  calendarListSchema,
  calendarQueryInputSchema,
  calendarQuerySchema,
  calendarStatusSchema,
  egressGrantSchema,
  grantListSchema,
  emailAccountsSchema,
  emailHeadersInputSchema,
  emailCensusInputSchema,
  emailCensusPageSchema,
  type EmailCensusInput,
  emailHeaderPageSchema,
  type EmailHeadersInput,
  emailArrivalsInputSchema,
  emailArrivalPageSchema,
  type EmailArrivalsInput,
  emailDraftInputSchema,
  emailDraftResultSchema,
  emailSendInputSchema,
  emailSendResultSchema,
  type EmailDraftInput,
  type EmailSendInput,
  emailMailboxChangeInputSchema,
  emailMailboxChangeResultSchema,
  type EmailMailboxChangeInput,
  emailUnsubscribeInputSchema,
  emailUnsubscribeResultSchema,
  type EmailUnsubscribeInput,
  canaryValuesSchema,
  canaryAlertsSchema,
  type CalendarEventCreateInput,
  type CalendarEventDeleteInput,
  type CalendarEventUpdateInput,
  type CalendarQueryInput,
  type RuntimeEgressGrantInput,
  codexSessionIdSchema,
  codexSessionPollSchema,
  codexSessionSchema,
  egressPlaceholdersSchema,
  githubPersonalRepositorySchema,
  githubProjectRepositoriesSchema,
  integrationConnectionStatesSchema,
  personalDataServicesSchema,
  personalDataStorageSchema,
  type PersonalDataServices,
} from "@quietlabs/contract/personal-data";
import { credentialIdSchema, loginDetailSchema } from "@quietlabs/vault/login-contract";
import { z } from "zod";
/** `token` authenticates as the runtime on `/v1/data/*`. */
export type PersonalDataClientOptions = {
  origin: string;
  token?: string;
  fetch?: typeof fetch;
};

const MAX_ERROR_BODY_BYTES = 4_096;
const operationErrorSchema = z.object({ message: z.string().min(1).max(2_000) }).loose();
/**
 * Reads a failed response's body, bounded, to recover the model-safe message a typed server
 * error (see EmailOperationError) put there. Any shape mismatch or oversized body is ignored:
 * the caller falls back to a bare status-code message.
 */
async function readErrorMessage(response: Response): Promise<string | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_ERROR_BODY_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(part.value);
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
  try {
    return operationErrorSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))).message;
  } catch {
    return undefined;
  }
}

/** Where an MCP client connects and the headers it sends; for hosted servers, the gateway relay. */
/** The relay's URL and headers, and the fetch that reaches the gateway, such as over its socket. */
export type McpRelayEndpoint = {
  url: URL;
  headers: Record<string, string>;
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
};

const loginListSchema = z.object({ logins: z.array(loginDetailSchema) }).strict();
const loginPasswordSchema = z.object({ password: z.string().min(1).max(4_096) }).strict();

/** A refused request. Its route has ids in it, so a log must not print `path` as it is. */
export class PersonalDataRequestError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
  ) {
    super(message);
  }
}

export class PersonalDataClient {
  private readonly fetcher: typeof fetch;
  constructor(private readonly options: PersonalDataClientOptions) {
    this.fetcher = options.fetch ?? fetch.bind(globalThis);
  }
  private async call(
    path: string,
    init?: RequestInit,
    limits: { maxBytes?: number; notFound?: "null"; timeoutMs?: number } = {},
  ) {
    const maxBytes = limits.maxBytes ?? MAX_RESPONSE_BYTES;
    const timeout = AbortSignal.timeout(limits.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const headers = new Headers(init?.headers);
    if (this.options.token) headers.set("authorization", `Bearer ${this.options.token}`);
    headers.set("cache-control", "no-store");
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const response = await this.fetcher(new URL(path, this.options.origin), {
      ...init,
      headers,
      signal,
      redirect: "manual",
    });
    if (!response.ok) {
      if (response.status === 404 && limits.notFound === "null") {
        await response.body?.cancel();
        return null;
      }
      const message = await readErrorMessage(response);
      throw new PersonalDataRequestError(
        response.status,
        path,
        message
          ? `Personal data request failed (${response.status}): ${message}`
          : `Personal data request failed (${response.status}).`,
      );
    }
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel();
      throw new Error("Personal data response is too large.");
    }
    if (!response.body) return response;
    const reader = response.body.getReader();
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          throw new Error("Personal data response is too large.");
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    return new Response(Buffer.concat(chunks), {
      status: response.status,
      headers: response.headers,
    });
  }
  private async json(path: string, init?: RequestInit, limits?: { timeoutMs?: number }) {
    const response = await this.call(path, init, limits);
    if (!response) throw new Error("Personal data response is missing.");
    return z.json().parse(await response.json());
  }
  /** What the synced mailboxes and calendars occupy on disk. */
  async storage(signal?: AbortSignal) {
    return personalDataStorageSchema.parse(await this.json("/v1/data/storage", { signal }));
  }
  async emailAccounts(signal?: AbortSignal) {
    return emailAccountsSchema.parse(await this.json("/v1/data/email/accounts", { signal }));
  }
  async emailReplyContext(accountId: string, messageId: string, signal?: AbortSignal) {
    return z.object({ suggestedFrom: z.email().nullable(), references: z.array(z.string()) }).parse(
      await this.json(`/v1/data/email/accounts/${encodeURIComponent(accountId)}/reply-context`, {
        method: "POST",
        body: JSON.stringify({ messageId }),
        headers: { "content-type": "application/json" },
        signal,
      }),
    );
  }
  async emailSend(input: EmailSendInput, signal?: AbortSignal) {
    const parsed = emailSendInputSchema.parse(input);
    return emailSendResultSchema.parse(
      await this.json(
        `/v1/data/email/accounts/${encodeURIComponent(parsed.accountId)}/send`,
        {
          method: "POST",
          body: JSON.stringify(parsed),
          headers: { "content-type": "application/json" },
          signal,
        },
        { timeoutMs: EMAIL_SUBMISSION_TIMEOUT_MS },
      ),
    );
  }
  /** Saves a draft in the owner's drafts folder; nothing is sent. */
  async emailDraft(input: EmailDraftInput, signal?: AbortSignal) {
    const parsed = emailDraftInputSchema.parse(input);
    return emailDraftResultSchema.parse(
      await this.json(
        `/v1/data/email/accounts/${encodeURIComponent(parsed.accountId)}/draft`,
        {
          method: "POST",
          body: JSON.stringify(parsed),
          headers: { "content-type": "application/json" },
          signal,
        },
        { timeoutMs: EMAIL_SUBMISSION_TIMEOUT_MS },
      ),
    );
  }
  /** Archives, trashes or labels messages on the provider; trash never deletes permanently. */
  async emailChangeMailbox(input: EmailMailboxChangeInput, signal?: AbortSignal) {
    const parsed = emailMailboxChangeInputSchema.parse(input);
    return emailMailboxChangeResultSchema.parse(
      await this.json(
        `/v1/data/email/accounts/${encodeURIComponent(parsed.accountId)}/mailbox`,
        {
          method: "POST",
          body: JSON.stringify(parsed),
          headers: { "content-type": "application/json" },
          signal,
        },
        { timeoutMs: EMAIL_SUBMISSION_TIMEOUT_MS },
      ),
    );
  }
  /** Leaves the mailing list that sent a message, as its List-Unsubscribe header says. */
  async emailUnsubscribe(input: EmailUnsubscribeInput, signal?: AbortSignal) {
    const parsed = emailUnsubscribeInputSchema.parse(input);
    return emailUnsubscribeResultSchema.parse(
      await this.json(
        `/v1/data/email/accounts/${encodeURIComponent(parsed.accountId)}/unsubscribe`,
        {
          method: "POST",
          body: JSON.stringify(parsed),
          headers: { "content-type": "application/json" },
          signal,
        },
        { timeoutMs: EMAIL_SUBMISSION_TIMEOUT_MS },
      ),
    );
  }
  async emailSearch(accountId: string, query: string, limit = 20, signal?: AbortSignal) {
    return this.json(`/v1/data/email/accounts/${accountId}/search`, {
      method: "POST",
      body: JSON.stringify({ query, limit }),
      headers: { "content-type": "application/json" },
      signal,
    });
  }
  /** Runtime-owned backfills use stable header snapshots without loading mail bodies. */
  async emailHeaders(accountId: string, input: EmailHeadersInput, signal?: AbortSignal) {
    return emailHeaderPageSchema.parse(
      await this.json(`/v1/data/email/accounts/${encodeURIComponent(accountId)}/headers`, {
        method: "POST",
        body: JSON.stringify(emailHeadersInputSchema.parse(input)),
        headers: { "content-type": "application/json" },
        signal,
      }),
    );
  }
  /** One stretch of a whole mailbox's summaries; walk `after` to `nextAfter` until it is null. */
  async emailCensus(accountId: string, input: EmailCensusInput, signal?: AbortSignal) {
    return emailCensusPageSchema.parse(
      await this.json(`/v1/data/email/accounts/${encodeURIComponent(accountId)}/census`, {
        method: "POST",
        body: JSON.stringify(emailCensusInputSchema.parse(input)),
        headers: { "content-type": "application/json" },
        signal,
      }),
    );
  }
  /**
   * Inbox arrivals across all accounts after `input.after`. Without `after`, the page is empty
   * and its cursor is the feed's current end.
   */
  async emailArrivals(input: EmailArrivalsInput, signal?: AbortSignal) {
    const parsed = emailArrivalsInputSchema.parse(input);
    const query = new URLSearchParams({ limit: String(parsed.limit) });
    if (parsed.after !== undefined) query.set("after", String(parsed.after));
    return emailArrivalPageSchema.parse(
      await this.json(`/v1/data/email/arrivals?${query}`, { signal }),
    );
  }
  /** The addresses a mailbox has sent to, for the runtime's known-recipient policy. */
  async emailRecipients(accountId: string, signal?: AbortSignal) {
    return z.array(z.string()).parse(
      await this.json(`/v1/data/email/accounts/${encodeURIComponent(accountId)}/recipients`, {
        signal,
      }),
    );
  }
  async emailRead(accountId: string, messageId: string, signal?: AbortSignal) {
    return this.json(`/v1/data/email/accounts/${accountId}/read`, {
      method: "POST",
      body: JSON.stringify({ messageId }),
      headers: { "content-type": "application/json" },
      signal,
    });
  }
  async emailThread(accountId: string, threadId: string, signal?: AbortSignal) {
    return this.json(`/v1/data/email/accounts/${accountId}/thread`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
      headers: { "content-type": "application/json" },
      signal,
    });
  }
  async emailAttachment(
    accountId: string,
    messageId: string,
    partId: string,
    signal?: AbortSignal,
  ) {
    const response = await this.call(
      `/v1/data/email/accounts/${encodeURIComponent(accountId)}/attachment`,
      {
        method: "POST",
        body: JSON.stringify({ messageId, partId }),
        headers: { "content-type": "application/json" },
        signal,
      },
      { maxBytes: 25 * 1024 * 1024 },
    );
    if (!response) throw new Error("Email attachment is unavailable.");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 25 * 1024 * 1024) throw new Error("Email attachment is too large.");
    const disposition = response.headers.get("content-disposition") ?? "";
    const filename = /filename="([^"]+)"/u.exec(disposition)?.[1] ?? "attachment.bin";
    return {
      bytes,
      filename,
      mediaType: response.headers.get("content-type") ?? "application/octet-stream",
    };
  }
  async calendarCalendars(signal?: AbortSignal) {
    return calendarListSchema.parse(await this.json("/v1/data/calendar/calendars", { signal }));
  }
  async calendarQuery(input: CalendarQueryInput, signal?: AbortSignal) {
    return calendarQuerySchema.parse(
      await this.json("/v1/data/calendar/query", {
        method: "POST",
        body: JSON.stringify(calendarQueryInputSchema.parse(input)),
        headers: { "content-type": "application/json" },
        signal,
      }),
    );
  }
  async calendarRefresh(signal?: AbortSignal) {
    return calendarListSchema.parse(
      await this.json("/v1/data/calendar/refresh", {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json" },
        signal,
      }),
    );
  }
  async calendarCreateEvent(input: CalendarEventCreateInput, signal?: AbortSignal) {
    return calendarEventWriteSchema.parse(
      await this.json("/v1/data/calendar/events", {
        method: "POST",
        body: JSON.stringify(calendarEventCreateInputSchema.parse(input)),
        headers: { "content-type": "application/json" },
        signal,
      }),
    );
  }
  async calendarUpdateEvent(input: CalendarEventUpdateInput, signal?: AbortSignal) {
    return calendarEventWriteSchema.parse(
      await this.json("/v1/data/calendar/events/update", {
        method: "POST",
        body: JSON.stringify(calendarEventUpdateInputSchema.parse(input)),
        headers: { "content-type": "application/json" },
        signal,
      }),
    );
  }
  async calendarDeleteEvent(input: CalendarEventDeleteInput, signal?: AbortSignal) {
    return calendarEventWriteSchema.parse(
      await this.json("/v1/data/calendar/events/delete", {
        method: "POST",
        body: JSON.stringify(calendarEventDeleteInputSchema.parse(input)),
        headers: { "content-type": "application/json" },
        signal,
      }),
    );
  }
  /** Account-level sync state, including a broken account's `reconnect_required` or `error`. */
  async calendarStatus(signal?: AbortSignal) {
    return calendarStatusSchema.parse(await this.json("/v1/data/calendar/status", { signal }));
  }
  /** Placeholders this runtime may use through the egress proxy, and the proxy's authority. */
  async egressPlaceholders(signal?: AbortSignal) {
    return egressPlaceholdersSchema.parse(
      await this.json("/v1/data/egress/placeholders", { signal }),
    );
  }
  /** Fixed private RPC transports need placeholders without a client-side proxy CA. */
  async credentialPlaceholders(signal?: AbortSignal) {
    return egressPlaceholdersSchema
      .pick({ placeholders: true })
      .strip()
      .parse(await this.json("/v1/data/egress/placeholders", { signal }));
  }
  /** Credential bindings and the MCP runner; null from a personal-data that cannot tell. */
  async services(signal?: AbortSignal): Promise<PersonalDataServices | null> {
    const response = await this.call("/v1/data/services", { signal }, { notFound: "null" });
    return response ? personalDataServicesSchema.parse(await response.json()) : null;
  }
  /** The owner's active grants for the runtime. */
  async grants(signal?: AbortSignal) {
    return grantListSchema.parse(await this.json("/v1/data/grants", { signal })).grants;
  }
  /** Records the egress grant of a network access approval the runtime's policy answered. */
  async recordEgressGrant(input: RuntimeEgressGrantInput, signal?: AbortSignal) {
    return egressGrantSchema.parse(
      await this.json("/v1/data/grants", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
        signal,
      }),
    );
  }
  /** Ends grants scoped to a thread that was deleted. */
  async releaseGrants(threadId: string, signal?: AbortSignal) {
    await this.call("/v1/data/grants/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId }),
      signal,
    });
  }
  /** Stream MCP through the private credential gateway without buffering SSE or exposing tokens. */
  mcpForward(id: string, request: Request): Promise<Response> {
    const headers = new Headers({
      "x-quiet-mcp-target": request.url,
      "x-quiet-mcp-headers": JSON.stringify([...request.headers]),
      "cache-control": "no-store",
    });
    if (this.options.token) headers.set("authorization", `Bearer ${this.options.token}`);
    return this.fetcher(
      new URL(`/v1/data/egress/mcp/${encodeURIComponent(id)}`, this.options.origin),
      {
        method: request.method,
        headers,
        body: request.method === "POST" ? request.body : undefined,
        signal: request.signal,
        redirect: "manual",
      },
    );
  }
  /**
   * Where the runtime's MCP client reaches a hosted stdio server: the gateway's relay, which
   * authenticates with the runtime token and forwards to the runner. Nothing here is a secret
   * the runtime does not already hold.
   */
  mcpRelay(id: string): McpRelayEndpoint {
    const url = new URL(`/v1/data/mcp/${encodeURIComponent(id)}/mcp`, this.options.origin);
    const headers: Record<string, string> = {};
    if (this.options.token) headers.authorization = `Bearer ${this.options.token}`;
    return { url, headers, fetch: (input, init) => this.fetcher(input, init) };
  }
  /** Connection states of remote and hosted integrations; the gateway holds the tokens. */
  async integrationConnections(signal?: AbortSignal) {
    return integrationConnectionStatesSchema.parse(
      await this.json("/v1/data/integrations/connections", { signal }),
    );
  }
  async codexStart(signal?: AbortSignal) {
    return codexSessionSchema.parse(
      await this.json("/v1/data/codex/start", { method: "POST", signal }),
    );
  }
  /** The state of a sign-in session, or null once it is gone. */
  async codexPoll(sessionId: string, signal?: AbortSignal) {
    const response = await this.call(
      `/v1/data/codex/sessions/${encodeURIComponent(codexSessionIdSchema.parse(sessionId))}`,
      { signal },
      { notFound: "null" },
    );
    return response ? codexSessionPollSchema.parse(await response.json()) : null;
  }
  async codexCancel(sessionId: string, signal?: AbortSignal) {
    await this.call(
      `/v1/data/codex/sessions/${encodeURIComponent(codexSessionIdSchema.parse(sessionId))}`,
      { method: "DELETE", signal },
    );
  }
  async codexDisconnect(signal?: AbortSignal) {
    await this.call("/v1/data/codex/disconnect", { method: "POST", signal });
  }
  /** The GitHub repository the owner connected for syncing the personal repository, if any. */
  async githubPersonalRepository(signal?: AbortSignal) {
    return githubPersonalRepositorySchema.parse(
      await this.json("/v1/data/github/personal-repository", { signal }),
    );
  }
  /**
   * The repositories besides the personal one that the owner installed Quiet's GitHub App on;
   * listing them also binds their placeholder to exactly these.
   */
  async githubProjectRepositories(signal?: AbortSignal) {
    return githubProjectRepositoriesSchema.parse(
      await this.json("/v1/data/github/project-repositories", { signal }),
    );
  }
  /** The installation's canary values, for seeding memory and checking send tools; see #62. */
  async canary(signal?: AbortSignal) {
    return canaryValuesSchema.parse(await this.json("/v1/data/canary", { signal }));
  }
  /** Canary hits the egress proxy has refused, for the owner-alert poll. */
  async canaryAlerts(cursor: number, signal?: AbortSignal) {
    return canaryAlertsSchema.parse(
      await this.json(`/v1/data/canary/alerts?cursor=${cursor}`, { signal }),
    ).alerts;
  }
  /** Whether the instance is linked to a Quiet account, so the push relay accepts it (#323). */
  async pushLinked(signal?: AbortSignal) {
    return pushLinkStateSchema.parse(await this.json("/v1/data/push/link", { signal })).linked;
  }
  /**
   * Signs a push relay request with the installation key and forwards it; throws when the relay
   * fails.
   */
  async pushNotifications(request: PushRelayRequest, signal?: AbortSignal) {
    return pushForwardResultSchema.parse(
      await this.json("/v1/data/push/notifications", {
        method: "POST",
        body: JSON.stringify(pushRelayRequestSchema.parse(request)),
        headers: { "content-type": "application/json" },
        signal,
      }),
    );
  }
  /**
   * Signs Live Activity updates with the installation key and forwards them; throws when the relay
   * fails.
   */
  async pushLiveActivities(request: PushRelayLiveActivitiesRequest, signal?: AbortSignal) {
    return pushForwardResultSchema.parse(
      await this.json("/v1/data/push/live-activities", {
        method: "POST",
        body: JSON.stringify(pushRelayLiveActivitiesRequestSchema.parse(request)),
        headers: { "content-type": "application/json" },
        signal,
      }),
    );
  }
  /** The logins the browser may fill, metadata only. */
  async browserLogins(signal?: AbortSignal) {
    return loginListSchema.parse(await this.json("/v1/data/browser-logins", { signal })).logins;
  }
  /** The password of a login at the approved revision; throws if it changed or is gone. */
  async browserLoginPassword(credentialId: string, revision: string, signal?: AbortSignal) {
    return loginPasswordSchema.parse(
      await this.json(
        `/v1/data/browser-logins/${encodeLoginId(credentialId)}/revisions/${encodeLoginId(revision)}/password`,
        { method: "POST", signal },
      ),
    ).password;
  }
}

function encodeLoginId(credentialId: string) {
  return encodeURIComponent(credentialIdSchema.parse(credentialId));
}
