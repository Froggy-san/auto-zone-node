import { NextFunction, Request, Response } from "express";
import mongoose from "mongoose";
import { SupplierReturn } from "../models/supplierReturn.model";
import { Product } from "../models/product.model";
import { runTransactionWithRetry } from "../utils/transactionRetry";
import { AppError } from "../utils/appError";
import { SupplierInvoice } from "../models/supplierInvoice.model";
import {
  CreateSupplierReturnInput,
  SupplierReturnItemInput,
  SupplierUpdateReturnStatusInput,
  WriteOffSupplierReturnInput,
} from "../validators/supplierReturn.validation";
import { formatNumberToFixed } from "../utils/helper";
import { catchAsync } from "../utils/catchAsync";
import { MODEL_NAMES } from "../@types/modelNames";
import StockLogs from "../models/stockLogsModel";
import { getAll, getOne } from "../utils/controllerFactory";
import { FinancialTransaction } from "../models/financialTransaction.model";
import {
  returnStoreCreditContribution,
  syncSupplierBalances,
} from "../services/supplierBalance.service";
import { updateProductsStock, UpdateStock } from "./product.controller";

export const getAllSupplierReturns = getAll(
  SupplierReturn,
  {},
  {
    populate: ["supplier", "originalInvoice"],
  },
);

export const getSupplierReturnById = getOne(SupplierReturn, {
  populate: ["supplier", "originalInvoice"],
});

// NOTE: `determineSupplierRefundStatus` moved to the model as
// `deriveSupplierRefundStatus`, and the model's pre("validate") hook now keeps
// `refundStatus` in sync on every save. Controllers no longer set it.
// ==========================================
// 1. CREATE SUPPLIER RETURN
// ==========================================

