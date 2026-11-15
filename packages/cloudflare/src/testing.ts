import { spawn, spawnSync } from "node:child_process";

// workerd starts a `cloudflare/proxy-everything` sidecar next to every Container. Raw Miniflare
// never pulls it, and a missing image makes `container.start()` fail silently, so tests pin and
// pull it themselves. Keep this equal to Miniflare's DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE.
const containerEgressImage =
  "cloudflare/proxy-everything:3cb1195@sha256:0ef6716c52430096900b150d84a3302057d6cd2319dae7987128c85d0733e3c8";

const prefix = "qt";
/** Every Container this process starts has a name beginning with this. */
const owned = `workerd-${prefix}-${process.pid}-`;

function docker(args: string[]) {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

/** Runs Docker without blocking the event loop that serves the test's Workers. */
function dockerAsync(args: string[]) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr))));
  });
}

function names(filter: string) {
  const listed = docker(["ps", "-a", "--filter", `name=${filter}`, "--format", "{{.Names}}"]);
  if (listed.status !== 0) throw new Error(listed.stderr);
  return listed.stdout.split("\n").filter((name) => name.startsWith(filter));
}

function remove(containers: string[]) {
  if (containers.length === 0) return;
  const removed = docker(["rm", "-f", ...containers]);
  if (removed.status === 0) return;
  // Another removal of the same Containers may be under way; wait for it to finish.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const left = docker(["ps", "-a", "--format", "{{.Names}}"])
      .stdout.split("\n")
      .filter((name) => containers.includes(name));
    if (left.length === 0) return;
    if (Date.now() > deadline) throw new Error(removed.stderr);
    docker(["rm", "-f", ...left]);
    Bun.sleepSync(500);
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

/** Removes the Containers of this process without throwing, for exit paths. */
function removeOwned() {
  try {
    remove(names(owned));
  } catch {
    // The process is exiting; the next run removes what is left.
  }
}

let guarded = false;
/**
 * Removes this process's Containers however it ends. Exit and termination signals clean up
 * in-process; a detached watcher covers a crash or SIGKILL, which run no handler at all.
 */
function guardProcess() {
  if (guarded) return;
  guarded = true;
  process.once("exit", removeOwned);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => {
      removeOwned();
      // The listener is gone, so the signal now ends the process as it would have.
      process.kill(process.pid, signal);
    });
  // workerd can outlive the test process briefly and still create a Container, so the watcher
  // sweeps again after it has had time to exit. It refuses a prefix that is not this process's.
  const watcher = spawn(
    "sh",
    [
      "-c",
      `case "$OWNED" in workerd-${prefix}-[0-9]*-) ;; *) exit 1 ;; esac
while kill -0 "$OWNER" 2>/dev/null; do sleep 1; done
for delay in 0 10; do
  sleep "$delay"
  containers=$(docker ps -a --filter "name=$OWNED" --format '{{.Names}}' | grep "^$OWNED")
  if [ -n "$containers" ]; then docker rm -f $containers >/dev/null 2>&1; fi
done`,
    ],
    {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, OWNER: String(process.pid), OWNED: owned },
    },
  );
  watcher.unref();
}

/**
 * Scopes the Containers of one test to Worker names that embed this process ID. workerd names
 * each Container `workerd-<worker>-<class>-<id>` and its sidecar `<that>-proxy`, so removal by
 * prefix also covers Containers whose IDs the test never observed. Containers of this process are
 * removed when it exits, and those of test processes that no longer exist on the next run.
 */
export function workerdContainers(label: string) {
  if (docker(["image", "inspect", containerEgressImage]).status !== 0) {
    const pulled = docker(["pull", containerEgressImage]);
    if (pulled.status !== 0) throw new Error(pulled.stderr);
  }
  remove(
    names(`workerd-${prefix}-`).filter((name) => {
      const pid = Number(name.split("-")[2]);
      return Number.isSafeInteger(pid) && pid !== process.pid && !alive(pid);
    }),
  );
  guardProcess();
  const scope = `${prefix}-${process.pid}-${label}-${crypto.randomUUID().slice(0, 8)}`;
  return {
    /** Returns a Worker name owned by this scope. */
    name: (worker = "worker") => `${scope}-${worker}`,
    containerEngine: {
      localDocker: {
        socketPath: "unix:///var/run/docker.sock",
        containerEgressInterceptorImage: containerEgressImage,
      },
    },
    /**
     * A service binding through which a Durable Object reports, with its ID as the body, that its
     * Container will never start again. workerd keeps a destroyed Container's sidecar running until
     * the object's Container client is released, which `setInactivityTimeout()` defers for the whole
     * timeout, so a test that churns through objects would otherwise accumulate sidecars.
     */
    release: async (request: Request) => {
      const id = await request.text();
      if (!/^[0-9a-f]{64}$/u.test(id))
        return new Response("Expected a Durable Object ID.", { status: 400 });
      const listed = await dockerAsync([
        "ps",
        "-a",
        "--filter",
        `name=${id}`,
        "--format",
        "{{.Names}}",
      ]);
      // The Container, if it outlived its destruction deadline, and its sidecar.
      const containers = listed
        .split("\n")
        .filter(
          (name) =>
            name.startsWith(`workerd-${scope}-`) &&
            (name.endsWith(`-${id}`) || name.endsWith(`-${id}-proxy`)),
        );
      if (containers.length > 0) await dockerAsync(["rm", "-f", ...containers]);
      return new Response(null, { status: 204 });
    },
    /** Removes every Container and sidecar started under this scope. */
    remove: () => remove(names(`workerd-${scope}-`)),
  };
}
