import { execFileSync } from "node:child_process";

/**
 * Signal or probe a process group, accepting macOS's EPERM for a group whose members are all zombies or
 * already exiting (ps state `Z`, or the `E` flag), since the kernel skips those members.
 */
export function signalProcessGroup(group: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-group, signal);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ESRCH") return false;
      if (error.code === "EPERM") {
        try {
          const processes = execFileSync("ps", ["-axo", "pgid=,stat="], { encoding: "utf8" });
          if (!groupHasSignalableMember(processes, group)) return false;
        } catch {
          // Preserve the signal error when process state cannot be established.
        }
      }
    }
    throw error;
  }
}

/** Whether `ps -axo pgid=,stat=` output lists a member of the group that is neither a zombie nor exiting. */
export function groupHasSignalableMember(processes: string, group: number) {
  return processes
    .trim()
    .split("\n")
    .some((row) => {
      const match = /^\s*(\d+)\s+(\S+)\s*$/u.exec(row);
      if (!match) throw new Error("Unexpected ps output");
      const state = match[2]!;
      return Number(match[1]) === group && !state.startsWith("Z") && !state.slice(1).includes("E");
    });
}