interface CreateSupplierReturnItemInput extends SupplierReturnItemInput {
  netLineRefund: number;
}
export const createSupplierReturn = catchAsync(
  async (req: Request, res: Response) => {
    const createdReturn = await runTransactionWithRetry(async (session) => {
      const {
        supplier,
        originalInvoice,
        returnShippingCost = 0,
        // totalRestockingFees = 0,
        refundMethod,
        notes,
        items,
      } = req.body;

      const userId = req.user?._id;
      if (!req.user) throw new AppError("Unauthorized", 401);

      const supplierInvoice =
        await SupplierInvoice.findById(originalInvoice).session(session);
      if (!supplierInvoice)
        throw new AppError("Original invoice not found", 404);

      // This return's supplier is who will owe us the refund / grant the store
      // credit, so it must be the supplier that billed the original invoice.
      // Otherwise credit could be granted to the wrong supplier's profile.
      if (supplierInvoice.supplierId.toString() !== supplier.toString()) {
        throw new AppError(
          "The selected supplier does not match the supplier on the original invoice.",
          400,
        );
      }

      // 1. Fetch all unique products
      const uniqueProductIds = [
        ...new Set(items.map((item: any) => item.product.toString())),
      ] as string[];

      const products = await Product.find({
        _id: { $in: uniqueProductIds },
      }).session(session);

      if (products.length !== uniqueProductIds.length) {
        throw new AppError(
          "One or more products were not found in the database",
          404,
        );
      }
      const productMap = new Map(products.map((p) => [p._id.toString(), p]));

      // 2. OPTIMIZATION: Single DB Call for all drafts containing these products
      const allDraftsWithTheseProducts = await SupplierReturn.find({
        returnStatus: "draft",
        "items.product": { $in: uniqueProductIds },
      }).session(session);

      const draftedItemsMap = new Map(); // Tracks qty drafted from this specific invoice
      const draftedProductsMap = new Map(); // Tracks qty drafted from the physical shelf

      allDraftsWithTheseProducts.forEach((ret) => {
        const isForThisInvoice =
          ret.originalInvoice.toString() === originalInvoice.toString();

        ret.items.forEach((item) => {
          const prodIdStr = item.product.toString();
          const itemIdStr = item.invoiceItemId.toString();

          // Tally for Shelf limits (Only care about the products in our current request)
          if (uniqueProductIds.includes(prodIdStr)) {
            draftedProductsMap.set(
              prodIdStr,
              (draftedProductsMap.get(prodIdStr) || 0) + item.quantity,
            );
          }

          // Tally for Invoice limits (Only if the draft belongs to the SAME original invoice)
          if (isForThisInvoice) {
            draftedItemsMap.set(
              itemIdStr,
              (draftedItemsMap.get(itemIdStr) || 0) + item.quantity,
            );
          }
        });
      });

      let subTotalRefund = 0;
      let calculatedTotalRestockingFees = 0; // NEW: Track this ourselves
      // Track accumulated quantities within THIS specific request
      // (prevents bypassing limits by sending the same item multiple times in the array)
      const currentRequestItemTally = new Map();
      const currentRequestProductTally = new Map();

      // 3. Process new items and validate limits
      const finalItems = items.map((item: any) => {
        const itemCopy = { ...item } as CreateSupplierReturnItemInput;
        const prodIdStr = itemCopy.product.toString();
        const invoiceItemIdStr = itemCopy.invoiceItemId.toString();

        const dbProduct = productMap.get(prodIdStr);
        if (!dbProduct) {
          throw new AppError(
            `Product missing from database: ${prodIdStr}`,
            404,
          );
        }

        const itemInInvoice = supplierInvoice.items.find(
          (i) => i._id.toString() === invoiceItemIdStr,
        );

        if (!itemInInvoice) {
          throw new AppError(
            `Item not found in invoice: ${invoiceItemIdStr}`,
            400,
          );
        }

        // Accumulate quantities from the current request payload
        const currentReqItemQty =
          (currentRequestItemTally.get(invoiceItemIdStr) || 0) +
          Number(itemCopy.quantity);
        currentRequestItemTally.set(invoiceItemIdStr, currentReqItemQty);

        const currentReqProdQty =
          (currentRequestProductTally.get(prodIdStr) || 0) +
          Number(itemCopy.quantity);
        currentRequestProductTally.set(prodIdStr, currentReqProdQty);

        // --- CHECK 1: INVOICE RECEIVED LIMIT ---
        const alreadyDraftedFromInvoice =
          draftedItemsMap.get(invoiceItemIdStr) || 0;
        const totalAttemptedForInvoice =
          currentReqItemQty + alreadyDraftedFromInvoice;
        const maxReturnableAmount = Number(itemInInvoice.receivedQuantity) || 0;

        if (totalAttemptedForInvoice > maxReturnableAmount) {
          throw new AppError(
            `Cannot return ${totalAttemptedForInvoice} units of ${dbProduct.name}. You only received ${maxReturnableAmount}, and ${alreadyDraftedFromInvoice} are already in a draft return.`,
            400,
          );
        }

        // --- CHECK 2: PHYSICAL SHELF LIMIT ---
        const alreadyDraftedFromShelf = draftedProductsMap.get(prodIdStr) || 0;
        const totalAttemptedForShelf =
          currentReqProdQty + alreadyDraftedFromShelf;

        if (totalAttemptedForShelf > dbProduct.stock) {
          throw new AppError(
            `Cannot return ${totalAttemptedForShelf} units of ${dbProduct.name}. You only have ${dbProduct.stock} in physical stock, and ${alreadyDraftedFromShelf} are reserved in other drafts.`,
            400,
          );
        }

        // Calculate Line Totals
        const unitRefund = Number(itemCopy.unitRefundAmount) || 0;
        const fee = Number(itemCopy.lineRestockingFee) || 0;
        calculatedTotalRestockingFees += fee;

        const netLine = Number(itemCopy.quantity) * unitRefund - fee;
        subTotalRefund += netLine;
        itemCopy.netLineRefund = Number(formatNumberToFixed(netLine, 2));

        return itemCopy;
      });

      // 4. Calculate Grand Totals
      const calculatedGrandTotal =
        subTotalRefund -
        Number(returnShippingCost) -
        Number(calculatedTotalRestockingFees);

      if (calculatedGrandTotal < 0) {
        throw new AppError(
          `Grand total cannot be negative. The return shipping cost and restocking fees (
$${(Number(returnShippingCost) + calculatedTotalRestockingFees).toFixed(2)}) exceed the subtotal value of the returned items ($${subTotalRefund.toFixed(2)}).`,
          400,
        );
      }

      const newReturn = new SupplierReturn({
        supplier,
        originalInvoice,
        subTotalRefund: formatNumberToFixed(subTotalRefund, 2),
        returnShippingCost: formatNumberToFixed(returnShippingCost, 2),
        totalRestockingFees: formatNumberToFixed(
          calculatedTotalRestockingFees,
          2,
        ),
        grandTotalRefund: formatNumberToFixed(calculatedGrandTotal, 2),
        refundAmountReceived: 0,
        refundMethod,
        notes,
        items: finalItems,
        createdBy: userId,
        // returnStatus defaults to "draft"
        // refundStatus defaults to "pending"
      });

      // The schema pre-validate hook will handle `creditStatus`, `creditApplied`
      // and `refundStatus` based on the `refundMethod` automatically.
      await newReturn.save({ session });

      // A draft has no financial effect yet, so no supplier balance sync here.
      // Store credit is granted only when the return reaches "completed".
      return newReturn;
    });

    // Respond only after the transaction has committed. Responding inside the
    // callback replies before commit, and a transient-error retry would then
    // try to send a second response for the same request.
    return res.status(201).json({
      message: "Supplier return draft created successfully",
      data: createdReturn,
    });
  },
);
//! Note for the future the controller down below is supposed to allow edits to the already added items inside the supplier return, but it doesn't seem to allow that, instead it allows the adding of new items which isn't needed here, if the admin wants to add a new item/items to the same invoice they would use the create controller above, the adding process inside the update controller makes sense only if the admin wants to add the itmes to this sepcific supplier return for some reason.
export const updateSupplierReturn = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const updatedReturn = await runTransactionWithRetry(async (session) => {
      const { id } = req.params;
      const {
        returnShippingCost = 0,
        // totalRestockingFees = 0, // REMOVED: We calculate this ourselves
        refundMethod,
        notes,
        items, // The items the frontend wants to update
      } = req.body;

      const supplierReturn = await SupplierReturn.findById(id).session(session);

      if (!supplierReturn) {
        throw new AppError("Supplier return not found", 404);
      }

      // BUSINESS LOGIC: Only drafts can be edited
      if (supplierReturn.returnStatus !== "draft") {
        throw new AppError(
          `Cannot edit a return with status '${supplierReturn.returnStatus}'.`,
          400,
        );
      }

      // ENFORCE BUSINESS RULE: No adding new items allowed in this endpoint.
      // Every item sent must already exist in the current draft.
      const existingDraftItemIds = supplierReturn.items.map((i) =>
        i.invoiceItemId.toString(),
      );
      for (const item of items) {
        if (!existingDraftItemIds.includes(item.invoiceItemId.toString())) {
          throw new AppError(
            `Cannot add new item (Invoice Item ID: ${item.invoiceItemId}) to this draft. You can only update existing items.`,
            400,
          );
        }
      }

      const supplierInvoice = await SupplierInvoice.findById(
        supplierReturn.originalInvoice,
      ).session(session);

      if (!supplierInvoice)
        throw new AppError("Original invoice not found", 404);

      // 1. Fetch all unique products
      const uniqueProductIds = [
        ...new Set(items.map((item: any) => item.product.toString())),
      ] as string[];

      const products = await Product.find({
        _id: { $in: uniqueProductIds },
      }).session(session);

      const productMap = new Map(products.map((p) => [p._id.toString(), p]));

      // We use $ne (Not Equal) to completely ignore the current draft we are editing
      const allOtherDraftsWithTheseProducts = await SupplierReturn.find({
        returnStatus: "draft",
        _id: { $ne: supplierReturn._id },
        "items.product": { $in: uniqueProductIds },
      }).session(session);

      const draftedItemsMap = new Map();
      const draftedProductsMap = new Map();

      allOtherDraftsWithTheseProducts.forEach((ret) => {
        const isForThisInvoice =
          ret.originalInvoice.toString() ===
          supplierReturn.originalInvoice.toString();

        ret.items.forEach((item) => {
          const prodIdStr = item.product.toString();
          const itemIdStr = item.invoiceItemId.toString();

          if (uniqueProductIds.includes(prodIdStr)) {
            draftedProductsMap.set(
              prodIdStr,
              (draftedProductsMap.get(prodIdStr) || 0) + item.quantity,
            );
          }
          if (isForThisInvoice) {
            draftedItemsMap.set(
              itemIdStr,
              (draftedItemsMap.get(itemIdStr) || 0) + item.quantity,
            );
          }
        });
      });

      let subTotalRefund = 0;
      let calculatedTotalRestockingFees = 0; // NEW: Track this ourselves

      // Intra-request tally to prevent duplicate item bypassing
      const currentRequestItemTally = new Map();
      const currentRequestProductTally = new Map();

      // 3. Process items and recalculate limits
      const finalItems = items.map((item: any) => {
        const itemCopy = { ...item } as CreateSupplierReturnItemInput;
        const prodIdStr = itemCopy.product.toString();
        const invoiceItemIdStr = itemCopy.invoiceItemId.toString();

        const dbProduct = productMap.get(prodIdStr);
        if (!dbProduct) {
          throw new AppError(
            `Product missing from database: ${itemCopy.product}`,
            404,
          );
        }

        const itemInInvoice = supplierInvoice.items.find(
          (i) => i._id.toString() === invoiceItemIdStr,
        );

        if (!itemInInvoice) {
          throw new AppError(
            `Item not found in invoice: ${invoiceItemIdStr}`,
            400,
          );
        }

        // Accumulate quantities from the current request payload
        const currentReqItemQty =
          (currentRequestItemTally.get(invoiceItemIdStr) || 0) +
          Number(itemCopy.quantity);
        currentRequestItemTally.set(invoiceItemIdStr, currentReqItemQty);

        const currentReqProdQty =
          (currentRequestProductTally.get(prodIdStr) || 0) +
          Number(itemCopy.quantity);
        currentRequestProductTally.set(prodIdStr, currentReqProdQty);

        // --- CHECK 1: INVOICE LIMIT ---
        const alreadyDraftedFromInvoice =
          draftedItemsMap.get(invoiceItemIdStr) || 0;
        const totalAttemptedForInvoice =
          currentReqItemQty + alreadyDraftedFromInvoice;
        const maxReturnableAmount = Number(itemInInvoice.receivedQuantity) || 0;

        if (totalAttemptedForInvoice > maxReturnableAmount) {
          throw new AppError(
            `Cannot return ${totalAttemptedForInvoice} total units. You only received ${maxReturnableAmount}, and ${alreadyDraftedFromInvoice} are currently reserved in OTHER draft returns.`,
            400,
          );
        }

        // --- CHECK 2: PHYSICAL SHELF LIMIT ---
        const alreadyDraftedFromShelf = draftedProductsMap.get(prodIdStr) || 0;
        const totalAttemptedForShelf =
          currentReqProdQty + alreadyDraftedFromShelf;

        if (totalAttemptedForShelf > dbProduct.stock) {
          throw new AppError(
            `Cannot return ${totalAttemptedForShelf} units of ${dbProduct.name}. You only have ${dbProduct.stock} left in physical stock, and ${alreadyDraftedFromShelf} are reserved in OTHER draft returns.`,
            400,
          );
        }

        const unitRefund = Number(itemCopy.unitRefundAmount) || 0;
        const fee = Number(itemCopy.lineRestockingFee) || 0;

        calculatedTotalRestockingFees += fee; // Accumulate fee
        const netLine = Number(itemCopy.quantity) * unitRefund - fee;

        subTotalRefund += netLine;
        itemCopy.netLineRefund = Number(formatNumberToFixed(netLine, 2));

        return itemCopy;
      });

      // 4. Update the document
      const calculatedGrandTotal =
        subTotalRefund -
        Number(returnShippingCost) -
        calculatedTotalRestockingFees;

      if (calculatedGrandTotal < 0) {
        throw new AppError(
          `Grand total cannot be negative. The return shipping cost and restocking fees (
$${(Number(returnShippingCost) + calculatedTotalRestockingFees).toFixed(2)}) exceed the subtotal value of the returned items ($${subTotalRefund.toFixed(2)}).`,
          400,
        );
      }

      supplierReturn.items = finalItems as any;
      supplierReturn.subTotalRefund = Number(
        formatNumberToFixed(subTotalRefund, 2),
      );
      supplierReturn.returnShippingCost = Number(
        formatNumberToFixed(returnShippingCost, 2),
      );
      supplierReturn.totalRestockingFees = Number(
        formatNumberToFixed(calculatedTotalRestockingFees, 2),
      );
      supplierReturn.grandTotalRefund = Number(
        formatNumberToFixed(calculatedGrandTotal, 2),
      );

      if (refundMethod) supplierReturn.refundMethod = refundMethod;
      if (notes !== undefined) supplierReturn.notes = notes;

      await supplierReturn.save({ session });

      // Still a draft, so no supplier balance sync (see createSupplierReturn).
      return supplierReturn;
    });

    return res.status(200).json({
      message: "Supplier return draft updated successfully",
      data: updatedReturn,
    });
  },
);
// ==========================================
// 2. UPDATE DRAFT SUPPLIER RETURN
// ==========================================

