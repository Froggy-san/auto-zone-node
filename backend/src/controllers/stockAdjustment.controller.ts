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
  ReverseStockAdjustmentInputs,
  UpdateStockAdjustmentInputs,
} from "../validators/stockAdjustment.validator";
import {
  AdjustmentReason,
  StockAdjustment,
} from "../models/stockAdjustment.model";
import { assertQuantityFitsUnit, formatNumberToFixed } from "../utils/helper";
import { MODEL_NAMES } from "../@types/modelNames";
import { updateProductsStock, UpdateStock } from "./product.controller";
import { getStockHolds, StockHolds } from "../services/stockHolds.service";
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
 *    That opposite document is `POST /:id/reverse`, which builds it from the
 *    original rather than leaving the admin to re-key it - see the handler
 *    for why a hand-built one does not come out to the same number.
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

/**
 * ON-HAND IS NOT AVAILABLE. A decrease has to fit in what is left after the
 * draft returns and other open adjustments that have already claimed units
 * still sitting in `Product.stock`.
 *
 * Shared with the reversal path, which asks the same question of a mirror
 * line but cannot use `resolveAdjustmentLines` for the rest of it: a reversal
 * carries the ORIGINAL's costs, and that helper's job is to re-derive them.
 */
const assertShelfHasUnits = (
  product: any,
  quantity: number,
  holds: StockHolds,
) => {
  if (quantity >= 0) return;

  const held = holds.get(product._id.toString()) || 0;
  const available = (product.stock || 0) - held;
  const wanted = Math.abs(quantity);

  if (wanted > available) {
    throw new AppError(
      `Cannot report ${wanted} units of ${product.name} as missing. ${product.stock} are in stock${held ? ` and ${held} are already reserved by a draft return or another open adjustment` : ""}, leaving ${available} available.`,
      400,
    );
  }
};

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
 * A line whose cost the SERVER changed, for the response only.
 *
 * Nothing about this is stored. The draft figure had no authority - nobody
 * signed it and no stock moved on it - so persisting it would give it standing
 * it never had, and `valuationDrift` would stop having a single baseline. But
 * the admin who typed 15 into a count sheet last week and submits it today
 * should not find it silently reading 15.50, so the change is reported where
 * it happens instead.
 *
 * Only UNREQUESTED changes appear here. A cost the client sent in this request
 * and had honoured is the admin's own edit, not news.
 */
export type AdjustmentCostChange = {
  product: mongoose.Types.ObjectId;
  productName: string;
  quantity: number;
  /** What the stored line said before this request. */
  from: number;
  /** The average now in force, which the line has been re-costed to. */
  to: number;
  /** How much that moved this line's value, signed. */
  valueChange: number;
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
  const costChanges: AdjustmentCostChange[] = [];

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
    assertShelfHasUnits(product, line.quantity, holds);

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

    // Did the SERVER move this line's cost? Only worth reporting when the
    // line already had one (so never on create) and the client did not ask
    // for the new figure itself.
    const prior = line.priorUnitCost;
    if (
      typeof line.unitCost !== "number" &&
      typeof prior === "number" &&
      Math.abs(cost - prior) >= 0.01
    ) {
      costChanges.push({
        product: product._id,
        productName: product.name,
        quantity: line.quantity,
        from: formatNumberToFixed(prior, 4),
        to: cost,
        valueChange: formatNumberToFixed(line.quantity * (cost - prior), 2),
      });
    }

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

  return { items: processedItems, costChanges };
};

