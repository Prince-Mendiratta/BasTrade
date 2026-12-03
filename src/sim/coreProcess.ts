// Wave 2 T1 — the REAL core (src/index.ts, unmodified) as a child process on the simulated clock.
//
//   bun --preload src/sim/clockPreload.ts --env-file <empty> src/index.ts      cwd = the run's temp dir
//
// The env is BUILT, never inherited: only PATH / HOME / TMPDIR pass through, so no Angel credential,
// webhook secret or production URL in the operator's shell (or a .env — the cwd is a fresh temp dir
// and --env-file points at an empty file) can reach the sim core. The preload's guard re-checks it.
// stdout / stderr go to <workDir>/core.log (appended across restarts).

import { appendFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertSimSafe } from "./guard.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

export interface CoreProcessOptions {
  workDir: string;
  /** The sim core's env (merged over PATH / HOME / TMPDIR only). */
  env: Record<string, string>;
  /** Wall ms to wait for /health ready. Default 30 s. */
  readyTimeoutMs?: number;
  /** Lifecycle hooks (the skip-idle clock holds its jumps while the core boots or drains). */
  hooks?: {
    /** Just before a start spawns the process. */
    starting?: () => void;
    /** After /health reports ready (or the start failed). */
    ready?: () => void;
    /** Before a SIGTERM drain. */
    stopping?: () => void;
    /** The process exited (any cause). */
    exited?: () => void;
  };
}

export class CoreProcess {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  readonly url: string;
  readonly logFile: string;
  starts = 0;
  /** Exit codes of earlier runs (null = killed by a signal). */
  readonly exits: (number | null)[] = [];

  constructor(private readonly opts: CoreProcessOptions) {
    assertSimSafe(opts.env);
    this.url = `http://127.0.0.1:${opts.env.PORT}`;
    this.logFile = join(opts.workDir, "core.log");
  }

  get running(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  async start(): Promise<void> {
    if (this.running) throw new Error("core already running");
    const envFile = join(this.opts.workDir, "empty.env");
    writeFileSync(envFile, "");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? this.opts.workDir,
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      ...this.opts.env,
    };
    this.starts += 1;
    appendFileSync(this.logFile, `\n===== core start #${this.starts} (wall ${new Date().toISOString()}) =====\n`);
    this.opts.hooks?.starting?.();
    const proc = Bun.spawn(
      [process.execPath, "--preload", join(REPO_ROOT, "src", "sim", "clockPreload.ts"), `--env-file=${envFile}`, join(REPO_ROOT, "src", "index.ts")],
      { cwd: this.opts.workDir, env, stdout: "pipe", stderr: "pipe" },
    );
    this.proc = proc;
    void this.pump(proc.stdout as ReadableStream<Uint8Array>);
    void this.pump(proc.stderr as ReadableStream<Uint8Array>);
    void proc.exited.then((code) => {
      this.exits.push(proc.signalCode ? null : code);
      this.opts.hooks?.exited?.();
    });
    try {
      await this.waitReady(this.opts.readyTimeoutMs ?? 30_000);
    } finally {
      this.opts.hooks?.ready?.();
    }
  }

  private async pump(s: ReadableStream<Uint8Array>): Promise<void> {
    const dec = new TextDecoder();
    const reader = s.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      appendFileSync(this.logFile, dec.decode(value));
    }
  }

  /** Poll GET /health until the worker has started (`ready`). */
  async waitReady(timeoutMs: number): Promise<void> {
    const end = performance.now() + timeoutMs;
    for (;;) {
      if (this.proc && this.proc.exitCode !== null) throw new Error(`core exited with ${this.proc.exitCode} during boot (see ${this.logFile})`);
      try {
        const r = await fetch(`${this.url}/health`, { signal: AbortSignal.timeout(1000) });
        const b = (await r.json()) as { ready?: boolean; instance?: string };
        if (b.instance !== "test" && b.instance !== "dev") throw new Error(`core reports instance ${b.instance}: refusing`);
        if (b.ready === true) return;
      } catch (e) {
        if (e instanceof Error && e.message.includes("refusing")) throw e;
      }
      if (performance.now() > end) throw new Error(`core not ready after ${timeoutMs} ms (see ${this.logFile})`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** A crash: SIGKILL, no drain. */
  async kill(): Promise<void> {
    if (!this.proc) return;
    this.proc.kill("SIGKILL");
    await this.proc.exited;
  }

  /** A clean stop: SIGTERM → the core's bounded drain. */
  async stop(timeoutMs = 30_000): Promise<number | null> {
    if (!this.proc || this.proc.exitCode !== null) return this.proc?.exitCode ?? null;
    this.opts.hooks?.stopping?.();
    this.proc.kill("SIGTERM");
    const t = setTimeout(() => this.proc?.kill("SIGKILL"), timeoutMs);
    const code = await this.proc.exited;
    clearTimeout(t);
    return code;
  }
}
