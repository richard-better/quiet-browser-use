import { expect, test } from "bun:test";
import { browserResultSchema } from "./result";

const artifact = {
  id: "5f1c1b8e-3d2a-4f5b-9c7e-2a1b3c4d5e6f",
  name: "browser-recording-tab.webm",
  size: 1024,
};

test("browser artifacts keep their media type through the result schema", () => {
  const parsed = browserResultSchema.parse({
    status: "failed",
    artifacts: [{ ...artifact, mediaType: "video/webm" }],
  });
  expect(parsed.artifacts?.[0]?.mediaType).toBe("video/webm");
});

test("a browser artifact without a media type stays valid", () => {
  const parsed = browserResultSchema.parse({ status: "succeeded", artifacts: [artifact] });
  expect(parsed.artifacts?.[0]?.mediaType).toBeUndefined();
});

test("an empty media type is refused", () => {
  expect(() =>
    browserResultSchema.parse({
      status: "failed",
      artifacts: [{ ...artifact, mediaType: "" }],
    }),
  ).toThrow();
});

test("an evidence tag survives the result schema and an unknown tag is refused", () => {
  const parsed = browserResultSchema.parse({
    status: "failed",
    artifacts: [{ ...artifact, mediaType: "video/mp4", evidence: "recording" }],
  });
  expect(parsed.artifacts?.[0]?.evidence).toBe("recording");
  expect(() =>
    browserResultSchema.parse({
      status: "failed",
      artifacts: [{ ...artifact, evidence: "download" }],
    }),
  ).toThrow();
});