export const updateReturnStatus = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const updatedReturn = await runTransactionWithRetry(async (session) => {
      const { id } = req.params;
      const { returnStatus, notes }: SupplierUpdateReturnStatusInput = req.body;

      const user = req.user;
      if (!user) throw new AppError("Unauthorized", 401);

      // 1. Fetch the return document
      const supplierReturn = await SupplierReturn.findById(id).session(session);
      if (!supplierReturn) throw new AppError("Supplier return not found", 404);

      // 🚨 THE HARD LOCKS 🚨
      if (
        returnStatus === "canceled" &&
        supplierReturn.refundAmountReceived > 0
      ) {
        throw new AppError(
          `Cannot cancel this return. You have already logged $${supplierReturn.refundAmountReceived} in refunds. You must void the financial transaction first to ensure an accurate audit trail.`,
          400,
        );
      }

      if (
        supplierReturn.returnStatus === "completed" &&
        returnStatus !== "completed"
      ) {
        throw new AppError(
          "A completed return is financially locked and cannot be moved backward. If a mistake was made, a new transaction must be created.",
          400,
        );
      }

      if (returnStatus === "draft" && supplierReturn.returnStatus !== "draft") {
        throw new AppError(
          "Cannot revert a processed return back to draft status.",
          400,
        );
      }

      const stockLogs: any[] = [];
      const stockUpdates: UpdateStock[] = [];
      const activeExternalStatuses = ["shipped", "delivered", "completed"];

      // ======================================================================
      // PHASE 1: INVENTORY MOVEMENT (Draft -> Shipped/Delivered/Completed)
      // ======================================================================
      if (
        activeExternalStatuses.includes(returnStatus) &&
        supplierReturn.returnStatus === "draft"
      ) {
        const productIds = supplierReturn.items.map((item) => item.product);
        const products = await Product.find({
          _id: { $in: productIds },
        }).session(session);
        const productMap = new Map(products.map((p) => [p._id.toString(), p]));

        // The same product can appear on more than one line of a return, so we
        // track what earlier lines already committed to shipping. Without this,
        // every line would check (and log) against the same starting stock.
        const shippedSoFar = new Map<string, number>();

        for (const item of supplierReturn.items) {
          const product = productMap.get(item.product.toString());
          if (!product) {
            throw new AppError(
              `Product missing from database: ${item.product}`,
              404,
            );
          }

          const productKey = product._id.toString();
          const stockBefore =
            product.stock - (shippedSoFar.get(productKey) || 0);

          if (stockBefore < item.quantity) {
            throw new AppError(
              `Cannot ship return! You are trying to return ${item.quantity} of ${product.name}, but only ${stockBefore} remain on the shelf.`,
              400,
            );
          }

          const newStockQuantity = stockBefore - item.quantity;
          shippedSoFar.set(
            productKey,
            (shippedSoFar.get(productKey) || 0) + item.quantity,
          );

          // CRITICAL FIX: WAC DOES NOT CHANGE when inventory leaves!
          const currentWac = product.weightedAverageCost;
          const returnedValueAtCost = item.quantity * currentWac;

          stockLogs.push({
            product: product._id,
            unitCost: formatNumberToFixed(item.unitRefundAmount, 4), // What supplier is paying us
            previousStock: stockBefore,
            currentStock: newStockQuantity,
            previousWac: currentWac,
            currentWac: currentWac,
            totalValueChange: formatNumberToFixed(returnedValueAtCost, 2),
            change: -item.quantity,
            reason: "supplier-return",
            user: user._id,
            referenceId: supplierReturn._id,
            referenceType: MODEL_NAMES.SUPPLIER_RETURN, // e.g., 'SupplierReturn'
          });

          // Goes through the shared helper so the write is a guarded $inc
          // (filter stock >= quantity) instead of an absolute $set. That is the
          // oversell protection: two people shipping returns for the same
          // product at once can no longer overwrite each other's stock.
          // No weightedAverageCost is passed, so WAC is left untouched.
          stockUpdates.push({
            id: productKey,
            change: -item.quantity,
            currentStock: newStockQuantity,
          });
        }
      }

      // ======================================================================
      // PHASE 2: RESTORE STOCK (Canceled AFTER shipping)
      // ======================================================================
      else if (
        returnStatus === "canceled" &&
        (supplierReturn.returnStatus === "shipped" ||
          supplierReturn.returnStatus === "delivered")
      ) {
        const productIds = supplierReturn.items.map((item) => item.product);
        const products = await Product.find({
          _id: { $in: productIds },
        }).session(session);
        const productMap = new Map(products.map((p) => [p._id.toString(), p]));

        // Same reason as PHASE 1: keep a running tally so repeated products log
        // the right before/after numbers.
        const restoredSoFar = new Map<string, number>();

        for (const item of supplierReturn.items) {
          const product = productMap.get(item.product.toString());
          //! I think the if block below is skipping the current iterration if the product isn't found, which we don't do in other controllers, in other controllers we are throwing an error if a prodcut isn't found.
          if (!product) continue;

          const productKey = product._id.toString();
          const stockBefore =
            product.stock + (restoredSoFar.get(productKey) || 0);
          const newStockQuantity = stockBefore + item.quantity;
          restoredSoFar.set(
            productKey,
            (restoredSoFar.get(productKey) || 0) + item.quantity,
          );

          // CRITICAL FIX: The items are just coming back. WAC remains the same.
          const currentWac = product.weightedAverageCost;

          stockLogs.push({
            product: product._id,
            unitCost: formatNumberToFixed(item.unitRefundAmount, 4),
            previousStock: stockBefore,
            currentStock: newStockQuantity,
            previousWac: currentWac,
            currentWac: currentWac,
            totalValueChange: formatNumberToFixed(
              item.quantity * currentWac,
              2,
            ),
            change: item.quantity,
            reason: "supplier-return-cancellation",
            user: user._id,
            referenceId: supplierReturn._id,
            referenceType: MODEL_NAMES.SUPPLIER_RETURN,
          });

          // Increments need no guard, but routing them through the same helper
          // keeps isAvailable derived in one place.
          stockUpdates.push({
            id: productKey,
            change: item.quantity,
            currentStock: newStockQuantity,
          });
        }
      }

      // ======================================================================
      // PHASE 3: SETTLEMENT — only when the supplier ACCEPTS the return
      // ======================================================================
      // "completed" means the supplier inspected the goods and agreed to the
      // refund. That is the FINANCIAL event; shipping is only a physical one.
      //
      //  - supplier_credit: this return BECOMES the store credit document. Its
      //    unspent value is `grandTotalRefund - creditApplied`. We write NO
      //    FinancialTransaction, because no money moved — a ledger row would
      //    inflate income and then double-count when the credit is spent. The
      //    ledger entry happens later, in paySupplierInvoice, which draws this
      //    credit down by bumping `creditApplied` here.
      //  - cash-like: nothing financial happens here either. The money is
      //    recorded when it actually arrives, via receiveSupplierRefund, as a
      //    `refund_in` row.
      //
      // `refundAmountReceived` is NOT touched for store credit: nothing was
      // received. That field belongs to cash refunds only; for credit returns
      // the trackers are `creditApplied` / `creditStatus`.
      //
      // Either way the ORIGINAL INVOICE IS NOT TOUCHED. Its grandTotal stays
      // what the supplier billed, and a paid invoice never re-opens.
      const isCompleting =
        returnStatus === "completed" &&
        supplierReturn.returnStatus !== "completed";

      // Snapshot what this return currently contributes to the supplier's store
      // credit, BEFORE the status changes (see supplierBalance.service).
      const creditBefore = returnStoreCreditContribution(supplierReturn);

      // 4. Update core document fields
      if (returnStatus) supplierReturn.returnStatus = returnStatus;
      if (notes) supplierReturn.notes = notes;
      // Records when the credit became available, which is what orders the
      // FIFO draw-down when it is later spent.
      if (isCompleting) supplierReturn.completedAt = new Date();

      // refundStatus and creditStatus are derived by the model's
      // pre("validate") hook from refundMethod / refundAmountReceived /
      // creditApplied, so controllers never set them by hand.

      // 5. Execute DB Writes
      if (stockLogs.length > 0) {
        await StockLogs.create(stockLogs, { session, ordered: true });
      }
      if (stockUpdates.length > 0) {
        await updateProductsStock(stockUpdates, session);
      }

      await supplierReturn.save({ session });

      // 6. Supplier balance, AFTER the save so derive/shadow mode reads back the
      //    new state. For a supplier_credit return reaching "completed" this
      //    grants grandTotalRefund of store credit; every other transition has
      //    a delta of 0.
      await syncSupplierBalances(
        supplierReturn.supplier,
        {
          storeCredit:
            returnStoreCreditContribution(supplierReturn) - creditBefore,
        },
        session,
      );

      return supplierReturn;
    });

    return res.status(200).json({
      message: `Supplier return marked as ${updatedReturn.returnStatus}`,
      data: updatedReturn,
    });
  },
);
// export const updateReturnStatus = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     await runTransactionWithRetry(async (session) => {
//       const { id } = req.params;
//       const { returnStatus, notes } : SupplierUpdateReturnStatusInput = req.body;

