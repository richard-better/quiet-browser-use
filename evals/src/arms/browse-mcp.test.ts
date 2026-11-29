import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { BrowseMcp } from "./browse-mcp";

test("an exited MCP server rejects a later request immediately instead of waiting out the run", async () => {
  const log = new PassThrough();
  log.resume();
  // Bun has no `mcp` script here, so the child exits before the first request.
  const mcp = new BrowseMcp(process.execPath, { PATH: process.env.PATH }, log);
  try {
    await new Promise<void>((resolve) => mcp.child.once("exit", () => resolve()));
    await expect(mcp.request("initialize", {}, AbortSignal.timeout(1_000))).rejects.toThrow(
      "Browse MCP exited",
    );
  } finally {
    mcp.close();
    log.end();
  }
});
