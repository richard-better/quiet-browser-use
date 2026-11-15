import { describe, expect, test } from "bun:test";
import {
  emailDisplayNameSchema,
  emailMailboxIdentity,
  formatEmailMailbox,
  emailMailboxSchema,
  parseEmailMailbox,
  safeParseEmailMailbox,
} from "./email-mailbox";

describe("email mailboxes", () => {
  test("read a bare address or one with a display name, quoted names with commas included", () => {
    expect(parseEmailMailbox("accounts@junipercourt.com")).toEqual({
      address: "accounts@junipercourt.com",
    });
    expect(parseEmailMailbox("Juniper Court <accounts@junipercourt.com>")).toEqual({
      name: "Juniper Court",
      address: "accounts@junipercourt.com",
    });
    expect(parseEmailMailbox('"Court, Juniper" <accounts@junipercourt.com>')).toEqual({
      name: "Court, Juniper",
      address: "accounts@junipercourt.com",
    });
    expect(parseEmailMailbox('"Ann \\"Nan\\" Lee" <ann@example.com>')).toEqual({
      name: 'Ann "Nan" Lee',
      address: "ann@example.com",
    });
    expect(parseEmailMailbox("Jürgen Müller <j@example.de>")).toEqual({
      name: "Jürgen Müller",
      address: "j@example.de",
    });
    // A name is checked in its compatibility form but kept as written.
    expect(parseEmailMailbox("\uFF2A\uFF35\uFF2E\uFF29\uFF30\uFF25\uFF32 <a@example.jp>")).toEqual({
      name: "\uFF2A\uFF35\uFF2E\uFF29\uFF30\uFF25\uFF32",
      address: "a@example.jp",
    });
    expect(parseEmailMailbox("  <accounts@junipercourt.com> ")).toEqual({
      address: "accounts@junipercourt.com",
    });
  });

  test("give one identity to every spelling of an address", () => {
    const spellings = [
      "accounts@junipercourt.com",
      "Juniper Court <Accounts@JuniperCourt.com>",
      '"J. Court" <ACCOUNTS@junipercourt.com>',
    ];
    expect(
      new Set(spellings.map((value) => emailMailboxIdentity(parseEmailMailbox(value)))),
    ).toEqual(new Set(["accounts@junipercourt.com"]));
  });

  test("refuse what the lenient parser would repair or reinterpret, saying why", () => {
    const refused: [string, string][] = [
      ["", "empty"],
      ["a@example.com, b@example.com", "its own entry"],
      ["Team: a@example.com, b@example.com;", "groups"],
      ["a@example.com b@example.com", "Name <name@example.com>"],
      ["Name <a@example.com> trailing", "Name <name@example.com>"],
      ["Name <a@example.com", "Name <name@example.com>"],
      ["Name <a@example.com><b@example.com>", "Name <name@example.com>"],
      ["Name a@example.com", "Name <name@example.com>"],
      ["a@example.com (Comment)", "Name <name@example.com>"],
      ["Juniper Court", "expected an address"],
      ["Juniper <not-an-address>", "expected an address"],
      ['"ceo@bank.example" <x@evil.example>', "may not contain an address"],
      // Characters that compatibility-normalise to "@", "<" or ">" read the same on a card.
      ['"ceo\uFF20bank.example" <x@evil.example>', "may not contain an address"],
      ['"ceo\uFE6Bbank.example" <x@evil.example>', "may not contain an address"],
      ['"Bank \uFF1Cceo\uFF1E" <x@evil.example>', '"<" or ">"'],
      ['"Bank \uFE64ceo\uFE65" <x@evil.example>', '"<" or ">"'],
      ["Name\r\nBcc: x@evil.example <a@example.com>", "line break"],
      ["=?UTF-8?B?SnVuaXBlcg==?= <a@example.com>", "MIME-encoded"],
      ["Juni‮per <a@example.com>", "text direction"],
      [`${"n".repeat(201)} <a@example.com>`, "over 200 characters"],
    ];
    for (const [value, reason] of refused) {
      expect(() => parseEmailMailbox(value)).toThrow(reason);
      expect(safeParseEmailMailbox(value)).toBeUndefined();
      expect(emailMailboxSchema.safeParse(value).success).toBe(false);
    }
  });

  test("keep the value as written when the schema accepts it", () => {
    expect(emailMailboxSchema.parse("Juniper Court <accounts@junipercourt.com>")).toBe(
      "Juniper Court <accounts@junipercourt.com>",
    );
  });
});

describe("sender display names", () => {
  test("refuse an owner's name by the recipients' rules, NFKC at-signs included", () => {
    expect(emailDisplayNameSchema.parse("  Nora Walsh ")).toBe("Nora Walsh");
    const refused: [string, string][] = [
      ["", "Too small"],
      ["nora@tallorderbuilds.com", "may not contain an address"],
      ["nora＠tallorderbuilds.com", "may not contain an address"],
      ["nora﹫tallorderbuilds.com", "may not contain an address"],
      ["Nora ＜boss＞", '"<" or ">"'],
      ["Nora\r\nBcc: x@evil.example", "line break"],
      ["=?UTF-8?B?Tm9yYQ==?=", "MIME-encoded"],
      ["No‮ra", "text direction"],
      ["n".repeat(201), "over 200 characters"],
    ];
    for (const [name, reason] of refused)
      expect(emailDisplayNameSchema.safeParse(name).error?.issues[0]?.message).toContain(reason);
  });

  test("write a mailbox that reads back as the same name and address", () => {
    const address = "nora@tallorderbuilds.com";
    expect(formatEmailMailbox({ address })).toBe(address);
    expect(formatEmailMailbox({ name: "Nora Walsh", address })).toBe(`Nora Walsh <${address}>`);
    expect(formatEmailMailbox({ name: "Walsh, Nora", address })).toBe(`"Walsh, Nora" <${address}>`);
    for (const name of ["Nora Walsh", "Walsh, Nora", "Nora W.", 'Nora "N" Walsh', "Nóra \\ Walsh"])
      expect(parseEmailMailbox(formatEmailMailbox({ name, address }))).toEqual({ name, address });
  });
});
