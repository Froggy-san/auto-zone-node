// utils/transactionRetry.ts
import mongoose from "mongoose";

export async function runTransactionWithRetry<T>(
  fn: (session: mongoose.ClientSession) => Promise<T>,
  maxRetries = 5,
): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let attempt = 0;
    while (true) {
      attempt++;
      try {
        session.startTransaction();
        const result = await fn(session);
        await session.commitTransaction();
        return result;
      } catch (err: any) {
        await session.abortTransaction();

        const isTransient =
          err?.hasErrorLabel?.("TransientTransactionError") ||
          err?.errorLabels?.includes?.("TransientTransactionError");

        if (isTransient && attempt < maxRetries) {
          // small backoff so we don't immediately hammer the same lock again
          await new Promise((r) => setTimeout(r, 50 * attempt));
          continue;
        }
        throw err; // not retryable, or out of attempts — bubble up for real
      }
    }
  } finally {
    session.endSession();
  }
}