//       const user = req.user;
//       if (!user) {
//         throw new AppError("Unauthorized", 401);
//       }
//       // 1. Fetch the return document
//       const supplierReturn = await SupplierReturn.findById(id).session(session);
//       if (!supplierReturn) {
//         throw new AppError("Supplier return not found", 404);
//       }

//       const stockLogs: any[] = [];
//       const productUpdates: any[] = [];
//       // 2. Handle Stock and WAC deduction if moving from DRAFT to SHIPPED
//       // !Shouldn't we make the calculation if the new status is shipped || deilverd
//       if (
//         returnStatus === "shipped" &&
//         supplierReturn.returnStatus === "draft"
//       ) {
//         const productIds = supplierReturn.items.map((item) => item.product);
//         const products = await Product.find({
//           _id: { $in: productIds },
//         }).session(session);
//         const productMap = new Map(products.map((p) => [p._id.toString(), p]));

//         for (const item of supplierReturn.items) {
//           const product = productMap.get(item.product.toString());

//           if (!product) {
//             throw new AppError(
//               `Product missing from database: ${item.product}`,
//               404,
//             );
//           }

//           if (product.stock < item.quantity) {
//             throw new AppError(
//               `Cannot ship return! Insufficient stock for product ID ${product._id}. You are trying to return ${item.quantity}, but only have ${product.stock} on the shelf.`,
//               400,
//             );
//           }

