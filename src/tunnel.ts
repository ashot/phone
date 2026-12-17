// The public URL Twilio reaches the daemon on. A call prefers the account's named tunnel
// (stable hostname, ready in seconds) and falls back to an account-less quick tunnel
// (trycloudflare.com) when none is configured, another call holds it, or it fails to come up.
import { spawn, type ChildProcess } from "child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, statSync, unlinkSync, writeFileSync, writeSync } from "fs";
import { join } from "path";
import { PhoneError, type TunnelConfig } from "./config";
import { HOME } from "./store";

export type ProbeRound = { at: number; codes: Record<string, string> };
export type ProbeResult = { ok: boolean; ms: number; rounds: ProbeRound[] };

/**
 * Probe every edge IP each round until `need` consecutive rounds return 200 from all of them.
 * Cloudflare's edges disagree for a while after a tunnel registers (530 on one IP, 200 on the
 * other), and Twilio may land on either, so a single 200 is not ready.
 */
export async function probeUntilReady(
  ips: string[],
  check: (ip: string) => Promise<string>,
  {
    need = 3,
    timeoutMs = 90000,
    intervalMs = 500,
    onRound,
    stop,
  }: { need?: number; timeoutMs?: number; intervalMs?: number; onRound?: (r: ProbeRound) => void; stop?: () => boolean } = {},
): Promise<ProbeResult> {
  const start = Date.now();
  const rounds: ProbeRound[] = [];
  let streak = 0;
  while (Date.now() - start < timeoutMs && !stop?.()) {
    const codes = Object.fromEntries(await Promise.all(ips.map(async (ip) => [ip, await check(ip).catch(() => "000")] as const)));
    const round = { at: Date.now() - start, codes };
    rounds.push(round);
    onRound?.(round);
    streak = ips.length && Object.values(codes).every((c) => c === "200") ? streak + 1 : 0;
    if (streak >= need) return { ok: true, ms: Date.now() - start, rounds };
    await Bun.sleep(intervalMs);
  }
  return { ok: false, ms: Date.now() - start, rounds };
}

/** One line per run of identical rounds, e.g. "0.0s 104.16.230.132=530 104.16.231.132=530 x4". */
export function summarizeRounds(rounds: ProbeRound[]): string {
  const lines: string[] = [];
  let last = "";
  let n = 0;
  const flush = (at: number) => n && lines.push(`${(at / 1000).toFixed(1)}s ${last}${n > 1 ? ` x${n}` : ""}`);
  let firstAt = 0;
  for (const r of rounds) {
    const key = Object.entries(r.codes).map(([ip, c]) => `${ip}=${c}`).join(" ");
    if (key === last) n++;
    else {
      flush(firstAt);
      last = key;
      n = 1;
      firstAt = r.at;
    }
  }
  flush(firstAt);
  return lines.join("\n");
}

// Async on purpose: the probing process usually serves /health itself, so a blocking probe would deadlock.
// --resolve pins the request to one edge IP; for a fresh quick tunnel it also avoids looking the new
// hostname up, since resolvers asked before the record exists cache NXDOMAIN for minutes.
async function curlStatus(url: string, ip: string): Promise<string> {
  const host = new URL(url).hostname;
  const p = Bun.spawn(["curl", "-s", "-m", "3", "-o", "/dev/null", "-w", "%{http_code}", "--resolve", `${host}:443:${ip}`, `${url}/health`]);
  return (await new Response(p.stdout).text()) || "000";
}

async function ipv4s(host: string): Promise<string[]> {
  const found = await Bun.dns.lookup(host, { family: 4 });
  return [...new Set(found.map((a) => a.address))];
}

// ---- named-tunnel slot ------------------------------------------------------
// A named tunnel routes its hostname to whichever connectors are running, so two calls (two
// daemons, two ports) cannot share one. The first call takes the slot; overlapping calls fall
// back to a quick tunnel. The lock records both pids so a crashed daemon's orphaned connector,
// which would otherwise get half the traffic, is killed when the slot is reclaimed.

