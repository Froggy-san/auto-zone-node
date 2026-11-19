import mongoose from "mongoose";
import { Request, Response } from "express";
import { catchAsync } from "../utils/catchAsync";
import { runTransactionWithRetry } from "../utils/transactionRetry";
import { AppError } from "../utils/appError";
import { Product } from "../models/product.model";
import StockLogs, { IStockLog } from "../models/stockLogsModel";
import {
  CancelStockAdjustmentInputs,
  CreateStockAdjustmentInputs,
  UpdateStockAdjustmentInputs,
} from "../validators/stockAdjustment.validator";
import {
  AdjustmentReason,
  StockAdjustment,
} from "../models/stockAdjustment.model";
import { assertQuantityFitsUnit, formatNumberToFixed } from "../utils/helper";
import { MODEL_NAMES } from "../@types/modelNames";
import { updateProductsStock, UpdateStock } from "./product.controller";
import { getStockHolds } from "../services/stockHolds.service";
import { getAll, getOne } from "../utils/controllerFactory";

/**
 * THE LIFE OF AN ADJUSTMENT
 * -------------------------------------------------------------------------
 *   draft  --submit-->  pending_approval  --approve-->  completed
 *     \                        /
 *      ----------cancel--------
 *
 * `completed` is terminal and `canceled` is terminal. There is deliberately
 * NO delete endpoint and no edit after approval:
 *
 *  - A completed adjustment MOVED STOCK and wrote `StockLog` rows. The
 *    correction for a wrong one is another adjustment in the opposite
 *    direction, because that is what actually happened - the units moved and
 *    then moved back, and the record should say so. Rewriting the original
 *    would leave the stock logs describing a document that no longer matches.
 *  - A claim that was made and then killed is the audit trail, not noise:
 *    "40 brake pads reported missing, rejected by X" is precisely what a
 *    stock loss review needs. Deleting it would also leave a hole in the
 *    ADJ- counter sequence with nothing to explain it, the same reason
 *    `reopenShortClosedItem` voids a credit note instead of deleting it.
 */

const ADJUSTMENT_POPULATE = [
  { path: "adjustedBy", select: "username email role" },
  { path: "approvedBy", select: "username email role" },
  { path: "canceledBy", select: "username email role" },
  {
    path: "items.product",
    select: "name stock weightedAverageCost unitOfMeasurement",
  },
];

export const getAllStockAdjustments = getAll(
  StockAdjustment,
  ADJUSTMENT_POPULATE,
);

export const getStockAdjustmentById = getOne(
  StockAdjustment,
  ADJUSTMENT_POPULATE,
);

// ===========================================================================
// SHARED: turning requested lines into storable, costed, plausible lines
// ===========================================================================

/** A line as it arrives, from a request body or from the stored document. */
type IncomingLine = {
  /** Present when an existing subdocument is being kept, so it keeps its id. */
  _id?: mongoose.Types.ObjectId;
  product: mongoose.Types.ObjectId | string;
  quantity: number;
  reason?: AdjustmentReason;
  /**
   * A cost the CLIENT sent in this request. Subject to the override rule
   * below: it may establish a cost basis, never contradict one.
   */
  unitCost?: number;
  /**
   * What the line already said, carried forward across an edit. NOT a claim,
   * so it is not subject to the override rule - it is only ever consulted
   * when there is no WAC for it to contradict.
   */
  priorUnitCost?: number;
};

/**
 * Validate and cost a whole line-up, for create, edit and submit alike.
 *
 * Each of those three is the same question asked at a different moment - "are
 * these lines plausible right now, and what are the units worth right now?" -
 * and the answer moves between them: WAC drifts as receipts land, and the
 * shelf changes as other documents are raised. Three copies of this would
 * drift apart line by line, and the costing rules below are the part of this
 * feature most expensive to get subtly wrong.
 */