//           // --- WAC RECALCULATION MATH ---
//           // Step A: Calculate the total monetary value of current stock before we remove anything
//           const currentTotalStockValue =
//             product.stock * product.weightedAverageCost;

//           // Step B: Calculate the value of what we are returning
//           // (We use unitRefundAmount because this is the actual money leaving our inventory system)
//           const returnedValue = item.quantity * item.unitRefundAmount;

//           // Step C: Update the physical stock quantity
//           const newStockQuantity = product.stock - item.quantity;
//           if (newStockQuantity < 0) {
//             throw new AppError(
//               `Insufficient stock for product ID ${product._id}. You are trying to return ${item.quantity}, but only have ${product.stock} on the shelf.`,
//               400,
//             );
//           }
//           // Step D: Calculate the new WAC for the remaining items
//           if (newStockQuantity > 0) {
//             const newTotalStockValue = currentTotalStockValue - returnedValue;

//             // Safety check: WAC shouldn't mathematically fall below 0, but if accounting is weird, cap it at 0.
//             const newWacRaw = newTotalStockValue / newStockQuantity;
//             const newWac = Math.max(0, formatNumberToFixed(newWacRaw, 4));
//             stockLogs.push({
//               product: product._id,
//               unitCost: formatNumberToFixed(item.unitRefundAmount, 4),
//               previousStock: product.stock,
//               currentStock: newStockQuantity,
//               previousWAC: product.weightedAverageCost,
//               currentWAC: newWac,
//               totalValueChange: formatNumberToFixed(returnedValue, 2),
//               change: -item.quantity,
//               reason: "supplier-return",
//               user: user._id,
//               referenceId: supplierReturn._id,
//               referenceType: MODEL_NAMES.SUPPLIER_RETURN,
//             });

