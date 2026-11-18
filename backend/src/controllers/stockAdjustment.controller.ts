import { Request, Response } from "express";
import { catchAsync } from "../utils/catchAsync";
import { runTransactionWithRetry } from "../utils/transactionRetry";
import { AppError } from "../utils/appError";
import { Product } from "../models/product.model";
import StockLogs, { IStockLog } from "../models/stockLogsModel";
import { CreateStockAdjustmentInputs } from "../validators/stockAdjustment.validator";
import { StockAdjustment } from "../models/stockAdjustment.model";
import { assertQuantityFitsUnit, formatNumberToFixed } from "../utils/helper";
import { MODEL_NAMES } from "../@types/modelNames";
import { updateProductsStock, UpdateStock } from "./product.controller";
import { getStockHolds } from "../services/stockHolds.service";

//! There are alot of missing controller here
//  Still missing: list / read, cancel-or-reject, edit-while-pending, and a
//  "draft" path (create goes straight to pending_approval, so the `draft`
//  status is currently unreachable).

/**
 * Create an adjustment for approval. NOTHING MOVES HERE - the stock is only
 * touched when it is approved, so this endpoint's whole job is to record a
 * claim and check that the claim is plausible.
 */
export const createStockAdjustment = catchAsync(
  async (req: Request, res: Response) => {
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const adjustment = await runTransactionWithRetry(async (session) => {
      const { reason, items, notes }: CreateStockAdjustmentInputs = req.body;

      const productIdsSet = Array.from(
        new Set(items.map((item) => item.product.toString())),
      );

      // One line per product. Two lines for the same product would have to
      // share this document's reason anyway, and they make every tally below
      // (and the admin reading it) ambiguous for no gain.
      if (productIdsSet.length !== items.length) {
        throw new AppError(
          "Each product may appear only once in an adjustment. Combine the lines for that product.",
          400,
        );
      }

      const products = await Product.find({
        _id: { $in: productIdsSet },
      }).session(session);
      const productsMap = new Map(products.map((p) => [p._id.toString(), p]));

      // What is already promised to draft returns and other pending
      // adjustments. ON-HAND IS NOT AVAILABLE: without this, the same 10
      // units could be committed twice and the conflict surfaced only when
      // the second document was confirmed. See stockHolds.service.
      const holds = await getStockHolds(productIdsSet, session);

      const processedItems = [];

      for (const item of items) {
        const product = productsMap.get(item.product.toString());
        if (!product) {
          throw new AppError(`Product ${item.product} not found`, 404);
        }

        // Needs the product, so it cannot be a Zod rule.
        assertQuantityFitsUnit(product, item.quantity);

        const wac = product.weightedAverageCost || 0;
        const isIncrease = item.quantity > 0;

        // --- can we actually take them off the shelf? -------------------
        if (!isIncrease) {
          const held = holds.get(product._id.toString()) || 0;
          const available = (product.stock || 0) - held;
          const wanted = Math.abs(item.quantity);

          if (wanted > available) {
            throw new AppError(
              `Cannot report ${wanted} units of ${product.name} as missing. ${product.stock} are in stock${held ? ` and ${held} are already reserved by a draft return or another pending adjustment` : ""}, leaving ${available} available.`,
              400,
            );
          }
        }

        // --- what are the units worth? ----------------------------------
        //
        // A decrease always leaves at the current average, and a found unit
        // joins the pool it is found in, so WAC decides the cost. The one
        // case WAC cannot answer is a product that was never received on a
        // supplier invoice: `weightedAverageCost` defaults to 0 and nothing
        // but a receipt or a cost adjustment ever writes it. Valuing found
        // units at 0 would put them on the shelf free and report 100% margin
        // on every later sale, for ever.
        //
        // So a cost may be SUPPLIED, and only then. It may not override a
        // real WAC: that would be two cost formulas over one pool - the same
        // mistake as taking returned goods out at invoice cost - and it
        // would let anyone mark inventory up with one field and no document
        // behind it.
        let effectiveCost = wac;

        if (isIncrease && wac <= 0) {
          if (typeof item.unitCost !== "number" || item.unitCost <= 0) {
            throw new AppError(
              `${product.name} has no cost on record (it has never been received on a supplier invoice), so found units cannot be valued automatically. Send a unitCost for this line.`,
              400,
            );
          }
          effectiveCost = item.unitCost;
        } else if (
          typeof item.unitCost === "number" &&
          Math.abs(item.unitCost - wac) >= 0.01
        ) {
          throw new AppError(
            `${product.name} already has a weighted average cost of ${wac}, so a unitCost of ${item.unitCost} cannot be applied. Units leave and join the pool at its average; correct the cost basis with a supplier invoice cost adjustment instead.`,
            400,
          );
        }

        const cost = formatNumberToFixed(effectiveCost, 4);

        processedItems.push({
          product: product._id,
          quantity: item.quantity, // signed
          reason: item.reason ?? reason,
          unitCost: cost,
          // Re-stamped at approval; kept so the drift is on the record.
          unitCostAtRequest: cost,
          totalValue: formatNumberToFixed(item.quantity * cost, 2),
        });
      }

      const stockAdjustment = new StockAdjustment({
        // `adjustmentType` and the totals are derived by the model hook.
        reason,
        status: "pending_approval", // Skips draft, goes straight to manager
        items: processedItems,
        notes,
        adjustedBy: user._id,
      });

      await stockAdjustment.save({ session });

      return stockAdjustment;
    });

    return res.status(201).json({
      status: "success",
      message: "Stock adjustment created and pending approval",
      data: { data: adjustment },
    });
  },
);

