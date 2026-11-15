import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import { z } from "zod";

export const targetNameSchema = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    "Target names must be lowercase safe slugs of at most 63 characters",
  )
  .refine((name) => name !== "quiet-local", {
    message: "quiet-local is reserved: it was the retired Compose installation's project",
  })
  .refine((name) => name !== "main", {
    message:
      "The main target under ~/.quiet is retired. Choose a named integration target; the " +
      "persistent installation runs with `quiet serve` (apps/local-host)",
  });

const targetPortsSchema = z.object({
  account: z.number().int().min(1024).max(65_535),
  pushRelay: z.number().int().min(1024).max(65_535),
  browser: z.number().int().min(1024).max(65_535),
  localClientGateway: z.number().int().min(1024).max(65_535),
  maildev: z.number().int().min(1024).max(65_535),
  accountApi: z.number().int().min(1024).max(65_535),
  postgres: z.number().int().min(1024).max(65_535),
  web: z.number().int().min(1024).max(65_535),
});

/** Integration targets always use the supported installation and an independent cloud project. */
const targetTopologySchema = z.literal("owner");

const checkoutSchema = z.object({
  imageNamespace: z.string().min(1),
  worktreeRoot: z.string().min(1),
});

const targetMetadataSchema = z.object({
  activation: z.object({
    failure: z.string().max(2_000).optional(),
    imageDigests: z.record(z.string(), z.string().regex(/^sha256:[0-9a-f]{64}$/)).optional(),
    status: z.enum(["committed", "pending", "failed", "rolled-back"]),
  }),
  composeProject: z.string().regex(/^[a-z0-9][a-z0-9_-]+$/),
  ownerPreparation: z
    .object({
      images: z.record(z.string(), z.string()),
      tools: z.record(z.string(), z.string()),
      installationId: z.uuid().optional(),
    })
    .optional(),
  failure: z.string().max(2_000).optional(),
  imageTag: z
    .string()
    .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/)
    .optional(),
  /** Labels this target's containers so another launcher can recognise them as foreign. */
  installationId: z.uuid().optional(),
  modes: z.record(z.string(), z.enum(["docker", "docker-live", "live"])),
  name: targetNameSchema,
  ports: targetPortsSchema,
  schemaVersion: z.literal(1),
  checkout: checkoutSchema,
  status: z.enum(["creating", "ready", "failed"]),
  topology: targetTopologySchema,
});

export type TargetMetadata = z.infer<typeof targetMetadataSchema>;
export type CheckoutContext = z.infer<typeof checkoutSchema>;

export type ResolvedTarget = {
  home: string;
  metadata?: TargetMetadata;
  name: string;
  ownership: "worktree";
  worktreeRoot: string;
};

export async function resolveCheckout(cwd = process.cwd()): Promise<CheckoutContext> {
  const discoveredRoot = (await runCommand(["git", "rev-parse", "--show-toplevel"], cwd)).trim();
  const worktreeRoot = await realpath(discoveredRoot);
  return {
    imageNamespace: `quiet-dev-${stableHash(worktreeRoot).slice(0, 8)}`,
    worktreeRoot,
  };
}

export function resolveTarget(name: string, source: CheckoutContext): ResolvedTarget {
  targetNameSchema.parse(name);
  const targetRoot = resolve(source.worktreeRoot, ".quiet", "targets");
  const home = resolve(targetRoot, name);
  if (!home.startsWith(`${targetRoot}/`)) throw new Error(`Target resolves outside ${targetRoot}`);
  return {
    home,
    name,
    ownership: "worktree",
    worktreeRoot: source.worktreeRoot,
  };
}

function stableHash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

async function runCommand(command: readonly string[], cwd: string) {
  const process = Bun.spawn([...command], {
    cwd,
    stderr: "pipe",
    stdout: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`${command.join(" ")} failed: ${stderr.trim()}`);
  return stdout;
}

function targetMetadataFile(target: ResolvedTarget) {
  return join(target.home, "config/target.json");
}
export async function loadTargetMetadata(target: ResolvedTarget): Promise<TargetMetadata> {
  try {
    const stored = JSON.parse(await readFile(targetMetadataFile(target), "utf8"));
    if (stored.topology !== "owner")
      throw new Error(
        "Retired integration target. Its data is left untouched; choose a new named owner target.",
      );
    const metadata = targetMetadataSchema.parse(stored);
    if (metadata.name !== target.name || metadata.checkout.worktreeRoot !== target.worktreeRoot)
      throw new Error("Target belongs to another checkout or name");
    return metadata;
  } catch (error) {
    throw new Error(`Could not read target metadata from ${targetMetadataFile(target)}`, {
      cause: error,
    });
  }
}

/** The ports of a target's host services, derived from its account API port. */
export function deriveHostPorts(accountApiPort: number) {
  return {
    web: accountApiPort + 8,
    browser: accountApiPort + 18,
    deviceGateway: accountApiPort + 12,
    runtime: accountApiPort + 13,
  } as const;
}
