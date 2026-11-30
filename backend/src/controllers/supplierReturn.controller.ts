import { NextFunction, Request, Response } from "express";
import mongoose from "mongoose";
import { SupplierReturn,
  isOverRefund,
} from "../models/supplierReturn.model";
import { Product } from "../models/product.model";
import { runTransactionWithRetry } from "../utils/transactionRetry";
import { AppError } from "../utils/appError";
import { IInvoiceItem, SupplierInvoice } from "../models/supplierInvoice.model";
import {
  CreateSupplierReturnInput,
  SupplierReturnItemInput,
  SupplierUpdateReturnStatusInput,
  UpdateSupplierReturnDraftInput,
  WriteOffSupplierReturnInput,
} from "../validators/supplierReturn.validation";
import {
  assertQuantityFitsUnit,
  formatNumberToFixed,
} from "../utils/helper";
import { catchAsync } from "../utils/catchAsync";
import { MODEL_NAMES } from "../@types/modelNames";
import StockLogs from "../models/stockLogsModel";
import { getAll, getOne } from "../utils/controllerFactory";
import { FinancialTransaction } from "../models/financialTransaction.model";
import {
  returnPendingRefundContribution,
  returnStoreCreditContribution,
  syncSupplierBalances,
} from "../services/supplierBalance.service";
import { updateProductsStock, UpdateStock } from "./product.controller";
import {
  getOpenAdjustmentHolds,
  mergeHolds,
} from "../services/stockHolds.service";
import { baseUnitCost } from "../services/invoiceShipping.service";
import { MAX_WRITE_OFF_LIMIT } from "../constants";

/**
 * What the supplier charged for one unit of an invoice line, and what inbound
 * freight that unit absorbed on its way in. Snapshotted onto every return line
 * so the return can account for itself later.
 *
 * Taken from the invoice rather than derived at read time because the line can
 * move after the return is raised: a short-close takes units out of the freight
 * pool, and `shippingAbsorbed` is re-stamped when the freight total is
 * corrected. The figures that matter are the ones that applied to THESE units,
 * and only the return knows which those were.
 *
 * Freight is held per-unit, not as a total: a line can be received in batches
 * at different rates, so the absorbed total belongs to all the received units
 * and the share carried by the few going back is the average of it.
 *
 * Refreshed on every draft edit, frozen from shipment on — the draft is still
 * a proposal, and `updateSupplierReturn` rejects anything past draft.
 */

//! the way we are formmating the number here isn't consistent, because we are formating the shipping cost by (2) where as we are formatting the number here by (4), it doesn't matter much though because the number doesn't change from the moment of creation, but something to note.

// A NOTE ON UNEQUAL FREIGHT RATES, since the figures below look suspect.
//
// A line really can absorb freight at several different rates. Freight 100
// over 10 ordered gives 10/unit; receive 5 (50 frozen), raise ordered to 12,
// and the remaining 7 absorb 50/7 = 7.14 each. Two batches of the same line at
// two rates.
//
// That is the freeze working, not a defect, and it does not distort what is
// stamped here:
//   - Conservation holds: 50 + 50 is the 100 that was billed. Raising the
//     ordered quantity re-rates only units that have NOT arrived, which is the
//     whole point - re-spreading would move WAC on units already received and
//     possibly sold.
//   - Once the line is fully received the per-unit average is 100/12 = 8.33,
//     which is EXACTLY what a flat spread over 12 would have given. The freeze
//     changes interim WAC and which units carry what; it never changes the
//     total or the final average.
//   - So dividing the absorbed total by the received quantity is right: it is
//     the average freight those units carried, and an average is the correct
//     answer under a costing method that is itself an average.
//
// If the freight BILL genuinely changed, that is a different operation: the
// admin edits `shippingAndFees`, which re-stamps received lines at
// `uniformFreightRate()` where the stock is untouched.
/**
 * How far along the return's PHYSICAL life each status is. Used to tell a
 * forward step from a backward one; "canceled" has no rank because it is not a
 * point on that line but a decision to undo it, and has its own guard.
 */
const RETURN_STATUS_RANK = {
  draft: 0,
  shipped: 1,
  delivered: 2,
  completed: 3,
} as const;

/** The rank of a status, or undefined for one that is not on the line. */
const statusRank = (status?: string): number | undefined =>
  status && status in RETURN_STATUS_RANK
    ? RETURN_STATUS_RANK[status as keyof typeof RETURN_STATUS_RANK]
    : undefined;

const snapshotInvoiceCosts = (invoiceItem: IInvoiceItem) => {
  const received = Number(invoiceItem?.receivedQuantity) || 0;
  const absorbed = Number(invoiceItem?.shippingAbsorbed) || 0;
  return {
    billedUnitCostAtReturn: formatNumberToFixed(baseUnitCost(invoiceItem), 4),
    inboundFreightPerUnitAtReturn:
      received > 0 ? formatNumberToFixed(absorbed / received, 4) : 0,
  };
};

/**
 * THE SOFT CAP, with the message the model cannot give.
 *
 * `isOverRefund` is the single comparison, shared with the model hook so the
 * rule cannot be half-remembered in one of the two places. This version
 * refuses before any limit is tallied or any stock is touched, and it names
 * the product and both figures - the model only knows the line index.
 *
 * Called AFTER `snapshotInvoiceCosts`, which is what puts
 * `billedUnitCostAtReturn` on the line in the first place.
 */
