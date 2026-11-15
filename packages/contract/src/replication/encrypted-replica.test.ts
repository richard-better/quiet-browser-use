import { expect, test } from "bun:test";
import { quietEncryptedReplicaScopeSchema } from "./encrypted-replica";

test("encrypted replica scopes name a conversation or file dataset", () => {
  const binding = { installationId: "installation-a", ownerId: "owner-a" };
  for (const dataset of ["thread-catalog", "thread-history", "file-manifest", "file-chunk"])
    expect(quietEncryptedReplicaScopeSchema.parse({ ...binding, dataset }).dataset).toBe(dataset);
  expect(() =>
    quietEncryptedReplicaScopeSchema.parse({ ...binding, dataset: "sessions" }),
  ).toThrow();
});