const resolveAdjustmentLines = async ({
  lines,
  documentReason,
  session,
  excludeAdjustmentId,
}: {
  lines: IncomingLine[];
  documentReason: AdjustmentReason;
  session: mongoose.mongo.ClientSession;
  excludeAdjustmentId?: mongoose.Types.ObjectId | string;
}) => {
  if (!lines.length) {
    throw new AppError("An adjustment must have at least one line.", 400);
  }

  const productIds = Array.from(
    new Set(lines.map((line) => line.product.toString())),
  );

  // One line per product. Two lines for the same product would have to share
  // this document's reason anyway, and they make every tally below (and the
  // admin reading it) ambiguous for no gain.
  if (productIds.length !== lines.length) {
    throw new AppError(
      "Each product may appear only once in an adjustment. Combine the lines for that product.",
      400,
    );
  }

  const products = await Product.find({ _id: { $in: productIds } }).session(
    session,
  );
  const productsMap = new Map(products.map((p) => [p._id.toString(), p]));

  // What is already promised to draft returns and other open adjustments.
  // ON-HAND IS NOT AVAILABLE: without this, the same 10 units could be
  // committed twice and the conflict would surface only when the second
  // document was confirmed. See stockHolds.service.
  //
  // This document is excluded from its own holds: its stored lines are being
  // replaced by the line-up being validated, so counting them would have it
  // compete with itself.
  const holds = await getStockHolds(productIds, session, {
    excludeAdjustmentId,
  });

  const processedItems = [];

  for (const line of lines) {
    const product = productsMap.get(line.product.toString());
    if (!product) {
      throw new AppError(`Product ${line.product} not found`, 404);
    }

    // Needs the product document, so it cannot be a Zod rule.
    assertQuantityFitsUnit(product, line.quantity);

    const wac = product.weightedAverageCost || 0;
    const isIncrease = line.quantity > 0;

    // --- can we actually take them off the shelf? ------------------------
    if (!isIncrease) {
      const held = holds.get(product._id.toString()) || 0;
      const available = (product.stock || 0) - held;
      const wanted = Math.abs(line.quantity);

      if (wanted > available) {
        throw new AppError(
          `Cannot report ${wanted} units of ${product.name} as missing. ${product.stock} are in stock${held ? ` and ${held} are already reserved by a draft return or another open adjustment` : ""}, leaving ${available} available.`,
          400,
        );
      }
    }

    // --- what are the units worth? ---------------------------------------
    //
    // A decrease always leaves at the current average, and a found unit joins
    // the pool it is found in, so WAC decides the cost. The one case WAC
    // cannot answer is a product that was never received on a supplier
    // invoice: `weightedAverageCost` defaults to 0 and nothing but a receipt
    // or a cost adjustment ever writes it. Valuing found units at 0 would put
    // them on the shelf free and report 100% margin on every later sale, for
    // ever.
    //
    // So a cost may be SUPPLIED, and only then. It may not override a real
    // WAC: that would be two cost formulas over one pool - the same mistake
    // as taking returned goods out at invoice cost - and it would let anyone
    // mark inventory up with one field and no document behind it.
    let effectiveCost = wac;

    if (isIncrease && wac <= 0) {
      // Either a cost sent now, or the one this line was already carrying.
      const supplied =
        typeof line.unitCost === "number" ? line.unitCost : line.priorUnitCost;

      if (typeof supplied !== "number" || supplied <= 0) {
        throw new AppError(
          `${product.name} has no cost on record (it has never been received on a supplier invoice), so found units cannot be valued automatically. Send a unitCost for this line.`,
          400,
        );
      }
      effectiveCost = supplied;
    } else if (
      typeof line.unitCost === "number" &&
      Math.abs(line.unitCost - wac) >= 0.01
    ) {
      throw new AppError(
        `${product.name} already has a weighted average cost of ${wac}, so a unitCost of ${line.unitCost} cannot be applied. Units leave and join the pool at its average; correct the cost basis with a supplier invoice cost adjustment instead.`,
        400,
      );
    }

    const cost = formatNumberToFixed(effectiveCost, 4);

    processedItems.push({
      // Kept so an edit does not hand the client a new line id every time.
      ...(line._id ? { _id: line._id } : {}),
      product: product._id,
      quantity: line.quantity, // signed
      reason: line.reason ?? documentReason,
      unitCost: cost,
      // Re-stamped at approval; kept so the drift is on the record.
      unitCostAtRequest: cost,
      totalValue: formatNumberToFixed(line.quantity * cost, 2),
    });
  }

  return processedItems;
};

