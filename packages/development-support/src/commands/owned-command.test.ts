import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Socket } from "node:net";
import { z } from "zod";
import { CommandFailure } from "./command-failure";
import { runOwnedCommand } from "./owned-command";
import { acquireFileLock } from "../file-lock";
import { signalProcessGroup } from "./signal-process-group";
import { runCommandProcess } from "./command-process";

test("supervision distinguishes an exited process group from a permission failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-group-"));
  const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const originalKill = process.kill;
  const denied = Object.assign(new Error("Permission denied"), { code: "EPERM" });
  try {
    const kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0) throw denied;
      return originalKill(pid, signal);
    });
    await expect(
      runCommandProcess({
        command: [process.execPath, "-e", "process.exit(23)"],
        cwd: directory,
        logPath: join(directory, "command.log"),
        terminationGraceMs: 10,
      }),
    ).rejects.toMatchObject({ details: { kind: "exit", exitCode: 23 } });
    expect(() => signalProcessGroup(live.pid!, "SIGKILL")).toThrow(denied);
    expect(() => signalProcessGroup(live.pid!, 0)).toThrow(denied);
    kill.mockRestore();
  } finally {
    process.kill = originalKill;
    if (live.pid) originalKill(-live.pid, "SIGKILL");
    await new Promise<void>((resolve) => live.once("exit", () => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("killing the verifier terminates its resistant command descendants", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-orphan-"));
  let ready!: (group: number) => void;
  const connected = new Promise<number>((resolve) => {
    ready = resolve;
  });
  let disconnected!: () => void;
  const closed = new Promise<void>((resolve) => {
    disconnected = resolve;
  });
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("data", (data) => ready(z.coerce.number().int().positive().parse(data.toString())));
    socket.once("close", disconnected);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  const descendant = `import {connect} from "node:net"; process.on("SIGTERM",()=>{}); const socket=connect(${port},"127.0.0.1",()=>socket.write(process.env.OWNER_PROCESS_PID)); setInterval(()=>{},1000);`;
  const command = `import {spawn} from "node:child_process";spawn(process.execPath,["-e",${JSON.stringify(descendant)}],{stdio:"ignore",env:{...process.env,OWNER_PROCESS_PID:String(process.pid)}});setInterval(()=>{},1000);`;
  const owner = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import {runOwnedCommand} from ${JSON.stringify(join(import.meta.dir, "./owned-command.ts"))}; await runOwnedCommand(${JSON.stringify({ command: [process.execPath, "-e", command], cwd: directory, logPath: join(directory, "command.log"), terminationGraceMs: 20 })});`,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  let group: number | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    group = await connected;
    owner.kill("SIGKILL");
    await owner.exited;
    const outcome = await Promise.race([
      closed.then(() => "closed"),
      new Promise<string>((resolve) => {
        deadline = setTimeout(() => resolve("orphaned"), 1500);
      }),
    ]);
    expect(outcome).toBe("closed");
  } finally {
    clearTimeout(deadline);
    owner.kill("SIGKILL");
    if (group) signalProcessGroup(group, "SIGKILL");
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("cancellation terminates a command's resistant descendant without touching other processes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-command-"));
  const lockPath = join(directory, "target.lock");
  const ownership = await acquireFileLock(lockPath);
  let ready!: () => void;
  let disconnected!: () => void;
  const connected = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const closed = new Promise<void>((resolve) => {
    disconnected = resolve;
  });
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("data", ready);
    socket.once("close", disconnected);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = z.object({ port: z.number() }).parse(server.address());
  const descendant = `import {connect} from "node:net"; process.on("SIGTERM",()=>{}); const socket=connect(${address.port},"127.0.0.1",()=>socket.write("ready")); setInterval(()=>{},1000);`;
  const parent = `import {spawn} from "node:child_process";spawn(process.execPath,["-e",${JSON.stringify(descendant)}],{stdio:"ignore"});setInterval(()=>{},1000);`;
  const controller = new AbortController();
  let outcome: Promise<string> | undefined;
  try {
    outcome = runOwnedCommand({
      command: [process.execPath, "-e", parent],
      cwd: directory,
      logPath: join(directory, "command.log"),
      signal: controller.signal,
      terminationGraceMs: 20,
      ownershipDescriptor: ownership.descriptor,
    }).then(
      () => "passed",
      (error) => (error instanceof CommandFailure ? error.details.kind : "unexpected"),
    );
    await connected;
    await ownership.release();
    const contenderEntered = await acquireFileLock(lockPath).then(
      async (contender) => {
        await contender.release();
        return true;
      },
      () => false,
    );
    expect(contenderEntered).toBe(false);
    controller.abort();
    expect(await outcome).toBe("cancelled");
    await closed;
    const nextOwner = await acquireFileLock(lockPath);
    await nextOwner.release();
    expect(await readFile(join(directory, "command.log"), "utf8")).toBe("");
  } finally {
    controller.abort();
    await ownership.release();
    await outcome;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("a normally completed command preserves its private output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-command-"));
  const logPath = join(directory, "output.log");
  try {
    await runOwnedCommand({
      command: [process.execPath, "-e", "console.log('completed')"],
      cwd: directory,
      logPath,
    });
    expect(await readFile(logPath, "utf8")).toBe("completed\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("supervised commands keep JSON stdout separate from private diagnostics", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-command-json-"));
  const logPath = join(directory, "diagnostics.log");
  const stdoutPath = join(directory, "result.json");
  try {
    await runOwnedCommand({
      command: [
        process.execPath,
        "-e",
        'console.error("diagnostic only"); console.log(JSON.stringify({success:true}));',
      ],
      cwd: directory,
      logPath,
      stdoutPath,
    });
    expect(JSON.parse(await readFile(stdoutPath, "utf8"))).toEqual({ success: true });
    expect(await readFile(logPath, "utf8")).toBe("diagnostic only\n");
    const { stat } = await import("node:fs/promises");
    expect((await stat(stdoutPath)).mode & 0o777).toBe(0o600);
    expect((await stat(logPath)).mode & 0o777).toBe(0o600);
    await expect(
      runOwnedCommand({
        command: [process.execPath, "-e", 'console.log("overwrite")'],
        cwd: directory,
        logPath: join(directory, "second.log"),
        stdoutPath,
      }),
    ).rejects.toThrow();
    expect(JSON.parse(await readFile(stdoutPath, "utf8"))).toEqual({ success: true });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("supervised commands receive private file input without arguments or diagnostic leakage", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quiet-command-input-"));
  const inputPath = join(directory, "request.json");
  const stdoutPath = join(directory, "result.json");
  const logPath = join(directory, "diagnostics.log");
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(inputPath, JSON.stringify({ value: "fixture-input" }), { mode: 0o600 });
    await runOwnedCommand({
      command: [
        process.execPath,
        "-e",
        'const request=await Bun.stdin.json();console.log(JSON.stringify({received:request.value==="fixture-input",args:process.argv.slice(2)}));',
      ],
      cwd: directory,
      logPath,
      stdoutPath,
      inputPath,
    });
    expect(JSON.parse(await readFile(stdoutPath, "utf8"))).toEqual({ received: true, args: [] });
    expect(await readFile(logPath, "utf8")).toBe("");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const scenario of ["exit", "signal", "timeout", "cancelled", "unavailable"] as const) {
  test(`supervision preserves ${scenario} without leaking command arguments`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "quiet-command-status-"));
    const controller = new AbortController();
    if (scenario === "cancelled") controller.abort();
    let script = "setInterval(()=>{},1000)";
    if (scenario === "exit") script = "process.exit(23)";
    else if (scenario === "signal") script = 'process.kill(process.pid,"SIGTERM")';
    try {
      const failure = await runOwnedCommand({
        command:
          scenario === "unavailable"
            ? [join(directory, "missing-secret-executable")]
            : [process.execPath, "-e", script, "private-argument"],
        cwd: directory,
        logPath: join(directory, "child.log"),
        signal: controller.signal,
        timeoutMs: scenario === "timeout" ? 1000 : 10000,
        terminationGraceMs: 10,
      }).then(
        () => {
          throw new Error("Unexpected command success");
        },
        (error) => error,
      );
      expect(failure).toBeInstanceOf(CommandFailure);
      expect(failure.details.kind).toBe(scenario);
      expect(failure.details.exitCode).toBe(scenario === "exit" ? 23 : null);
      if (scenario === "signal") expect(failure.details.signal).toBe("SIGTERM");
      expect(JSON.stringify(failure)).not.toContain("private-argument");
      expect(JSON.stringify(failure)).not.toContain("missing-secret-executable");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

// The child reports names/booleans only, including its actual supervisor's environment.
test("supervisors scrub every ambient provider credential and pass on only the environment the caller gives", async () => {
  const providerNames = [
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_CLOUD_API_KEY",
    "OPENAI_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_OAUTH_TOKEN",
    "ANTHROPIC_IDENTITY_TOKEN_FILE",
    "OPENCODE_API_KEY",
    "OPENCODE_GO_API_KEY",
    "ZAI_API_KEY",
    "ZAI_CODING_CN_API_KEY",
    "ANT_LING_API_KEY",
    "QWEN_TOKEN_PLAN_API_KEY",
    "QWEN_TOKEN_PLAN_CN_API_KEY",
    "NVIDIA_API_KEY",
    "DEEPSEEK_API_KEY",
    "GROQ_API_KEY",
    "CEREBRAS_API_KEY",
    "XAI_API_KEY",
    "TYPESAFE_API_KEY",
    "RADIUS_API_KEY",
    "OPENROUTER_API_KEY",
    "AI_GATEWAY_API_KEY",
    "MISTRAL_API_KEY",
    "MINIMAX_API_KEY",
    "MINIMAX_CN_API_KEY",
    "MOONSHOT_API_KEY",
    "HF_TOKEN",
    "FIREWORKS_API_KEY",
    "TOGETHER_API_KEY",
    "BASETEN_API_KEY",
    "KIMI_API_KEY",
    "META_API_KEY",
    "CLOUDFLARE_API_KEY",
    "XIAOMI_API_KEY",
    "XIAOMI_TOKEN_PLAN_CN_API_KEY",
    "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
    "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
    "COPILOT_GITHUB_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_PROFILE",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN",
    "AWS_WEB_IDENTITY_TOKEN",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "ANTHROPIC_FEDERATION_RULE_ID",
    "ANTHROPIC_ORGANIZATION_ID",
    "ANTHROPIC_SERVICE_ACCOUNT_ID",
    "ANTHROPIC_WORKSPACE_ID",
    "CODEX_OAUTH",
    "QUIET_RESEARCH_API_KEY",
  ];
  const names = providerNames.flatMap((name) => [name, name + "_FILE"]);
  const directory = await mkdtemp(join(tmpdir(), "quiet-command-environment-"));
  const configuration = {
    DATABASE_URL: "postgres://synthetic",
    AWS_REGION: "synthetic-region",
    AWS_DEFAULT_REGION: "synthetic-default-region",
    GOOGLE_CLOUD_PROJECT: "synthetic-project",
    GCLOUD_PROJECT: "synthetic-gcloud-project",
    GOOGLE_CLOUD_LOCATION: "synthetic-location",
    APNS_KEY_PATH: "/synthetic/apns.p8",
    APPLE_ISSUER: "synthetic-issuer",
    QUIET_RUNTIME_IMAGE: "synthetic-runtime",
    OWNER_TOOLS_CATALOG: "/synthetic/tools.json",
  };
  const environment = {
    ...process.env,
    ...configuration,
    ...Object.fromEntries(names.map((name) => [name, "synthetic-provider"])),
    QUIET_TEST_GEMINI_API_KEY: "synthetic-paid-key",
    QUIET_TEST_OTHER_SECRET: "synthetic-other",
  };
  const observe = `const names=${JSON.stringify(names)};
const supervisor=Bun.spawnSync(["ps","eww","-p",String(process.ppid),"-o","command="],{stdout:"pipe",stderr:"pipe"});
if(supervisor.exitCode!==0)process.exit(72);
const parent=supervisor.stdout.toString();
const has=(name)=>parent.includes(" "+name+"=");
console.log(JSON.stringify({
  supervisorConfigurationPreserved:Object.entries(${JSON.stringify(configuration)}).every(([name,value])=>parent.includes(" "+name+"="+value)),
  childProviders:names.filter(name=>process.env[name]!==undefined),
  supervisorProviders:[...names,"QUIET_TEST_GEMINI_API_KEY","QUIET_TEST_OTHER_SECRET"].filter(has),
  configurationPreserved:Object.entries(${JSON.stringify({ ...configuration, PATH: process.env.PATH, HOME: process.env.HOME })}).every(([name,value])=>process.env[name]===value),
  testKeyPresent:process.env.QUIET_TEST_GEMINI_API_KEY==="synthetic-paid-key",
  otherTestKeyPresent:process.env.QUIET_TEST_OTHER_SECRET!==undefined,
}));`;
  try {
    for (const id of ["scrubbed", "test-key", undefined]) {
      const label = id ?? "default";
      const logPath = join(directory, label + ".log");
      const stdoutPath = join(directory, label + ".json");
      let environmentOption = "";
      if (id === "scrubbed") environmentOption = "environment:launcherEnvironment(process.env),";
      else if (id !== undefined)
        environmentOption =
          "environment:{...launcherEnvironment(process.env),QUIET_TEST_GEMINI_API_KEY:process.env.QUIET_TEST_GEMINI_API_KEY},";
      const owner = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import {runOwnedCommand} from ${JSON.stringify(join(import.meta.dir, "./owned-command.ts"))};
import {launcherEnvironment} from ${JSON.stringify(join(import.meta.dir, "./environment.ts"))};
await runOwnedCommand({command:[process.execPath,"-e",${JSON.stringify(observe)}],cwd:${JSON.stringify(directory)},logPath:${JSON.stringify(logPath)},stdoutPath:${JSON.stringify(stdoutPath)},${environmentOption}});`,
        ],
        { env: environment, stdout: "pipe", stderr: "pipe" },
      );
      const [code, stdout, stderr] = await Promise.all([
        owner.exited,
        new Response(owner.stdout).text(),
        new Response(owner.stderr).text(),
      ]);
      expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(JSON.parse(await readFile(stdoutPath, "utf8"))).toEqual({
        childProviders: [],
        supervisorProviders: [],
        configurationPreserved: true,
        supervisorConfigurationPreserved: true,
        testKeyPresent: id === "test-key",
        otherTestKeyPresent: false,
      });
      expect(await readFile(logPath, "utf8")).toBe("");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
