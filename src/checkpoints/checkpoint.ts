export type CheckpointName =
  | "before_effect_commit"
  | "after_effect_commit"
  | "after_completion_commit"
  | "before_atomic_commit"
  | "after_atomic_commit_before_response"
  | "after_effect_commit_before_memory_record"
  | "after_memory_completion_before_response";

interface CheckpointMessage {
  type: "checkpoint";
  name: CheckpointName;
  requestId: string;
}

interface CheckpointAcknowledgement {
  type: "checkpoint-ack";
  name: CheckpointName;
  requestId: string;
}

function isAcknowledgement(value: unknown, name: CheckpointName, requestId: string): value is CheckpointAcknowledgement {
  if (value === null || typeof value !== "object") return false;
  const message = value as Partial<CheckpointAcknowledgement>;
  return message.type === "checkpoint-ack" && message.name === name && message.requestId === requestId;
}

export async function checkpoint(name: CheckpointName, requestId: string): Promise<void> {
  if (process.env.RESEARCH_TEST_MODE !== "1" || process.env.RESEARCH_CHECKPOINTS !== "1") return;
  if (!process.send || !process.connected) {
    throw new Error("Checkpoint mode requires a forked test child with an IPC channel.");
  }

  const message: CheckpointMessage = { type: "checkpoint", name, requestId };
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      process.off("message", onMessage);
      process.off("disconnect", onDisconnect);
    };
    const onMessage = (incoming: unknown): void => {
      if (isAcknowledgement(incoming, name, requestId)) {
        cleanup();
        resolve();
      }
    };
    const onDisconnect = (): void => {
      cleanup();
      reject(new Error(`Controller disconnected while holding checkpoint ${name}.`));
    };

    process.on("message", onMessage);
    process.once("disconnect", onDisconnect);
    process.send!(message, (error) => {
      if (error) {
        cleanup();
        reject(error);
      }
    });
  });
}