/** The statuses that may still be edited, submitted or cancelled. */
const isOpen = (status: string) =>
  status === "draft" || status === "pending_approval";

/** Why a document cannot be touched any more, in the admin's words. */
const closedReason = (status: string) =>
  status === "completed"
    ? "has already been approved and moved the stock"
    : "was canceled";

// ===========================================================================
// CREATE
// ===========================================================================

/**
 * Create an adjustment. NOTHING MOVES HERE - the stock is only touched when it
 * is approved, so this endpoint's whole job is to record a claim and check
 * that the claim is plausible.
 *
 * `status` decides whether it is parked as a `draft` (a count sheet still
 * being worked through) or sent straight for approval. Both hold stock
 * advisorily, so a half-finished count cannot be committed twice over.
 */
export const createStockAdjustment = catchAsync(
  async (req: Request, res: Response) => {
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const adjustment = await runTransactionWithRetry(async (session) => {
      const { reason, items, notes, status }: CreateStockAdjustmentInputs =
        req.body;

      const processedItems = await resolveAdjustmentLines({
        lines: items as IncomingLine[],
        documentReason: reason,
        session,
      });

      const stockAdjustment = new StockAdjustment({
        // `adjustmentType` and the totals are derived by the model hook.
        reason,
        status,
        items: processedItems,
        notes,
        adjustedBy: user._id,
        ...(status === "pending_approval" ? { submittedAt: new Date() } : {}),
      });

      await stockAdjustment.save({ session });

      return stockAdjustment;
    });

    return res.status(201).json({
      status: "success",
      message:
        adjustment.status === "draft"
          ? "Stock adjustment saved as a draft"
          : "Stock adjustment created and pending approval",
      data: { data: adjustment },
    });
  },
);

// ===========================================================================
// EDIT (draft or pending approval)
// ===========================================================================

/**
 * Edit an adjustment that has not been approved yet.
 *
 * TWO THINGS ARE DELIBERATE.
 *
 *  1. `items` IS A PARTIAL LIST, merged by the line's own `_id`. Assigning the
 *     payload to `items` would delete every line the admin did not resend,
 *     and sending no items at all would wipe the lot. A line with no `_id` is
 *     a new line - a count sheet grows as the shelf is walked - and removing
 *     one is explicit through `removeItemIds`, because an omission cannot
 *     mean both "leave this alone" and "delete this".
 *
 *  2. AN EDIT UN-SUBMITS IT. Changing the figures under a document that is
 *     sitting in front of an approver means their approval would cover
 *     numbers they never saw, so it goes back to `draft` and has to be
 *     submitted again. That is weak while one admin can do both halves (see
 *     `selfApproved` on the model), but it keeps the audit trail honest -
 *     `submittedAt` is always after the last edit - and it is the behaviour
 *     that becomes a real control the moment there is a second role.
 */
