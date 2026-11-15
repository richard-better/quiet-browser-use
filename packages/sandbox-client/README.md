# @quietlabs/sandbox-client

Client side of `quiet-sandbox-daemon`. `SandboxConnection` speaks the agent's framed protocol over a child process's
stdio or a Unix socket. `SandboxExecutionEnv` implements Durable's `ExecutionEnv` over that connection, and the
pi-coding-agent adapters run the file and search tools through it.

- `frames.ts`: frame encoder and incremental decoder.
- `client.ts`: request/reply correlation, output streaming, cancel on abort.
- `env.ts`: `SandboxExecutionEnv`, composed from the agent's primitives.
- `pi-operations.ts`, `grep-tool.ts`: pi tool operations and a grep tool that runs `rg --json` through the env.

Tests: `mise exec -- bun test` in this directory. The contract suite runs the same behaviour against `NodeExecutionEnv`
and `SandboxExecutionEnv`. The sandbox half runs `QUIET_SANDBOX_DAEMON`, or `target/debug/quiet-sandbox-daemon`, which
the test preload (`bunfig.toml`) builds with cargo before any test file loads when it is missing.
