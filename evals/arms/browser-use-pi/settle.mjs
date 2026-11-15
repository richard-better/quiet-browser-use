/**
 * How the driver ends a run: the agent's result is written before the agent is closed, and a
 * failure to close becomes a warning on that result instead of replacing it. browser-use-pi
 * 0.1.0's close removes its temporary profile, which fails with ENOTEMPTY when Chrome is still
 * writing to it on a loaded machine; by then the run has its answer.
 */

const describe = (error) =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

/** Types in `settle.d.mts`. */
export async function settle({ create, run, write }) {
  let agent;
  let result;
  try {
    agent = await create();
    result = await run(agent);
  } catch (error) {
    result = { final: "", status: "crashed", error: describe(error) };
  }
  await write(result);
  if (!agent) return result;
  try {
    await agent.close();
  } catch (error) {
    result = { ...result, warnings: [`The agent failed to close: ${describe(error)}`] };
    await write(result);
  }
  return result;
}