/**
 * Approve an adjustment and move the stock.
 *
 * Two things are deliberate here:
 *
 *  1. THE COST IS RE-STAMPED. Inventory leaves at the average in force when
 *     it leaves, not when a form was filled in, so every line is re-costed
 *     from the product as it stands now. `unitCostAtRequest` keeps the
 *     submitted figure and `valuationDrift` reports the difference, because
 *     committing a number the approver never saw would defeat the approval.
 *
 *  2. NO FINANCIAL TRANSACTION IS WRITTEN. See the model header: the ledger
 *     records settlements with a counterparty, and this settles nothing. The
 *     `StockLog` rows below are the financial record.
 */
export const approveStockAdjustment = catchAsync(
  async (req: Request, res: Response) => {
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const { id } = req.params;

      // 1. Fetch the Adjustment
      const adjustment = await StockAdjustment.findById(id).session(session);
      if (!adjustment) throw new AppError("Adjustment not found", 404);

      // Only a document that was actually submitted for approval may be
      // approved. The old check tested `=== "completed"` alone, which let a
      // CANCELED adjustment be approved and move stock.
      if (adjustment.status !== "pending_approval") {
        const why =
          adjustment.status === "completed"
            ? "has already been approved"
            : adjustment.status === "canceled"
              ? "was canceled"
              : "is still a draft and has not been submitted for approval";
        throw new AppError(
          `Adjustment ${adjustment.adjustmentNumber} ${why}.`,
          400,
        );
      }

      const productIds = adjustment.items.map((item) => item.product);
      const productIdsSet = Array.from(
        new Set(productIds.map((id: any) => id.toString())),
      );
      const products = await Product.find({
        _id: { $in: productIdsSet },
      }).session(session);
      if (productIdsSet.length !== products.length)
        throw new AppError(
          `One or more items can missing from the main products catalog`,
          404,
        );

      const productsMap = new Map(products.map((p) => [p._id.toString(), p]));

      const logs: IStockLog[] = [];
      const stockUpdates: UpdateStock[] = [];
      const estimatedBefore = adjustment.estimatedTotalValue;

      // 2. Loop through items, re-cost them, and move the physical stock
      for (const item of adjustment.items) {
        const product = productsMap.get(item.product.toString());
        if (!product)
          throw new AppError(`Product ${item.product} not found`, 404);

        // Already signed on the line.
        const changeAmount = item.quantity;

        if (product.stock + changeAmount < 0) {
          throw new AppError(
            `Approving this would result in negative stock for ${product.name}. Current stock: ${product.stock}`,
            400,
          );
        }

        const previousStock = product.stock;
        const previousWac = product.weightedAverageCost || 0;
        const newStock = previousStock + changeAmount;

        // RE-COST. Prefer the live average; fall back to the figure the line
        // was raised with, which for a product with no cost basis IS the
        // cost the admin supplied at submission.
        const effectiveCost = formatNumberToFixed(
          previousWac > 0 ? previousWac : item.unitCostAtRequest || 0,
          4,
        );

        // NOTE: Standard accounting rule -> shrinkage and found stock happen
        // at the CURRENT average, so WAC does not move: value leaves or
        // joins at the rate the pool is already carrying.
        //
        // The exception is a pool with no cost basis at all. An increase into
        // a WAC of 0 at a supplied cost ESTABLISHES the average, the same way
        // a receipt would - there is no average to preserve. Every other case
        // leaves it alone.
        let currentWac = previousWac;
        if (changeAmount > 0 && previousWac <= 0 && effectiveCost > 0) {
          currentWac = formatNumberToFixed(
            (previousWac * previousStock + changeAmount * effectiveCost) /
              newStock,
            4,
          );
        }

        stockUpdates.push({
          id: product._id.toString(),
          change: changeAmount,
          currentStock: newStock,
          // Only sent when it actually moved, so the usual case leaves the
          // stored average untouched.
          ...(currentWac !== previousWac
            ? { newWeightedAverageCost: currentWac }
            : {}),
        });

        item.unitCost = effectiveCost;
        item.totalValue = formatNumberToFixed(changeAmount * effectiveCost, 2);

        // 3. The stock log, which is also the financial record.
        //
        // Movement row: `change` carries the direction and `unitCost` is a
        // positive magnitude, so change x unitCost === totalValueChange,
        // signed. Negative when value leaves the shelf.
        logs.push({
          product: product._id,
          change: changeAmount,
          previousStock,
          currentStock: newStock,
          unitCost: Math.abs(effectiveCost),
          previousWac,
          currentWac,
          totalValueChange: formatNumberToFixed(
            changeAmount * effectiveCost,
            2,
          ),
          reason: "stock-adjustment",
          referenceId: adjustment._id,
          referenceType: MODEL_NAMES.STOCK_ADJUSTMENT,
          user: user._id,
        } as unknown as IStockLog);
      }

      // 4. Move the stock through the shared helper - one write per product,
      //    carrying the `$inc`, `isAvailable` and any WAC change together.
      //    It applies the guard filter (a decrement cannot match a product
      //    that no longer has the units) and checks matchedCount. The
      //    hand-rolled bulkWrite this replaces had neither, and `min: 0` on
      //    Product.stock does not apply to `$inc`.
      if (stockUpdates.length) {
        await updateProductsStock(stockUpdates, session);
        await StockLogs.create(logs, { session, ordered: true });
      }

      // 5. Finalize the Adjustment Document. The hook recomputes the totals
      //    from the re-stamped line costs.
      adjustment.status = "completed";
      adjustment.approvedBy = user._id;
      adjustment.approvedAt = new Date();
      await adjustment.save({ session });

      return {
        adjustment,
        // What the approver was shown versus what was committed.
        submittedValue: estimatedBefore,
        approvedValue: adjustment.totalAdjustmentValue,
        valuationDrift: adjustment.valuationDrift,
      };
    });

    return res.status(200).json({
      status: "success",
      message: result.valuationDrift
        ? `Stock adjustment approved. Costs moved since it was submitted: committed ${result.approvedValue} instead of ${result.submittedValue}.`
        : "Stock adjustment approved and stock updated",
      data: result,
    });
  },
);
