/** Loopback ports for development scripts: one the system picks, and whether one is free. */
import { createServer } from "node:net";
import { z } from "zod";

const portSchema = z.coerce.number().int().min(1024).max(65_535);

/** A port on 127.0.0.1 the system chose and that was free when the listener closed. */
export function availableLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const address = z.object({ port: portSchema }).safeParse(listener.address());
      listener.close((error) => {
        if (error) reject(error);
        else if (!address.success) reject(new Error("Metro port allocation failed"));
        else resolve(address.data.port);
      });
    });
  });
}

/** Whether a listener can bind `port` on 127.0.0.1 right now. */
export async function isLoopbackPortAvailable(port: number) {
  return await new Promise<boolean>((resolveAvailability) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolveAvailability(false));
    server.listen({ host: "127.0.0.1", port }, () => {
      server.close(() => resolveAvailability(true));
    });
  });
}
