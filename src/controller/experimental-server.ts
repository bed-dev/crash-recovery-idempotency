import { fork, ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CheckpointName } from "../checkpoints/checkpoint.js";
import { ExperimentalDesign } from "../experiments/design.js";

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface ChildMessage {
  type: string;
  [key: string]: unknown;
}

interface PendingMessage {
  label: string;
  predicate: (message: ChildMessage) => boolean;
  resolve: (message: ChildMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class ExperimentalServerProcess {
  readonly child: ChildProcess;
  readonly applicationName: string;
  readonly design: ExperimentalDesign;
  readonly stdout: string[] = [];
  readonly stderr: string[] = [];
  readonly acknowledgedCheckpoints: Array<{ name: string; requestId: string }> = [];
  private readonly pending: PendingMessage[] = [];
  private readonly messages: ChildMessage[] = [];
  private readonly consumedMessages = new Set<ChildMessage>();
  private readonly exitPromise: Promise<ProcessExit>;
  private exitInfo: ProcessExit | null = null;
  private childError: Error | null = null;

  constructor(options: {
    root: string;
    applicationName: string;
    databaseUrl: string;
    design: ExperimentalDesign;
    checkpointsEnabled: boolean;
    timeoutMs: number;
  }) {
    this.applicationName = options.applicationName;
    this.design = options.design;
    const entry = resolve(options.root, "src/server.ts");
    this.child = fork(entry, [], {
      cwd: options.root,
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        RESEARCH_DATABASE_URL: options.databaseUrl,
        RESEARCH_APPLICATION_NAME: options.applicationName,
        RESEARCH_DESIGN: options.design,
        RESEARCH_TEST_MODE: "1",
        RESEARCH_CHECKPOINTS: options.checkpointsEnabled ? "1" : "0",
        PORT: "0",
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });

    this.child.stdout?.on("data", (chunk: Buffer) => this.capture(this.stdout, chunk));
    this.child.stderr?.on("data", (chunk: Buffer) => this.capture(this.stderr, chunk));
    this.child.on("message", (message: unknown) => this.handleMessage(message));
    this.child.on("error", (error) => {
      this.childError = error;
      this.rejectPending(new Error(`Experimental child process error: ${error.message}`));
    });
    this.exitPromise = new Promise<ProcessExit>((resolveExit) => {
      this.child.once("exit", (code, signal) => {
        this.exitInfo = { code, signal };
        this.rejectPending(new Error(`Experimental child exited before the expected message (code=${code}, signal=${signal}).`));
        resolveExit(this.exitInfo);
      });
    });
    this.timeoutMs = options.timeoutMs;
  }

  private readonly timeoutMs: number;

  private capture(target: string[], chunk: Buffer): void {
    target.push(chunk.toString("utf8"));
    while (target.reduce((total, part) => total + part.length, 0) > 16_000 && target.length > 1) target.shift();
  }

  private handleMessage(value: unknown): void {
    if (value === null || typeof value !== "object" || typeof (value as { type?: unknown }).type !== "string") return;
    const message = value as ChildMessage;
    this.messages.push(message);
    for (const waiter of [...this.pending]) {
      try {
        if (waiter.predicate(message)) {
          clearTimeout(waiter.timer);
          this.pending.splice(this.pending.indexOf(waiter), 1);
          this.consumedMessages.add(message);
          waiter.resolve(message);
        }
      } catch (error) {
        clearTimeout(waiter.timer);
        this.pending.splice(this.pending.indexOf(waiter), 1);
        waiter.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private rejectPending(error: Error): void {
    for (const waiter of this.pending.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  waitForMessage(label: string, predicate: (message: ChildMessage) => boolean): Promise<ChildMessage> {
    const prior = this.messages.find((message) => !this.consumedMessages.has(message) && predicate(message));
    if (prior) {
      this.consumedMessages.add(prior);
      return Promise.resolve(prior);
    }
    if (this.exitInfo) return Promise.reject(new Error(`${label}: child already exited (code=${this.exitInfo.code}, signal=${this.exitInfo.signal}).`));
    if (this.childError) return Promise.reject(this.childError);

    return new Promise<ChildMessage>((resolveMessage, rejectMessage) => {
      const waiter: PendingMessage = {
        label,
        predicate,
        resolve: resolveMessage,
        reject: rejectMessage,
        timer: setTimeout(() => {
          this.pending.splice(this.pending.indexOf(waiter), 1);
          rejectMessage(new Error(`Timed out waiting for ${label} after ${this.timeoutMs}ms. childPid=${this.child.pid}; messages=${JSON.stringify(this.messages)}; stdout=${this.stdout.join("")}; stderr=${this.stderr.join("")}`));
        }, this.timeoutMs),
      };
      this.pending.push(waiter);
    });
  }

  async waitUntilReady(): Promise<number> {
    const message = await this.waitForMessage("server readiness", (item) => item.type === "ready");
    if (message.design !== this.design) {
      throw new Error(`Server readiness reported unexpected design ${String(message.design)}.`);
    }
    if (!Number.isInteger(message.port) || (message.port as number) < 1 || (message.port as number) > 65535) {
      throw new Error(`Server readiness message has invalid port: ${JSON.stringify(message)}.`);
    }
    return message.port as number;
  }

  async waitForCheckpoint(
    name: CheckpointName,
    requestId: string,
    order: CheckpointName[] = ["before_effect_commit", "after_effect_commit", "after_completion_commit"],
  ): Promise<ChildMessage> {
    const targetIndex = order.indexOf(name);
    while (true) {
      const message = await this.waitForMessage("checkpoint notification", (item) => item.type === "checkpoint");
      if (message.requestId !== requestId || typeof message.name !== "string" || !order.includes(message.name as CheckpointName)) {
        throw new Error(`Checkpoint did not match this trial: expected requestId=${requestId} and a known checkpoint; received=${JSON.stringify(message)}.`);
      }
      const reachedIndex = order.indexOf(message.name as CheckpointName);
      if (reachedIndex > targetIndex) {
        throw new Error(`Server passed the target checkpoint ${name} before notification; received=${JSON.stringify(message)}.`);
      }
      if (reachedIndex === targetIndex) return message;

      const acknowledgement = { type: "checkpoint-ack", name: message.name, requestId };
      await new Promise<void>((resolveAck, rejectAck) => {
        this.child.send(acknowledgement, (error) => error ? rejectAck(error) : resolveAck());
      });
      this.acknowledgedCheckpoints.push({ name: message.name as string, requestId });
    }
  }

  async terminateAbruptly(): Promise<ProcessExit> {
    if (this.exitInfo) return this.exitInfo;
    if (!this.child.pid || !this.child.kill("SIGKILL")) {
      throw new Error(`Could not send SIGKILL to the specifically spawned child pid=${this.child.pid ?? "unknown"}.`);
    }
    return this.waitForExit();
  }

  async stopNormally(): Promise<ProcessExit> {
    if (this.exitInfo) return this.exitInfo;
    if (!this.child.pid || !this.child.kill("SIGTERM")) {
      throw new Error(`Could not send SIGTERM to the specifically spawned child pid=${this.child.pid ?? "unknown"}.`);
    }
    return this.waitForExit();
  }

  async waitForExit(): Promise<ProcessExit> {
    if (this.exitInfo) return this.exitInfo;
    return new Promise<ProcessExit>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error(`Timed out waiting for child exit pid=${this.child.pid}; stdout=${this.stdout.join("")}; stderr=${this.stderr.join("")}`)), this.timeoutMs);
      this.exitPromise.then((result) => {
        clearTimeout(timer);
        resolveExit(result);
      });
    });
  }

  get diagnostics(): Record<string, unknown> {
    return {
      pid: this.child.pid ?? null,
      applicationName: this.applicationName,
      messages: this.messages,
      acknowledgedCheckpoints: this.acknowledgedCheckpoints,
      stdout: this.stdout.join("").slice(-16_000),
      stderr: this.stderr.join("").slice(-16_000),
      exit: this.exitInfo,
    };
  }
}

export function projectRoot(): string {
  return resolve(fileURLToPath(new URL("../../", import.meta.url)));
}
