import { sandboxAgentPath } from "./testing";

// Build the agent once before any test file loads. Building it inside a test's beforeAll can outlast
// bun's hook timeout on a fresh checkout or while another cargo build holds the target directory.
process.env.QUIET_SANDBOX_DAEMON ??= sandboxAgentPath();
