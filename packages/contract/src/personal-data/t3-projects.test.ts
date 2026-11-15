import { expect, test } from "bun:test";
import { parseGitHubRepository, t3CloneRootSchema, t3ClonePath } from "./t3-projects";

test("a repository is named as owner/name or by its github.com address in any form", () => {
  for (const named of [
    "pingdotgg/t3code",
    "pingdotgg/t3code.git",
    "https://github.com/pingdotgg/t3code",
    "https://github.com/pingdotgg/t3code.git/",
    "git@github.com:pingdotgg/t3code.git",
    "ssh://git@github.com/pingdotgg/t3code",
  ])
    expect(parseGitHubRepository(named)).toEqual({ owner: "pingdotgg", name: "t3code" });
});

test("an address carrying a credential is refused without repeating it", () => {
  for (const named of [
    "https://ghp_secret@github.com/pingdotgg/t3code",
    "https://me:ghp_secret@github.com/pingdotgg/t3code.git",
    "ssh://git:ghp_secret@github.com/pingdotgg/t3code",
    "deploy@github.com:pingdotgg/t3code.git",
  ]) {
    const refused = () => parseGitHubRepository(named);
    expect(refused).toThrow("carries a credential");
    expect(refused).not.toThrow("ghp_secret");
  }
});

test("anything but a GitHub repository is refused, never repeating what was given", () => {
  for (const named of [
    "https://gitlab.com/pingdotgg/t3code",
    "https://github.com/pingdotgg/t3code?token=ghp_secret",
    "user:ghp_secret@gitlab.com/x",
    "pingdotgg",
    "pingdotgg/t3code/tree/main",
    "../t3code",
    "pingdotgg/..",
  ]) {
    const refused = () => parseGitHubRepository(named);
    expect(refused).toThrow("not a GitHub repository");
    expect(refused).not.toThrow("ghp_secret");
  }
});

test("a clone root is a full path in the form T3 resolves it to", () => {
  expect(t3CloneRootSchema.parse(" /Users/me/code/ ")).toBe("/Users/me/code");
  expect(t3CloneRootSchema.parse("/")).toBe("/");
  expect(t3CloneRootSchema.parse("C:\\Users\\me\\code\\")).toBe("C:\\Users\\me\\code");
  for (const root of ["~/code", "code", "/Users/me/../code", "/Users//me"])
    expect(t3CloneRootSchema.safeParse(root).success).toBe(false);
});

test("a repository's folder is <root>/<owner>/<name>, in lowercase, with the root's separator", () => {
  const repository = { owner: "PingDotGG", name: "T3Code" };
  expect(t3ClonePath("/Users/me/code", repository)).toBe("/Users/me/code/pingdotgg/t3code");
  expect(t3ClonePath("/", repository)).toBe("/pingdotgg/t3code");
  expect(t3ClonePath("C:\\code", repository)).toBe("C:\\code\\pingdotgg\\t3code");
});
