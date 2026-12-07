import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { z } from "zod";
import { scrubSecrets, scrubUrl } from "./default";

// The marker shows in transcripts and logs, so the tests pin its text.
const REDACTED = "[redacted]";

test("redacts provider keys, bearer values and secret parameters", () => {
  const text = [
    "OpenAI said: invalid key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
    "GitHub: bad credentials for ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
    "authorization: Bearer ya29.a0AfH6SMB-example-token_value",
    "GET /v1/items?api_key=abcd1234efgh&page=2 failed",
    'body {"token":"tok_secret_value_9","name":"ok"}',
    "jwt eyJhbGciOiJub25lIn0.eyJqdGkiOiJhYmMifQ.c2lnbmF0dXJl_padding",
    "slack xoxb-1234567890-abcdefghij",
    // Split so GitHub secret scanning does not flag the fake key in this public repository.
    `aws AKIAIOSFODNN7EXAMPLE and google ${"AIza"}SyA1234567890abcdefghijklmnopqrstuv`,
  ].join("\n");
  const scrubbed = scrubSecrets(text);
  assert.doesNotMatch(scrubbed, /sk-proj|ghp_|ya29|abcd1234efgh|tok_secret|eyJ|xoxb-|AKIA|AIza/u);
  assert.ok(scrubbed.includes(`Bearer ${REDACTED}`));
  assert.ok(scrubbed.includes(`api_key=${REDACTED}&page=2`));
  assert.ok(scrubbed.includes(`"token":"${REDACTED}"`));
  assert.ok(scrubbed.includes('"name":"ok"'));
});

test("leaves ordinary text, short values and prose keys alone", () => {
  const text =
    "The key to the cellar is under the mat; token count 42; sk-ip this one; keyboard=on";
  assert.equal(scrubSecrets(text), text);
});

test("redacts the password of a URL's userinfo and keeps the rest of the URL readable", () => {
  const token = "a".repeat(64);
  assert.equal(
    scrubSecrets(`HTTPS_PROXY=http://fixture:${token}@personal-data:8091/`),
    `HTTPS_PROXY=http://fixture:${REDACTED}@personal-data:8091/`,
  );
  assert.equal(
    scrubSecrets(`could not reach https://user:p4ssw0rd-long@api.example.com/v1`),
    `could not reach https://user:${REDACTED}@api.example.com/v1`,
  );
  // A URL without userinfo keeps its port, and a path with an @ is not userinfo.
  assert.equal(scrubSecrets("http://personal-data:8091/x"), "http://personal-data:8091/x");
  assert.equal(scrubSecrets("https://example.com/users/a@b"), "https://example.com/users/a@b");
});

test("redacts userinfo of a URL whose scheme follows a digit, dash, dot or punctuation", () => {
  // The scheme may start with a digit, dash or dot: the lookbehind must not drop these.
  assert.equal(scrubSecrets("1.http://u:secret@h"), `1.http://u:${REDACTED}@h`);
  assert.equal(scrubSecrets("--http://u:secret@h"), `--http://u:${REDACTED}@h`);
  assert.equal(scrubSecrets("9https://u:s@h"), `9https://u:${REDACTED}@h`);
  assert.equal(scrubSecrets("HTTPS_PROXY=http://u:secret@h"), `HTTPS_PROXY=http://u:${REDACTED}@h`);
  assert.equal(scrubSecrets("(http://u:secret@h)"), `(http://u:${REDACTED}@h)`);
  assert.equal(scrubSecrets('"http://u:secret@h"'), `"http://u:${REDACTED}@h"`);
});

test("scrubs a long run without a URL in linear time", () => {
  // Each start position used to rescan the whole run: 200,000 characters took about 6 s.
  const run = "a".repeat(200_000);
  const started = performance.now();
  assert.equal(
    scrubSecrets(`${run} https://user:p4ssw0rd-long@api.example.com/`),
    `${run} https://user:${REDACTED}@api.example.com/`,
  );
  assert.ok(performance.now() - started < 1_000);
});

