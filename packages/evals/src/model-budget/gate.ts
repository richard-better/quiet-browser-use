import { z } from "zod";
import { AsyncLocalStorage } from "node:async_hooks";
import type {
  EvalModelBudgetGate,
  EvalModelDescriptor,
  EvalModelOwner,
} from "@quietlabs/development-support/model-budget-scope";
import {
  installSpendMeter,
  paidRunFailure,
  SpendCapReached,
  type RequestMeter,
  type TokenUsage,
} from "@quietlabs/development-support/spend-guard";
import { EvalBudgetLedger, type EvalBudgetScope } from "./ledger";

type Invocation = { readonly owner?: EvalModelOwner; readonly model?: EvalModelDescriptor };

/** Installs before SDK imports. Each transport capture owns its immutable invocation and receipts. */
export function installEvalBudgetGate(ledger: EvalBudgetLedger, failed: (error: Error) => void) {
  if (globalThis.quietEvalModelBudget)
    throw new Error("An eval model budget is already installed.");
  const storage = new AsyncLocalStorage<Invocation>();
  const controllers = new Map<string, { scope: EvalBudgetScope; controller: AbortController }>();
  const authorityError = (error: Error) => {
    const owner = storage.getStore()?.owner;
    if (owner) {
      try {
        ledger.refuseScope(owner, error.message);
      } catch (authorityFailure) {
        failed(paidRunFailure(authorityFailure));
      }
    }
    failed(error);
    return error;
  };
  const scopeOf = (invocation: Invocation | undefined): EvalBudgetScope => {
    if (!invocation?.owner) throw new SpendCapReached("Model dispatch has no trusted eval owner.");
    return invocation.owner;
  };
  const meterFor = (invocation: Invocation | undefined): RequestMeter => {
    const receipts = new Map<Parameters<RequestMeter["settle"]>[0], string>();
    const reserve = (model: string) => {
      const selected = invocation?.model;
      if (!selected || selected.id !== model)
        throw new SpendCapReached("Transport model does not match its SDK invocation.");
      const reservation = ledger.reserve(
        scopeOf(invocation),
        `${selected.provider}/${selected.id}`,
      );
      if (reservation) receipts.set(reservation, reservation.id);
      return reservation;
    };
    const receipt = (reservation: Parameters<RequestMeter["settle"]>[0]) => {
      const id = receipts.get(reservation);
      if (!id) throw new Error("Model receipt belongs to another transport invocation.");
      return id;
    };
    return {
      tryReserve(model) {
        return reserve(model);
      },
      async reserve(model, _bound, signal) {
        while (!signal?.aborted) {
          const reservation = reserve(model);
          if (reservation) return reservation;
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              signal?.removeEventListener("abort", done);
              resolve();
            };
            const timer = setTimeout(done, 25);
            signal?.addEventListener("abort", done, { once: true });
          });
        }
        return undefined;
      },
      settle(reservation, reported) {
        ledger.settle(receipt(reservation), reported);
      },
      release(reservation) {
        ledger.release(receipt(reservation));
      },
    };
  };
  const gate: EvalModelBudgetGate = {
    owner(scope, operation) {
      const owner = Object.freeze({ ...scope });
      return storage.run({ owner }, operation);
    },
    dispatch(model, signal, operation) {
      try {
        const invocation = storage.getStore();
        const scope = scopeOf(invocation);
        ledger.validateModel(model);
        validateBase(model);
        ledger.assertScope(scope);
        const key = JSON.stringify(scope);
        let entry = controllers.get(key);
        if (!entry) {
          entry = { scope, controller: new AbortController() };
          controllers.set(key, entry);
        }
        const combined = signal
          ? AbortSignal.any([signal, entry.controller.signal])
          : entry.controller.signal;
        combined.throwIfAborted();
        return storage.run({ owner: invocation!.owner, model: Object.freeze({ ...model }) }, () =>
          operation(combined),
        );
      } catch (error) {
        throw authorityError(paidRunFailure(error));
      }
    },
    unsupported(operation): never {
      throw authorityError(
        new SpendCapReached(`Unsupported bounded model operation: ${operation}.`),
      );
    },
  };
  const denied: RequestMeter = {
    reserve: async () => {
      throw new SpendCapReached("No immutable model invocation.");
    },
    tryReserve: () => {
      throw new SpendCapReached("No immutable model invocation.");
    },
    settle: () => {
      throw new Error("No model reservation.");
    },
    release: () => {
      throw new Error("No model reservation.");
    },
  };
  installSpendMeter(denied, authorityError, {
    failed: authorityError,
    capture() {
      const invocation = storage.getStore();
      return {
        meter: meterFor(invocation),
        validate(url, method, paid, body) {
          try {
            const known = paidHost(url);
            if (!known && !invocation?.model) return undefined;
            // Provider metadata GETs do not generate tokens. Socket handshakes are free.
            if ((method === "GET" || method === "CONNECT") && known) {
              if (method === "CONNECT") validateTransport(invocation?.model, url, undefined);
              return undefined;
            }
            if (!paid) throw new SpendCapReached("Unrecognized model transport operation.");
            const model = invocation?.model;
            validateTransport(model, url, paid);
            validateBody(body, model!);
            ledger.assertScope(scopeOf(invocation));
            return {
              inputTokens: model!.contextWindow,
              outputTokens: model!.maxTokens,
            } satisfies TokenUsage;
          } catch (error) {
            throw authorityError(paidRunFailure(error));
          }
        },
      };
    },
  });
  globalThis.quietEvalModelBudget = gate;
  const heartbeat = setInterval(() => {
    try {
      ledger.heartbeatProducer();
    } catch (error) {
      for (const { controller } of controllers.values()) controller.abort(error);
      authorityError(paidRunFailure(error));
      return;
    }
    for (const [key, { scope, controller }] of controllers) {
      try {
        ledger.assertScope(scope);
      } catch (error) {
        controller.abort(error);
        controllers.delete(key);
      }
    }
  }, 1000);
  heartbeat.unref();
  return {
    close() {
      clearInterval(heartbeat);
      for (const { controller } of controllers.values())
        controller.abort(new Error("Eval budget closed."));
      ledger.endProducer();
    },
  };
}