const assertRefundWithinBilled = (
  item: {
    unitRefundAmount?: number;
    billedUnitCostAtReturn?: number;
    overRefundReason?: string;
  },
  product: { name?: string },
  /** Did THIS request supply the reason, or was it carried over from storage? */
  sentNow: boolean,
) => {
  const given = (item.overRefundReason || "").trim();

  if (isOverRefund(item)) {
    if (given) return;
    const billed = formatNumberToFixed(
      Number(item.billedUnitCostAtReturn) || 0,
      2,
    );
    const asked = formatNumberToFixed(Number(item.unitRefundAmount) || 0, 2);
    throw new AppError(
      `'${product.name ?? "This product"}' was billed at ${billed} per unit, but this line claims a refund of ${asked}. That is allowed - a price rise honoured on a replacement, or a goodwill credit - but it puts ${formatNumberToFixed(asked - billed, 2)} per unit onto the supplier's balance as money they owe us, and it looks exactly like a mistyped amount. Send 'overRefundReason' on this line to confirm it, or correct the figure.`,
      400,
    );
  }

  // Not an over-refund, but a reason is attached. Which of two different
  // things that is depends on where the reason CAME FROM - the same division
  // `resolveAdjustmentLines` draws between a cost sent now and one carried
  // forward:
  //
  //   sent in THIS request        -> a claim about a line that contradicts it.
  //                                  Refuse; the admin has confused something.
  //   carried over from storage   -> the admin has just lowered the refund to
  //                                  the billed cost, and lowering it IS the
  //                                  removal. Clear it silently.
  //
  // Without that split there is no way to clear a stale reason at all: the
  // merge keeps unsent fields, and the validator rejects an empty string.
  if (given) {
    if (sentNow) {
      throw new AppError(
        `'${product.name ?? "This product"}' is not refunding more than the supplier billed, so 'overRefundReason' has nothing to explain. Remove it.`,
        400,
      );
    }
    delete item.overRefundReason;
  }
};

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

/** A return line as a plain object, whether it is a subdocument or already plain. */
const toPlainItem = (item: any): Record<string, any> =>
  typeof item?.toObject === "function" ? item.toObject() : { ...item };

// This comment is out of place it should be placed into the updateReturnStatus function where it actually matters, i put it here temporarily.
//! On your isReturned question — don't set it, and don't reduce receivedQuantity. Two reasons: the invoice records what the supplier actually delivered, and that figure is the basis for shippingAbsorbed and for the limit above (hence subtracting at the check instead). More importantly, activeLines() uses isReturned to pull a line out of the freight pool — setting it would re-spread that line's freight onto the other lines at the next bill correction, moving their WAC because something happened to a different product. Nothing currently sets it, so it's a dormant trap; I documented it at both sites.

