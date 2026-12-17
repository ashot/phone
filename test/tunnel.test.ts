import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// The slot lock lives under PHONE_HOME, which store.ts reads at import time.
const home = mkdtempSync(join(tmpdir(), "phone-tunnel-test-"));
process.env.PHONE_HOME = home;
let T: typeof import("../src/tunnel");
let C: typeof import("../src/config");
beforeAll(async () => {
  T = await import("../src/tunnel");
  C = await import("../src/config");
});

// A scripted edge: each IP answers from its own list, one code per round, repeating the last.
function edges(script: Record<string, string[]>) {
  const calls: Record<string, number> = {};
  return async (ip: string) => {
    const i = (calls[ip] = (calls[ip] ?? -1) + 1);
    const codes = script[ip];
    return codes[Math.min(i, codes.length - 1)];
  };
}

test("probe waits for 3 consecutive rounds of 200 on every edge, through flapping", async () => {
  const check = edges({
    a: ["530", "200", "200", "530", "200", "200", "200"],
    b: ["530", "530", "200", "200", "200", "200", "200"],
  });
  const r = await T.probeUntilReady(["a", "b"], check, { intervalMs: 0, timeoutMs: 5000 });
  expect(r.ok).toBe(true);
  // Round 3 is the first all-200 round, round 4 breaks it (a=530), rounds 5-7 make three in a row.
  expect(r.rounds.length).toBe(7);
});

test("one edge answering 200 is not ready", async () => {
  const r = await T.probeUntilReady(["a", "b"], edges({ a: ["200"], b: ["530"] }), { intervalMs: 5, timeoutMs: 80 });
  expect(r.ok).toBe(false);
  expect(r.rounds.at(-1)!.codes).toEqual({ a: "200", b: "530" });
});

test("probe stops early when told to, and a throwing check counts as 000", async () => {
  let n = 0;
  const r = await T.probeUntilReady(["a"], async () => { throw new Error("boom"); }, { intervalMs: 0, timeoutMs: 5000, stop: () => ++n > 2 });
  expect(r.ok).toBe(false);
  expect(r.rounds.map((x) => x.codes.a)).toEqual(["000", "000"]);
});

test("summarizeRounds collapses repeats so a failed call's log stays short", () => {
  const rounds = [
    { at: 0, codes: { a: "530", b: "530" } },
    { at: 500, codes: { a: "530", b: "530" } },
    { at: 1000, codes: { a: "200", b: "530" } },
  ];
  expect(T.summarizeRounds(rounds)).toBe("0.0s a=530 b=530 x2\n1.0s a=200 b=530");
});

test("tunnelConfig validates the config entry", () => {
  const good = { name: "phone-cli", id: "207f7cb6-f71c-435f-bf2d-7206dd787f55", hostname: "https://phone.example.com/", credentials: "/x.json" };
  expect(C.tunnelConfig({})).toBeUndefined();
  expect(C.tunnelConfig({ tunnel: good })!.hostname).toBe("phone.example.com");
  expect(() => C.tunnelConfig({ tunnel: { ...good, id: "phone-cli" } })).toThrow("not a tunnel UUID");
  expect(() => C.tunnelConfig({ tunnel: { name: "x" } as any })).toThrow("missing id, hostname, credentials");
});

test("named-tunnel slot: one call at a time, reclaimed from a dead owner", () => {
  const t = { name: "slot-test", id: "00000000-0000-0000-0000-000000000000", hostname: "h", credentials: "c" };
  const lock = join(home, "tunnel-slot-test.lock");
  expect(T.takeSlot(t)).toBe(true);
  // Another live process holds it: this test runner's parent stands in for a second daemon.
  writeFileSync(lock, JSON.stringify({ pid: process.ppid }));
  expect(T.takeSlot(t)).toBe(false);
  // Its owner died: the slot is free again.
  writeFileSync(lock, JSON.stringify({ pid: 999999 }));
  expect(T.takeSlot(t)).toBe(true);
  expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(process.pid);
  T.releaseSlot(t);
  expect(existsSync(lock)).toBe(false);
});
