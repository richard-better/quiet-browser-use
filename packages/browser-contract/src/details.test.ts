import { expect, test } from "bun:test";
import { browserDetailsOf, browserDetailsSchema } from "./details";

const milestone = {
  artifactId: "5f1c1b8e-3d2a-4f5b-9c7e-2a1b3c4d5e6f",
  tab: "tab-1",
  title: "Invoices",
  url: "https://example.com/invoices",
  capturedAt: 1_700_000_000_000,
};
const recording = {
  id: "0b9c3d1e-6a7f-4c2b-8e5d-1f2a3b4c5d6e",
  name: "browser-recording-tab-1-2026.mp4",
  size: 4096,
  mediaType: "video/mp4",
  evidence: "recording" as const,
};
const networkLog = {
  id: "7e8f9a0b-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
  name: "browser-network-tab-1-2026.har",
  size: 512,
  mediaType: "application/json",
  evidence: "network-log" as const,
};

test("a download with an MP4 type but no evidence tag is not a recording", () => {
  const download = { ...recording, id: crypto.randomUUID(), evidence: undefined };
  expect(browserDetailsOf({ artifacts: [download] })).toBeUndefined();
});

test("the envelope picks the tagged recording and network log and carries the milestone", () => {
  const details = browserDetailsOf({
    milestone,
    artifacts: [networkLog, recording],
  });
  expect(details).toEqual({
    milestone,
    recording: {
      artifactId: recording.id,
      name: recording.name,
      mediaType: "video/mp4",
      size: recording.size,
    },
    networkLog: {
      artifactId: networkLog.id,
      name: networkLog.name,
      mediaType: "application/json",
      size: networkLog.size,
    },
  });
  expect(browserDetailsSchema.parse(details)).toEqual(details!);
});

test("an ordinary download next to a real recording never displaces it", () => {
  const download = {
    ...recording,
    id: crypto.randomUUID(),
    name: "report.mp4",
    evidence: undefined,
  };
  const details = browserDetailsOf({ artifacts: [download, recording] });
  expect(details?.recording?.artifactId).toBe(recording.id);
});

test("a result with nothing to show has no envelope", () => {
  expect(browserDetailsOf({})).toBeUndefined();
  expect(browserDetailsOf({ artifacts: [] })).toBeUndefined();
});

test("a tagged file whose type does not fit its slot is left out", () => {
  const wrongType = { ...networkLog, mediaType: "video/mp4" };
  expect(browserDetailsOf({ artifacts: [wrongType] })).toBeUndefined();
});

test("a recording with a type the envelope does not carry is left out", () => {
  const wrongType = { ...recording, mediaType: "video/quicktime" };
  expect(browserDetailsOf({ artifacts: [wrongType] })).toBeUndefined();
});

test("an over-size file is left out, and a long name is cut to the schema's limit", () => {
  const oversize = { ...recording, size: 25 * 1024 * 1024 + 1 };
  expect(browserDetailsOf({ artifacts: [oversize] })).toBeUndefined();
  const long = { ...networkLog, name: "n".repeat(400) };
  const details = browserDetailsOf({ artifacts: [long] });
  expect(details?.networkLog?.name.length).toBe(300);
});

test("the envelope schema refuses a recording with a non-video type", () => {
  expect(() =>
    browserDetailsSchema.parse({
      recording: {
        artifactId: recording.id,
        name: "x.har",
        mediaType: "application/json",
        size: 1,
      },
    }),
  ).toThrow();
});
