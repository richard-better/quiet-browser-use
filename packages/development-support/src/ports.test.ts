import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { availableLoopbackPort, isLoopbackPortAvailable } from "./ports";

test("the system's loopback port is bindable, and in use while a listener holds it", async () => {
  const port = await availableLoopbackPort();
  expect(port).toBeGreaterThanOrEqual(1024);
  expect(await isLoopbackPortAvailable(port)).toBe(true);
  const listener = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen({ host: "127.0.0.1", port, exclusive: true }, resolve);
    });
    expect(await isLoopbackPortAvailable(port)).toBe(false);
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});
