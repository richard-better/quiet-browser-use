import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { lineScrubber, scrubError, scrubSecrets, scrubUrl } from "./index";

// The marker shows in transcripts and logs, so the tests pin its text.
const REDACTED = "[redacted]";

test("redacts placeholders, provider keys, bearer values and secret parameters", () => {
  const text = [
    "placeholder qcp_AbCdEfGhIjKlMnOpQrStUvWxYz0123 rejected",
    "OpenAI said: invalid key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
    "GitHub: bad credentials for ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
    "authorization: Bearer ya29.a0AfH6SMB-example-token_value",
    "GET /v1/items?api_key=abcd1234efgh&page=2 failed",
    'body {"token":"tok_secret_value_9","name":"ok"}',
    "jwt eyJhbGciOiJub25lIn0.eyJqdGkiOiJhYmMifQ.c2lnbmF0dXJl_padding",
    "slack xoxb-1234567890-abcdefghij",
    "aws AKIAIOSFODNN7EXAMPLE and google AIzaSyA1234567890abcdefghijklmnopqrstuv",
  ].join("\n");
  const scrubbed = scrubSecrets(text);
  expect(scrubbed).not.toMatch(
    /qcp_|sk-proj|ghp_|ya29|abcd1234efgh|tok_secret|eyJ|xoxb-|AKIA|AIza/u,
  );
  expect(scrubbed).toContain(`placeholder ${REDACTED} rejected`);
  expect(scrubbed).toContain(`Bearer ${REDACTED}`);
  expect(scrubbed).toContain(`api_key=${REDACTED}&page=2`);
  expect(scrubbed).toContain(`"token":"${REDACTED}"`);
  expect(scrubbed).toContain('"name":"ok"');
});

test("leaves ordinary text, short values and prose keys alone", () => {
  const text =
    "The key to the cellar is under the mat; token count 42; sk-ip this one; keyboard=on";
  expect(scrubSecrets(text)).toBe(text);
});

test("scrubs an error's message and keeps its class name", () => {
  const error = new TypeError("token=abcdefgh expired");
  const scrubbed = scrubError(error);
  expect(scrubbed.message).toBe(`token=${REDACTED} expired`);
  expect(scrubbed.name).toBe("TypeError");
});

test("redacts the password of a URL's userinfo and keeps the rest of the URL readable", () => {
  const token = "a".repeat(64);
  expect(scrubSecrets(`HTTPS_PROXY=http://fixture:${token}@personal-data:8091/`)).toBe(
    `HTTPS_PROXY=http://fixture:${REDACTED}@personal-data:8091/`,
  );
  expect(scrubSecrets(`could not reach https://user:p4ssw0rd-long@api.example.com/v1`)).toBe(
    `could not reach https://user:${REDACTED}@api.example.com/v1`,
  );
  // A URL without userinfo keeps its port, and a path with an @ is not userinfo.
  expect(scrubSecrets("http://personal-data:8091/x")).toBe("http://personal-data:8091/x");
  expect(scrubSecrets("https://example.com/users/a@b")).toBe("https://example.com/users/a@b");
});

test("redacts userinfo of a URL whose scheme follows a digit, dash, dot or punctuation", () => {
  // The scheme may start with a digit, dash or dot: the lookbehind must not drop these.
  expect(scrubSecrets("1.http://u:secret@h")).toBe(`1.http://u:${REDACTED}@h`);
  expect(scrubSecrets("--http://u:secret@h")).toBe(`--http://u:${REDACTED}@h`);
  expect(scrubSecrets("9https://u:s@h")).toBe(`9https://u:${REDACTED}@h`);
  expect(scrubSecrets("HTTPS_PROXY=http://u:secret@h")).toBe(`HTTPS_PROXY=http://u:${REDACTED}@h`);
  expect(scrubSecrets("(http://u:secret@h)")).toBe(`(http://u:${REDACTED}@h)`);
  expect(scrubSecrets('"http://u:secret@h"')).toBe(`"http://u:${REDACTED}@h"`);
});

test("scrubs a long run without a URL in linear time", () => {
  // Each start position used to rescan the whole run: 200,000 characters took about 6 s.
  const run = "a".repeat(200_000);
  const started = performance.now();
  expect(scrubSecrets(`${run} https://user:p4ssw0rd-long@api.example.com/`)).toBe(
    `${run} https://user:${REDACTED}@api.example.com/`,
  );
  expect(performance.now() - started).toBeLessThan(1_000);
});

