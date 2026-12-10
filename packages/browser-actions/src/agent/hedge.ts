/**
 * Hedged model calls: a call that has not started its answer after `afterMs` is sent again, and
 * whichever copy answers first is the call; the other is cancelled. A model backend answers most
 * calls in about the same time and a few much later at random (gpt-6.1-terra on the priority tier,
 * across 24 Online-Mind2Web tasks: median 1.3 s, a tenth over 2.4 s, the slowest over 5 s, whatever
 * their size or cache hits), so a second copy sent once the first is late usually comes back sooner.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
} from "@earendil-works/pi-ai";

export type HedgeOptions = {
  /** How long the first copy has to start answering before a second is sent. */
  afterMs: number;
  /** Told, when a second copy was sent, which of the two was kept. */
  onHedge?: (kept: "first" | "second") => void;
};

export function hedgedStream(inner: StreamFn, options: HedgeOptions): StreamFn {
  return (model, context, callOptions) => {
    const out = createAssistantMessageEventStream();
    const caller = callOptions?.signal;
    const controllers: AbortController[] = [];
    let kept: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    // The first copy past its opening event (an answer, an error or its end) is the call.
    const run = async (copy: number, stream: AssistantMessageEventStream) => {
      const held: AssistantMessageEvent[] = [];
      for await (const event of stream) {
        if (kept === undefined && event.type !== "start") {
          kept = copy;
          clearTimeout(timer);
          controllers.forEach((controller, other) => other !== copy && controller.abort());
          if (controllers.length > 1) options.onHedge?.(copy === 0 ? "first" : "second");
          for (const early of held) out.push(early);
        }
        if (kept === undefined) held.push(event);
        else if (kept === copy) out.push(event);
        else return;
      }
      if (kept === copy) out.end(await stream.result());
    };

    const send = (copy: number) => {
      const controller = new AbortController();
      controllers.push(controller);
      const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
      void Promise.resolve(inner(model, context, { ...callOptions, signal })).then((stream) =>
        run(copy, stream),
      );
    };

    send(0);
    timer = setTimeout(() => kept === undefined && !caller?.aborted && send(1), options.afterMs);
    return out;
  };
}