function paidHost(url: URL) {
  return (
    [
      "chatgpt.com",
      "api.openai.com",
      "api.anthropic.com",
      "generativelanguage.googleapis.com",
      "api.typesafe.ai",
      "gateway.ai.cloudflare.com",
      "api.cloudflare.com",
      "ai-gateway.vercel.sh",
      "openrouter.ai",
      "opencode.ai",
    ].includes(url.hostname) || url.hostname.endsWith("aiplatform.googleapis.com")
  );
}
function validateBase(model: EvalModelDescriptor) {
  const url = new URL(model.baseUrl);
  if (url.username || url.password || url.search || url.hash || url.protocol !== "https:")
    throw new SpendCapReached("Unsupported eval provider base URL.");
  if (
    model.provider === "openai-codex" &&
    model.api === "openai-codex-responses" &&
    url.origin === "https://chatgpt.com" &&
    /^\/backend-api(?:\/codex)?\/?$/u.test(url.pathname)
  )
    return;
  if (
    model.provider === "google" &&
    model.api === "google-generative-ai" &&
    url.origin === "https://generativelanguage.googleapis.com" &&
    /^\/?(?:v1beta\/?)?$/u.test(url.pathname)
  )
    return;
  throw new SpendCapReached("Unsupported bounded eval provider/API/base URL.");
}
function validateTransport(
  model: EvalModelDescriptor | undefined,
  url: URL,
  paid: { provider: string; model: string } | undefined,
) {
  if (!model) throw new SpendCapReached("Model transport has no selected SDK descriptor.");
  validateBase(model);
  const socket = url.protocol === "wss:";
  if ((!socket && url.protocol !== "https:") || url.username || url.password || url.hash)
    throw new SpendCapReached("Unsupported model transport URL.");
  if (paid && (paid.provider !== model.provider || paid.model !== model.id))
    throw new SpendCapReached("Model transport changed provider or model.");
  if (
    model.provider === "openai-codex" &&
    url.hostname === "chatgpt.com" &&
    url.port === "" &&
    url.pathname === "/backend-api/codex/responses" &&
    !url.search
  )
    return;
  if (
    !socket &&
    model.provider === "google" &&
    url.hostname === "generativelanguage.googleapis.com" &&
    url.port === "" &&
    url.pathname === `/v1beta/models/${model.id}:streamGenerateContent` &&
    [...url.searchParams.keys()].every((key) => key === "alt" || key === "key")
  )
    return;
  throw new SpendCapReached("Unsupported bounded model transport route.");
}

function validateBody(body: string | undefined, model: EvalModelDescriptor) {
  if (!body) throw new SpendCapReached("Model transport has no bounded request body.");
  const value: unknown = JSON.parse(body);
  const fields = z
    .object({
      model: z.string().optional(),
      store: z.boolean().optional(),
      stream: z.boolean().optional(),
      service_tier: z.string().optional(),
      prompt_cache_retention: z.string().optional(),
      tools: z.array(z.object({ type: z.string() })).optional(),
      modalities: z.array(z.string()).optional(),
      candidateCount: z.number().optional(),
      generationConfig: z
        .object({
          candidateCount: z.number().optional(),
          responseModalities: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .parse(value);
  if (fields.service_tier && !["default", "auto"].includes(fields.service_tier))
    throw new SpendCapReached("Unsupported model service tier.");
  if (
    model.provider === "openai-codex" &&
    (fields.model !== model.id ||
      fields.store !== false ||
      fields.stream === false ||
      fields.prompt_cache_retention !== undefined ||
      fields.modalities !== undefined ||
      fields.tools?.some((tool) => tool.type !== "function"))
  )
    throw new SpendCapReached("Unsupported Codex model billing mode.");
  if (
    model.provider === "google" &&
    ((fields.candidateCount !== undefined && fields.candidateCount !== 1) ||
      (fields.generationConfig?.candidateCount !== undefined &&
        fields.generationConfig.candidateCount !== 1) ||
      fields.generationConfig?.responseModalities?.some((mode) => mode !== "TEXT"))
  )
    throw new SpendCapReached("Unsupported Google model billing mode.");
}