test("redacts the hosted proxy token shape wherever it appears", () => {
  const token = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
  expect(scrubSecrets(`proxy refused token ${token} for mcp:fixture`)).toBe(
    `proxy refused token ${REDACTED} for mcp:fixture`,
  );
  // Shorter hex runs and identifiers that merely contain hex are left alone.
  expect(scrubSecrets("commit 0f1e2d3c4b5a69788796a5b4c3d2e1f0 is fine")).toBe(
    "commit 0f1e2d3c4b5a69788796a5b4c3d2e1f0 is fine",
  );
});

test("redacts a PEM private key block but keeps a public certificate readable", () => {
  const privateKey = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
    "MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const certificate = [
    "-----BEGIN CERTIFICATE-----",
    "MIIDdzCCAl+gAwIBAgIJAKR8xJqfZ3XcMA0GCSqGSIb3DQEBCwUAMFExCzAJBgNV",
    "BAYTAlVTMQ4wDAYDVQQIDAVUZXhhczEPMA0GA1UEBwwGQXVzdGluMRQwEgYDVQQK",
    "-----END CERTIFICATE-----",
  ].join("\n");
  const publicKey = [
    "-----BEGIN PUBLIC KEY-----",
    "MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAKrbeqkuRk+Cn1qMWtiw2QwZm+GBHqCd",
    "-----END PUBLIC KEY-----",
  ].join("\n");
  const opensshKey = [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAABlwAAAAdzc2gtcn",
    "-----END OPENSSH PRIVATE KEY-----",
  ].join("\n");

  expect(scrubSecrets(`before\n${privateKey}\nafter`)).toBe(`before\n${REDACTED}\nafter`);
  expect(scrubSecrets(`before\n${opensshKey}\nafter`)).toBe(`before\n${REDACTED}\nafter`);
  // A CERTIFICATE or PUBLIC KEY block is public material, not a credential: it survives so a
  // TLS or SSH debugging session still has something to read.
  expect(scrubSecrets(certificate)).toBe(certificate);
  expect(scrubSecrets(publicKey)).toBe(publicKey);

  // Two private keys in the same text each redact on their own; the match does not span from
  // the first BEGIN to the second END.
  const two = `${privateKey}\nkept between\n${privateKey}`;
  expect(scrubSecrets(two)).toBe(`${REDACTED}\nkept between\n${REDACTED}`);
});

test("redacts a PEM private key embedded in a JSON.stringify'd payload and keeps it valid JSON", () => {
  const privateKey = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n-----END PRIVATE KEY-----";
  const payload = JSON.stringify({ output: `key rotated: ${privateKey}`, ok: true });
  const scrubbed = scrubSecrets(payload);
  expect(scrubbed).not.toContain("MIIEvQIBADANBgkq");
  expect(scrubbed).toContain(REDACTED);
  expect(() => JSON.parse(scrubbed)).not.toThrow();
  expect(JSON.parse(scrubbed)).toEqual({ output: `key rotated: ${REDACTED}`, ok: true });
});

test("redacts command-line secret flags and leaves lookalike flags and short -p alone", () => {
  expect(scrubSecrets("run with --token abc123secret")).toBe(`run with --token ${REDACTED}`);
  expect(scrubSecrets("run with --password=abc123secret")).toBe(`run with --password=${REDACTED}`);
  expect(scrubSecrets("mysqldump --user root --password=hunter2secret db")).toBe(
    `mysqldump --user root --password=${REDACTED} db`,
  );
  expect(scrubSecrets("curl --header X --client-secret abcdefgh12345")).toBe(
    `curl --header X --client-secret ${REDACTED}`,
  );
  // A flag with the secret name as a prefix of a different, longer flag is not the same flag.
  expect(scrubSecrets("report --token-count 5 --tokens-remaining 12")).toBe(
    "report --token-count 5 --tokens-remaining 12",
  );
  // A boolean secret flag immediately followed by another flag does not swallow it as a value.
  expect(scrubSecrets("tool --password --verbose")).toBe("tool --password --verbose");
  // -p is skipped entirely: it means port, parents, pretty or prefix often enough elsewhere
  // (tar, mkdir, curl, docker) that redacting it would corrupt more ordinary output than the
  // mysql-style `-p<password>` case it would occasionally catch.
  expect(scrubSecrets("mysql -psupersecretpassword -u root")).toBe(
    "mysql -psupersecretpassword -u root",
  );
  expect(scrubSecrets("curl -p 8080 --parallel")).toBe("curl -p 8080 --parallel");
});

