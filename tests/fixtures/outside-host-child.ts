// Run by tests/no-outside-hosts.test.ts as a `bun test` of its own, from the
// repository root, so the guard reaches it only through bunfig.toml's preload.
// Each "reaches" test swallows what its attempt threw, the way the code under
// test does, and must fail all the same. The names end in .example, which
// resolves nowhere (RFC 2606), should the guard ever be gone.
import { afterAll, expect, test } from "bun:test";
import { closeFR24Transport, fr24Fetch } from "../../src/api/fr24-browser-transport";

// After the last test there is no test left to blame: the run fails all the same.
afterAll(async () => {
  await fetch("https://late.example/teardown").catch(() => {});
});

test("reaches out by fetch and swallows the refusal", async () => {
  await fetch("https://vendor.example/lookup?flight=UA123").catch(() => {});
  expect(1).toBe(1);
});

test("stays on this machine", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("here") });
  try {
    expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe("here");
  } finally {
    server.stop(true);
  }
});

test("reaches out twice, once with a Request", async () => {
  try {
    await fetch(new Request("http://sheet.example/a"));
  } catch {}
  try {
    await fetch(new URL("https://airline.example/b"));
  } catch {}
});

test("runs after the others and is not blamed for them", () => {
  expect(1).toBe(1);
});

test("asks the plane lookup's own transport, as production launches it", async () => {
  // The transport opens the vendor's real address, so it is started only once
  // the guard has shown itself; without the guard this stops here.
  const refusal = await fetch("https://guard-check.example/").then(
    () => null,
    (err: Error) => err
  );
  if (refusal?.name !== "OutsideHostRefused") throw new Error("no guard: transport not started");
  try {
    await fr24Fetch("https://api.flightradar24.com/never-asked", 5_000).catch(() => {});
  } finally {
    await closeFR24Transport();
  }
}, 60_000);
