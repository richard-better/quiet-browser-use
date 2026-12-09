import { expect, test } from "bun:test";
import { approveOn, authorizedOrigin, FIXTURE_AUTHORIZATION, startPage } from "./quiet-agent";

const step = (url: string) => ({
  id: "call-1:0",
  url,
  title: "Form",
  action: 'click button "Submit"',
  pageText: "",
});

test("a Track-A task authorizes kept steps on its own fixture origin only", async () => {
  const task = `Submit the form.\nStart at http://127.0.0.1:61234. ${FIXTURE_AUTHORIZATION} Return only the requested JSON.`;
  const origin = authorizedOrigin(task);
  expect(origin).toBe("http://127.0.0.1:61234");
  const approve = approveOn(origin!);
  await approve(step("http://127.0.0.1:61234/detail"));
  await expect(approve(step("http://127.0.0.1:61235/"))).rejects.toThrow(
    /authorized form submissions/u,
  );
  await expect(approve(step("https://shop.example/checkout"))).rejects.toThrow(/Not approved/u);
});

test("a task without the owner's authorization, or one naming a live site, authorizes nothing", () => {
  expect(authorizedOrigin("Find the cheapest kettle. Start at https://shop.example/.")).toBe(
    undefined,
  );
  expect(
    authorizedOrigin(`Buy the kettle. Start at https://shop.example/. ${FIXTURE_AUTHORIZATION}`),
  ).toBe(undefined);
});

test("the page a task says to start at is opened for the agent, its sentence's full stop left off", () => {
  expect(
    startPage(
      "Find flights.\nStart at https://www.google.com/travel/flights?hl=en. Work in this browser.",
    ),
  ).toEqual({ url: "https://www.google.com/travel/flights?hl=en" });
  expect(startPage(`Submit.\nStart at http://127.0.0.1:61234. ${FIXTURE_AUTHORIZATION}`)).toEqual({
    url: "http://127.0.0.1:61234",
  });
  expect(startPage("Find the cheapest kettle.")).toBe(undefined);
});