test("redacts secret-named JSON/YAML keys beyond the key=value shape, and leaves lookalikes", () => {
  expect(scrubSecrets('{"client_secret": "abcdefghijklmno"}')).toBe(
    `{"client_secret": "${REDACTED}"}`,
  );
  expect(scrubSecrets('{"private_key": "-----not-a-pem-shape-abcdefgh"}')).toBe(
    `{"private_key": "${REDACTED}"}`,
  );
  expect(scrubSecrets("private_key: abcdefghijklmnopqrstuvwx")).toBe(`private_key: ${REDACTED}`);
  expect(scrubSecrets('{"secret_key": "abcdefghijklmno"}')).toBe(`{"secret_key": "${REDACTED}"}`);
  // Ordinary keys that merely contain a secret-sounding substring survive: the separator must
  // sit directly after the full key name, not partway through a longer identifier.
  expect(scrubSecrets('{"token_count": 5}')).toBe('{"token_count": 5}');
  expect(scrubSecrets('{"secretary": "Ann"}')).toBe('{"secretary": "Ann"}');
  expect(scrubSecrets('{"password_policy": "min 8 chars, 1 number"}')).toBe(
    '{"password_policy": "min 8 chars, 1 number"}',
  );
});

test("redacts a secret-named key inside a JSON-escaped string and keeps the outer JSON valid", () => {
  // A tool result whose "output" field is itself serialized JSON text (double-encoded once the
  // whole result goes through JSON.stringify): the escaped quotes must not block the match, and
  // the replacement must not eat the escape that closes the value.
  const inner = JSON.stringify({ client_secret: "abcdefghijklmnopqrstuvwxyz", ok: true });
  const payload = JSON.stringify({ output: inner });
  const scrubbed = scrubSecrets(payload);
  expect(scrubbed).not.toContain("abcdefghijklmnopqrstuvwxyz");
  expect(() => JSON.parse(scrubbed)).not.toThrow();
  const outer = z.object({ output: z.string() }).parse(JSON.parse(scrubbed));
  expect(JSON.parse(outer.output)).toEqual({ client_secret: REDACTED, ok: true });
});

test("scrubUrl redacts an OAuth callback's code and state", () => {
  expect(
    scrubUrl("https://app.example.com/callback?code=4/0AfJohXnA1bCdEfGhIjKlMnOp&state=xyz123"),
  ).toBe(`https://app.example.com/callback?code=${REDACTED}&state=${REDACTED}`);
});

test("scrubUrl redacts JWT and long mixed-case path segments", () => {
  const jwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  expect(scrubUrl(`https://api.example.com/v1/${jwt}/items`)).toBe(
    `https://api.example.com/v1/${REDACTED}/items`,
  );
  expect(scrubUrl("https://files.example.com/d/Xk29fLm0qRt7vBn3Wz8Yc1Hd")).toBe(
    `https://files.example.com/d/${REDACTED}`,
  );
});

test("scrubUrl keeps UUID and slug path segments and ordinary query parameters", () => {
  const uuid = "https://app.example.com/boards/123e4567-e89b-12d3-a456-426614174000";
  const slug = "https://blog.example.com/posts/my-very-long-article-title-here";
  const numberedSlug = "https://blog.example.com/posts/how-to-install-2026-the-extension";
  const search = "https://www.google.com/search?q=flights&page=2";
  expect(scrubUrl(uuid)).toBe(uuid);
  expect(scrubUrl(slug)).toBe(slug);
  expect(scrubUrl(numberedSlug)).toBe(numberedSlug);
  expect(scrubUrl(search)).toBe(search);
});

test("scrubUrl redacts the password in userinfo and keeps a bare username", () => {
  expect(scrubUrl("https://user:p4ssw0rd-long@api.example.com/v1")).toBe(
    `https://user:${REDACTED}@api.example.com/v1`,
  );
  expect(scrubUrl("https://user@example.com/")).toBe("https://user@example.com/");
});

test("scrubUrl redacts secret-named fragment parameters, such as an implicit OAuth callback", () => {
  expect(
    scrubUrl("https://app.example.com/cb#access_token=abcDEF123ghiJKL456mnoPQR&token_type=bearer"),
  ).toBe(`https://app.example.com/cb#access_token=${REDACTED}&token_type=bearer`);
});