export const createSupplierReturn = catchAsync(
  async (req: Request, res: Response) => {
    const createdReturn = await runTransactionWithRetry(async (session) => {
      const {
        originalInvoice,
        returnShippingCost = 0,
        // A fee on the whole return, separate from any per-line fee. See
        // ISupplierReturn.totalRestockingFees.
        totalRestockingFees = 0,
        refundMethod,
        notes,
        items,
      }: CreateSupplierReturnInput = req.body;

      const userId = req.user?._id;
      if (!req.user) throw new AppError("Unauthorized", 401);

      const supplierInvoice =
        await SupplierInvoice.findById(originalInvoice).session(session);
      if (!supplierInvoice)
        throw new AppError("Original invoice not found", 404);

      // The supplier is NOT taken from the request. Whoever billed the goods
      // is who owes the refund or grants the store credit, and the invoice
      // already records that, so reading it from the invoice is the only way
      // it can be right. Taking it from the client meant a second source of
      // truth, a mismatch check, and a 400 the admin could do nothing about
      // except send the value the server already had.
      const supplier = supplierInvoice.supplierId;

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

      // 2. The limit tallies.
      // THE TWO LIMITS HAVE DIFFERENT SCOPES, so they get one query each.
      //
      //   INVOICE limit - "how many of this line may EVER go back?" Every
      //     return that is not canceled consumes it permanently. A concluded
      //     return did not borrow those units, it spent them: the supplier
      //     credited us for them once and must not be asked to credit them
      //     twice. Counting drafts alone let an invoice line that received 10
      //     be returned 10 at a time, for ever.
      //
      //   SHELF limit - "do we physically have them to send?" Only DRAFTS
      //     count here. A shipped or completed return has already taken its
      //     units off the shelf, so `Product.stock` reflects it; counting it
      //     again would deduct the same goods twice and block a legitimate
      //     return.
      //
      // Canceled returns count for neither: the goods came back.
      //
      // Why two queries rather than one over `{ $ne: "canceled" }` on these
      // products: that single query grows with the entire RETURN HISTORY of
      // these products, across every supplier and invoice. A fast-moving part
      // returned a few units at a time can have hundreds of concluded rows,
      // and all of them would be loaded to find the handful that mention this
      // invoice. Each query here is instead bounded by live data:
      //   - the invoice one by a single invoice's returns, and it needs no
      //     product filter at all because the tally keys on invoiceItemId;
      //   - the shelf one by the drafts open right now, which is an
      //     operational number, not a historical one.
      const [returnsOnThisInvoice, openDraftsForTheseProducts] =
        await Promise.all([
          SupplierReturn.find({
            originalInvoice,
            returnStatus: { $ne: "canceled" },
          })
            .select("returnStatus items.invoiceItemId items.quantity")
            .lean()
            .session(session),

          SupplierReturn.find({
            returnStatus: "draft",
            "items.product": { $in: uniqueProductIds },
          })
            .select("items.product items.quantity")
            .lean()
            .session(session),
        ]);

      const draftedItemsMap = new Map<string, number>(); // this line, still in a draft
      const concludedItemsMap = new Map<string, number>(); // this line, already gone back
      const draftedProductsMap = new Map<string, number>(); // shelf, held by drafts

      // Every row here is already scoped to this invoice, so no originalInvoice
      // comparison is needed - only draft vs concluded.
      returnsOnThisInvoice.forEach((ret: any) => {
        const target =
          ret.returnStatus === "draft" ? draftedItemsMap : concludedItemsMap;
        (ret.items || []).forEach((item: any) => {
          const key = String(item.invoiceItemId);
          target.set(key, (target.get(key) || 0) + (item.quantity || 0));
        });
      });

      // A matched document brings ALL of its lines, including ones for other
      // products, so each line is still checked against the request.
      openDraftsForTheseProducts.forEach((ret: any) => {
        (ret.items || []).forEach((item: any) => {
          const prodIdStr = String(item.product);
          if (uniqueProductIds.includes(prodIdStr)) {
            draftedProductsMap.set(
              prodIdStr,
              (draftedProductsMap.get(prodIdStr) || 0) + (item.quantity || 0),
            );
          }
        });
      });

      // A DRAFT RETURN IS NOT THE ONLY CLAIM ON THE SHELF. An open stock
      // adjustment (a draft count sheet, or one awaiting approval) has
      // reported units missing that are still counted in `Product.stock`,
      // and the two features could not see each other: the same 10 units
      // could be committed to a draft return AND a write-off, and whichever
      // was confirmed second failed at commit time.
      mergeHolds(
        draftedProductsMap,
        await getOpenAdjustmentHolds(uniqueProductIds, session),
      );

      let subTotalRefund = 0;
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

        // A return quantity has to fit the product's unit of measure too -
        // see assertQuantityFitsUnit. Checked here rather than in Zod because
        // the rule needs the product document, not just the payload.
        assertQuantityFitsUnit(dbProduct, Number(itemCopy.quantity) || 0);

        const itemInInvoice = supplierInvoice.items.find(
          (i) => i._id.toString() === invoiceItemIdStr,
        );

        if (!itemInInvoice) {
          throw new AppError(
            `Item not found in invoice: ${invoiceItemIdStr}`,
            400,
          );
        }

        // THE TWO IDS MUST AGREE. Nothing else cross-checks them, and a
        // mismatch corrupts quietly in four directions at once: the invoice
        // limit is consumed on one line while the shelf is deducted from a
        // different product, the snapshot below stamps one product's billed
        // cost and inbound freight onto another product's units, shipment
        // removes stock at the wrong product's WAC, and `costingVariance`
        // then compares a book value to a landed cost from an unrelated part.
        // None of it throws; it just produces numbers that look plausible.
        if (itemInInvoice.product.toString() !== prodIdStr) {
          throw new AppError(
            `Invoice line ${invoiceItemIdStr} did not bill ${dbProduct.name}. A return line must name the product that invoice line is for.`,
            400,
          );
        }

        // Freeze what the supplier billed for these units and the freight they
        // absorbed, so the concluded return can tell a costing artifact apart
        // from a real loss.
        Object.assign(itemCopy, snapshotInvoiceCosts(itemInInvoice));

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
        // Received on this line, less everything already committed against it
        // by any live return. `receivedQuantity` is deliberately NOT reduced
        // when a return concludes - the invoice records what the supplier
        // actually delivered, and it is the basis for `shippingAbsorbed` - so
        // the already-returned quantity is subtracted here instead.
        const alreadyDraftedFromInvoice =
          draftedItemsMap.get(invoiceItemIdStr) || 0;
        const alreadyReturnedFromInvoice =
          concludedItemsMap.get(invoiceItemIdStr) || 0;
        const totalAttemptedForInvoice =
          currentReqItemQty +
          alreadyDraftedFromInvoice +
          alreadyReturnedFromInvoice;
        const maxReturnableAmount = Number(itemInInvoice.receivedQuantity) || 0;

        if (totalAttemptedForInvoice > maxReturnableAmount) {
          const committed: string[] = [];
          if (alreadyReturnedFromInvoice > 0)
            committed.push(
              `${alreadyReturnedFromInvoice} already returned on a previous return`,
            );
          if (alreadyDraftedFromInvoice > 0)
            committed.push(`${alreadyDraftedFromInvoice} in another draft`);
          throw new AppError(
            `Cannot return ${currentReqItemQty} units of ${dbProduct.name} against this invoice line. Only ${maxReturnableAmount} were ever received${committed.length ? `, with ${committed.join(" and ")}` : ""}.`,
            400,
          );
        }

        // --- CHECK 2: PHYSICAL SHELF LIMIT ---
        const alreadyDraftedFromShelf = draftedProductsMap.get(prodIdStr) || 0;
        const totalAttemptedForShelf =
          currentReqProdQty + alreadyDraftedFromShelf;

        if (totalAttemptedForShelf > dbProduct.stock) {
          throw new AppError(
            `Cannot return ${totalAttemptedForShelf} units of ${dbProduct.name}. You only have ${dbProduct.stock} in physical stock, and ${alreadyDraftedFromShelf} are reserved by other draft returns or adjustments awaiting approval.`,
            400,
          );
        }

        // The snapshot above put `billedUnitCostAtReturn` on the line, so the
        // over-refund comparison is possible from here. On create every field
        // came from this request, so `sentNow` is unconditionally true.
        assertRefundWithinBilled(itemCopy, dbProduct, true);

        // Calculate Line Totals. The per-line fee is deducted HERE and only
        // here, so subTotalRefund is already net of it.
        const unitRefund = Number(itemCopy.unitRefundAmount) || 0;
        const fee = Number(itemCopy.lineRestockingFee) || 0;

        const netLine = Number(itemCopy.quantity) * unitRefund - fee;
        subTotalRefund += netLine;
        itemCopy.netLineRefund = formatNumberToFixed(netLine, 2);

        return itemCopy;
      });

      // 4. Calculate Grand Totals. subTotalRefund is already net of the
      //    per-line fees, so only the return-level charges come off here.
      const calculatedGrandTotal =
        subTotalRefund -
        Number(returnShippingCost) -
        Number(totalRestockingFees);

      if (calculatedGrandTotal < 0) {
        throw new AppError(
          `Grand total cannot be negative. The return shipping cost and the return-level restocking fee ($${(Number(returnShippingCost) + Number(totalRestockingFees)).toFixed(2)}) exceed the value of the returned items after their own line fees ($${subTotalRefund.toFixed(2)}).`,
          400,
        );
      }

      const newReturn = new SupplierReturn({
        supplier,
        originalInvoice,
        subTotalRefund: formatNumberToFixed(subTotalRefund, 2),
        returnShippingCost: formatNumberToFixed(returnShippingCost, 2),
        totalRestockingFees: formatNumberToFixed(totalRestockingFees, 2),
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

      const { refundMethod, notes, items }: UpdateSupplierReturnDraftInput =
        req.body;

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

      // Keep whatever was not sent.
      const returnShippingCost =
        req.body.returnShippingCost ?? supplierReturn.returnShippingCost ?? 0;
      const totalRestockingFees =
        req.body.totalRestockingFees ?? supplierReturn.totalRestockingFees ?? 0;

      // ENFORCE BUSINESS RULE: no adding or removing lines here. Every line
      // sent must already be on the draft, identified by ITS OWN `_id`.
      //
      // Keying on `_id` rather than `invoiceItemId` is deliberate: several
      // lines may reference the same invoice item on purpose (5 units returned
      // as defective at full refund, 2 as excess stock at a lower rate), so
      // the invoice item does not identify a line. Keying on it would apply
      // one edit to every line sharing that invoice item, and collapse two
      // sent lines into one.
      const incomingItems: any[] = Array.isArray(items) ? items : [];
      const storedLineIds = new Set(
        supplierReturn.items.map((i) => String(i._id)),
      );

      const incomingByLineId = new Map<string, any>();
      for (const item of incomingItems) {
        const lineId = String(item._id);

        if (!storedLineIds.has(lineId)) {
          throw new AppError(
            `Line ${lineId} is not on this draft. You can only update lines that already exist on it.`,
            400,
          );
        }
        if (incomingByLineId.has(lineId)) {
          throw new AppError(
            `Line ${lineId} appears more than once in this request. Send each line at most once.`,
            400,
          );
        }
        incomingByLineId.set(lineId, item);
      }

      // MERGE, do not replace. The admin may send 2 of the 5 lines on the
      // draft; the other 3 must survive. Assigning the payload straight to
      // `items` would delete them, and sending no items at all would wipe the
      // lot.
      //
      // Merging before the checks below also matters for correctness: the
      // kept lines consume invoice and shelf quantity too, and the
      // "other drafts" query deliberately excludes this draft, so validating
      // only the payload would under-count what is already reserved here.
      // Which lines had `overRefundReason` supplied by THIS request, as
      // opposed to kept by the merge below. A new line (no stored counterpart)
      // is sent-now by definition and is handled by the `true` branch.
      const reasonSentFor = new Set<string>();

      const mergedItems = supplierReturn.items.map((existing) => {
        const incoming = incomingByLineId.get(String(existing._id));
        if (
          incoming &&
          Object.prototype.hasOwnProperty.call(incoming, "overRefundReason")
        ) {
          reasonSentFor.add(String(existing._id));
        }
        // ISupplierReturnItem is not typed as a subdocument, so toObject() is
        // not on the type even though it is there at runtime. This also keeps
        // working if the items ever arrive from .lean().
        const stored = toPlainItem(existing);
        if (!incoming) return stored;

        // A line stays bound to the invoice item it was raised against;
        // re-pointing it would invalidate the quantity checks already made.
        if (String(incoming.invoiceItemId) !== String(existing.invoiceItemId)) {
          throw new AppError(
            `Line ${String(existing._id)} cannot be moved to a different invoice item. Delete the draft and raise a new return instead.`,
            400,
          );
        }

        return { ...stored, ...incoming, _id: existing._id };
      });

      const supplierInvoice = await SupplierInvoice.findById(
        supplierReturn.originalInvoice,
      ).session(session);

      if (!supplierInvoice)
        throw new AppError("Original invoice not found", 404);

      // 1. Fetch all unique products across the MERGED line-up, so the limit
      //    checks below see the kept lines as well as the edited ones.
      const uniqueProductIds = [
        ...new Set(mergedItems.map((item: any) => item.product.toString())),
      ] as string[];

      const products = await Product.find({
        _id: { $in: uniqueProductIds },
      }).session(session);

      const productMap = new Map(products.map((p) => [p._id.toString(), p]));

      // The tallies. `_id: { $ne }` drops the draft being edited: its own
      // lines are being replaced by the merged line-up, so counting them
      // would double them.
      // THE TWO LIMITS HAVE DIFFERENT SCOPES, so they get one query each.
      //
      //   INVOICE limit - "how many of this line may EVER go back?" Every
      //     return that is not canceled consumes it permanently. A concluded
      //     return did not borrow those units, it spent them: the supplier
      //     credited us for them once and must not be asked to credit them
      //     twice. Counting drafts alone let an invoice line that received 10
      //     be returned 10 at a time, for ever.
      //
      //   SHELF limit - "do we physically have them to send?" Only DRAFTS
      //     count here. A shipped or completed return has already taken its
      //     units off the shelf, so `Product.stock` reflects it; counting it
      //     again would deduct the same goods twice and block a legitimate
      //     return.
      //
      // Canceled returns count for neither: the goods came back.
      //
      // Why two queries rather than one over `{ $ne: "canceled" }` on these
      // products: that single query grows with the entire RETURN HISTORY of
      // these products, across every supplier and invoice. A fast-moving part
      // returned a few units at a time can have hundreds of concluded rows,
      // and all of them would be loaded to find the handful that mention this
      // invoice. Each query here is instead bounded by live data:
      //   - the invoice one by a single invoice's returns, and it needs no
      //     product filter at all because the tally keys on invoiceItemId;
      //   - the shelf one by the drafts open right now, which is an
      //     operational number, not a historical one.
      const [returnsOnThisInvoice, openDraftsForTheseProducts] =
        await Promise.all([
          SupplierReturn.find({
            originalInvoice: supplierReturn.originalInvoice,
            returnStatus: { $ne: "canceled" },
            _id: { $ne: supplierReturn._id },
          })
            .select("returnStatus items.invoiceItemId items.quantity")
            .lean()
            .session(session),

          SupplierReturn.find({
            returnStatus: "draft",
            "items.product": { $in: uniqueProductIds },
            _id: { $ne: supplierReturn._id },
          })
            .select("items.product items.quantity")
            .lean()
            .session(session),
        ]);

      const draftedItemsMap = new Map<string, number>(); // this line, still in a draft
      const concludedItemsMap = new Map<string, number>(); // this line, already gone back
      const draftedProductsMap = new Map<string, number>(); // shelf, held by drafts

      // Every row here is already scoped to this invoice, so no originalInvoice
      // comparison is needed - only draft vs concluded.
      returnsOnThisInvoice.forEach((ret: any) => {
        const target =
          ret.returnStatus === "draft" ? draftedItemsMap : concludedItemsMap;
        (ret.items || []).forEach((item: any) => {
          const key = String(item.invoiceItemId);
          target.set(key, (target.get(key) || 0) + (item.quantity || 0));
        });
      });

      // A matched document brings ALL of its lines, including ones for other
      // products, so each line is still checked against the request.
      openDraftsForTheseProducts.forEach((ret: any) => {
        (ret.items || []).forEach((item: any) => {
          const prodIdStr = String(item.product);
          if (uniqueProductIds.includes(prodIdStr)) {
            draftedProductsMap.set(
              prodIdStr,
              (draftedProductsMap.get(prodIdStr) || 0) + (item.quantity || 0),
            );
          }
        });
      });

      // A DRAFT RETURN IS NOT THE ONLY CLAIM ON THE SHELF. An open stock
      // adjustment (a draft count sheet, or one awaiting approval) has
      // reported units missing that are still counted in `Product.stock`,
      // and the two features could not see each other: the same 10 units
      // could be committed to a draft return AND a write-off, and whichever
      // was confirmed second failed at commit time.
      mergeHolds(
        draftedProductsMap,
        await getOpenAdjustmentHolds(uniqueProductIds, session),
      );

      let subTotalRefund = 0;

      // Intra-request tally to prevent duplicate item bypassing
      const currentRequestItemTally = new Map();
      const currentRequestProductTally = new Map();

      // 3. Process the merged line-up and recalculate limits
      const finalItems = mergedItems.map((item: any) => {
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

        // A return quantity has to fit the product's unit of measure too -
        // see assertQuantityFitsUnit. Checked here rather than in Zod because
        // the rule needs the product document, not just the payload.
        assertQuantityFitsUnit(dbProduct, Number(itemCopy.quantity) || 0);

        const itemInInvoice = supplierInvoice.items.find(
          (i) => i._id.toString() === invoiceItemIdStr,
        );

        if (!itemInInvoice) {
          throw new AppError(
            `Item not found in invoice: ${invoiceItemIdStr}`,
            400,
          );
        }

        // THE TWO IDS MUST AGREE. Nothing else cross-checks them, and a
        // mismatch corrupts quietly in four directions at once: the invoice
        // limit is consumed on one line while the shelf is deducted from a
        // different product, the snapshot below stamps one product's billed
        // cost and inbound freight onto another product's units, shipment
        // removes stock at the wrong product's WAC, and `costingVariance`
        // then compares a book value to a landed cost from an unrelated part.
        // None of it throws; it just produces numbers that look plausible.
        if (itemInInvoice.product.toString() !== prodIdStr) {
          throw new AppError(
            `Invoice line ${invoiceItemIdStr} did not bill ${dbProduct.name}. A return line must name the product that invoice line is for.`,
            400,
          );
        }

        // Freeze what the supplier billed for these units and the freight they
        // absorbed, so the concluded return can tell a costing artifact apart
        // from a real loss.
        Object.assign(itemCopy, snapshotInvoiceCosts(itemInInvoice));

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
        // Received on this line, less everything already committed against it
        // by any live return. `receivedQuantity` is deliberately NOT reduced
        // when a return concludes - the invoice records what the supplier
        // actually delivered, and it is the basis for `shippingAbsorbed` - so
        // the already-returned quantity is subtracted here instead.
        const alreadyDraftedFromInvoice =
          draftedItemsMap.get(invoiceItemIdStr) || 0;
        const alreadyReturnedFromInvoice =
          concludedItemsMap.get(invoiceItemIdStr) || 0;
        const totalAttemptedForInvoice =
          currentReqItemQty +
          alreadyDraftedFromInvoice +
          alreadyReturnedFromInvoice;
        const maxReturnableAmount = Number(itemInInvoice.receivedQuantity) || 0;

        if (totalAttemptedForInvoice > maxReturnableAmount) {
          const committed: string[] = [];
          if (alreadyReturnedFromInvoice > 0)
            committed.push(
              `${alreadyReturnedFromInvoice} already returned on a previous return`,
            );
          if (alreadyDraftedFromInvoice > 0)
            committed.push(`${alreadyDraftedFromInvoice} in another draft`);
          throw new AppError(
            `Cannot return ${currentReqItemQty} units of ${dbProduct.name} against this invoice line. Only ${maxReturnableAmount} were ever received${committed.length ? `, with ${committed.join(" and ")}` : ""}.`,
            400,
          );
        }

        // --- CHECK 2: PHYSICAL SHELF LIMIT ---
        const alreadyDraftedFromShelf = draftedProductsMap.get(prodIdStr) || 0;
        const totalAttemptedForShelf =
          currentReqProdQty + alreadyDraftedFromShelf;

        if (totalAttemptedForShelf > dbProduct.stock) {
          throw new AppError(
            `Cannot return ${totalAttemptedForShelf} units of ${dbProduct.name}. You only have ${dbProduct.stock} left in physical stock, and ${alreadyDraftedFromShelf} are reserved by OTHER draft returns or by adjustments awaiting approval.`,
            400,
          );
        }

        // See assertRefundWithinBilled. `reasonSentFor` is what tells a
        // reason the admin just typed from one the merge carried over, which
        // decides between refusing and clearing it.
        assertRefundWithinBilled(
          itemCopy,
          dbProduct,
          reasonSentFor.has(String((itemCopy as any)._id ?? "")),
        );

        // The per-line fee is deducted HERE and only here, so subTotalRefund
        // is already net of it.
        const unitRefund = Number(itemCopy.unitRefundAmount) || 0;
        const fee = Number(itemCopy.lineRestockingFee) || 0;

        const netLine = Number(itemCopy.quantity) * unitRefund - fee;

        subTotalRefund += netLine;
        itemCopy.netLineRefund = formatNumberToFixed(netLine, 2);

        return itemCopy;
      });

      // 4. Update the document. subTotalRefund is already net of the per-line
      //    fees, so only the return-level charges come off here.
      const calculatedGrandTotal =
        subTotalRefund -
        Number(returnShippingCost) -
        Number(totalRestockingFees);

      if (calculatedGrandTotal < 0) {
        throw new AppError(
          `Grand total cannot be negative. The return shipping cost and the return-level restocking fee ($${(Number(returnShippingCost) + Number(totalRestockingFees)).toFixed(2)}) exceed the value of the returned items after their own line fees ($${subTotalRefund.toFixed(2)}).`,
          400,
        );
      }

      supplierReturn.items = finalItems as any;
      supplierReturn.subTotalRefund = formatNumberToFixed(subTotalRefund, 2);

      supplierReturn.returnShippingCost = formatNumberToFixed(
        returnShippingCost,
        2,
      );
      supplierReturn.totalRestockingFees = formatNumberToFixed(
        totalRestockingFees,
        2,
      );
      supplierReturn.grandTotalRefund = formatNumberToFixed(
        calculatedGrandTotal,
        2,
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

      // ====================================================================
      // THE LOCKS
      //
      // `returnStatus` is the PHYSICAL and COMMERCIAL life of the return -
      // goods leaving, arriving, and the supplier accepting the claim. It says
      // nothing about settlement: whether the cash arrived is `refundStatus`,
      // whether the credit was spent is `creditStatus`. See
      // ISupplierReturn.returnStatus for why the two are kept apart.
      //
      // So "completed" is NOT a financial lock in itself. Completing a return
      // writes no FinancialTransaction at all; it only RECOGNISES what the
      // supplier now owes, through the balance delta at the end of this
      // handler. Recognition is reversible - the same delta un-recognises it,
      // because both contribution helpers return 0 for a return that is not
      // completed.
      //
      // What genuinely locks the document is money having MOVED against it:
      // credit drawn down onto an invoice (`creditApplied`) or cash received
      // (`refundAmountReceived`). Those wrote ledger rows, and the ledger is
      // append-only, so the only honest way back is to reverse the row
      // (POST /financialTransactions/:transactionId/reverse) and then step the
      // status back.
      // ====================================================================
      const settledCredit = supplierReturn.creditApplied || 0;
      const settledCash = supplierReturn.refundAmountReceived || 0;
      const settledTotal = formatNumberToFixed(settledCredit + settledCash, 2);

      const currentRank = statusRank(supplierReturn.returnStatus);
      const targetRank = statusRank(returnStatus);
      // Undoing the return outright, or stepping back down the line. Both
      // un-reach a stage, so both need the same test.
      const isUndoing =
        returnStatus === "canceled" ||
        (targetRank !== undefined &&
          currentRank !== undefined &&
          targetRank < currentRank);

      if (isUndoing && settledTotal > 0) {
        const moved = settledCash > 0 ? "received" : "spent as store credit";
        throw new AppError(
          `Cannot move this return back to '${returnStatus}': $${settledTotal} has already been ${moved} against it. Reverse that financial transaction first (POST /financialTransactions/:transactionId/reverse), then change the status.`,
          400,
        );
      }

      // Back to draft is the one step never allowed. Draft means "no goods
      // have moved", and they have: the stock left the shelf on shipment.
      // Cancelling is the audited way to bring them home - it restores each
      // line at the value it left with - after which a fresh return can be
      // raised. Reverting the field alone would leave the shelf short with
      // nothing recording why.
      if (returnStatus === "draft" && supplierReturn.returnStatus !== "draft") {
        throw new AppError(
          "Cannot revert a processed return to draft: the goods have already left the shelf. Cancel this return to bring the stock back, then raise a new one.",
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
        const productIds = [
          ...new Set(supplierReturn.items.map((item) => item.product)),
        ];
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

          // WAC DOES NOT CHANGE when inventory leaves: removing units at the
          // average cannot move the average.
          //
          // And yes, these units may well have been bought at a different
          // price than today's average — that is weighted average costing
          // working as intended. The method deliberately gives up unit
          // identity: every unit of a product is one pool at one average, so
          // units leave at that average whatever invoice they arrived on.
          // Pulling them out at the old invoice cost instead would be
          // specific identification — a different cost formula, and not a
          // wrong one in itself, but you may not run two formulas for one
          // class of inventory. Sales already leave at the average; letting
          // returns leave at their own invoice cost would mean the same five
          // brake pads are worth 60 or 50 depending on which door they go out
          // of, and the admin could pick which by choosing a route.
          //
          // What the supplier refunds (`unitRefundAmount`) may therefore
          // differ from what the goods were worth to us. That gap is NOT a
          // loss — it is the average having moved — so the book value is
          // stamped on the line below and surfaces as `costingVariance`,
          // separately from the real losses in `realReturnCost`.
          const currentWac = product.weightedAverageCost;
          const returnedValueAtCost = item.quantity * currentWac;

          // Stamp what these units were worth as they left. Unrecoverable once
          // the next purchase moves the average, and the cancel path needs it.
          item.inventoryValueAtShipment = formatNumberToFixed(
            returnedValueAtCost,
            2,
          );

          // `unitCost` is the COST BASIS of the movement and
          // `totalValueChange` is `change * unitCost`, SIGNED - the convention
          // every other writer follows (supplier-restock +, supplier-delete -,
          // stock-adjustment `changeAmount * previousWac`). So an outflow is
          // negative. Writing the refund amount here instead made the two
          // fields disagree with each other and with `change`, and summing the
          // column - the one thing it exists for - read a return as value
          // coming IN. What the supplier pays is a commercial fact, not a cost
          // basis, and it is already on the return line as `unitRefundAmount`.
          stockLogs.push({
            product: product._id,
            unitCost: currentWac,
            previousStock: stockBefore,
            currentStock: newStockQuantity,
            previousWac: currentWac,
            currentWac: currentWac,
            totalValueChange: formatNumberToFixed(-returnedValueAtCost, 2),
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

        // Running stock AND value per product, so repeated lines for the same
        // product build on each other instead of all reading the stored value.
        const running = new Map<string, { stock: number; wac: number }>();

        for (const item of supplierReturn.items) {
          const product = productMap.get(item.product.toString());
          // Throw rather than skip: a missing product means the catalogue and
          // this return disagree, and silently restoring nothing would leave
          // the goods lost between the two.
          if (!product) {
            throw new AppError(
              `Product missing from database: ${item.product}`,
              404,
            );
          }

          const productKey = product._id.toString();
          const state =
            running.get(productKey) ??
            ({
              stock: product.stock,
              wac: product.weightedAverageCost,
            } as const);

          const stockBefore = state.stock;
          const newStockQuantity = stockBefore + item.quantity;

          // The units come home carrying the value they LEFT with, not today's
          // average. Restoring them at the current average would invent value
          // when the product has got dearer since (5 units out at 12 coming
          // back at 15 would create 15 from nothing) and destroy it when it has
          // got cheaper. The stamped figure makes the reversal exact.
          //
          // Fallback for a line shipped before this field existed: today's
          // average, which is what the old code assumed throughout.
          const valueReturning =
            Number(item.inventoryValueAtShipment) || item.quantity * state.wac;

          // Putting value back into the pool DOES move the average — this is
          // the receive formula, with the returned goods as the incoming batch.
          const restoredWac =
            newStockQuantity > 0
              ? formatNumberToFixed(
                  (stockBefore * state.wac + valueReturning) / newStockQuantity,
                  4,
                )
              : state.wac;

          // Same convention: the units come back carrying the value they left
          // with, so that value divided by the quantity IS the unit cost of
          // this movement, and change * unitCost === totalValueChange.
          stockLogs.push({
            product: product._id,
            unitCost: formatNumberToFixed(
              item.quantity > 0 ? valueReturning / item.quantity : 0,
              4,
            ),
            previousStock: stockBefore,
            currentStock: newStockQuantity,
            previousWac: state.wac,
            currentWac: restoredWac,
            totalValueChange: formatNumberToFixed(valueReturning, 2),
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
            newWeightedAverageCost: restoredWac,
          });

          running.set(productKey, {
            stock: newStockQuantity,
            wac: restoredWac,
          });

          // The goods are back on the shelf, so nothing is out any more.
          item.inventoryValueAtShipment = undefined;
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
      // Snapshot what this return currently contributes to the supplier,
      // BEFORE the status changes (see supplierBalance.service). A
      // supplier_credit return becomes spendable credit on completion; a
      // cash-like one becomes money we are waiting on.
      const creditBefore = returnStoreCreditContribution(supplierReturn);
      const pendingBefore = returnPendingRefundContribution(supplierReturn);

      // 4. Update core document fields
      if (returnStatus) supplierReturn.returnStatus = returnStatus;
      if (notes) supplierReturn.notes = notes;

      // Stamp the status milestones. `??=` means the first time a stage is
      // reached wins, so re-entering a status never rewrites history — which
      // matters for completedAt, since that is what orders the FIFO draw-down
      // when the credit is later spent.
      //
      // Earlier stages are backfilled because the admin may jump straight from
      // draft to delivered or completed: the goods cannot have been accepted
      // without having been shipped. See ISupplierReturn.shippedAt.
      const now = new Date();
      if (returnStatus === "canceled") {
        supplierReturn.canceledAt ??= now;
      } else if (activeExternalStatuses.includes(returnStatus)) {
        supplierReturn.shippedAt ??= now;
        if (returnStatus === "delivered" || returnStatus === "completed") {
          supplierReturn.deliveredAt ??= now;
        }
        if (returnStatus === "completed") {
          supplierReturn.completedAt ??= now;
        }
      }

      // Stepping BACK un-reaches a stage, so its milestone has to go with it.
      // `??=` would otherwise keep a date for something that is no longer true,
      // and `completedAt` is the key the FIFO credit draw-down orders by - a
      // stale one would put this return in the wrong place in the queue if it
      // is completed again later.
      if (isUndoing && targetRank !== undefined) {
        if (targetRank < RETURN_STATUS_RANK.completed)
          supplierReturn.completedAt = undefined;
        if (targetRank < RETURN_STATUS_RANK.delivered)
          supplierReturn.deliveredAt = undefined;
        if (targetRank < RETURN_STATUS_RANK.shipped)
          supplierReturn.shippedAt = undefined;
      }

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
          pendingRefunds:
            returnPendingRefundContribution(supplierReturn) - pendingBefore,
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

/**
 * THERE IS NO DELETE. A return is a NUMBERED document, and the number is the
 * reason.
 *
 * `returnNumber` is issued from a per-year counter in a pre("validate") hook,
 * so a draft holds RET-2026-0007 from the moment it is created. Deleting it
 * left a hole in a sequence raised against a supplier with nothing to explain
 * it - which is precisely what an audit asks about, and precisely why
 * `reopenShortClosedItem` VOIDS a credit note instead of deleting it, and why
 * `StockAdjustment` has no delete either. Three documents, one rule; this was
 * the only one breaking it.
 *
 * WHY NOT NUMBER THE RETURN LATER INSTEAD? Assigning `returnNumber` on the
 * way out of draft would also close the gap, and it is the wrong trade:
 *
 *   - `returnNumber` is `required: true, unique: true`. Making it conditional
 *     means a sparse unique index, which is the `processorTransactionId` trap
 *     again - sparse skips a MISSING path and knows nothing about `""`, so one
 *     blank string makes the second unnumbered draft collide on a duplicate
 *     that does not exist.
 *   - a draft with no number cannot be referred to, searched for or talked
 *     about, and a garage talks in document numbers.
 *   - it buys nothing once deletion is gone: the sequence is already complete.
 *
 * AND A KILLED DRAFT IS NOT NOISE. "5 units of X were going back to supplier
 * Y, and then were not" is exactly what someone reconciling a supplier
 * statement wants to find, the same argument the stock-adjustment lifecycle
 * makes for keeping a rejected count. Cancelling a draft is cheap and
 * complete: no stock has left the shelf yet (that happens on shipment), so
 * `updateReturnStatus` to `canceled` moves nothing, releases the advisory
 * draft hold with the status change, and leaves the number attached to a row
 * that says what happened and who stopped it.
 *
 * The route is gone with it; the handler stays as the explanation.
 */
export const deleteSupplierReturn = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    return next(
      new AppError(
        "Supplier returns are not deleted. Cancel it instead (PATCH /supplierReturns/:id/status with returnStatus 'canceled'), which keeps its number and records that it was called off. A draft has not moved any stock, so cancelling it costs nothing.",
        405,
      ),
    );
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

      // Cash we were waiting on, before writing the shortfall off.
      const pendingBefore = returnPendingRefundContribution(supplierReturn);

      // Only a COMPLETED return can be written off. Before the supplier
      // accepts the claim they owe nothing, so there is no shortfall to give
      // up: `returnPendingRefundContribution` is 0 on both sides of the
      // write-off, meaning the balance delta is 0 while a `write_off` expense
      // row books a loss on an obligation that was never recognised. It also
      // left the document stuck - `refundAmountReceived` goes above 0, which
      // is exactly what `updateReturnStatus` refuses to step back or cancel
      // past, so a draft written off by mistake could neither be completed
      // nor abandoned. If the goods are back with the supplier and the claim
      // is agreed, complete it first; if the claim died, cancel it.
      if (supplierReturn.returnStatus !== "completed") {
        throw new AppError(
          `Cannot write off a return with status '${supplierReturn.returnStatus}'. A write-off gives up a shortfall the supplier owes, and they owe nothing until the return is completed.`,
          400,
        );
      }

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

      // 🚨 THE WRITE-OFF LIMIT 🚨 Shared with the invoice write-off, in
      // src/constants.ts, so the two cannot drift apart.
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

      // The written-off pennies stop being a receivable. AP and store credit
      // are untouched: a cash-like return never involved either.
      await syncSupplierBalances(
        supplierReturn.supplier,
        {
          pendingRefunds:
            returnPendingRefundContribution(supplierReturn) - pendingBefore,
        },
        session,
      );

      return supplierReturn;
    });

    return res.status(200).json({
      message: "Small balance successfully written off and return closed.",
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
