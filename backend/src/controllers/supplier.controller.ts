import { Request, Response } from "express";
import { Supplier } from "../models/supplier.model";
import {
  createOne,
  deleteOne,
  getAll,
  getOne,
  updateOne,
} from "../utils/controllerFactory";
import { catchAsync } from "../utils/catchAsync";
import { runTransactionWithRetry } from "../utils/transactionRetry";
import {
  recalcSupplierBalances,
  SupplierBalances,
} from "../services/supplierBalance.service";
import { formatNumberToFixed } from "../utils/helper";

export const getAllSuppliers = getAll(Supplier);
export const getSupplierById = getOne(Supplier);
export const createSupplier = createOne(Supplier);
export const updateSupplier = updateOne(Supplier);
export const deleteSupplier = deleteOne(Supplier);

// ============================================================================
// BALANCE RECONCILIATION
// ============================================================================
// Recomputes a supplier's cached balances from the source documents
// (invoices, returns, debit/credit notes) and reports what it corrected.
//
// Use it to:
//   - repair balances written before supplierBalance.service existed (run the
//     bulk version once after deploying this change);
//   - investigate a "[supplier-balance drift]" warning from shadow mode;
//   - verify the numbers before switching SUPPLIER_BALANCE_STRATEGY.

const describeDrift = (before: SupplierBalances, after: SupplierBalances) => ({
  totalUnpaidInvoices: formatNumberToFixed(
    after.totalUnpaidInvoices - before.totalUnpaidInvoices,
    2,
  ),
  availableStoreCredit: formatNumberToFixed(
    after.availableStoreCredit - before.availableStoreCredit,
    2,
  ),
  pendingSupplierRefunds: formatNumberToFixed(
    after.pendingSupplierRefunds - before.pendingSupplierRefunds,
    2,
  ),
});

const hasDrift = (drift: SupplierBalances) =>
  Math.abs(drift.totalUnpaidInvoices) >= 0.01 ||
  Math.abs(drift.availableStoreCredit) >= 0.01 ||
  Math.abs(drift.pendingSupplierRefunds) >= 0.01;

/** POST /suppliers/:id/reconcile */
export const reconcileSupplierBalances = catchAsync(
  async (req: Request, res: Response) => {
    // validate(paramIdSchema) guarantees a single valid ObjectId string.
    const id = req.params.id as string;

    const { before, after } = await runTransactionWithRetry((session) =>
      recalcSupplierBalances(id, session),
    );
    const correction = describeDrift(before, after);

    return res.status(200).json({
      status: "success",
      data: {
        supplierId: id,
        before,
        after,
        correction,
        wasDrifted: hasDrift(correction),
      },
    });
  },
);

/**
 * POST /suppliers/reconcile
 * One short transaction PER supplier, so a single failure (or a long list)
 * never holds one giant transaction open. Only drifted suppliers are listed.
 */
export const reconcileAllSupplierBalances = catchAsync(
  async (_req: Request, res: Response) => {
    const suppliers = await Supplier.find().select("_id name").lean();

    const corrected: {
      supplierId: string;
      name: string;
      before: SupplierBalances;
      after: SupplierBalances;
      correction: SupplierBalances;
    }[] = [];

    for (const supplier of suppliers) {
      const { before, after } = await runTransactionWithRetry((session) =>
        recalcSupplierBalances(supplier._id, session),
      );
      const correction = describeDrift(before, after);
      if (hasDrift(correction)) {
        corrected.push({
          supplierId: supplier._id.toString(),
          name: supplier.name,
          before,
          after,
          correction,
        });
      }
    }

    return res.status(200).json({
      status: "success",
      data: {
        suppliersChecked: suppliers.length,
        suppliersCorrected: corrected.length,
        corrected,
      },
    });
  },
);