test("scrubUrl falls back to scrubSecrets when the URL does not parse", () => {
  expect(scrubUrl("/relative/path?token=abcdefgh")).toBe(`/relative/path?token=${REDACTED}`);
});

test("scrubUrl redacts a 40-character hex path segment", () => {
  expect(scrubUrl("https://example.com/downloads/0123456789abcdef0123456789abcdef01234567")).toBe(
    `https://example.com/downloads/${REDACTED}`,
  );
});

test("scrubUrl redacts OAuth values in a hash route's query", () => {
  expect(
    scrubUrl("https://app.example.com/#/auth/callback?code=0a1b2c3d4e5f6a7b8c9d&state=x"),
  ).toBe(`https://app.example.com/#/auth/callback?code=${REDACTED}&state=${REDACTED}`);
  // A route whose query is not secret stays readable, and so does a route without a query.
  expect(scrubUrl("https://app.example.com/#/settings/profile?tab=general")).toBe(
    "https://app.example.com/#/settings/profile?tab=general",
  );
  expect(scrubUrl("https://app.example.com/#/settings/profile")).toBe(
    "https://app.example.com/#/settings/profile",
  );
});

test("scrubUrl matches parameter names whatever their case, separators or spelling", () => {
  const url =
    "https://app.example.com/cb?accessToken=v1&refreshToken=v2&clientSecret=v3&idToken=v4&sessionToken=v5&ACCESS_TOKEN=v6&api-key=v7";
  expect(scrubUrl(url)).toBe(
    `https://app.example.com/cb?accessToken=${REDACTED}&refreshToken=${REDACTED}&clientSecret=${REDACTED}&idToken=${REDACTED}&sessionToken=${REDACTED}&ACCESS_TOKEN=${REDACTED}&api-key=${REDACTED}`,
  );
  // `t` is too common a name to be a secret, and `tokenCount` is not `token`.
  expect(scrubUrl("https://app.example.com/cb?t=v1&tokenCount=5")).toBe(
    "https://app.example.com/cb?t=v1&tokenCount=5",
  );
});

test("scrubUrl redacts the added OAuth, SAML, session and credential names", () => {
  const names = [
    "auth",
    "oauth_token",
    "oauth_verifier",
    "code_verifier",
    "hash",
    "hmac",
    "credential",
    "credentials",
    "SAMLResponse",
    "SAMLRequest",
    "RelayState",
    "JSESSIONID",
    "PHPSESSID",
    "sessionid",
    "apikey",
    "authorization",
  ];
  const query = names.map((name, index) => `${name}=v${index}`).join("&");
  expect(scrubUrl(`https://app.example.com/cb?${query}`)).toBe(
    `https://app.example.com/cb?${names.map((name) => `${name}=${REDACTED}`).join("&")}`,
  );
});

describe("scrubUrl nested URLs", () => {
  const ENCODED_REDACTED = encodeURIComponent(REDACTED);

  test("scrubs a URL nested in a redirect parameter and keeps it encoded", () => {
    expect(
      scrubUrl(
        "https://app.example.com/login?redirect_uri=https%3A%2F%2Fapp%2Fcb%3Ftoken%3DshortSECRET1",
      ),
    ).toBe(
      `https://app.example.com/login?redirect_uri=https%3A%2F%2Fapp%2Fcb%3Ftoken%3D${ENCODED_REDACTED}`,
    );
  });

  test("scrubs a nested URL's secret query under a continue parameter", () => {
    expect(
      scrubUrl(
        "https://app.example.com/login?continue=https%3A%2F%2Fexample.com%2Fdone%3Faccess_token%3Dabc",
      ),
    ).toBe(
      `https://app.example.com/login?continue=https%3A%2F%2Fexample.com%2Fdone%3Faccess_token%3D${ENCODED_REDACTED}`,
    );
  });

  test("keeps a nested URL without secrets exactly as it was written", () => {
    const url = "https://app.example.com/login?next=https%3A%2F%2Fexample.com%2Fdone%3Fpage%3D2";
    expect(scrubUrl(url)).toBe(url);
  });

  test("scrubs three levels of nesting and redacts a deeper URL whole", () => {
    const wrap = (url: string) => `https://wrap.example.com/?next=${encodeURIComponent(url)}`;
    const threeLevels = wrap(wrap(wrap("https://example.com/done?token=DEEPSECRET3")));
    expect(scrubUrl(threeLevels)).not.toContain("DEEPSECRET3");
    // The marker is encoded once per level it sits under, so only its text is checked here.
    expect(scrubUrl(threeLevels)).toContain("redacted");

    const fourLevels = wrap(wrap(wrap(wrap("https://example.com/done?token=DEEPSECRET4"))));
    expect(scrubUrl(fourLevels)).not.toContain("DEEPSECRET4");
    expect(scrubUrl(fourLevels)).toContain("redacted");
  });
});

