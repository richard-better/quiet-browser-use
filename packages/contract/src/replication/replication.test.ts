import { expect, test } from "bun:test";
import {
  quietOwnerBindingSchema,
  quietReplicationLimitsSchema,
  quietWriterAuthoritySchema,
} from "./replication";

test("owner bindings keep identity, state root, and dataset epoch explicit", () => {
  expect(
    quietOwnerBindingSchema.parse({
      datasetEpoch: "epoch-a",
      ownerId: "owner-a",
      schemaVersion: 1,
      stateRoot: "/var/lib/quiet/runtime",
    }),
  ).toMatchObject({ ownerId: "owner-a", datasetEpoch: "epoch-a" });
  expect(() =>
    quietOwnerBindingSchema.parse({
      datasetEpoch: "epoch-a",
      ownerId: "owner-a",
      schemaVersion: 1,
      stateRoot: "/var/lib/quiet/runtime",
      privateContent: "no",
    }),
  ).toThrow();
});

test("writer authority and transaction boundaries use lossless string positions", () => {
  expect(
    quietWriterAuthoritySchema.parse({
      instanceId: "instance-a",
      leaseExpiresAt: 10,
      ownerId: "owner-a",
      stateRoot: "/runtime",
      writerEpoch: "9007199254740993",
    }).writerEpoch,
  ).toBe("9007199254740993");
});

test("response limits reject unbounded requests", () => {
  expect(() =>
    quietReplicationLimitsSchema.parse({ maxBytes: 20_000_000, maxRecords: 1 }),
  ).toThrow();
  expect(quietReplicationLimitsSchema.parse({ maxBytes: 1000, maxRecords: 10 })).toEqual({
    maxBytes: 1000,
    maxRecords: 10,
  });
});
