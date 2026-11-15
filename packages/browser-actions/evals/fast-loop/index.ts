/**
 * The Jev-driven fast loop the browser evaluations run: a bounded chooser loop over a host-owned
 * browser (`runFastBrowserTask`), Jev as its step picker (`askJev`), and the resolver that turns a
 * goal's dropdown requirements into observed choices (`createFormGoalResolver`). Runtime does not
 * use it; its page tools are the package's `.` entry.
 */
export { runFastBrowserTask, type FastBrowserOptions } from "./fast-loop";
export { askJev } from "./jev-steps";
export { createFormGoalResolver } from "./form-goal";
