export const SERVICE_STATUS_DONE_ID = "6a088a4c2189462c9b1d98e0";
export const SERVICE_STATUS_CANCELLED_ID = "6a088ab62189462c9b1d98e2";
export const SERVICE_STATUS_PENDING_ID = "6a088ad32189462c9b1d98e3";
export const SERVICE_STATUS_IN_PROGRESS_ID = "6a088a972189462c9b1d98e1";
export const SERVICE_STATUS_RETURNED_ID = "6a20b9c6c2662d7b6a2f1494";

/**
 * Largest balance an admin may forgive to close a document (supplier return or
 * supplier invoice). Guards against an employee writing off a real debt as a
 * rounding difference. Anything larger needs a credit/debit note or a refund.
 */
export const MAX_WRITE_OFF_LIMIT = 1.0;
