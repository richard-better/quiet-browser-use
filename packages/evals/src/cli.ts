import { listRuns } from "./run-store";

const [command] = process.argv.slice(2);
if (command !== "runs") throw new Error("Usage: mise run eval:runs");
const runs = await listRuns();
if (!runs.length) console.log("No eval runs found.");
else
  for (const run of runs)
    console.log(
      `${run.startedAt}  ${run.suite}/${run.runId}  ${run.plannedCases.length} cases  ${run.models.agent}  ${run.directory}`,
    );
