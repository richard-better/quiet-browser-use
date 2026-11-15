import { expect, test } from "bun:test";
import { installationProcesses, type ProcessEntry } from "./installation";

test("only selects Quiet processes for this state, excluding the caller and its ancestors", () => {
  const state = "/Users/x/.quiet-tone-eval";
  const serve: ProcessEntry = {
    pid: 102,
    ppid: 101,
    command: `/opt/homebrew/bin/bun apps/local-host/src/cli.ts serve --state ${state}`,
  };
  const collector: ProcessEntry = {
    pid: 103,
    ppid: 102,
    command: `/opt/homebrew/bin/bun packages/evals/src/collect-tone.ts --state ${state}`,
  };
  const sink: ProcessEntry = {
    pid: 104,
    ppid: 1,
    command: `/opt/homebrew/bin/bun packages/evals/src/trace-sink.ts ${state}`,
  };
  const processes: ProcessEntry[] = [
    {
      pid: 98,
      ppid: 1,
      command: `/bin/zsh -c 'mise exec -- bun packages/evals/src/installation.ts up --state ${state}'`,
    },
    {
      pid: 99,
      ppid: 98,
      command: `/opt/homebrew/bin/bun packages/evals/src/installation.ts up --state ${state}`,
    },
    {
      pid: 101,
      ppid: 99,
      command: `/opt/homebrew/bin/bun packages/evals/src/installation.ts up --state ${state}`,
    },
    serve,
    collector,
    sink,
    {
      pid: 105,
      ppid: 1,
      command: `/bin/zsh -c 'echo ${state}'`,
    },
    {
      pid: 106,
      ppid: 1,
      command: `/opt/homebrew/bin/bun apps/local-host/src/cli.ts serve --state /Users/x/.another-installation`,
    },
  ];

  expect(installationProcesses(processes, state, 101)).toEqual({
    serve: [serve],
    collectors: [collector],
    rest: [sink],
  });
});
