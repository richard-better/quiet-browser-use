import { expect, test } from "bun:test";
import { assessT3Build, t3UpdateMessage, type T3Tool } from "./t3-build";

/** The tools a current T3 serves that Quiet calls, with the options it needs. */
const CURRENT: T3Tool[] = [
  { name: "orchestrator_capabilities", options: ["environmentId", "search"] },
  { name: "t3_environment_read", options: ["environmentId"] },
  { name: "t3_project_list", options: ["cursor", "limit"] },
  { name: "t3_project_clone", options: ["remoteUrl", "destinationPath"] },
  { name: "t3_project_create", options: ["workspaceRoot"] },
  { name: "t3_thread_launch", options: ["projectId"] },
  { name: "t3_thread_send", options: ["threadId"] },
  { name: "t3_thread_read", options: ["threadId"] },
  { name: "t3_thread_wait", options: ["threadId", "runId", "untilDelegatedWorkSettled"] },
  { name: "t3_thread_interrupt", options: ["threadId", "stop", "clientRequestId"] },
  { name: "t3_pending_request", options: ["action"] },
  { name: "t3_queue", options: ["action"] },
  { name: "list_thread_pull_requests", options: ["threadId"] },
];

const assess = (version: string, tools = CURRENT) =>
  assessT3Build({ version, environmentId: "env-1", tools });

test("a nightly from 2026-10-31 on with every tool Quiet uses is supported", () => {
  expect(assess("0.1.6-nightly.20261031.4001")).toEqual({
    version: "0.1.6-nightly.20261031.4001",
    environmentId: "env-1",
    supported: true,
    problems: [],
  });
  expect(assess("0.1.7-nightly.20261115.4500").supported).toBe(true);
});

test("a nightly from before T3's stop fix is refused, even one with every tool", () => {
  const build = assess("0.1.6-nightly.20261030.3940");

  expect(build.supported).toBe(false);
  expect(build.problems).toEqual([
    "it is older than the 2026-10-31 nightly, the first with T3's fix for a stop that races a usage limit",
  ]);
});

test("a stable release from 0.1.6 on is supported, an older one refused", () => {
  for (const version of ["0.1.6", "0.1.10", "0.2.0", "1.0.0"])
    expect(assess(version).supported).toBe(true);
  for (const version of ["0.1.5", "0.0.9"])
    expect(assess(version).problems).toEqual([
      "it is older than 0.1.6, the first stable release with T3's fix for a stop that races a usage limit",
    ]);
});

test("an unknown kind of build is refused with the reason", () => {
  expect(assess("0.1.6-preview.20261101.1").problems).toEqual([
    "Quiet does not recognise -preview builds, so it cannot tell whether this one has T3's fix for a stop that races a usage limit; use 0.1.6 or later, or a nightly from 2026-10-31 on",
  ]);
  expect(assess("dev").problems).toEqual([
    "Quiet does not recognise the version dev, so it cannot tell whether it has T3's fix for a stop that races a usage limit; use 0.1.6 or later, or a nightly from 2026-10-31 on",
  ]);
});

test("a build without the tools or options Quiet uses is refused, naming them", () => {
  // The 2026-10-26 nightly names its pending-request and queue tools per action, and has no stop.
  const renamed = ["t3_pending_request", "t3_queue", "t3_thread_wait", "t3_thread_interrupt"];
  const old: T3Tool[] = [
    ...CURRENT.filter(({ name }) => !renamed.includes(name)),
    { name: "t3_thread_wait", options: ["threadId", "runId", "timeoutMs"] },
    { name: "t3_thread_interrupt", options: ["threadId", "runId", "clientRequestId"] },
    { name: "t3_pending_request_list", options: ["threadId"] },
    { name: "t3_queue_list", options: ["threadId"] },
  ];
  const build = assess("0.1.3-nightly.20261026.3717", old);

  expect(build.supported).toBe(false);
  expect(t3UpdateMessage(build)).toBe(
    "Quiet cannot run tasks on T3 Code 0.1.3-nightly.20261026.3717: it lacks the tools t3_pending_request, t3_queue; its t3_thread_wait has no untilDelegatedWorkSettled; its t3_thread_interrupt has no stop; it is older than the 2026-10-31 nightly, the first with T3's fix for a stop that races a usage limit. Update T3 Code.",
  );
});