/** One line for the admin, when the server re-costed something. */
const describeCostChanges = (changes: AdjustmentCostChange[]) => {
  if (!changes.length) return "";

  const only = changes.length === 1 ? changes[0] : undefined;
  const which = only
    ? `${only.productName} ${only.from} -> ${only.to}`
    : `${changes.length} lines`;

  return ` The weighted average cost has moved since this was last saved, so ${which} ${changes.length === 1 ? "was" : "were"} re-costed.`;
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

      // No `costChanges` here: nothing was carried forward, so there is no
      // earlier figure for the server to have moved.
      const { items: processedItems } = await resolveAdjustmentLines({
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

      // A REVERSAL IS NOT EDITABLE. Its lines are the original's mirrored and
      // its costs are CARRIED from it, which is the one property that makes
      // the pair sum to zero; an edit runs `resolveAdjustmentLines`, which
      // re-costs every line at today's average and would quietly destroy it.
      if (adjustment.reversalOf) {
        throw new AppError(
          `Adjustment ${adjustment.adjustmentNumber} is the reversal of another adjustment, so its lines are fixed by the document it undoes and cannot be edited. Cancel it and raise an ordinary adjustment if a different correction is wanted.`,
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

      const { items: processedItems, costChanges } =
        await resolveAdjustmentLines({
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

      return { adjustment, wasPending, costChanges };
    });

    return res.status(200).json({
      status: "success",
      message:
        (result.wasPending
          ? "Stock adjustment updated. It was sent back to draft because the figures changed, so submit it for approval again."
          : "Stock adjustment updated.") +
        describeCostChanges(result.costChanges),
      data: { data: result.adjustment, costChanges: result.costChanges },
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

      // Unreachable today - a reversal is created already submitted - but
      // submitting one would re-cost it, which is exactly what must not
      // happen to a mirror document. See `updateStockAdjustment`.
      if (adjustment.reversalOf) {
        throw new AppError(
          `Adjustment ${adjustment.adjustmentNumber} is a reversal and its costs are carried from the adjustment it undoes, so it cannot be re-costed.`,
          400,
        );
      }

      const { items: processedItems, costChanges } =
        await resolveAdjustmentLines({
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

      return { adjustment, costChanges };
    });

    return res.status(200).json({
      status: "success",
      message:
        "Stock adjustment submitted for approval." +
        describeCostChanges(submitted.costChanges),
      data: { data: submitted.adjustment, costChanges: submitted.costChanges },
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
      const isReversal = Boolean(adjustment.reversalOf);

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

        // RE-COST, unless this is a reversal.
        //
        // An ordinary adjustment prefers the live average: inventory leaves
        // at the rate in force when it leaves. A REVERSAL is the opposite
        // case - the units must come back carrying the value they left with,
        // or the round trip creates or destroys value out of nothing, which
        // is the whole reason this endpoint exists instead of a hand-keyed
        // opposite document. The carried cost is on the line already.
        const effectiveCost = isReversal
          ? formatNumberToFixed(item.unitCost || 0, 4)
          : formatNumberToFixed(
              previousWac > 0 ? previousWac : item.unitCostAtRequest || 0,
              4,
            );

        // NOTE: Standard accounting rule -> shrinkage and found stock happen
        // at the CURRENT average, so WAC does not move: value leaves or
        // joins at the rate the pool is already carrying.
        //
        // Two cases move it.
        //
        //  1. An increase into a pool with NO cost basis at all. At a
        //     supplied cost it ESTABLISHES the average, the same way a
        //     receipt would - there is no average to preserve.
        //
        //  2. A REVERSAL, in BOTH directions, because the value moves at the
        //     original's rate rather than the pool's: putting 5 units back at
        //     20 into a pool averaging 22 has to pull the average down, or the
        //     stored WAC stops describing the value actually on the shelf.
        //     This is the same arithmetic `cancelSupplierReturn` uses to
        //     restore units at `inventoryValueAtShipment`.
        let currentWac = previousWac;

        if (isReversal) {
          const poolValueBefore = previousStock * previousWac;
          const poolValueAfter = poolValueBefore + changeAmount * effectiveCost;

          // Taking value out at the original's rate can overdraw a pool that
          // has since been consumed and re-bought cheaper. Arithmetic cannot
          // rescue this: the units this adjustment put on the shelf have been
          // sold, and their COGS is posted at an average that included them.
          // Refuse rather than write a negative inventory value.
          if (poolValueAfter < -0.01) {
            throw new AppError(
              `Reversing this would leave ${product.name} holding ${formatNumberToFixed(poolValueAfter, 2)} of inventory value. The units the original adjustment put on the shelf have been sold since, at an average that included them, so there is no longer enough value in the pool to take back out. That cost is already in COGS and cannot be recalled by a stock movement - raise an ordinary adjustment for the quantity and correct the cost basis separately.`,
              400,
            );
          }

          currentWac =
            newStock > 0
              ? formatNumberToFixed(poolValueAfter / newStock, 4)
              : previousWac;
        } else if (changeAmount > 0 && previousWac <= 0 && effectiveCost > 0) {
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

      // 5. If this undoes another adjustment, stamp the back-link NOW - at
      //    approval, not at creation, so an abandoned reversal never locks
      //    the original. The conditional filter is the race protection: two
      //    reversals approved at once, and only the first finds the field
      //    unset. `reverseStockAdjustment` checks the same thing up front, but
      //    that read cannot hold across another request's commit.
      if (adjustment.reversalOf) {
        const stamped = await StockAdjustment.findOneAndUpdate(
          {
            _id: adjustment.reversalOf,
            reversedByAdjustment: { $exists: false },
          },
          { $set: { reversedByAdjustment: adjustment._id } },
          { new: true, session },
        ).select("adjustmentNumber reversedByAdjustment");

        if (!stamped) {
          throw new AppError(
            `The adjustment this one reverses has already been reversed by another document. Cancel this one instead.`,
            400,
          );
        }
      }

      // 6. Finalize the Adjustment Document. The hook recomputes the totals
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

// ===========================================================================
// REVERSE (undo a completed adjustment)
// ===========================================================================

/**
 * Raise the mirror of a completed adjustment.
 *
 * WHY THIS IS AN ENDPOINT AND NOT "JUST CREATE THE OPPOSITE ONE BY HAND".
 *
 * A hand-keyed opposite document is NOT the same operation, because an
 * ordinary adjustment costs its lines at the average in force TODAY, and the
 * average has usually moved since. Write off 5 units at a WAC of 20 (-100),
 * let a receipt pull the average to 22, then key +5 by hand: the units go
 * back on at 22 for +110, and 10 of inventory value has been invented. The
 * two `StockLog` rows sum to +10 on a pair of events that must sum to zero,
 * and a shrinkage report over the period shows a gain that never happened.
 * In the other direction it destroys value instead.
 *
 * So the mirror CARRIES the original's unit costs rather than re-deriving
 * them - the same rule as `SupplierReturn.items[].inventoryValueAtShipment`,
 * where cancelling a shipped return restores the units at the value they left
 * with. Because that rate is not the pool's rate any more, approving a
 * reversal also moves WAC, in both directions (see `approveStockAdjustment`).
 *
 * FOUR OTHER THINGS ARE DELIBERATE.
 *
 *  1. THE CLIENT SENDS ONLY A REASON. Quantities, products and costs all come
 *     from the original; anything else accepted here would be a way to
 *     "reverse" something other than what happened.
 *  2. IT STILL GOES THROUGH APPROVAL. It moves stock, so it is created at
 *     `pending_approval` and nothing changes until someone approves it. It
 *     cannot be edited or re-submitted - that would re-cost it.
 *  3. THE BACK-LINK IS STAMPED AT APPROVAL, not here, so a reversal that is
 *     raised and then rejected does not lock the original for ever.
 *  4. THE STOCK LOGS KEEP `reason: "stock-adjustment"` rather than getting a
 *     reason of their own, precisely so the pair falls in the same bucket and
 *     nets to zero. The reversal is identifiable through its document, which
 *     carries `reversalOf`.
 */
export const reverseStockAdjustment = catchAsync(
  async (req: Request, res: Response) => {
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const { id } = req.params;
      const { reversalReason, notes }: ReverseStockAdjustmentInputs = req.body;

      const original = await StockAdjustment.findById(id).session(session);
      if (!original) throw new AppError("Adjustment not found", 404);

      // Only a completed one moved anything. An open one is a claim and is
      // killed by cancelling it; a canceled one never happened.
      if (original.status !== "completed") {
        throw new AppError(
          `Adjustment ${original.adjustmentNumber} never moved any stock, so there is nothing to reverse. ${
            isOpen(original.status)
              ? "It has not been approved yet - cancel it instead."
              : "It was canceled."
          }`,
          400,
        );
      }

      // A reversal of a reversal would be correct arithmetic and a useless
      // record: three documents where the first and second already cancel.
      // The same rule as `reverseFinancialTransaction`.
      if (original.reversalOf) {
        throw new AppError(
          `Adjustment ${original.adjustmentNumber} is itself the reversal of another adjustment and cannot be reversed again. If the stock needs to move once more, raise an ordinary adjustment: it is a new count event, not an undo.`,
          400,
        );
      }

      if (original.reversedByAdjustment) {
        throw new AppError(
          `Adjustment ${original.adjustmentNumber} has already been reversed.`,
          400,
        );
      }

      // An approved reversal stamps the field above, so this catches the one
      // that is raised and still waiting - without it, two could be approved
      // in turn and the stock would move twice.
      const openReversal = await StockAdjustment.findOne({
        reversalOf: original._id,
        status: { $ne: "canceled" },
      })
        .select("adjustmentNumber status")
        .session(session);

      if (openReversal) {
        throw new AppError(
          `Adjustment ${openReversal.adjustmentNumber} already reverses ${original.adjustmentNumber} and is ${openReversal.status}. Cancel it before raising another.`,
          400,
        );
      }

      const productIds = Array.from(
        new Set(original.items.map((item) => item.product.toString())),
      );

      const products = await Product.find({
        _id: { $in: productIds },
      }).session(session);
      const productsMap = new Map(products.map((p) => [p._id.toString(), p]));

      const holds = await getStockHolds(productIds, session);

      const mirrorItems = original.items.map((item) => {
        const product = productsMap.get(item.product.toString());
        if (!product) {
          throw new AppError(
            `${item.product} is no longer in the product catalog, so the movement it carried cannot be reversed.`,
            404,
          );
        }

        const quantity = -item.quantity;

        // `assertQuantityFitsUnit` is deliberately NOT called: the magnitude
        // is unchanged from a movement that already happened, and a product
        // whose unitOfMeasurement was tightened since must not become
        // impossible to unwind.
        assertShelfHasUnits(product, quantity, holds);

        // CARRIED, not re-derived. See the header.
        const cost = formatNumberToFixed(item.unitCost || 0, 4);

        return {
          product: product._id,
          quantity,
          // The original's reason, so the pair lands in the same bucket of
          // any report that groups by it and cancels out there too.
          reason: item.reason,
          unitCost: cost,
          // No drift is possible on a reversal - the cost is fixed by the
          // document being undone - so these two are equal by construction
          // and `valuationDrift` reads 0.
          unitCostAtRequest: cost,
          totalValue: formatNumberToFixed(quantity * cost, 2),
        };
      });

      const reversal = new StockAdjustment({
        reason: original.reason,
        status: "pending_approval",
        items: mirrorItems,
        notes,
        reversalOf: original._id,
        reversalReason,
        adjustedBy: user._id,
        submittedAt: new Date(),
      });

      await reversal.save({ session });

      return { reversal, original };
    });

    return res.status(201).json({
      status: "success",
      message: `Reversal ${result.reversal.adjustmentNumber} raised against ${result.original.adjustmentNumber} and pending approval. Nothing has moved yet.`,
      data: {
        data: result.reversal,
        reverses: {
          _id: result.original._id,
          adjustmentNumber: result.original.adjustmentNumber,
          totalAdjustmentValue: result.original.totalAdjustmentValue,
        },
      },
    });
  },
);