test("scrubUrl checks matrix parameters after a path segment's semicolon", () => {
  expect(
    scrubUrl("https://app.example.com/login;jsessionid=0123456789ABCDEF0123456789ABCDEF"),
  ).toBe(`https://app.example.com/login;jsessionid=${REDACTED}`);
  // A bare matrix value that is a token is redacted, and ordinary matrix parameters stay.
  expect(scrubUrl("https://app.example.com/items;0123456789ABCDEF0123456789ABCDEF")).toBe(
    `https://app.example.com/items;${REDACTED}`,
  );
  expect(scrubUrl("https://app.example.com/reports;year=2026;sort=name/list")).toBe(
    "https://app.example.com/reports;year=2026;sort=name/list",
  );
});

test("scrubUrl redacts lower-case base36 tokens of two character classes", () => {
  expect(scrubUrl("https://app.example.com/reset/k8s9d7f6g5h4j3k2l1m0n9b8v7c6x5z4")).toBe(
    `https://app.example.com/reset/${REDACTED}`,
  );
  // A run whose digits are a fifth to four fifths of it is a token even with one switch.
  expect(scrubUrl("https://app.example.com/x/abcdefghijklmnop12345678")).toBe(
    `https://app.example.com/x/${REDACTED}`,
  );
});

test("scrubUrl keeps long words with a few digits and hyphenated slugs readable", () => {
  const word = "https://docs.example.com/guides/installation2026extensionguide";
  const slug = "https://docs.example.com/guides/install-the-extension-in-2026-step-by-step";
  expect(scrubUrl(word)).toBe(word);
  expect(scrubUrl(slug)).toBe(slug);
});

test("scrubUrl keeps a content-hashed build asset's final segment readable", () => {
  for (const asset of [
    "_app-3f2a1b0c9d8e7f6a.js",
    "main.3f2a1b0c.css",
    "chunk-ABCD1234efgh5678.mjs",
  ]) {
    expect(scrubUrl(`https://app.example.com/_next/static/${asset}`)).toBe(
      `https://app.example.com/_next/static/${asset}`,
    );
  }
  // The extension must be a listed one, the hash must mix letters and digits, and the asset
  // must be the final segment. A secret-named query still redacts on an asset.
  expect(scrubUrl("https://app.example.com/_app-3f2a1b0c9d8e7f6a.txt")).toBe(
    `https://app.example.com/${REDACTED}`,
  );
  // Without a digit the name is not a bundler hash, so the segment is judged as any other.
  expect(scrubUrl("https://app.example.com/assets/vendor-abcdefghIJKLMNOP.js")).toBe(
    `https://app.example.com/assets/${REDACTED}`,
  );
  expect(scrubUrl("https://app.example.com/main.3f2a1b0c.css?token=abcdefgh")).toBe(
    `https://app.example.com/main.3f2a1b0c.css?token=${REDACTED}`,
  );
});

test("scrubUrl leaves a short path code readable, as documented", () => {
  // Under 24 characters a code cannot be told apart from a word by its shape.
  expect(scrubUrl("https://app.example.com/r/Xk29fLm0")).toBe("https://app.example.com/r/Xk29fLm0");
});

describe("lineScrubber", () => {
  test("drops a private key block that arrives one line at a time", () => {
    const scrub = lineScrubber();
    const lines = [
      "starting",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
      "-----END OPENSSH PRIVATE KEY-----",
      "--token-count 5",
      "-----BEGIN CERTIFICATE-----",
    ];
    expect(lines.map(scrub)).toEqual([
      "starting",
      "[redacted]",
      undefined,
      undefined,
      "--token-count 5",
      "-----BEGIN CERTIFICATE-----",
    ]);
  });
});