test("redacts a 32-byte hex token shape wherever it appears", () => {
  const token = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
  assert.equal(
    scrubSecrets(`proxy refused token ${token} for site:fixture`),
    `proxy refused token ${REDACTED} for site:fixture`,
  );
  // Shorter hex runs and identifiers that merely contain hex are left alone.
  assert.equal(
    scrubSecrets("commit 0f1e2d3c4b5a69788796a5b4c3d2e1f0 is fine"),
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

  assert.equal(scrubSecrets(`before\n${privateKey}\nafter`), `before\n${REDACTED}\nafter`);
  assert.equal(scrubSecrets(`before\n${opensshKey}\nafter`), `before\n${REDACTED}\nafter`);
  // A CERTIFICATE or PUBLIC KEY block is public material, not a credential: it survives so a
  // TLS or SSH debugging session still has something to read.
  assert.equal(scrubSecrets(certificate), certificate);
  assert.equal(scrubSecrets(publicKey), publicKey);

  // Two private keys in the same text each redact on their own; the match does not span from
  // the first BEGIN to the second END.
  const two = `${privateKey}\nkept between\n${privateKey}`;
  assert.equal(scrubSecrets(two), `${REDACTED}\nkept between\n${REDACTED}`);
});

test("redacts a PEM private key embedded in a JSON.stringify'd payload and keeps it valid JSON", () => {
  const privateKey = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n-----END PRIVATE KEY-----";
  const payload = JSON.stringify({ output: `key rotated: ${privateKey}`, ok: true });
  const scrubbed = scrubSecrets(payload);
  assert.ok(!scrubbed.includes("MIIEvQIBADANBgkq"));
  assert.ok(scrubbed.includes(REDACTED));
  assert.doesNotThrow(() => JSON.parse(scrubbed));
  assert.deepEqual(JSON.parse(scrubbed), { output: `key rotated: ${REDACTED}`, ok: true });
});

test("redacts command-line secret flags and leaves lookalike flags and short -p alone", () => {
  assert.equal(scrubSecrets("run with --token abc123secret"), `run with --token ${REDACTED}`);
  assert.equal(scrubSecrets("run with --password=abc123secret"), `run with --password=${REDACTED}`);
  assert.equal(
    scrubSecrets("mysqldump --user root --password=hunter2secret db"),
    `mysqldump --user root --password=${REDACTED} db`,
  );
  assert.equal(
    scrubSecrets("curl --header X --client-secret abcdefgh12345"),
    `curl --header X --client-secret ${REDACTED}`,
  );
  // A flag with the secret name as a prefix of a different, longer flag is not the same flag.
  assert.equal(
    scrubSecrets("report --token-count 5 --tokens-remaining 12"),
    "report --token-count 5 --tokens-remaining 12",
  );
  // A boolean secret flag immediately followed by another flag does not swallow it as a value.
  assert.equal(scrubSecrets("tool --password --verbose"), "tool --password --verbose");
  // -p is skipped entirely: it means port, parents, pretty or prefix often enough elsewhere
  // (tar, mkdir, curl, docker) that redacting it would corrupt more ordinary output than the
  // mysql-style `-p<password>` case it would occasionally catch.
  assert.equal(
    scrubSecrets("mysql -psupersecretpassword -u root"),
    "mysql -psupersecretpassword -u root",
  );
  assert.equal(scrubSecrets("curl -p 8080 --parallel"), "curl -p 8080 --parallel");
});

test("redacts secret-named JSON/YAML keys beyond the key=value shape, and leaves lookalikes", () => {
  assert.equal(
    scrubSecrets('{"client_secret": "abcdefghijklmno"}'),
    `{"client_secret": "${REDACTED}"}`,
  );
  assert.equal(
    scrubSecrets('{"private_key": "-----not-a-pem-shape-abcdefgh"}'),
    `{"private_key": "${REDACTED}"}`,
  );
  assert.equal(scrubSecrets("private_key: abcdefghijklmnopqrstuvwx"), `private_key: ${REDACTED}`);
  assert.equal(scrubSecrets('{"secret_key": "abcdefghijklmno"}'), `{"secret_key": "${REDACTED}"}`);
  // Ordinary keys that merely contain a secret-sounding substring survive: the separator must
  // sit directly after the full key name, not partway through a longer identifier.
  assert.equal(scrubSecrets('{"token_count": 5}'), '{"token_count": 5}');
  assert.equal(scrubSecrets('{"secretary": "Ann"}'), '{"secretary": "Ann"}');
  assert.equal(
    scrubSecrets('{"password_policy": "min 8 chars, 1 number"}'),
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
  assert.ok(!scrubbed.includes("abcdefghijklmnopqrstuvwxyz"));
  assert.doesNotThrow(() => JSON.parse(scrubbed));
  const outer = z.object({ output: z.string() }).parse(JSON.parse(scrubbed));
  assert.deepEqual(JSON.parse(outer.output), { client_secret: REDACTED, ok: true });
});

test("scrubUrl redacts an OAuth callback's code and state", () => {
  assert.equal(
    scrubUrl("https://app.example.com/callback?code=4/0AfJohXnA1bCdEfGhIjKlMnOp&state=xyz123"),
    `https://app.example.com/callback?code=${REDACTED}&state=${REDACTED}`,
  );
});

test("scrubUrl redacts JWT and long mixed-case path segments", () => {
  const jwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  assert.equal(
    scrubUrl(`https://api.example.com/v1/${jwt}/items`),
    `https://api.example.com/v1/${REDACTED}/items`,
  );
  assert.equal(
    scrubUrl("https://files.example.com/d/Xk29fLm0qRt7vBn3Wz8Yc1Hd"),
    `https://files.example.com/d/${REDACTED}`,
  );
});

test("scrubUrl keeps UUID and slug path segments and ordinary query parameters", () => {
  const uuid = "https://app.example.com/boards/123e4567-e89b-12d3-a456-426614174000";
  const slug = "https://blog.example.com/posts/my-very-long-article-title-here";
  const numberedSlug = "https://blog.example.com/posts/how-to-install-2026-the-extension";
  const search = "https://www.google.com/search?q=flights&page=2";
  assert.equal(scrubUrl(uuid), uuid);
  assert.equal(scrubUrl(slug), slug);
  assert.equal(scrubUrl(numberedSlug), numberedSlug);
  assert.equal(scrubUrl(search), search);
});

test("scrubUrl redacts the password in userinfo and keeps a bare username", () => {
  assert.equal(
    scrubUrl("https://user:p4ssw0rd-long@api.example.com/v1"),
    `https://user:${REDACTED}@api.example.com/v1`,
  );
  assert.equal(scrubUrl("https://user@example.com/"), "https://user@example.com/");
});

test("scrubUrl redacts secret-named fragment parameters, such as an implicit OAuth callback", () => {
  assert.equal(
    scrubUrl("https://app.example.com/cb#access_token=abcDEF123ghiJKL456mnoPQR&token_type=bearer"),
    `https://app.example.com/cb#access_token=${REDACTED}&token_type=bearer`,
  );
});

test("scrubUrl falls back to scrubSecrets when the URL does not parse", () => {
  assert.equal(scrubUrl("/relative/path?token=abcdefgh"), `/relative/path?token=${REDACTED}`);
});

test("scrubUrl redacts a 40-character hex path segment", () => {
  assert.equal(
    scrubUrl("https://example.com/downloads/0123456789abcdef0123456789abcdef01234567"),
    `https://example.com/downloads/${REDACTED}`,
  );
});

test("scrubUrl redacts OAuth values in a hash route's query", () => {
  assert.equal(
    scrubUrl("https://app.example.com/#/auth/callback?code=0a1b2c3d4e5f6a7b8c9d&state=x"),
    `https://app.example.com/#/auth/callback?code=${REDACTED}&state=${REDACTED}`,
  );
  // A route whose query is not secret stays readable, and so does a route without a query.
  assert.equal(
    scrubUrl("https://app.example.com/#/settings/profile?tab=general"),
    "https://app.example.com/#/settings/profile?tab=general",
  );
  assert.equal(
    scrubUrl("https://app.example.com/#/settings/profile"),
    "https://app.example.com/#/settings/profile",
  );
});

test("scrubUrl matches parameter names whatever their case, separators or spelling", () => {
  const url =
    "https://app.example.com/cb?accessToken=v1&refreshToken=v2&clientSecret=v3&idToken=v4&sessionToken=v5&ACCESS_TOKEN=v6&api-key=v7";
  assert.equal(
    scrubUrl(url),
    `https://app.example.com/cb?accessToken=${REDACTED}&refreshToken=${REDACTED}&clientSecret=${REDACTED}&idToken=${REDACTED}&sessionToken=${REDACTED}&ACCESS_TOKEN=${REDACTED}&api-key=${REDACTED}`,
  );
  // `t` is too common a name to be a secret, and `tokenCount` is not `token`.
  assert.equal(
    scrubUrl("https://app.example.com/cb?t=v1&tokenCount=5"),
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
  assert.equal(
    scrubUrl(`https://app.example.com/cb?${query}`),
    `https://app.example.com/cb?${names.map((name) => `${name}=${REDACTED}`).join("&")}`,
  );
});

describe("scrubUrl nested URLs", () => {
  const ENCODED_REDACTED = encodeURIComponent(REDACTED);

  test("scrubs a URL nested in a redirect parameter and keeps it encoded", () => {
    assert.equal(
      scrubUrl(
        "https://app.example.com/login?redirect_uri=https%3A%2F%2Fapp%2Fcb%3Ftoken%3DshortSECRET1",
      ),
      `https://app.example.com/login?redirect_uri=https%3A%2F%2Fapp%2Fcb%3Ftoken%3D${ENCODED_REDACTED}`,
    );
  });

  test("scrubs a nested URL's secret query under a continue parameter", () => {
    assert.equal(
      scrubUrl(
        "https://app.example.com/login?continue=https%3A%2F%2Fexample.com%2Fdone%3Faccess_token%3Dabc",
      ),
      `https://app.example.com/login?continue=https%3A%2F%2Fexample.com%2Fdone%3Faccess_token%3D${ENCODED_REDACTED}`,
    );
  });

  test("keeps a nested URL without secrets exactly as it was written", () => {
    const url = "https://app.example.com/login?next=https%3A%2F%2Fexample.com%2Fdone%3Fpage%3D2";
    assert.equal(scrubUrl(url), url);
  });

  test("scrubs three levels of nesting and redacts a deeper URL whole", () => {
    const wrap = (url: string) => `https://wrap.example.com/?next=${encodeURIComponent(url)}`;
    const threeLevels = wrap(wrap(wrap("https://example.com/done?token=DEEPSECRET3")));
    assert.ok(!scrubUrl(threeLevels).includes("DEEPSECRET3"));
    // The marker is encoded once per level it sits under, so only its text is checked here.
    assert.ok(scrubUrl(threeLevels).includes("redacted"));

    const fourLevels = wrap(wrap(wrap(wrap("https://example.com/done?token=DEEPSECRET4"))));
    assert.ok(!scrubUrl(fourLevels).includes("DEEPSECRET4"));
    assert.ok(scrubUrl(fourLevels).includes("redacted"));
  });
});

test("scrubUrl checks matrix parameters after a path segment's semicolon", () => {
  assert.equal(
    scrubUrl("https://app.example.com/login;jsessionid=0123456789ABCDEF0123456789ABCDEF"),
    `https://app.example.com/login;jsessionid=${REDACTED}`,
  );
  // A bare matrix value that is a token is redacted, and ordinary matrix parameters stay.
  assert.equal(
    scrubUrl("https://app.example.com/items;0123456789ABCDEF0123456789ABCDEF"),
    `https://app.example.com/items;${REDACTED}`,
  );
  assert.equal(
    scrubUrl("https://app.example.com/reports;year=2026;sort=name/list"),
    "https://app.example.com/reports;year=2026;sort=name/list",
  );
});

test("scrubUrl redacts lower-case base36 tokens of two character classes", () => {
  assert.equal(
    scrubUrl("https://app.example.com/reset/k8s9d7f6g5h4j3k2l1m0n9b8v7c6x5z4"),
    `https://app.example.com/reset/${REDACTED}`,
  );
  // A run whose digits are a fifth to four fifths of it is a token even with one switch.
  assert.equal(
    scrubUrl("https://app.example.com/x/abcdefghijklmnop12345678"),
    `https://app.example.com/x/${REDACTED}`,
  );
});

test("scrubUrl keeps long words with a few digits and hyphenated slugs readable", () => {
  const word = "https://docs.example.com/guides/installation2026extensionguide";
  const slug = "https://docs.example.com/guides/install-the-extension-in-2026-step-by-step";
  assert.equal(scrubUrl(word), word);
  assert.equal(scrubUrl(slug), slug);
});

test("scrubUrl keeps a content-hashed build asset's final segment readable", () => {
  for (const asset of [
    "_app-3f2a1b0c9d8e7f6a.js",
    "main.3f2a1b0c.css",
    "chunk-ABCD1234efgh5678.mjs",
  ]) {
    assert.equal(
      scrubUrl(`https://app.example.com/_next/static/${asset}`),
      `https://app.example.com/_next/static/${asset}`,
    );
  }
  // The extension must be a listed one, the hash must mix letters and digits, and the asset
  // must be the final segment. A secret-named query still redacts on an asset.
  assert.equal(
    scrubUrl("https://app.example.com/_app-3f2a1b0c9d8e7f6a.txt"),
    `https://app.example.com/${REDACTED}`,
  );
  // Without a digit the name is not a bundler hash, so the segment is judged as any other.
  assert.equal(
    scrubUrl("https://app.example.com/assets/vendor-abcdefghIJKLMNOP.js"),
    `https://app.example.com/assets/${REDACTED}`,
  );
  assert.equal(
    scrubUrl("https://app.example.com/main.3f2a1b0c.css?token=abcdefgh"),
    `https://app.example.com/main.3f2a1b0c.css?token=${REDACTED}`,
  );
});

test("scrubUrl leaves a short path code readable, as documented", () => {
  // Under 24 characters a code cannot be told apart from a word by its shape.
  assert.equal(
    scrubUrl("https://app.example.com/r/Xk29fLm0"),
    "https://app.example.com/r/Xk29fLm0",
  );
});