const lockPath = (t: TunnelConfig) => join(HOME, `tunnel-${t.name}.lock`);
const alive = (pid?: number) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function takeSlot(t: TunnelConfig, owner = process.pid): boolean {
  mkdirSync(HOME, { recursive: true });
  const path = lockPath(t);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, JSON.stringify({ pid: owner }));
      closeSync(fd);
      return true;
    } catch {
      let held: { pid?: number; cloudflared?: number } = {};
      try {
        held = JSON.parse(readFileSync(path, "utf8") || "{}");
      } catch {}
      // A lock with no pid yet is being written by its new owner this instant.
      if (!held.pid && Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 5000) return false;
      if (alive(held.pid) && held.pid !== owner) return false;
      if (held.cloudflared && alive(held.cloudflared) && isConnectorFor(held.cloudflared, t.id)) process.kill(held.cloudflared);
      try {
        unlinkSync(path);
      } catch {}
    }
  }
  return false;
}

function isConnectorFor(pid: number, tunnelId: string) {
  const p = Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)]);
  return String(p.stdout).includes("cloudflared") && String(p.stdout).includes(tunnelId);
}

function noteConnector(t: TunnelConfig, cloudflared: number) {
  writeFileSync(lockPath(t), JSON.stringify({ pid: process.pid, cloudflared }));
}

export function releaseSlot(t: TunnelConfig) {
  try {
    const held = JSON.parse(readFileSync(lockPath(t), "utf8") || "{}");
    if (held.pid === process.pid) unlinkSync(lockPath(t));
  } catch {}
}

// ---- opening ----------------------------------------------------------------

export type Tunnel = { url: string; kind: "named" | "quick"; ms: number; close: () => void; fellBackBecause?: string };
export type TunnelLog = (line: string) => void;

export class TunnelError extends PhoneError {
  constructor(message: string, hint: string, public diagnostics: { kind: string; probes: string; stderr: string }[]) {
    super(message, hint);
  }
}

// Keeps the last lines cloudflared printed, for the call's log when it fails.
function tail(proc: ChildProcess, log: TunnelLog, kind: string) {
  const lines: string[] = [];
  const take = (d: Buffer) => {
    for (const l of String(d).split("\n").filter(Boolean)) {
      lines.push(l);
      log(`cloudflared[${kind}] ${l}`);
    }
    if (lines.length > 60) lines.splice(0, lines.length - 60);
  };
  proc.stdout?.on("data", take);
  proc.stderr?.on("data", take);
  return lines;
}