export const updateStockAdjustment = catchAsync(
  async (req: Request, res: Response) => {
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const { id } = req.params;
      const {
        reason,
        notes,
        items,
        removeItemIds,
      }: UpdateStockAdjustmentInputs = req.body;

      const adjustment = await StockAdjustment.findById(id).session(session);
      if (!adjustment) throw new AppError("Adjustment not found", 404);

      if (!isOpen(adjustment.status)) {
        throw new AppError(
          `Adjustment ${adjustment.adjustmentNumber} ${closedReason(adjustment.status)} and can no longer be edited.${
            adjustment.status === "completed"
              ? " Raise a new adjustment in the opposite direction instead - the stock did move, and the correction is another count event, not a rewrite of this one."
              : ""
          }`,
          400,
        );
      }

      const storedById = new Map(
        (adjustment.items as any[]).map((item) => [String(item._id), item]),
      );

      const removing = new Set((removeItemIds ?? []).map(String));
      for (const lineId of removing) {
        if (!storedById.has(lineId)) {
          throw new AppError(
            `Line ${lineId} is not on this adjustment, so it cannot be removed.`,
            400,
          );
        }
      }

      const edits = new Map<string, any>();
      const additions: IncomingLine[] = [];

      for (const line of items ?? []) {
        if (!line._id) {
          additions.push(line as IncomingLine);
          continue;
        }
        const lineId = String(line._id);

        if (!storedById.has(lineId)) {
          throw new AppError(
            `Line ${lineId} is not on this adjustment. Omit the _id to add a new line.`,
            400,
          );
        }
        if (edits.has(lineId)) {
          throw new AppError(
            `Line ${lineId} appears more than once in this request. Send each line at most once.`,
            400,
          );
        }
        if (removing.has(lineId)) {
          throw new AppError(
            `Line ${lineId} is being edited and removed in the same request. Pick one.`,
            400,
          );
        }
        edits.set(lineId, line);
      }

      // MERGE, do not replace.
      const merged: IncomingLine[] = [];

      for (const existing of adjustment.items as any[]) {
        const lineId = String(existing._id);
        if (removing.has(lineId)) continue;

        const edit = edits.get(lineId);

        merged.push({
          _id: existing._id,
          product: edit?.product ?? existing.product,
          quantity: edit?.quantity ?? existing.quantity,
          reason: edit?.reason ?? existing.reason,
          // A cost sent NOW is a claim and is checked against the product's
          // WAC. The stored one is not: it was stamped when the WAC was
          // whatever it was then, so re-submitting it as a claim would be
          // rejected the moment a receipt moved the average. It is only
          // consulted when the pool still has no cost at all.
          unitCost: edit?.unitCost,
          priorUnitCost: existing.unitCost,
        });
      }

      merged.push(...additions);

      if (!merged.length) {
        throw new AppError(
          "An adjustment must keep at least one line. Cancel it instead of emptying it.",
          400,
        );
      }

      const processedItems = await resolveAdjustmentLines({
        lines: merged,
        documentReason: reason ?? adjustment.reason,
        session,
        excludeAdjustmentId: adjustment._id,
      });

      if (reason !== undefined) adjustment.reason = reason;
      if (notes !== undefined) adjustment.notes = notes;
      adjustment.items = processedItems as any;

      const wasPending = adjustment.status === "pending_approval";
      if (wasPending) {
        adjustment.status = "draft";
        adjustment.submittedAt = undefined;
      }

      await adjustment.save({ session });

      return { adjustment, wasPending };
    });

    return res.status(200).json({
      status: "success",
      message: result.wasPending
        ? "Stock adjustment updated. It was sent back to draft because the figures changed, so submit it for approval again."
        : "Stock adjustment updated",
      data: { data: result.adjustment },
    });
  },
);

// ===========================================================================
// SUBMIT (draft -> pending approval)
// ===========================================================================

/**
 * Send a draft for approval.
 *
 * The lines are re-validated and RE-COSTED here, not just flipped: a draft may
 * be days old, and both halves of it decay. The shelf moves (the units
 * reported missing may have been sold or returned since), and WAC moves with
 * every receipt - so the figure the approver is about to be shown has to be
 * the one in force now, not the one typed when the count started.
 */