//             productUpdates.push({
//               updateOne: {
//                 filter: { _id: product._id },
//                 update: {
//                   $inc: { stock: -item.quantity },
//                   $set: { weightedAverageCost: newWac },
//                 },
//               },
//             });

//             product.stock -= item.quantity;
//             product.weightedAverageCost = newWac;
//             //! What does this else block do? i noticed above that if the new stock is lower than 0 we throw an error and if it is above and only if it is above we enter to make the re-calculations, but if it is 0 it enters this else block, doing nothing. That means if the new stock === 0 we actually log nothing to the stock logs and we don't adjust the product stock
//           } else {
//             // If we returned the very last item on the shelf, keep the previous WAC
//             // so the next time we buy it, we have a baseline price.
//           }
//         }
//       } // --- 2. RESTORE STOCK (Rejected by supplier, returned to garage) ---
//       else if (
//         returnStatus === "canceled" &&
//         (supplierReturn.returnStatus === "shipped" ||
//           supplierReturn.returnStatus === "delivered")
//       ) {
//         const productIds = supplierReturn.items.map((item) => item.product);
//         const products = await Product.find({
//           _id: { $in: productIds },
//         }).session(session);
//         const productMap = new Map(products.map((p) => [p._id.toString(), p]));

//         for (const item of supplierReturn.items) {
//           const product = productMap.get(item.product.toString());
//           if (!product) continue; // Is the continue here means that the loop will skip the current iteration and go onto the next?

