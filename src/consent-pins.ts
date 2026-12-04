import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export type PendingConsentPin = {
  pin: string;
  client: string;
  platform: string;
  createdAt: number;
  expiresAt: number;
};

export type ConsentPinFile = {
  version: 1;
  pending: PendingConsentPin[];
};

/**
 * Mirrors pending OAuth consent PINs into a local file so the tray app and
 * `pnpm pin` can show them without reading server logs. The file lives in the
 * hardened data directory and holds only short-lived, single-use PINs.
 */
export function createConsentPinPublisher(filePath: string) {
  const pending = new Map<string, PendingConsentPin>();
  let writeQueue: Promise<void> = Promise.resolve();

  function flush() {
    const snapshot: ConsentPinFile = {
      version: 1,
      pending: [...pending.values()].sort((left, right) => right.createdAt - left.createdAt),
    };
    writeQueue = writeQueue
      .then(async () => {
        if (snapshot.pending.length === 0) {
          await rm(filePath, { force: true });
          return;
        }
        await mkdir(path.dirname(filePath), { recursive: true });
        const temporaryPath = `${filePath}.${process.pid}.tmp`;
        await writeFile(temporaryPath, JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600 });
        await rename(temporaryPath, filePath);
      })
      .catch((error: unknown) => {
        console.warn(
          `Could not update the OAuth consent PIN file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    return writeQueue;
  }

  return {
    filePath,
    publish(transactionId: string, entry: PendingConsentPin) {
      pending.set(transactionId, entry);
      return flush();
    },
    remove(transactionId: string) {
      if (!pending.delete(transactionId)) return writeQueue;
      return flush();
    },
    prune(now: number) {
      let changed = false;
      for (const [transactionId, entry] of pending) {
        if (entry.expiresAt < now) {
          pending.delete(transactionId);
          changed = true;
        }
      }
      return changed ? flush() : writeQueue;
    },
    clear() {
      pending.clear();
      return flush();
    },
  };
}
