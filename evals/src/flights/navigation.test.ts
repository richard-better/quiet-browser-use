import { test, expect } from "bun:test";
import { navigationAllowed, flightPage } from "./navigation";

const start = "https://www.google.com/travel/flights?hl=en";
const sync = (dest: string) =>
  "https://www.google.com/sgsync?sg_fe=flights&url=" + encodeURIComponent(dest);
test("sync is a browser redirect only", () => {
  const url = sync(start);
  expect(navigationAllowed(url)).toBe(true);
  expect(flightPage(url)).toBe(false);
  expect(navigationAllowed(url.replace("sg_fe=flights", "sg_fe=other"))).toBe(false);
});
test("search stays in scope", () => {
  for (const url of [start, "https://www.google.com/travel/flights/search?tfs=x"]) {
    expect(navigationAllowed(url)).toBe(true);
    expect(navigationAllowed(sync(url))).toBe(true);
  }
});
test("out of scope navigation fails closed", () => {
  for (const url of [
    "https://www.google.com/travel/flights/booking",
    "https://partner.example",
    "https://accounts.google.com",
    "http://www.google.com/travel/flights",
    "https://www.google.com/travel/flights/../booking",
    "https://user@www.google.com/travel/flights",
    "javascript:alert(1)",
    "invalid",
    sync(start) + "&url=" + encodeURIComponent(start),
    sync(sync(start)),
  ]) {
    expect(navigationAllowed(url)).toBe(false);
    expect(navigationAllowed(sync(url))).toBe(false);
  }
});