//           // Step A: Calculate current total value
//           const currentTotalStockValue =
//             product.stock * product.weightedAverageCost;

//           // Step B: Calculate the value coming BACK into the garage
//           const returnedValue = item.quantity * item.unitRefundAmount;

//           // Step C: Add the physical stock back
//           const newStockQuantity = product.stock + item.quantity;

//           // Step D: Recalculate WAC (blending the returning items back into inventory)
//           const newTotalStockValue = currentTotalStockValue + returnedValue;
//           const newWac =
//             newStockQuantity > 0
//               ? formatNumberToFixed(newTotalStockValue / newStockQuantity, 4)
//               : product.weightedAverageCost;

//           // Push to stockLogs (Note the positive change and "return-cancellation" reason)
//           stockLogs.push({
//             product: product._id,
//             unitCost: formatNumberToFixed(item.unitRefundAmount, 4),
//             previousStock: product.stock,
//             currentStock: newStockQuantity,
//             previousWAC: product.weightedAverageCost,
//             currentWAC: newWac,
//             change: item.quantity, // POSITIVE!
//             reason: "supplier-return-cancellation",
//             user: user._id,
//             referenceId: supplierReturn._id,
//             referenceType: MODEL_NAMES.SUPPLIER_RETURN,
//           });

//           // Push to productUpdates
//           productUpdates.push({
//             updateOne: {
//               filter: { _id: product._id },
//               update: {
//                 $inc: { stock: item.quantity }, // POSITIVE!
//                 $set: { weightedAverageCost: newWac },
//               },
//             },
//           });

