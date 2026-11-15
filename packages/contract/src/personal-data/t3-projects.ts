import { z } from "zod";

/*
 * Where a T3 Code machine keeps the GitHub repositories Quiet clones there. The owner sets a clone
 * root on each machine's card; Quiet derives `<root>/<owner>/<name>` from it, so a model never
 * chooses a path on the owner's machine. T3 resolves the paths it is given (`path.resolve`), so a
 * root is kept in the one form T3 resolves it to, and a path Quiet derives equals the
 * `workspaceRoot` T3 lists for a project there.
 */

/** A Windows root, such as `C:\Users\me\code`, which T3 joins with backslashes. */
const WINDOWS_ROOT = /^[A-Za-z]:\\/u;

/** Why `root` is not a folder Quiet can derive paths in, or null when it is. */
function rootProblem(root: string) {
  const windows = WINDOWS_ROOT.test(root);
  if (!windows && !root.startsWith("/"))
    return "Enter the clone root as a full path, such as /Users/me/code or C:\\Users\\me\\code.";
  const segments = (windows ? root.slice(3) : root.slice(1)).split(windows ? "\\" : "/");
  if (segments.some((segment) => segment === "." || segment === ".."))
    return "Enter the clone root without . or .. in it.";
  if (segments.length > 1 && segments.some((segment) => segment === ""))
    return "Enter the clone root without repeated separators.";
  return null;
}

/** A machine's clone root, without a trailing separator unless it is the filesystem's root. */
export const t3CloneRootSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .transform((root) => root.replace(/(?<=.)[\\/]+$/u, "").replace(/^([A-Za-z]:)$/u, "$1\\"))
  .superRefine((root, context) => {
    const problem = rootProblem(root);
    if (problem) context.addIssue({ code: "custom", message: problem });
  });

/** The clone root the owner sets on a machine, or null to clone nothing there. */
export const t3CloneRootInputSchema = z.object({ root: t3CloneRootSchema.nullable() }).strict();

/** A GitHub repository as GitHub names it. */
export type GitHubRepository = { owner: string; name: string };

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;
const NAME = /^[A-Za-z0-9._-]{1,100}$/u;
/** Why anything else is refused; the value is never repeated, since it may hold a secret. */
const NOT_GITHUB =
  "That is not a GitHub repository Quiet can clone. Name it as owner/name, or as its github.com address.";
/** Why an address carrying a credential is refused, without repeating the credential. */
const CREDENTIAL_REFUSAL =
  "That repository address carries a credential, which Quiet never sends to T3 Code. Name the repository as owner/name: the machine clones it with its own Git credentials.";

/**
 * The GitHub repository `value` names: `owner/name`, or a github.com URL in https, ssh or scp
 * form. A URL carrying a credential, such as a token before the host, is refused: the machine
 * clones with its own Git credentials, and Quiet never sends one to T3. Throws with the owner's
 * words otherwise.
 */
export function parseGitHubRepository(value: string): GitHubRepository {
  const given = value.trim();
  let path = given;
  const scp = /^([^@/:\s]+)@github\.com:(.+)$/u.exec(given);
  if (scp) {
    if (scp[1] !== "git") throw new Error(CREDENTIAL_REFUSAL);
    path = scp[2]!;
  } else if (/^[a-z][a-z0-9+.-]*:/iu.test(given)) {
    let url: URL;
    try {
      url = new URL(given);
    } catch {
      throw new Error(NOT_GITHUB);
    }
    const sshUser = url.protocol === "ssh:" && url.username === "git" && !url.password;
    if ((url.username || url.password) && !sshUser) throw new Error(CREDENTIAL_REFUSAL);
    if (!["https:", "ssh:"].includes(url.protocol) || url.hostname.toLowerCase() !== "github.com")
      throw new Error(NOT_GITHUB);
    if (url.port || url.search || url.hash) throw new Error(NOT_GITHUB);
    path = url.pathname.slice(1);
  }
  const [owner, name, ...rest] = path
    .replace(/\/+$/u, "")
    .replace(/\.git$/u, "")
    .split("/");
  if (
    rest.length ||
    !owner ||
    !name ||
    !OWNER.test(owner) ||
    !NAME.test(name) ||
    name === "." ||
    name === ".."
  )
    throw new Error(NOT_GITHUB);
  return { owner, name };
}

/**
 * Where repository `repository` lives under clone root `root`: `<root>/<owner>/<name>`, in
 * lowercase, as GitHub matches names, so naming it in another case finds the same folder.
 */
export function t3ClonePath(root: string, repository: GitHubRepository) {
  const separator = WINDOWS_ROOT.test(root) ? "\\" : "/";
  const base = root.endsWith(separator) ? root : `${root}${separator}`;
  return `${base}${repository.owner.toLowerCase()}${separator}${repository.name.toLowerCase()}`;
}
