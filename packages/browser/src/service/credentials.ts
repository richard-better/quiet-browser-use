import { z } from "zod";
import type { CredentialAccess } from "../module";
import {
  loginAccessSchema,
  type BrowserIdentity,
  type BrowserLoginAccess,
} from "@quietlabs/browser-contract";

const metadata = z.object({
  access: loginAccessSchema,
  credentialId: z.string().uuid(),
  revision: z.string().min(1),
  name: z.string(),
  username: z.string(),
  uris: z.array(z.object({ uri: z.url() })),
});
const secret = metadata
  .omit({ access: true, credentialId: true, revision: true })
  .extend({ password: z.string().min(1) });
export type CredentialSummary = z.infer<typeof metadata>;
export type GrantedCredentialSource = {
  list(): Promise<CredentialSummary[]>;
  read(credentialId: string, revision: string): Promise<z.infer<typeof secret>>;
};

/** Resolves the trusted task/identity grant before every read, including after account discovery. */
export function grantedBrowserCredentials(
  sourceFor: (taskId: string, identity: BrowserIdentity) => GrantedCredentialSource | undefined,
): CredentialAccess {
  function matches(uris: { uri: string }[], origin: string) {
    return uris.some(({ uri }) => new URL(uri).origin === origin);
  }
  /** The same `https` host apart from a leading `www.`: never filled, only reported. */
  function sameSite(uri: string, origin: string) {
    const [left, right] = [new URL(uri), new URL(origin)];
    const host = (url: URL) => url.hostname.replace(/^www\./u, "");
    return (
      left.protocol === "https:" &&
      right.protocol === "https:" &&
      left.origin !== right.origin &&
      host(left) === host(right)
    );
  }
  return {
    async list(taskId, identity, origin) {
      const source = identity === "temporary" ? undefined : sourceFor(taskId, identity);
      if (!source) return [];
      return (await source.list())
        .filter((item) => matches(item.uris, origin))
        .map((item) => ({
          id: item.credentialId,
          label: item.name,
          username: item.username,
          access: item.access,
          revision: item.revision,
        }));
    },
    async nearby(taskId, identity, origin) {
      const source = identity === "temporary" ? undefined : sourceFor(taskId, identity);
      if (!source) return [];
      return (await source.list()).flatMap((item) => {
        const near = item.uris.find(({ uri }) => sameSite(uri, origin));
        return near && !matches(item.uris, origin)
          ? [{ id: item.credentialId, label: item.name, savedFor: near.uri }]
          : [];
      });
    },
    async read(taskId, identity, origin, accountId, revision) {
      const source = identity === "temporary" ? undefined : sourceFor(taskId, identity);
      if (!source) throw new Error("Account access denied.");
      const grants = await source.list();
      const selected = grants.find(
        (item) =>
          item.credentialId === accountId &&
          item.revision === revision &&
          matches(item.uris, origin),
      );
      if (!selected) throw new Error("Account access denied.");
      const record = await source.read(accountId, revision);
      if (!matches(record.uris, origin)) throw new Error("Account destination changed.");
      if (record.username !== selected.username) throw new Error("Account identity changed.");
      const current = sourceFor(taskId, identity);
      if (
        !current ||
        !(await current.list()).some(
          (item) =>
            item.credentialId === accountId &&
            item.revision === revision &&
            item.username === selected.username &&
            matches(item.uris, origin),
        )
      )
        throw new Error("Account access denied.");
      return {
        id: accountId,
        label: record.name,
        username: record.username,
        access: selected.access,
        revision,
        password: record.password,
        origin,
      };
    },
  };
}

/**
 * Reads logins from the in-process vault. Summaries and passwords come from two calls so the
 * password is only read after the grant check in `grantedBrowserCredentials` has passed.
 */
export function vaultCredentialSource(options: {
  list(): Promise<CredentialSummary[]>;
  password(credentialId: string, revision: string): Promise<string | null>;
}): GrantedCredentialSource {
  return {
    list: () => options.list().then((items) => z.array(metadata).parse(items)),
    async read(credentialId, revision) {
      const item = (await options.list()).find((entry) => entry.credentialId === credentialId);
      if (!item) throw new Error("Credential access failed.");
      const password = await options.password(credentialId, revision);
      if (!password) throw new Error("Credential access failed.");
      return secret.parse({
        name: item.name,
        username: item.username,
        uris: item.uris,
        password,
      });
    },
  };
}

/** The personal-data reads the browser makes: fillable login summaries, then one password. */
export type BrowserLogins = {
  browserLogins(): Promise<
    {
      access: BrowserLoginAccess;
      id: string;
      name: string;
      revision: string;
      uris: { uri: string }[];
      username: string;
    }[]
  >;
  browserLoginPassword(credentialId: string, revision: string): Promise<string>;
};

/** Vault logins, filled for the agent identity only; without `logins` there are none. */
export function agentLogins(logins: BrowserLogins | undefined): CredentialAccess {
  const source =
    logins &&
    vaultCredentialSource({
      list: async () =>
        (await logins.browserLogins()).map((login) => ({
          access: login.access,
          credentialId: login.id,
          name: login.name,
          revision: login.revision,
          username: login.username,
          uris: login.uris,
        })),
      password: (credentialId, revision) => logins.browserLoginPassword(credentialId, revision),
    });
  return grantedBrowserCredentials((_taskId, identity) =>
    identity === "agent" ? source : undefined,
  );
}