async function openNamed(t: TunnelConfig, port: number, log: TunnelLog, timeoutMs: number): Promise<Tunnel> {
  if (!existsSync(t.credentials)) throw new TunnelError(`named tunnel credentials missing at ${t.credentials}`, "", []);
  // --config /dev/null: a global ~/.cloudflared/config.yml (another tunnel's ingress) would otherwise apply.
  // --metrics 127.0.0.1:0: overlapping cloudflared processes would otherwise race for the default ports.
  const proc = spawn(
    "cloudflared",
    ["tunnel", "--no-autoupdate", "--config", "/dev/null", "--metrics", "127.0.0.1:0", "run", "--url", `http://127.0.0.1:${port}`, "--credentials-file", t.credentials, t.id],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  noteConnector(t, proc.pid!);
  const stderr = tail(proc, log, "named");
  let exited: number | null | undefined;
  proc.on("exit", (code) => (exited = code));
  proc.on("error", () => (exited = -1));
  const url = `https://${t.hostname}`;
  const start = Date.now();
  const ips = await ipv4s(t.hostname);
  const probe = await probeUntilReady(ips, (ip) => curlStatus(url, ip), {
    timeoutMs,
    stop: () => exited !== undefined,
    onRound: (r) => log(`probe[named] ${summarizeRounds([r])}`),
  });
  if (!probe.ok) {
    proc.kill();
    throw new TunnelError(
      exited !== undefined ? `named tunnel ${t.name}: cloudflared exited (${exited})` : `named tunnel ${t.name} not reachable within ${Math.round(timeoutMs / 1000)}s`,
      "",
      [{ kind: "named", probes: summarizeRounds(probe.rounds), stderr: stderr.slice(-15).join("\n") }],
    );
  }
  return { url, kind: "named", ms: Date.now() - start, close: () => proc.kill() };
}

async function openQuick(port: number, log: TunnelLog, timeoutMs: number): Promise<Tunnel> {
  const start = Date.now();
  const proc = spawn("cloudflared", ["tunnel", "--config", "/dev/null", "--no-autoupdate", "--metrics", "127.0.0.1:0", "--url", `http://127.0.0.1:${port}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderr = tail(proc, log, "quick");
  const fail = (message: string, probes = "") => {
    proc.kill();
    return new TunnelError(message, "", [{ kind: "quick", probes, stderr: stderr.slice(-15).join("\n") }]);
  };
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(fail("quick tunnel: cloudflared gave no URL within 40s")), 40000);
    const onData = (d: Buffer) => {
      const m = String(d).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    };
    proc.stdout!.on("data", onData);
    proc.stderr!.on("data", onData);
    proc.on("error", (e) => reject(fail(`could not start cloudflared: ${e.message}`)));
    proc.on("exit", (code) => {
      clearTimeout(timer);
      const limited = stderr.some((l) => /429|Too Many Requests/i.test(l));
      reject(fail(limited ? "quick tunnel: trycloudflare.com rate-limited this machine (HTTP 429)" : `quick tunnel: cloudflared exited (${code}) before it was ready`));
    });
  });
  log(`quick tunnel url ${url} after ${Date.now() - start}ms`);
  const ips = await ipv4s("api.trycloudflare.com");
  const probe = await probeUntilReady(ips, (ip) => curlStatus(url, ip), {
    timeoutMs: Math.max(5000, timeoutMs - (Date.now() - start)),
    onRound: (r) => log(`probe[quick] ${summarizeRounds([r])}`),
  });
  if (!probe.ok) throw fail(`quick tunnel ${url} never answered 200 on every edge (${Math.round((Date.now() - start) / 1000)}s)`, summarizeRounds(probe.rounds));
  return { url, kind: "quick", ms: Date.now() - start, close: () => proc.kill() };
}

/** Bring up a public https URL for 127.0.0.1:<port>; the server there must answer /health with 200. */
export async function openTunnel(port: number, named: TunnelConfig | undefined, log: TunnelLog, { namedTimeoutMs = 60000, quickTimeoutMs = 90000 } = {}): Promise<Tunnel> {
  const tried: TunnelError["diagnostics"] = [];
  const reasons: string[] = [];
  if (named) {
    if (takeSlot(named)) {
      try {
        const t = await openNamed(named, port, log, namedTimeoutMs);
        return { ...t, close: () => (t.close(), releaseSlot(named)) };
      } catch (e: any) {
        releaseSlot(named);
        reasons.push(e.message);
        tried.push(...(e.diagnostics ?? []));
        log(`named tunnel failed, falling back to a quick tunnel: ${e.message}`);
      }
    } else {
      reasons.push(`named tunnel ${named.name} is in use by another call`);
      log(`named tunnel ${named.name} busy (another call holds it); using a quick tunnel`);
    }
  }
  try {
    const t = await openQuick(port, log, quickTimeoutMs);
    return reasons.length ? { ...t, fellBackBecause: reasons.join("; ") } : t;
  } catch (e: any) {
    reasons.push(e.message);
    tried.push(...(e.diagnostics ?? []));
    throw new TunnelError(
      `Could not open a public tunnel: ${reasons.join("; ")}.`,
      named
        ? "Run `phone doctor` to test the tunnel. Probe codes and cloudflared output are in this call's daemon.log."
        : "No named tunnel is configured, so calls rely on trycloudflare.com quick tunnels, which flap and rate-limit. See the Tunnel section of the phone README to set one up.",
      tried,
    );
  }
}

/** Bring a tunnel up against a throwaway /health server, the way a call does, and take it down again. */
export async function testTunnel(named: TunnelConfig | undefined, log: TunnelLog = () => {}): Promise<Tunnel> {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response(new URL(req.url).pathname === "/health" ? "ok" : "not found") });
  try {
    const t = await openTunnel(server.port!, named, log);
    t.close();
    return t;
  } finally {
    server.stop(true);
  }
}
