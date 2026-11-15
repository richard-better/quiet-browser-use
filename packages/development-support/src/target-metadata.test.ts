import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTargetMetadata, resolveTarget, type TargetMetadata } from "./target";

const ports = {
  accountApi: 18_000,
  maildev: 18_003,
  browser: 18_004,
  web: 18_005,
  localClientGateway: 18_006,
  postgres: 18_007,
  account: 18_020,
  pushRelay: 18_021,
};

test("a target's metadata loads for its checkout; retired, foreign, renamed and old metadata is refused and left as it is", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "quiet-target-metadata-")));
  const source = { worktreeRoot: root, imageNamespace: "quiet-metadata-test" };
  const file = (name: string) => join(root, ".quiet/targets", name, "config/target.json");
  const metadata = (name: string): TargetMetadata => ({
    activation: { status: "committed" },
    composeProject: `quiet-dev-00000000-${name}`,
    modes: { runtime: "docker" },
    name,
    ports,
    schemaVersion: 1,
    checkout: source,
    status: "ready",
    topology: "owner",
  });
  const write = async (name: string, bytes: string) => {
    await mkdir(join(root, ".quiet/targets", name, "config"), { recursive: true });
    await writeFile(file(name), bytes);
  };
  try {
    await write("current", JSON.stringify(metadata("current")));
    expect(await loadTargetMetadata(resolveTarget("current", source))).toEqual(metadata("current"));
    const { account: _account, pushRelay: _pushRelay, ...oldPorts } = ports;
    for (const [name, value] of [
      ["retired", { ...metadata("retired"), topology: "hosted" }],
      [
        "foreign",
        { ...metadata("foreign"), checkout: { ...source, worktreeRoot: `${root}-other` } },
      ],
      ["renamed", metadata("another-name")],
      ["old-ports", { ...metadata("old-ports"), ports: oldPorts }],
    ] as const) {
      const bytes = JSON.stringify(value, null, 4) + "\n";
      await write(name, bytes);
      await expect(loadTargetMetadata(resolveTarget(name, source))).rejects.toThrow(
        "Could not read target metadata",
      );
      expect(await readFile(file(name), "utf8")).toBe(bytes);
    }
    await expect(loadTargetMetadata(resolveTarget("missing", source))).rejects.toThrow(
      "Could not read target metadata",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