export const submitStockAdjustment = catchAsync(
  async (req: Request, res: Response) => {
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const submitted = await runTransactionWithRetry(async (session) => {
      const { id } = req.params;

      const adjustment = await StockAdjustment.findById(id).session(session);
      if (!adjustment) throw new AppError("Adjustment not found", 404);

      if (adjustment.status !== "draft") {
        const why =
          adjustment.status === "pending_approval"
            ? "is already waiting for approval"
            : closedReason(adjustment.status);
        throw new AppError(
          `Adjustment ${adjustment.adjustmentNumber} ${why}.`,
          400,
        );
      }

      const processedItems = await resolveAdjustmentLines({
        lines: (adjustment.items as any[]).map((item) => ({
          _id: item._id,
          product: item.product,
          quantity: item.quantity,
          reason: item.reason,
          priorUnitCost: item.unitCost,
        })),
        documentReason: adjustment.reason,
        session,
        excludeAdjustmentId: adjustment._id,
      });

      adjustment.items = processedItems as any;
      adjustment.status = "pending_approval";
      adjustment.submittedAt = new Date();

      await adjustment.save({ session });

      return adjustment;
    });

    return res.status(200).json({
      status: "success",
      message: "Stock adjustment submitted for approval",
      data: { data: submitted },
    });
  },
);

// ===========================================================================
// CANCEL / REJECT
// ===========================================================================

/**
 * Kill an adjustment before it moves anything - the raiser withdrawing it or
 * an approver rejecting the claim. Both are this endpoint: the transition is
 * identical and the two cases are told apart by WHO did it, which the
 * `cancellationType` virtual derives from `canceledBy` vs `adjustedBy` rather
 * than taking an answer the data already holds.
 *
 * No stock moves and no logs are written, because nothing ever moved: an open
 * adjustment is a claim, and its only effect on the world was the advisory
 * hold it placed on the shelf, which disappears with its status.
 *
 * It still runs in a transaction - not for the single write, but so a cancel
 * racing an approve cannot both succeed. The two read the same document, so
 * one of them loses on a write conflict and retries into the new status.
 */
export const cancelStockAdjustment = catchAsync(
  async (req: Request, res: Response) => {
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const canceled = await runTransactionWithRetry(async (session) => {
      const { id } = req.params;
      const { cancellationReason }: CancelStockAdjustmentInputs = req.body;

      const adjustment = await StockAdjustment.findById(id).session(session);
      if (!adjustment) throw new AppError("Adjustment not found", 404);

      if (adjustment.status === "canceled") {
        throw new AppError(
          `Adjustment ${adjustment.adjustmentNumber} is already canceled.`,
          400,
        );
      }

      if (adjustment.status === "completed") {
        throw new AppError(
          `Adjustment ${adjustment.adjustmentNumber} has already been approved and the stock has moved, so it cannot be canceled. Raise a new adjustment in the opposite direction: the units did move, and putting them back is another count event with its own approval and its own stock log.`,
          400,
        );
      }

      adjustment.status = "canceled";
      adjustment.canceledBy = user._id;
      adjustment.canceledAt = new Date();
      adjustment.cancellationReason = cancellationReason;

      await adjustment.save({ session });

      return adjustment;
    });

    return res.status(200).json({
      status: "success",
      message:
        canceled.cancellationType === "rejected"
          ? "Stock adjustment rejected"
          : "Stock adjustment withdrawn",
      data: { data: canceled },
    });
  },
);

// ===========================================================================
// APPROVE
// ===========================================================================

/**
 * Approve an adjustment and move the stock.
 *
 * Three things are deliberate here:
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
 *
 *  3. THE APPROVER MAY BE THE RAISER, for now. `Role` is `admin | user` and
 *     only an admin reaches either route, so there is nobody else to ask in a
 *     one-admin garage and refusing would simply break the feature. The model
 *     exposes `selfApproved` so it is at least reportable; a real segregation
 *     of duties needs the manager role, and probably a value threshold under
 *     which self-approval stays allowed.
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
