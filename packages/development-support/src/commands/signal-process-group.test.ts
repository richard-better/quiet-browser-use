import { expect, test } from "bun:test";
import { groupHasSignalableMember } from "./signal-process-group";

// Rows recorded from macOS `ps -axo pgid=,stat=` while kill(-group) returned EPERM.
test("a group whose members are zombies or exiting has nothing left to signal", () => {
  expect(groupHasSignalableMember("63366 Z   \n  101 Ss  ", 63366)).toBe(false);
  expect(groupHasSignalableMember("63437 ?Es \n  101 Ss  ", 63437)).toBe(false);
  expect(groupHasSignalableMember("63437 ?Es \n63437 S   ", 63437)).toBe(true);
  expect(groupHasSignalableMember("63437 Ss  \n  101 Z   ", 63437)).toBe(true);
});

test("a process-group probe reports live and exited groups", async () => {
  const { spawn } = await import("node:child_process");
  const { signalProcessGroup } = await import("./signal-process-group");
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) =>
      child.once("spawn", () => resolve()).once("error", reject),
    );
    expect(signalProcessGroup(child.pid!, 0)).toBe(true);
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
  expect(signalProcessGroup(child.pid!, 0)).toBe(false);
});