//           product.stock += item.quantity;
//           product.weightedAverageCost = newWac;
//         }
//       }
//       // 3. Prevent going backwards from shipped to draft (Audit protection)
//       if (returnStatus === "draft" && supplierReturn.returnStatus !== "draft") {
//         throw new AppError(
//           "Cannot revert a processed return back to draft status.",
//           400,
//         );
//       }

//       // 4. Update fields
//       if (returnStatus) supplierReturn.returnStatus = returnStatus;
//       supplierReturn.refundStatus = determineSupplierRefundStatus(
//         supplierReturn.grandTotalRefund,
//         supplierReturn.refundAmountReceived,
//       );

//       if (notes) supplierReturn.notes = notes;

//       if (stockLogs.length > 0) {
//         await StockLogs.create(stockLogs, { session, ordered: true });
//       }
//       if (productUpdates.length > 0) {
//         await Product.bulkWrite(productUpdates, { session, ordered: true });
//       }

//       await supplierReturn.save({ session });

//       return res.status(200).json({
//         message: "Supplier return status updated successfully",
//         data: supplierReturn,
//       });
//     });
//   },
// );

export const deleteSupplierReturn = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { id } = req.params;

    const supplierReturn = await SupplierReturn.findById(id);

    if (!supplierReturn) {
      throw new AppError("Supplier return not found", 404);
    }

    // BUSINESS LOGIC: Only drafts can be deleted
    if (supplierReturn.returnStatus !== "draft") {
      throw new AppError(
        `Cannot delete a return with status '${supplierReturn.returnStatus}'. You must cancel it instead to reverse the inventory changes.`,
        400,
      );
    }

    await supplierReturn.deleteOne();

    return res.status(200).json({
      message: "Supplier return deleted successfully",
      data: null,
    });
  },
);

export const writeOffSupplierReturnBalance = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const updatedReturn = await runTransactionWithRetry(async (session) => {
      const { id } = req.params;
      const { notes }: WriteOffSupplierReturnInput = req.body;
      const user = req.user;

      if (!user) throw new AppError("Unauthorized", 401);

      const supplierReturn = await SupplierReturn.findById(id).session(session);
      if (!supplierReturn) throw new AppError("Supplier return not found", 404);

      // Write-offs close a CASH refund that came up a few cents short. A
      // supplier_credit return has no pending cash to write off; its
      // unspent credit simply stays available.
      if (supplierReturn.refundMethod === "supplier_credit") {
        throw new AppError(
          "Store-credit returns have no cash refund to write off. Unspent credit remains available on the supplier.",
          400,
        );
      }

      // 1. Calculate the exact discrepancy
      const remainingBalance =
        supplierReturn.grandTotalRefund -
        (supplierReturn.refundAmountReceived || 0);

      if (remainingBalance <= 0) {
        throw new AppError("This return is already fully refunded.", 400);
      }

      // 2. 🚨 THE WRITE-OFF LIMIT 🚨
      // Prevent employees from writing off large missing payments.
      // E.g., Maximum allowed write-off is 1 dollar (or whatever local currency unit).
      const MAX_WRITE_OFF_LIMIT = 1.0;

      if (remainingBalance > MAX_WRITE_OFF_LIMIT) {
        throw new AppError(
          `Balance (${remainingBalance}) exceeds the maximum allowed write-off limit (${MAX_WRITE_OFF_LIMIT}).`,
          400,
        );
      }

      // 3. Log the missing pennies to the Financial Ledger as an expense/loss
      await FinancialTransaction.create(
        [
          {
            transactionType: "expense", // We are taking a tiny loss to close the books
            amount: remainingBalance,
            paymentMethod: "write_off", // Special method for accountants
            referenceType: MODEL_NAMES.SUPPLIER_RETURN,
            referenceId: supplierReturn._id,
            description: `Small balance write-off applied to close Return ${supplierReturn.returnNumber}. ${notes || ""}`,
            recordedBy: user._id,
          },
        ],
        { session },
      );

      // 4. Force the document to complete
      // We add the written-off amount to the received amount so the math perfectly
      // balances. The model hook then derives refundStatus = "received".
      supplierReturn.refundAmountReceived += remainingBalance;

      await supplierReturn.save({ session });

      // No supplier balance change: cash-like returns never touch
      // totalUnpaidInvoices or availableStoreCredit.
      return supplierReturn;
    });

    return res.status(200).json({
      message: "Small balance successfully written off and return closed.",
      data: updatedReturn,
    });
  },
);
