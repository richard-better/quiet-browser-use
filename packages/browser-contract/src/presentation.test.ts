import { describe, expect, test } from "bun:test";
import { BrowserModelContext, browserModelResult, type BrowserResult } from "./index";

const passage = "Invoice INV-42 belongs to the work account and is due on September 30. ".repeat(
  20,
);
function fixture(): BrowserResult {
  return {
    status: "succeeded",
    tab: "tab",
    observation: {
      id: "snapshot",
      url: "https://example.com/invoices",
      title: "Invoices",
      text: passage + '\n- link "Download September invoice" [ref=fresh-ref]',
      elements: [{ ref: "fresh-ref", role: "link", name: "Download September invoice" }],
      omitted: { pages: 0, recovery: "No recovery needed" },
    },
  };
}

describe("browser model context", () => {
  test("an unseen baseline after selective code output is expanded before unchanged suppression", () => {
    const context = new BrowserModelContext();
    const code = fixture();
    code.code = { output: { invoice: "INV-42" }, calls: [] };
    expect(JSON.stringify(context.present(code))).not.toContain(passage);
    const observed = fixture();
    observed.observation!.id = "next-snapshot";
    observed.observation!.textUnchangedFrom = "snapshot";
    expect(JSON.stringify(context.present(observed))).toContain(passage);
    observed.observation!.id = "latest-snapshot";
    expect(JSON.stringify(context.present(observed))).not.toContain(passage);
    expect(JSON.stringify(new BrowserModelContext().present(observed))).toContain(passage);
    context.reset();
    expect(JSON.stringify(context.present(observed))).toContain(passage);
  });

  test("deltas without a delivered baseline include the current page, with omissions still recoverable", () => {
    const context = new BrowserModelContext();
    const result = fixture();
    result.observation!.changes = { baseline: "unseen", added: ["Paid"], removed: ["Unpaid"] };
    result.observation!.omitted = { pages: 12, recovery: "Read nextPage" };
    result.observation!.nextPage = 1;
    const presented = context.present(result);
    expect(JSON.stringify(presented)).toContain(passage);
    expect(presented.observation).toMatchObject({
      omitted: result.observation!.omitted,
      nextPage: 1,
    });
  });

  test("unchanged observations point at the delivered text without repeating it", () => {
    // Aria refs are stable per element, so unchanged text means the delivered refs still hold.
    const result = fixture();
    result.observation!.textUnchangedFrom = "earlier-snapshot";
    const model = browserModelResult(result);
    expect(model.observation?.elements).toBeUndefined();
    expect(model.observation).toMatchObject({
      textUnchangedFrom: "earlier-snapshot",
    });
    expect(JSON.stringify(model)).not.toContain(passage);
    expect(result.observation!.text).toContain(passage);
    expect(result.observation!.text).toContain("[ref=fresh-ref]");
  });

  test("matched deltas carry changes; explicit full and resync retain the page", () => {
    const result = fixture();
    result.observation!.changes = { baseline: "previous", added: ["Paid"], removed: ["Unpaid"] };
    const model = browserModelResult(result);
    expect(model.observation).toMatchObject({ changes: result.observation!.changes });
    expect(JSON.stringify(model)).not.toContain(passage);
    expect(JSON.stringify(browserModelResult(result, { fullObservation: true }))).toContain(
      passage,
    );
    result.observation!.resyncRequired = true;
    expect(JSON.stringify(browserModelResult(result))).toContain(passage);
  });

  test("successful code returns selected data and effect receipts without an unsolicited page dump", () => {
    const result = fixture();
    result.code = {
      output: { invoice: "INV-42" },
      calls: [
        {
          name: "browser_batch",
          status: "succeeded",
          batch: { completed: 1, steps: [{ index: 0, status: "succeeded" }] },
        },
      ],
    };
    result.artifacts = [{ id: "artifact", name: "invoice.csv", size: 100 }];
    const model = browserModelResult(result);
    expect(model).toMatchObject({
      code: result.code,
      artifacts: result.artifacts,
      observation: { id: "snapshot", url: result.observation!.url },
    });
    expect(model.observation).toHaveProperty("contentOmitted");
    expect(JSON.stringify(model)).not.toContain(passage);
    expect(JSON.stringify(browserModelResult(result, { includeCodeObservation: true }))).toContain(
      passage,
    );
  });

  test.each(["failed", "uncertain", "needs_owner"] as const)(
    "%s code retains recovery state and receipts",
    (status) => {
      const result = fixture();
      result.status = status;
      result.code = { calls: [{ name: "browser_act", status }], error: "Inspect the effects" };
      const model = browserModelResult(result);
      expect(JSON.stringify(model)).toContain(passage);
      expect(model.code).toEqual(result.code);
    },
  );

  test("a dialog remains visible even when code returns a small successful value", () => {
    const result = fixture();
    result.code = { output: null, calls: [] };
    result.observation!.dialog = {
      id: "dialog",
      type: "confirm",
      message: "Submit?",
      defaultValue: "",
    };
    expect(browserModelResult(result).observation).toMatchObject({
      dialog: result.observation!.dialog,
    });
  });

  test("a labeled screenshot keeps what each label names, without the image's data", () => {
    const result = fixture();
    const labels = [{ label: 1, ref: "k3:e12", role: "button", name: "Save" }];
    result.observation!.screenshot = {
      id: "shot",
      mimeType: "image/jpeg",
      data: "aGVsbG8=",
      width: 800,
      height: 600,
      labels,
    };
    expect(browserModelResult(result).observation?.screenshot).toEqual({
      id: "shot",
      mimeType: "image/jpeg",
      width: 800,
      height: 600,
      labels,
    });
  });
});
