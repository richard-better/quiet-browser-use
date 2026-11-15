import { describe, expect, test } from "bun:test";
import { emailSenderName, emailSenderNamesInputSchema } from "./email";

describe("sender names", () => {
  const account = {
    sendingIdentities: ["*@tallorderbuilds.com", "nora@tallorderbuilds.com", "nora@gmail.com"],
    senderNames: [
      { identity: "nora@tallorderbuilds.com", name: "Nora Walsh", providerName: "Nora W." },
      { identity: "*@tallorderbuilds.com", providerName: "Tall Order Builds" },
    ],
  };

  test("name mail by its own identity before a wildcard, the owner's name before the provider's", () => {
    expect(emailSenderName(account, "nora@tallorderbuilds.com")).toBe("Nora Walsh");
    expect(emailSenderName(account, "Nora@TallOrderBuilds.com")).toBe("Nora Walsh");
    expect(emailSenderName(account, "billing@tallorderbuilds.com")).toBe("Tall Order Builds");
    expect(emailSenderName(account, "nora@gmail.com")).toBeUndefined();
    expect(emailSenderName(account, "nora@elsewhere.example")).toBeUndefined();
  });

  test("refuse two names for one identity however it is spelled", () => {
    expect(
      emailSenderNamesInputSchema.safeParse({
        senderNames: [
          { identity: "nora@tallorderbuilds.com", name: "Nora Walsh" },
          { identity: "Nora@TallOrderBuilds.com", name: "Nora" },
        ],
      }).success,
    ).toBe(false);
    expect(
      emailSenderNamesInputSchema.safeParse({
        senderNames: [{ identity: "nora@tallorderbuilds.com", name: "nora＠tallorderbuilds.com" }],
      }).success,
    ).toBe(false);
  });
});
