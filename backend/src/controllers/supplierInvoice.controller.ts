import { NextFunction, Request, Response } from "express";
import {
  FulfillmentStatus,
  IInvoiceItem,
  SupplierInvoice,
  SupplierPaymentStatus,
} from "../models/supplierInvoice.model";
import { catchAsync } from "../utils/catchAsync";
import { getAll, getOne } from "../utils/controllerFactory";
import mongoose from "mongoose";
import { AppError } from "../utils/appError";
import { Product } from "../models/product.model";

import StockLogs, {
  IStockLog,
  StockChangeReason,
} from "../models/stockLogsModel";
import { updateProductsStock, UpdateStock } from "./product.controller";
import {
  AddSupplierInvoiceItemInput,
  AdjustSupplierItemCostInput,
  CreateSupplierInvoiceInput,
  ShortCloseSupplierItemInput,
  ReopenShortClosedItemInput,
  UpdateSupplierInvoiceInput,
  UpdateSupplierInvoiceItemInput,
} from "../validators/supplierInvoice.validator";
import { MODEL_NAMES } from "../@types/modelNames";
import { isStockTouched } from "./stockLogs.controller";
import {
  assertQuantityFitsUnit,
  formatNumberToFixed,
} from "../utils/helper";
import { runTransactionWithRetry } from "../utils/transactionRetry";
import { FinancialTransaction } from "../models/financialTransaction.model";
import { DebitCreditNote } from "../models/debitCreditNote.model";
import { Supplier } from "../models/supplier.model";
import {
  invoiceUnpaidContribution,
  noteContribution,
  syncSupplierBalances,
} from "../services/supplierBalance.service";
import {
  baseUnitCost,
  computeInvoiceTotals,
  currentFreightRate,
  freightToAbsorb,
  lineNetTotal,
  receivedLineValue,
  uniformFreightRate,
} from "../services/invoiceShipping.service";

type AddItemProps = AddSupplierInvoiceItemInput & {
  netLineTotal: number;
  originalRetailPriceBaseline: number;
  // Frozen freight for the units received on this line (server-managed).
  shippingAbsorbed: number;
};

export function determinePaymentStatus(
  amountPaid: number,
  amountDue: number,
): SupplierPaymentStatus {
  // 1. Check for exact equality OR a difference of less than 1 penny
  if (Math.abs(amountDue - amountPaid) < 0.01) {
    return "paid";
  }

  // 2. Check for overpayment
  if (amountPaid > amountDue) {
    return "overpaid";
  }

  // 3. Check for partial payment (greater than 0, but less than due)
  if (amountPaid > 0) {
    return "partially_paid";
  }

  // 4. Default fallback
  return "unpaid";
}
export function determineSupplierInvoiceFulfillmentStatus(
  items: {
    orderedQuantity: number;
    receivedQuantity: number;
    isShortClosed?: boolean;
  }[],
) {
  // A short-closed line is DONE at whatever arrived: the supplier will never
  // ship the rest, so it must not hold the invoice at "partially-received"
  // forever. Its ordered quantity stays untouched on the document (that is
  // what was billed) and is simply not counted as outstanding here.
  const totalOrdered = items.reduce(
    (acc, i) =>
      acc + (i.isShortClosed ? i.receivedQuantity : i.orderedQuantity),
    0,
  );
  const totalReceived = items.reduce((acc, i) => acc + i.receivedQuantity, 0);

  if (totalReceived === 0 || !items.length) {
    return "pending";
  }
  if (totalReceived >= totalOrdered) {
    return "received";
  }
  return "partially-received";
}

export const getAllSupplierInvoices = getAll(SupplierInvoice, {
  path: "items.product",
});

export const getSupplierInvoice = getOne(SupplierInvoice, {
  path: "items.product",
});

export const createSupplierInvoice = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const body: CreateSupplierInvoiceInput = req.body;

    const user = req.user;
    if (!user) {
      return next(
        new AppError(
          "Unauthorized action, Please make sure you are logged in",
          401,
        ),
      );
    }

    // Group all statuses that are strictly paperwork and not ready for physical stock
    const isUnreceivableStatus = ["draft", "submitted", "canceled"].includes(
      body.status,
    );

    if (
      isUnreceivableStatus &&
      body.items.some((i) => (Number(i.receivedQuantity) || 0) > 0)
    ) {
      throw new AppError(
        `Cannot record received quantities on a ${body.status} purchase order. Switch status to Approved or use Direct Receive.`,
        400,
      );
    }

    try {
      const createdInvoice = await runTransactionWithRetry(async (session) => {
        // 0. The supplier must exist. The validator only checks the id's
        //    shape, and a balance update on a missing supplier used to no-op
        //    silently, leaving an invoice with nobody to owe.
        const supplierExists = await Supplier.exists({
          _id: body.supplierId,
        }).session(session);
        if (!supplierExists) {
          throw new AppError("The selected supplier does not exist", 404);
        }

        // 1. Structural Checks and Validations
        const productsId: string[] = body.items.map((i: any) =>
          i.product.toString(),
        );

        const uniqueProIds = Array.from(new Set(productsId));

        const dbProducts = await Product.find({
          _id: { $in: uniqueProIds },
        }).session(session);

        if (dbProducts.length !== uniqueProIds.length) {
          throw new AppError(
            "One or more selected products do not exist in your master catalog",
            404,
          );
        }

        const productsMap = new Map(
          dbProducts.map((p) => [p._id.toString(), p]),
        );

        // NOTE: no running subTotal/totalTax/totalDiscount/grandTotal here.
        // The invoice totals are computed once from the finished item list by
        // computeInvoiceTotals() below, which is also the only place that knows
        // grandTotal must include the full shippingAndFees.

        const productsStockUpdates: any[] = [];
        const logs: Partial<IStockLog>[] = [];
        const items: AddItemProps[] = [];

        const totalNumberOfItems = body.items.reduce(
          (acc, curr) => (acc += curr.orderedQuantity || 0),
          0,
        );

        const shippingCostPerUnit =
          totalNumberOfItems > 0
            ? body.shippingAndFees / totalNumberOfItems
            : 0;

        // 3. Process Financial and Stock Transformations Loop
        body.items.forEach((item) => {
          const dbProduct = productsMap.get(item.product.toString());
          if (!dbProduct)
            throw new AppError(
              "Product sync error during loop computation",
              404,
            );
          const lineOrderedQty = Number(item.orderedQuantity) || 0;
          const lineReceivedQty = Number(item.receivedQuantity) || 0;

          const finalRetailPrice = item.newRetailPrice ?? dbProduct.listPrice;
          const finalSalePrice = item.newSalePrice ?? dbProduct.salePrice;

          if (finalSalePrice > 0 && finalSalePrice >= finalRetailPrice) {
            throw new AppError(
              `Validation failed: The sale price cannot be greater than or equal to the retail price for product ID ${dbProduct._id}.`,
              400,
            );
          }
          if (lineReceivedQty > lineOrderedQty) {
            throw new AppError(
              `Received quantity (${lineReceivedQty}) cannot exceed ordered quantity (${lineOrderedQty}) for product ${dbProduct._id}`,
              400,
            );
          }

          // A quantity has to fit how the product is measured: 2.5 litres of
          // coolant is real, 2.5 brake pads is a typo. The payload carries only
          // an id, so Zod cannot answer this - the rule needs the product
          // document, which is why it is a controller check. Both figures are
          // tested: ordered is the commitment, received is what landed.
          assertQuantityFitsUnit(dbProduct, lineOrderedQty);
          assertQuantityFitsUnit(dbProduct, lineReceivedQty);
          // Total cost for this line item row before any discounts/taxes

          const lineCostPerUnit = item.costPriceBeforeTax;
          const lineDiscPerUnit =
            (lineCostPerUnit * (item.discountPercentage || 0)) / 100;
          const lineTaxPerUnit =
            ((lineCostPerUnit - lineDiscPerUnit) *
              (item.taxRatePercentage || 0)) /
            100;

          // FREEZE FREIGHT: the units arriving right now absorb their share of
          // shipping permanently. Later edits elsewhere on this invoice must
          // never move it again. See services/invoiceShipping.service.ts.
          const lineShippingAbsorbed = freightToAbsorb(
            lineReceivedQty,
            shippingCostPerUnit,
          );

          //  Calculate the netLineTotal for each item and push it to the items
          //  to be saved in the invoice. Freight is NOT part of it: it lives on
          //  shippingAbsorbed so the line total cannot move when another line
          //  is received, added or deleted. See invoiceShipping.service.ts.
          items.push({
            ...item,
            product: dbProduct._id.toString(),
            originalRetailPriceBaseline: dbProduct.listPrice,
            netLineTotal: lineNetTotal({
              ...item,
              orderedQuantity: lineOrderedQty,
            }),
            shippingAbsorbed: lineShippingAbsorbed,
          });

          // 4. Calculate Inventory Costs (Only pool values for stock that is actually received)
          const totalLineGrossPriceRec = lineCostPerUnit * lineReceivedQty;
          const totalLineDiscountAmountRec = lineDiscPerUnit * lineReceivedQty;
          const totalLineTaxAmountRec = lineTaxPerUnit * lineReceivedQty;

          const absoluteNetLineTotalRec =
            totalLineGrossPriceRec -
            totalLineDiscountAmountRec +
            totalLineTaxAmountRec +
            lineShippingAbsorbed;

          const finalCostPerUnit =
            lineReceivedQty > 0 ? absoluteNetLineTotalRec / lineReceivedQty : 0;
          // Fixed Math: Deduced target item's landed unit price accurately
          // const exactUnitLandedCost = absoluteNetLineTotal / item.quantity;

          // Determine the new WAC = 'weighted average cost'
          const currentTotalStock = dbProduct.stock + lineReceivedQty;
          const wac =
            currentTotalStock > 0
              ? (dbProduct.weightedAverageCost * dbProduct.stock +
                  absoluteNetLineTotalRec) /
                currentTotalStock
              : dbProduct.weightedAverageCost;

          const finalWacFormatted = formatNumberToFixed(wac, 4);
          // Formulate Bulk Write Payload

          const incObj: Record<string, any> = {};
          const setObj: Record<string, any> = {};

          if (lineReceivedQty > 0) incObj.stock = lineReceivedQty;
          if (finalWacFormatted !== dbProduct.weightedAverageCost)
            setObj.weightedAverageCost = finalWacFormatted;
          const isAvailable = currentTotalStock > 0;
          if (isAvailable !== dbProduct.isAvailable)
            setObj.isAvailable = isAvailable;
          // Pricing Configuration Handler
          if (item.newRetailPrice) {
            setObj.listPrice = item.newRetailPrice;
          }
          if (item.newSalePrice) {
            setObj.salePrice = item.newSalePrice;
          }

          const updatePayload: Record<string, any> = {
            $inc: incObj,
            $set: setObj,
          };

          if (
            Object.entries(incObj).length > 0 ||
            Object.entries(setObj).length > 0
          ) {
            productsStockUpdates.push({
              updateOne: {
                filter: { _id: dbProduct._id },
                update: updatePayload,
              },
            });
          }

          // Stage Ledger Entries
          if (lineReceivedQty > 0) {
            logs.push({
              product: dbProduct._id,
              change: lineReceivedQty,
              previousStock: dbProduct.stock,
              currentStock: currentTotalStock,
              unitCost: formatNumberToFixed(finalCostPerUnit, 2),
              previousWac: dbProduct.weightedAverageCost,
              currentWac: finalWacFormatted,
              totalValueChange: formatNumberToFixed(absoluteNetLineTotalRec, 2),
              reason: "supplier-restock",
              referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
              user: user._id,
            });
          }
          // 🔥 THE CRITICAL FIX: Update the map reference object in memory!
          // This ensures that if the next item in the loop is the SAME product,
          // it uses these updated numbers as its baseline instead of the old database values.
          dbProduct.stock = currentTotalStock;
          dbProduct.weightedAverageCost = finalWacFormatted;
          if (item.newRetailPrice) dbProduct.listPrice = item.newRetailPrice;
          if (item.newSalePrice) dbProduct.salePrice = item.newSalePrice;
        });

        // const paymentStatus = determinePaymentStatus(
        //   grandTotal,
        //   supplierInvoice.amountPaid || 0,
        // );

        let fulfillmentStatus =
          determineSupplierInvoiceFulfillmentStatus(items);
        if (body.status === "canceled") {
          fulfillmentStatus = "canceled";
        }

        // Totals come from the shared helper: grandTotal is
        // subTotal - discount + tax + shippingAndFees, NOT the sum of line
        // nets, because the full freight is owed even when part of it cannot be
        // capitalised into stock.
        const totals = computeInvoiceTotals(items, body.shippingAndFees || 0);

        // 4. Save Invoice to Database
        const [createdInvoice] = await SupplierInvoice.create(
          [
            {
              ...body,
              items,
              subTotal: totals.subTotal,
              totalTax: totals.totalTax,
              totalDiscount: totals.totalDiscount,
              grandTotal: totals.grandTotal,
              createdBy: user._id,
              fulfillmentStatus,
              fulfilledAt:
                fulfillmentStatus === "received" ? new Date() : undefined,
            },
          ],
          { session },
        );

        if (!createdInvoice)
          throw new AppError("Failed to create supplier invoice record", 400);

        // 5. Supplier balance: a brand-new invoice contributed nothing before,
        //    so the delta is its whole contribution (0 unless approved).
        await syncSupplierBalances(
          createdInvoice.supplierId,
          { unpaidInvoices: invoiceUnpaidContribution(createdInvoice) },
          session,
        );

        // 6. Write to Catalog and History Log only if physical goods were processed
        if (productsStockUpdates.length > 0) {
          await Product.bulkWrite(productsStockUpdates, {
            session,
            ordered: true,
          });

          const finalizedLogs = logs.map((log) => ({
            ...log,
            referenceId: createdInvoice._id,
          }));
          await StockLogs.create(finalizedLogs, { session, ordered: true });
        }

        return createdInvoice;
      });

      res.status(200).json({ status: "success", data: createdInvoice });
    } catch (err) {
      next(err);
    }
  },
);

//! IMPORTANT: In the fornt-end we won't enable the user to update the received quantity of a product regartless if the change is in the postitve or the negative, the only thing they will be able to update using this controller will be everything about the item with the exception of (receivedQuantity), everything will be editable,
//! But inside the contrller we do allow the admin to update every aspect of each item inside the invoice in same request, but i think it will be confsuing for the user if kept that way, thus you have the choice to enable updating of the item's property by changing the front-end.
export const updateSupplierInvoice = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const body: UpdateSupplierInvoiceInput = req.body;
    const { id } = req.params;
    const user = req.user;

    if (!id) return next(new AppError("Invalid id", 400));
    if (!user) {
      return next(
        new AppError(
          "Unauthorized action, Please make sure you are logged in",
          401,
        ),
      );
    }

    try {
      const updatedInvoice = await runTransactionWithRetry(async (session) => {
        const supplierInvoice =
          await SupplierInvoice.findById(id).session(session);
        if (!supplierInvoice) {
          throw new AppError(
            `Failed to find supplier invoice with the ID: ${id}`,
            404,
          );
        }

        //! This might cause some problems i think if the payment status is partially-paid or paid. but we are updating the received quantity or the list price this code would block it.
        //! Answered by me:  i think the block wroks as intended, because in order for the invoice to be paid/partially-paid, that means that the invoice is on approved stage, and in order for us to cancel the invoice we would need to get a refund, which i am not sure but i think the cancelation of an invoice is handled by the return controller, you have to make sure though.
        // Lock 1: Financial Lock
        if (supplierInvoice.paymentStatus !== "unpaid") {
          throw new AppError(
            "Cannot edit this invoice because payments have already been made. Please issue a refund first.",
            400,
          );
        }

        // Snapshot what this invoice owes BEFORE any change (see supplierBalance.service).
        //50
        const unpaidBefore = invoiceUnpaidContribution(supplierInvoice);

        const currentStatus = supplierInvoice.status;
        const targetStatus = body.status || supplierInvoice.status;

        // Drafts should be freely editable.
        //! Inside the supplier invoice status there is no "returned" flag, and as far as i know the retuned flag inside the fullfillment status isn't being used anywhere in the app.
        const lockedStatuses = ["canceled", "returned"];
        const isAlreadyLocked = lockedStatuses.includes(currentStatus);

        // If it's already canceled/returned, completely lock it down from edits
        if (isAlreadyLocked) {
          throw new AppError(
            `Action denied: Cannot edit this invoice because it is permanently marked as '${currentStatus}'.`,
            400,
          );
        }

        // Lock 2: Fulfillment Lock (Audit Trail Protection)
        // Check if ANY items have been physically received
        const hasReceivedItems = supplierInvoice.items.some(
          (item) => Number(item.receivedQuantity) > 0,
        );

        if (targetStatus === "canceled" && hasReceivedItems) {
          throw new AppError(
            "Cannot cancel this invoice because items have already been physically received. Please use a Supplier Return or Debit/Credit Note for post-receipt adjustments.",
            400,
          );
        }

        if (
          req.body.items &&
          req.body.items.length !== supplierInvoice.items.length
        ) {
          throw new AppError(
            "Adding or removing items from an existing invoice is not allowed from this endpoint.",
            400,
          );
        }

        const itemsIds = Array.from(
          new Set(supplierInvoice.items.map((i) => i.product.toString())),
        );
        const dbProducts = await Product.find({
          _id: { $in: itemsIds },
        }).session(session);

        if (dbProducts.length !== itemsIds.length) {
          throw new AppError("One or more products are not found", 404);
        }
        const productMap = new Map(
          dbProducts.map((p) => [p._id.toString(), p]),
        );

        const isEnteringInactive = lockedStatuses.includes(targetStatus);

        //100
        const oldShippingAndFees = supplierInvoice.shippingAndFees || 0;
        //90
        const newShippingAndFees = isEnteringInactive
          ? 0
          : typeof body.shippingAndFees === "number"
            ? body.shippingAndFees
            : oldShippingAndFees;
        //10
        const deltaShipping = newShippingAndFees - oldShippingAndFees;

        // ===================== FREIGHT ALLOCATION =====================
        // Freight already absorbed by received units is FROZEN: changing an
        // ordered quantity must never re-price goods that already arrived.
        // See services/invoiceShipping.service.ts.
        //
        // Two different situations, deliberately kept apart:
        //
        //  (a) The freight TOTAL was corrected (the supplier re-billed, or it
        //      was mistyped). That is a correction of the bill, not a
        //      re-allocation, so received lines ARE re-stamped at the
        //      corrected uniform rate — but only where their stock is
        //      untouched. If anything was already sold, the admin must use a
        //      Debit/Credit Note instead.
        //
        //  (b) Anything else (receiving goods, changing ordered quantities).
        //      Only UNABSORBED freight is in play, spread over the units still
        //      expected. Already-received units keep what they froze.
        const isFreightCorrection =
          typeof body.shippingAndFees === "number" &&
          newShippingAndFees !== oldShippingAndFees;

        // Rate is taken from the invoice as it stands BEFORE this edit: it is
        // the rate the units arriving in this request were quoted at.
        // 90/10 9
        const freightRate = isFreightCorrection
          ? uniformFreightRate({
              shippingAndFees: newShippingAndFees,
              // The POST-EDIT ordered quantities. A bill correction spreads
              // the corrected total "as if allocating from scratch", and the
              // line-up it must be allocated over is the one this request
              // leaves behind - not the one it found. Reading the stored
              // items meant that correcting the freight while also changing
              // an ordered quantity rated the units against a denominator the
              // same request then invalidated. Nothing was lost (whatever is
              // not absorbed stays in the pool and surfaces as
              // `unallocatedShipping`), but the allocation stopped being
              // REPRODUCIBLE: an auditor reading the saved invoice could not
              // derive the rate its own units were stamped at.
              //
              // `.toObject()` is load-bearing. These are Mongoose
              // subdocuments, and spreading one yields its `$__`/`_doc`
              // internals rather than the schema fields, so `orderedQuantity`
              // would arrive `undefined` and every line would count as zero
              // ordered - handing back a rate of 0.
              items: supplierInvoice.items.map((item) => {
                const incoming = body.items?.find(
                  (bi) => bi._id?.toString() === item._id.toString(),
                );
                return {
                  ...(item as any).toObject(),
                  orderedQuantity:
                    incoming?.orderedQuantity !== undefined
                      ? Number(incoming.orderedQuantity)
                      : item.orderedQuantity,
                  isReturned: item.isReturned || isEnteringInactive,
                };
              }),
            })
          : currentFreightRate(supplierInvoice);

        const updatePayload: Record<string, any> = { ...body };
        const productBulkOps: any[] = [];
        const stockLogs: any[] = [];

        // Unused variables
        // let calcSubTotal = 0,
        //   calcTax = 0,
        //   calcDiscount = 0,
        //   calcGrand = 0;

        let totalOrderedQty = 0,
          totalReceivedQty = 0;

        const finalItems: IInvoiceItem[] = [];

        for (let i = 0; i < supplierInvoice.items.length; i++) {
          const invoiceItem = supplierInvoice.items[i] as IInvoiceItem;
          const itemCopy = { ...invoiceItem };
          const db = productMap.get(itemCopy.product.toString());

          if (!db)
            throw new AppError(
              "Associated product database mapping missing",
              404,
            );

          const incomingInputItem = body.items?.find(
            (i) => i._id.toString() === itemCopy._id.toString(),
          );

          // Same rule as updateSupplierItem: a short-closed line is settled
          // against a credit note and must not be edited underneath it.

          if (incomingInputItem && itemCopy.isShortClosed) {
            throw new AppError(
              `Line ${itemCopy._id} was short-closed and is settled, so it cannot be edited. Remove it from the payload to update the rest of the invoice.`,
              400,
            );
          }

          const invoiceOriginalRetail = itemCopy.newRetailPrice ?? db.listPrice;
          const invoiceOriginalSale = itemCopy.newSalePrice ?? db.salePrice;
          const incomingRetail = incomingInputItem?.newRetailPrice;
          const incomingSale = incomingInputItem?.newSalePrice;

          const finalRetailPrice = incomingRetail ?? invoiceOriginalRetail;
          const finalSalePrice = incomingSale ?? invoiceOriginalSale;
          const finalNote = incomingInputItem?.note ?? itemCopy.note;
          const finalExpiresAt = incomingInputItem?.expiresAt
            ? new Date(incomingInputItem.expiresAt)
            : itemCopy.expiresAt;

          const isChangingRetail =
            incomingRetail !== undefined &&
            incomingRetail !== invoiceOriginalRetail;
          const isChangingSale =
            incomingSale !== undefined && incomingSale !== invoiceOriginalSale;
          //! What happens after we block the admin from changing the listPrice down below? how do we allow the admin to change it after we throw the error? Need to look at this issue.
          if (
            isChangingRetail &&
            db.listPrice !== itemCopy.originalRetailPriceBaseline
          ) {
            throw new AppError(
              `Cannot update the retail price for '${db.name}' from this invoice. Its listing price was modified elsewhere after this invoice was created.`,
              400,
            );
          }

          if (finalSalePrice > 0 && finalSalePrice >= finalRetailPrice) {
            throw new AppError(
              `Validation failed: The sale price cannot be greater than or equal to the retail price for product ID ${db._id}.`,
              400,
            );
          }

          const itemQty = Number(itemCopy.orderedQuantity) || 0;
          // 3
          const rawNextReceivedQty = incomingInputItem
            ? Number(incomingInputItem.receivedQuantity)
            : Number(itemCopy.receivedQuantity);

          const rawNextOrderedQty = incomingInputItem
            ? Number(incomingInputItem.orderedQuantity)
            : Number(itemCopy.orderedQuantity);
          // 5
          const oldReceivedQty = isAlreadyLocked
            ? 0
            : Number(itemCopy.receivedQuantity) || 0;
          const targetReceivedQty = isEnteringInactive ? 0 : rawNextReceivedQty;

          // -2
          const deltaReceivedQty = targetReceivedQty - oldReceivedQty;

          // ONE touched check per line. Reducing the received quantity and
          // re-costing units already received are different offences, but the
          // question put to the database is identical - has anything consumed
          // this product since the invoice date - and the admin can do both in
          // the same request, which used to issue that same query twice inside
          // a write transaction.
          const freightAlreadyAbsorbed = Number(itemCopy.shippingAbsorbed) || 0;
          const willBeInactive =
            invoiceItem.isReturned ||
            targetStatus === "canceled" ||
            isEnteringInactive;

          const isReducingReceived = deltaReceivedQty < 0;

          // Isolate the RE-RATING of units already on the shelf from the
          // freight the newly arriving units are about to absorb. The old test
          // compared line TOTALS, which conflates the two: raise the received
          // quantity while the corrected rate falls and the two movements can
          // cancel to within a cent, skipping the check entirely and silently
          // re-costing stock that has already been sold. Asking it of
          // `oldReceivedQty` alone answers the only question that matters -
          // are units that are already on the shelf about to be re-valued?
          const isReRatingReceivedUnits =
            isFreightCorrection &&
            oldReceivedQty > 0 &&
            !willBeInactive &&
            Math.abs(
              freightToAbsorb(oldReceivedQty, freightRate) -
                freightAlreadyAbsorbed,
            ) >= 0.01;

          if (isReducingReceived || isReRatingReceivedUnits) {
            const touchedLog = await isStockTouched({
              productId: itemCopy.product.toString(),
              date: supplierInvoice.createdAt,
              session,
            });
            if (touchedLog) {
              const causes: string[] = [];
              if (isReducingReceived)
                causes.push("reduce the received quantity");
              if (isReRatingReceivedUnits)
                causes.push(
                  "correct the landed cost of units already received",
                );
              throw new AppError(
                `Cannot ${causes.join(" or ")} for '${db.name}': stock from this batch has already been consumed (sold or adjusted), so it can no longer be re-costed. Raise a Supplier Return for goods going back, or a Debit/Credit Note for a cost correction.`,
                403,
              );
            }
          }

          if (rawNextReceivedQty > rawNextOrderedQty)
            throw new AppError(
              `Quantity error: The received quantity can't be bigger then the ordered quantity on '${db.name}'`,
              400,
            );

          let stockChange = deltaReceivedQty;
          let reason: StockChangeReason = "supplier-restock";

          // NOT "supplier-return" for either of these. A return is goods
          // physically going back to the supplier, which only ever happens
          // through a `SupplierReturn` - and tagging these rows that way
          // poisons the audit trail, because filtering the ledger on
          // "supplier-return" then turns up invoice corrections that were
          // never returns.
          //
          // Reducing the received quantity here is the admin correcting what
          // they typed; the goods never arrived in the first place. That is
          // "manual-correction", which is what `updateSupplierItem` already
          // calls the identical edit.
          //
          // Cancelling the invoice is a different event again: nothing was
          // mistyped and nothing went back, the whole document was voided, so
          // everything it put on the shelf comes off. It gets its own reason
          // rather than being folded in with a typo fix.
          if (lockedStatuses.includes(targetStatus)) {
            reason = "invoice-canceled";
          } else if (stockChange < 0) {
            reason = "manual-correction";
          }

          itemCopy.orderedQuantity = rawNextOrderedQty;
          itemCopy.newRetailPrice = finalRetailPrice;
          itemCopy.newSalePrice = finalSalePrice;
          itemCopy.expiresAt = finalExpiresAt;
          itemCopy.note = finalNote;
          itemCopy.receivedQuantity = targetReceivedQty;
          itemCopy.isReturned =
            invoiceItem.isReturned || targetStatus === "canceled";

          const newStock = db.stock + stockChange;

          if (newStock < 0) {
            throw new AppError(
              `Cannot reduce quantity: Not enough current stock on the shelf to absorb this correction. #${db._id}: ${db.name}, new stock ${newStock}`,
              400,
            );
          }

          const itemCostPerUnit = itemCopy.costPriceBeforeTax;
          const itemDiscPerUnit =
            (itemCostPerUnit * (itemCopy.discountPercentage || 0)) / 100;
          const itemTaxPerUnit =
            ((itemCostPerUnit - itemDiscPerUnit) *
              (itemCopy.taxRatePercentage || 0)) /
            100;

          const lineGross = itemCostPerUnit * itemQty;
          const lineDisc = itemDiscPerUnit * itemQty;
          const lineTax = itemTaxPerUnit * itemQty;

          // ---------- freight for this line ----------
          // 100
          const freightBefore = Number(itemCopy.shippingAbsorbed) || 0;
          let freightAfter = freightBefore;

          if (itemCopy.isReturned || isEnteringInactive) {
            // The goods are leaving the invoice, and so does their freight.
            freightAfter = 0;
          } else if (isFreightCorrection) {
            // (a) Bill correction: re-stamp the received units at the new rate.
            //     Only legitimate while that stock is untouched.
            // 5 * 9 = 45
            //     ALL received units land at the corrected uniform rate, old
            //     and new alike - that is what makes it a bill correction
            //     rather than a re-spread. Whether that is allowed was
            //     settled by the single `isStockTouched` check above, which
            //     tests the re-rating of `oldReceivedQty` in isolation.
            freightAfter = freightToAbsorb(targetReceivedQty, freightRate);
          } else if (deltaReceivedQty > 0) {
            // (b) Units arriving now freeze their share of what is unabsorbed.
            freightAfter =
              freightBefore + freightToAbsorb(deltaReceivedQty, freightRate);
          } else if (deltaReceivedQty < 0 && oldReceivedQty > 0) {
            // Un-receiving releases freight back to the pool, at the rate those
            // units actually froze (not at today's rate).
            const absorbedPerUnit = freightBefore / oldReceivedQty;
            freightAfter = Math.max(
              0,
              formatNumberToFixed(absorbedPerUnit * targetReceivedQty, 2),
            );
          }

          itemCopy.shippingAbsorbed = freightAfter;
          const freightDelta = freightAfter - freightBefore;

          itemCopy.netLineTotal = lineNetTotal(itemCopy);
          // This isn't needed anymore
          // if (!itemCopy.isReturned) {
          //   calcSubTotal += lineGross;
          //   calcDiscount += lineDisc;
          //   calcTax += lineTax;
          //   calcGrand += itemCopy.netLineTotal;
          // }

          const baseCostPerUnit =
            itemCostPerUnit - itemDiscPerUnit + itemTaxPerUnit;
          const valueOfQuantityChange = baseCostPerUnit * deltaReceivedQty;

          // Inventory moves by the base cost of the quantity change plus the
          // freight this line actually gained or released. There is no longer a
          // term that re-prices previously received units because the ordered
          // quantity elsewhere changed — that was the bug this refactor removes.
          // 20
          const totalFinancialDelta = valueOfQuantityChange + freightDelta;
          const currentWarehouseValue = db.weightedAverageCost * db.stock;

          if (currentWarehouseValue + totalFinancialDelta < 0) {
            throw new AppError(
              "Cannot reduce quantity: Extracting this cost would corrupt inventory valuation. Please use a manual adjustment.",
              400,
            );
          }

          // All three old branches (stock up, stock down, stock unchanged with
          // only the cost moving) computed the same thing, and `stockChange > 0`
          // already implies `newStock > 0`. So the only real condition is: the
          // value moved, and there is stock left to carry it. With no stock
          // left there is nothing to re-value, so WAC is kept as-is.
          let finalWac = db.weightedAverageCost;
          if (totalFinancialDelta !== 0 && newStock > 0) {
            finalWac = (currentWarehouseValue + totalFinancialDelta) / newStock;
          }

          if (finalWac < 0 || isNaN(finalWac))
            throw new AppError(
              `WAC calculation produced an invalid result (${finalWac}) for product ${db._id}.`,
              500,
            );

          const formatedWac = formatNumberToFixed(finalWac);
          const wacChanged = formatedWac !== db.weightedAverageCost;

          const setFields: Record<string, any> = {};
          const incFields: Record<string, any> = {};

          if (stockChange !== 0) incFields.stock = stockChange;
          if (wacChanged) setFields.weightedAverageCost = formatedWac;

          const willBeAvailable = newStock > 0;
          if (willBeAvailable !== db.isAvailable)
            setFields.isAvailable = willBeAvailable;
          if (isChangingRetail) setFields.salePrice = finalSalePrice;
          if (isChangingSale) setFields.listPrice = finalRetailPrice;

          const hasIncChange = Object.keys(incFields).length > 0;
          const hasSetChange = Object.keys(setFields).length > 0;

          if (
            hasIncChange ||
            hasSetChange ||
            (deltaShipping !== 0 && !itemCopy.isReturned)
          ) {
            productBulkOps.push({
              updateOne: {
                filter: { _id: db._id },
                update: { $inc: incFields, $set: setFields },
              },
            });
          }

          if (stockChange !== 0 || wacChanged) {
            // CORRECTING THE FREIGHT WHILE ALSO MOVING THE RECEIVED QUANTITY
            // IS TWO ECONOMIC EVENTS, and one row cannot describe both.
            //
            // Line ordered 10 at base 10, freight 100 over 10 ordered, 5
            // received: 50 frozen, those units landed at 20 each. The admin now
            // corrects the freight bill to 50 AND receives 3 more. What really
            // happened is a RECEIPT of 3 units at base 10 + the corrected rate
            // 5 = 15 each (+45), and a REVALUATION of the 5 already on the
            // shelf from 20 down to 15 (-25). Net +20 - which is what
            // `totalFinancialDelta` says, and the WAC it produces is right.
            //
            // But a single row then reports "3 units moved at 20/3 = 6.67
            // each", a cost no unit ever had, because the revaluation of the
            // OLD units is being divided by the NEW units. So the two are
            // separated, and they sum back exactly to totalFinancialDelta.
            const oldFreightPerUnit =
              oldReceivedQty > 0 ? freightBefore / oldReceivedQty : 0;

            // Freight belonging to the units that actually moved: arrivals
            // absorb at the rate in force, departures release exactly what
            // they froze (not today's rate).
            const movementFreight =
              deltaReceivedQty > 0
                ? freightToAbsorb(deltaReceivedQty, freightRate)
                : deltaReceivedQty < 0
                  ? oldFreightPerUnit * deltaReceivedQty
                  : 0;

            // 45
            const movementValue = valueOfQuantityChange + movementFreight;
            // Whatever is left of the line's freight delta re-values units
            // already on the shelf. Zero unless the freight total was
            // corrected, so the ordinary receive path still writes one row.
            const revaluationValue = formatNumberToFixed(
              totalFinancialDelta - movementValue,
              2,
            );

            // The product's value moves in two steps, so the rows chain:
            // previousWac -> wacAfterMovement -> formatedWac.
            const wacAfterMovement =
              newStock > 0
                ? formatNumberToFixed(
                    (currentWarehouseValue + movementValue) / newStock,
                    4,
                  )
                : db.weightedAverageCost;

            if (stockChange !== 0) {
              stockLogs.push({
                product: db._id.toString(),
                previousStock: db.stock,
                change: stockChange,
                currentStock: newStock,
                // Magnitude: `change` already carries the direction.
                unitCost: formatNumberToFixed(
                  Math.abs(movementValue / stockChange),
                  2,
                ),
                previousWac: db.weightedAverageCost,
                currentWac: wacAfterMovement,
                totalValueChange: formatNumberToFixed(movementValue, 2),
                user: user._id,
                referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
                referenceId: supplierInvoice._id,
                reason,
              });
            }

            if (Math.abs(revaluationValue) >= 0.01) {
              stockLogs.push({
                product: db._id.toString(),
                previousStock: newStock,
                change: 0,
                currentStock: newStock,
                // No units moved, so there is no moved-unit cost: the
                // revaluation convention is the NEW per-unit landed cost of
                // what is on the line. `itemCopy` already carries the new
                // receivedQuantity and shippingAbsorbed at this point.
                unitCost:
                  targetReceivedQty > 0
                    ? formatNumberToFixed(
                        receivedLineValue(itemCopy) / targetReceivedQty,
                        2,
                      )
                    : 0,
                previousWac:
                  stockChange !== 0 ? wacAfterMovement : db.weightedAverageCost,
                currentWac: formatedWac,
                totalValueChange: revaluationValue,
                user: user._id,
                referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
                referenceId: supplierInvoice._id,
                reason: "cost-adjustment",
              });
            }
          }

          totalReceivedQty += rawNextReceivedQty;

          const finalOrderedQtyForLine =
            incomingInputItem?.orderedQuantity !== undefined
              ? Number(incomingInputItem.orderedQuantity)
              : Number(itemCopy.orderedQuantity);

          totalOrderedQty += finalOrderedQtyForLine;
          finalItems.push({ ...itemCopy });
          db.stock = newStock;
          db.weightedAverageCost = formatedWac;
        }

        if (stockLogs.length > 0) {
          await StockLogs.create(stockLogs, { ordered: true, session });
        }
        if (productBulkOps.length > 0) {
          await Product.bulkWrite(productBulkOps, { session, ordered: true });
        }

        updatePayload.items = finalItems;

        // grandTotal comes from the invoice-level formula, never from summing
        // line nets: the full freight is owed even when part of it could not
        // be capitalised into stock.
        const updatedTotals = computeInvoiceTotals(
          finalItems,
          newShippingAndFees,
        );
        updatePayload.subTotal = updatedTotals.subTotal;
        updatePayload.totalDiscount = updatedTotals.totalDiscount;
        updatePayload.totalTax = updatedTotals.totalTax;
        updatePayload.grandTotal = updatedTotals.grandTotal;
        updatePayload.shippingAndFees = newShippingAndFees;

        updatePayload.status = targetStatus;

        updatePayload.fulfillmentStatus =
          determineSupplierInvoiceFulfillmentStatus(finalItems);

        if (updatePayload.status === "canceled") {
          // If the new status is canceled and the some of the items is received then we should make the fulfillment status to returned instead of canceled.
          updatePayload.fulfillmentStatus = "canceled";
        }

        updatePayload.fulfilledAt =
          updatePayload.fulfillmentStatus === "received" ? new Date() : null;

        const updatedInvoice = await SupplierInvoice.findByIdAndUpdate(
          id,
          { $set: updatePayload },
          { new: true, session },
        );
        if (!updatedInvoice)
          throw new AppError("Failed to update supplier invoice", 404);

        // Supplier balance: covers status changes (draft -> approved adds the
        // invoice, approved -> canceled removes it) AND total changes on an
        // already-approved invoice, in one expression.
        //! Here on derive mode will cause an api call on the database even if there was no changes made to the invoices totals
        await syncSupplierBalances(
          updatedInvoice.supplierId,
          {
            unpaidInvoices:
              invoiceUnpaidContribution(updatedInvoice) - unpaidBefore,
          },
          session,
        );

        return updatedInvoice;
      });

      return res.status(200).json({
        status: "success",
        data: updatedInvoice,
      });
    } catch (err) {
      next(err);
    }
  },
);
//! VERY IMPORTANT: We won't allow the admin to mark items as returned inside this controller or any controller inside the supplierInvoice controllers. If the admin wants to remove an item or reduce the receivedQuantity of an item they can do so in the 'updateSupplierItem' and only if it isn't touched, if the admin wants to return or adjust the stock they would have to do so inside the either the "supplier return" or "stock adjustment" controllers.

// export const updateSupplierInvoice = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     const body: UpdateSupplierInvoiceInput = req.body;
//     const { id } = req.params;
//     const user = req.user;

//     if (!id) return next(new AppError("Invalid id", 400));
//     if (!user) {
//       return next(
//         new AppError(
//           "Unauthorized action, Please make sure you are logged in",
//           401,
//         ),
//       );
//     }

//     try {
//       const updatedInvoice = await runTransactionWithRetry(async (session) => {
//         const supplierInvoice =
//           await SupplierInvoice.findById(id).session(session);
//         if (!supplierInvoice) {
//           throw new AppError(
//             `Failed to find supplier invoice with the ID: ${id}`,
//             404,
//           );
//         }

//         //! Disallow the admin from updating anything on the item other than the newRetailPrice and the salePrice: even though we wrote the code to allow full updating of the invoice's items. We will only allow the admin to update an item individually thorugh the updateInvoiceItem controller

//         // body.items = body.items?.map(i=> {

//         //   return { newRetailPrice: i.newRetailPrice,newSalePrice:i. newSalePrice}
//         // })
//         // Lock 1: Financial Lock
//         if (supplierInvoice.paymentStatus !== "unpaid") {
//           throw new AppError(
//             "Cannot edit this invoice because payments have already been made. Please issue a refund first.",
//             400,
//           );
//         }

//         // Lock 2: Fulfillment Lock (Audit Trail Protection)
//         if (supplierInvoice.fulfillmentStatus !== "pending") {
//           throw new AppError(
//             "Cannot edit this invoice because items have already been received. Please use a Supplier Return or Debit/Credit Note for post-receipt adjustments.",
//             400,
//           );
//         }

//         // We don't allow the admin to add new items into the invoice after they have been created in that controller, there is another controller called 'addBoughtItem' which does that.
//         if (
//           req.body.items &&
//           req.body.items.length !== supplierInvoice.items.length
//         ) {
//           throw new AppError(
//             "Adding or removing items from an existing invoice is not allowed from this endpoint.",
//             400,
//           );
//         }

//         const activeItems = supplierInvoice.items.filter(
//           (item) => !item.isReturned,
//         );
//         const itemsIds = Array.from(
//           new Set(supplierInvoice.items.map((i) => i.product.toString())),
//         );
//         const dbProducts = await Product.find({
//           _id: { $in: itemsIds },
//         }).session(session);

//         if (dbProducts.length !== itemsIds.length) {
//           throw new AppError("One or more products are not found", 404);
//         }
//         const productMap = new Map(
//           dbProducts.map((p) => [p._id.toString(), p]),
//         );

//         // Core State Transitions (Now based on 'status' instead of 'fulfillmentStatus')
//         const currentStatus = supplierInvoice.status;
//         const targetStatus = body.status || supplierInvoice.status;

//         //! The contoller as it stands right now allows the admin to toggle from active to inactive and back, which is bad we should block the status swtiching after the invoice is marked as "canceled" or "completed/approved"
//         const inactiveStatus = ["draft", "canceled", "returned"]; // Added 'returned' for backwards compatibility if you used it
//         const isAlreadyInactive = inactiveStatus.includes(currentStatus);
//         const isEnteringInactive = inactiveStatus.includes(targetStatus);

//         //!BUG: This if block would block any updates if the status didn't change.
//         if (isAlreadyInactive && isEnteringInactive)
//           throw new AppError(
//             `Action denied: Cannot change status to '${targetStatus}' because this invoice is already permanently marked as '${currentStatus}'.`,
//             400,
//           );

//         // Extract raw shipping metrics
//         const oldShippingAndFees = supplierInvoice.shippingAndFees || 0;

//         // If entering a cancellation/inactive state, active shipping charges drop to 0
//         const newShippingAndFees = isEnteringInactive
//           ? 0
//           : typeof body.shippingAndFees === "number"
//             ? body.shippingAndFees
//             : oldShippingAndFees;

//         const deltaShipping = newShippingAndFees - oldShippingAndFees;

//         // Calculate the original total quantity based strictly on the database state

//         //! IMPORTANT: Here we are distributing the shipping cost on the unreturned items only, this might cause account bugs later on, LOOK INTO THIS LATER.
//         const oldTotalQuantity = activeItems.reduce(
//           (acc, item) => acc + (Number(item.orderedQuantity) || 0),
//           0,
//         );

//         // Calculate the new total quantity factoring in the incoming payload
//         const newTotalQuantity = activeItems.reduce((acc, item) => {
//           const incomingItem = body.items?.find(
//             (i) => i._id.toString() === item._id.toString(),
//           );
//           const finalOrderedQty =
//             incomingItem?.orderedQuantity !== undefined
//               ? Number(incomingItem.orderedQuantity)
//               : Number(item.orderedQuantity);
//           return acc + finalOrderedQty;
//         }, 0);
//         //! Here we are calculating the old shipping cost per unit, but we are using the new total quantity by factoring in the incoming item. I think that is wrong, shouldn't we use the old ordered quanitity here?

//         const oldShippingPerUnit =
//           oldTotalQuantity > 0 ? oldShippingAndFees / oldTotalQuantity : 0;
//         const targetShippingPerUnit =
//           newTotalQuantity > 0 ? newShippingAndFees / newTotalQuantity : 0;
//         const deltaShippingPerUnit = targetShippingPerUnit - oldShippingPerUnit;

//         const updatePayload: Record<string, any> = { ...body };
//         const productBulkOps: any[] = [];
//         const stockLogs: any[] = [];

//         let calcSubTotal = 0,
//           calcTax = 0,
//           calcDiscount = 0,
//           calcGrand = 0;

//         let totalOrderedQty = 0,
//           totalReceivedQty = 0;

//         // Process every line item cleanly in a single execution loop
//         const finalItems: IInvoiceItem[] = [];

//         for (let i = 0; i < supplierInvoice.items.length; i++) {
//           const invoiceItem = supplierInvoice.items[i] as IInvoiceItem;

//           const itemCopy = { ...invoiceItem };
//           const db = productMap.get(itemCopy.product.toString());
//           if (!db)
//             throw new AppError(
//               "Associated product database mapping missing",
//               404,
//             );

//           const incomingInputItem = body.items?.find(
//             (i) => i._id.toString() === itemCopy._id.toString(),
//           );

//           const invoiceOriginalRetail = itemCopy.newRetailPrice ?? db.listPrice;
//           const invoiceOriginalSale = itemCopy.newSalePrice ?? db.salePrice;

//           const incomingRetail = incomingInputItem?.newRetailPrice;
//           const incomingSale = incomingInputItem?.newSalePrice;

//           const finalRetailPrice = incomingRetail ?? invoiceOriginalRetail;
//           const finalSalePrice = incomingSale ?? invoiceOriginalSale;
//           const finalNote = incomingInputItem?.note ?? itemCopy.note;
//           const finalExpiresAt = incomingInputItem?.expiresAt
//             ? new Date(incomingInputItem.expiresAt)
//             : itemCopy.expiresAt;

//           // 2. Price Divergence and Concurrency Checks
//           const isChangingRetail =
//             incomingRetail !== undefined &&
//             incomingRetail !== invoiceOriginalRetail;
//           const isChangingSale =
//             incomingSale !== undefined && incomingSale !== invoiceOriginalSale;

//           //! This check isn't complete yet, we should allow the admin to override the prices even if the original prices changes ever since issuing this invoice.
//           //! But this will be done later on, maybe we will add a check box asking the admin if the acknowledge the above and if they want to processed anyways.
//           if (isChangingRetail && db.listPrice !== invoiceOriginalRetail) {
//             throw new AppError(
//               `Cannot update the retail price for '${db.name}' from this invoice. Its listing price was modified elsewhere after this invoice was created.`,
//               400,
//             );
//           }

//           if (finalSalePrice > 0 && finalSalePrice >= finalRetailPrice) {
//             throw new AppError(
//               `Validation failed: The sale price cannot be greater than or equal to the retail price for product ID ${db._id}.`,
//               400,
//             );
//           }

//           const itemQty = Number(itemCopy.orderedQuantity) || 0;

//           const rawNextReceivedQty = incomingInputItem
//             ? Number(incomingInputItem.receivedQuantity)
//             : Number(itemCopy.receivedQuantity);

//           const rawNextOrderedQty = incomingInputItem
//             ? Number(incomingInputItem.orderedQuantity)
//             : Number(itemCopy.orderedQuantity);
//           //! Btw since we set the received quantity to 0 when the admin updates the item to returned, the old received and the target would be 0 during the update process here too.

//           //! and even though we don't allow the admin to update an item that is already marked as returned on the frontend, but we should add something to prevent it here on the backend too incase someone is trying to be annoying. So to check if the item is returned and some of it's proeprty has changed during the updating process form the original item entry.
//           const oldReceivedQty = isAlreadyInactive
//             ? 0
//             : Number(itemCopy.receivedQuantity) || 0;

//           const targetReceivedQty = isEnteringInactive ? 0 : rawNextReceivedQty;
//           const deltaReceivedQty = targetReceivedQty - oldReceivedQty;

//           // const isTouched = await isStockTouched({
//           //   productId: itemCopy.product.toString(),
//           //   date: supplierInvoice.createdAt,
//           // });

//           //! Here there is a problem i think. We are preventing the admin from updating the received quantity if there was a change in the original product stock. But what if the ordered quanitity is 12  and the old received quantity is 5 and the admin tries to increase it to 12, the line below would block that action. Shouldn't we block it only if the deltaReceivedQty is in the negative here? i.e trying to reduce the original recevied quantity after a sale or stock lose in general?
//           // if (isTouched && deltaReceivedQty < 0)
//           //   throw new AppError(
//           //     "Cannot modify quantity or cost details. Stock from this batch has already been consumed (e.g., sold or adjusted). Please use a 'Return to Supplier' instead.",
//           //     403,
//           //   );

//           if (rawNextReceivedQty > rawNextOrderedQty)
//             throw new AppError(
//               `Quantity error: The received quantity can't be bigger then the ordered quantity on '${db.name}'`,
//               400,
//             );

//           // Step 1: Manage Core Stock Corrections
//           let stockChange = deltaReceivedQty;
//           let reason: StockChangeReason = "supplier-restock";

//           if (inactiveStatus.includes(targetStatus) || stockChange < 0)
//             reason = "supplier-return";

//           itemCopy.orderedQuantity = rawNextOrderedQty;
//           itemCopy.newRetailPrice = finalRetailPrice;
//           itemCopy.newSalePrice = finalSalePrice;
//           itemCopy.expiresAt = finalExpiresAt;
//           itemCopy.note = finalNote;
//           itemCopy.receivedQuantity = targetReceivedQty;
//           itemCopy.isReturned =
//             invoiceItem.isReturned || targetStatus === "canceled";

//           const newStock = db.stock + stockChange;

//           if (newStock < 0) {
//             throw new AppError(
//               `Cannot reduce quantity: Not enough current stock on the shelf to absorb this correction. #${db._id}: ${db.name},  new stock ${newStock}`,
//               400,
//             );
//           }

//           const itemCostPerUnit = itemCopy.costPriceBeforeTax;
//           const itemDiscPerUnit =
//             (itemCostPerUnit * (itemCopy.discountPercentage || 0)) / 100;
//           const itemTaxPerUnit =
//             ((itemCostPerUnit - itemDiscPerUnit) *
//               (itemCopy.taxRatePercentage || 0)) /
//             100;

//           // Step 2: Compute Pure Financial Line Metrics
//           const lineGross = itemCostPerUnit * itemQty;
//           const lineDisc = itemDiscPerUnit * itemQty;
//           const lineTax = itemTaxPerUnit * itemQty;

//           const allocatedShipping = itemCopy.isReturned
//             ? 0
//             : itemQty * targetShippingPerUnit;

//           itemCopy.netLineTotal = formatNumberToFixed(
//             lineGross - lineDisc + lineTax + allocatedShipping,
//             2,
//           );

//           if (!itemCopy.isReturned) {
//             calcSubTotal += lineGross;
//             calcDiscount += lineDisc;
//             calcTax += lineTax;
//             calcGrand += itemCopy.netLineTotal;
//           }

//           // Step 3: Recalculate Product Weighted Average Cost (WAC)
//           const lineGrossRec = itemCostPerUnit * deltaReceivedQty;
//           const lineDiscRec = itemDiscPerUnit * deltaReceivedQty;
//           const lineTaxRec = itemTaxPerUnit * deltaReceivedQty;
//           const allocatedShippingRec = targetShippingPerUnit * deltaReceivedQty;
//           const netLineTotalRec =
//             lineGrossRec - lineDiscRec + lineTaxRec + allocatedShippingRec;

//           const baseCostPerUnit =
//             itemCostPerUnit - itemDiscPerUnit + itemTaxPerUnit;
//           const valueOfQuantityChange = baseCostPerUnit * deltaReceivedQty;

//           const shippingForNewUnits = targetShippingPerUnit * deltaReceivedQty;
//           const shippingAdjustmentForOldUnits =
//             deltaShippingPerUnit * oldReceivedQty;

//           const totalFinancialDelta =
//             valueOfQuantityChange +
//             shippingForNewUnits +
//             shippingAdjustmentForOldUnits;

//           const currentWarehouseValue = db.weightedAverageCost * db.stock;

//           if (currentWarehouseValue - valueOfQuantityChange < 0) {
//             throw new AppError(
//               "Cannot reduce quantity: Extracting this cost would corrupt inventory valuation. Please use a manual adjustment.",
//               400,
//             );
//           }

//           let finalWac = db.weightedAverageCost;
//           if (totalFinancialDelta !== 0) {
//             if (stockChange < 0) {
//               const isTouched = await isStockTouched({
//                 productId: itemCopy.product.toString(),
//                 date: supplierInvoice.createdAt,
//                 session,
//               });
//               //! if the stock update is in the negative and the product batch is already has been touched, stop product updates entirely
//               if (isTouched) {
//                 throw new AppError(
//                   `Cannot modify quantity or cost details for the product "${db.name}" on that invoice. Stock from this batch has already been consumed (e.g., sold or adjusted). Please create a 'Supplier' or 'Stock adjustment' operation instead.`,
//                   403,
//                 );
//               } else if (!isTouched && newStock > 0) {
//                 finalWac =
//                   (currentWarehouseValue + totalFinancialDelta) / newStock;
//               }
//             } else if (stockChange > 0) {
//               finalWac =
//                 (db.weightedAverageCost * db.stock + totalFinancialDelta) /
//                 newStock;
//             }
//           }

//           if (finalWac < 0 || isNaN(finalWac))
//             throw new AppError(
//               `WAC calculation produced an invalid result (${finalWac}) for product ${db._id}. This likely indicates a data integrity issue — aborting to protect inventory valuation.`,
//               500,
//             );

//           const formatedWac = formatNumberToFixed(finalWac);
//           const wacChanged = formatedWac !== db.weightedAverageCost;
//           // Step 4: Aggregate updates and history ledgers
//           const setFields: Record<string, any> = {};
//           const incFields: Record<string, any> = {};

//           if (stockChange !== 0) {
//             incFields.stock = stockChange;
//           }

//           if (wacChanged) {
//             setFields.weightedAverageCost = formatedWac;
//           }

//           const willBeAvailable = newStock > 0;
//           if (willBeAvailable !== db.isAvailable) {
//             setFields.isAvailable = willBeAvailable;
//           }
//           if (isChangingRetail) {
//             setFields.salePrice = finalSalePrice;
//           }
//           if (isChangingSale) {
//             setFields.listPrice = finalRetailPrice;
//           }

//           const hasIncChange = Object.keys(incFields).length > 0;
//           const hasSetChange = Object.keys(setFields).length > 0;
//           if (
//             hasIncChange ||
//             hasSetChange ||
//             (deltaShipping !== 0 && !itemCopy.isReturned)
//           ) {
//             productBulkOps.push({
//               updateOne: {
//                 filter: { _id: db._id },
//                 update: {
//                   $inc: incFields,
//                   $set: setFields,
//                 },
//               },
//             });
//           }

//           // 4. Push Stock Log if EITHER Stock or WAC changed
//           if (stockChange !== 0 || wacChanged) {
//             //! Here we are calculating the difference in cost on the add or removed items, bust shouldn't we also calculate it if the shipping cost is the only thing that changed, and record it inside the unitCost proeprty inside the log?

//             //! Answer: No the point of the unitCost property inside the stock log is to calculate the unit cost add or removed from the current operation, but if we just updated the shipping cost, that means no units were actually moved.
//             //! So how are we tracking that cost changes? by adding the currentWac, previousWac and the totalValueChange.

//             //! You got confused about the same issue twice now. Know the difference please.
//             const costPerMovedUnit =
//               deltaReceivedQty !== 0
//                 ? Math.abs(netLineTotalRec / deltaReceivedQty)
//                 : 0; // If quantity change is 0, this naturally becomes 0.

//             // Assign a specific reason for pure financial adjustments
//             let logReason = reason;
//             if (stockChange === 0 && wacChanged) {
//               reason = "cost-adjustment";
//             }

//             stockLogs.push({
//               product: db._id.toString(),
//               previousStock: db.stock,
//               change: stockChange,
//               currentStock: newStock,
//               unitCost: formatNumberToFixed(costPerMovedUnit, 2),
//               previousWac: db.weightedAverageCost,
//               currentWac: formatedWac,
//               totalValueChange: formatNumberToFixed(totalFinancialDelta, 2),
//               user: user._id,
//               referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
//               referenceId: supplierInvoice._id,
//               reason: logReason,
//             });
//           }

//           totalReceivedQty += rawNextReceivedQty;

//           const finalOrderedQtyForLine =
//             incomingInputItem?.orderedQuantity !== undefined
//               ? Number(incomingInputItem.orderedQuantity)
//               : Number(itemCopy.orderedQuantity);

//           totalOrderedQty += finalOrderedQtyForLine;

//           finalItems.push({ ...itemCopy });
//           db.stock = newStock;
//           db.weightedAverageCost = formatedWac;
//         }

//         // Write changes down to DB
//         if (stockLogs.length > 0) {
//           await StockLogs.create(stockLogs, { ordered: true, session });
//         }
//         if (productBulkOps.length > 0) {
//           await Product.bulkWrite(productBulkOps, { session, ordered: true });
//         }

//         // Update Payload Mapping Constants
//         updatePayload.items = finalItems;
//         updatePayload.subTotal = formatNumberToFixed(calcSubTotal, 2);
//         updatePayload.totalDiscount = formatNumberToFixed(calcDiscount, 2);
//         updatePayload.totalTax = formatNumberToFixed(calcTax, 2);
//         updatePayload.grandTotal = formatNumberToFixed(calcGrand, 2);
//         updatePayload.shippingAndFees = newShippingAndFees;

//         // Update general status
//         updatePayload.status = targetStatus;

//         // const amountPaid =
//         //   typeof body.amountPaid === "number"
//         //     ? body.amountPaid
//         //     : supplierInvoice.amountPaid;

//         // updatePayload.paymentStatus = determinePaymentStatus(
//         //   updatePayload.grandTotal,
//         //   amountPaid,
//         // );

//         // Fulfillment status strictly tracks physical goods received vs ordered now

//         // If the invoice is being canceled/inactive, quantities received drop to 0, naturally resetting fulfillment to pending.
//         // Otherwise, we calculate it dynamically based on the loop outputs.
//         // if (!isEnteringInactive) {
//         //   if (totalReceivedQty === 0) {
//         //     fulfillmentStatus = "pending";
//         //   } else if (totalOrderedQty <= totalReceivedQty) {
//         //     fulfillmentStatus = "received";
//         //   } else {
//         //     fulfillmentStatus = "partially-received";
//         //   }
//         // }

//         updatePayload.fulfillmentStatus =
//           determineSupplierInvoiceFulfillmentStatus(finalItems);

//         if (updatePayload.stats === "canceled")
//           updatePayload.fulfillmentStatus = "canceled";
//         updatePayload.fulfilledAt =
//           updatePayload.fulfillmentSatus === "received" ? new Date() : null;

//         const updatedInvoice = await SupplierInvoice.findByIdAndUpdate(
//           id,
//           { $set: updatePayload },
//           { new: true, session },
//         );

//         return updatedInvoice;
//       });

//       return res.status(200).json({
//         status: "success",
//         data: updatedInvoice,
//       });
//     } catch (err) {
//       next(err);
//     }
//   },
// );

//   async (req: Request, res: Response, next: NextFunction) => {
//     const body: UpdateSupplierInvoiceInput = req.body;
//     const { id } = req.params;
//     const user = req.user;

//     if (!id) return next(new AppError("Invalid id", 400));
//     if (!user) {
//       return next(
//         new AppError(
//           "Unauthorized action, Please make sure you are logged in",
//           401,
//         ),
//       );
//     }

//     try {
//       const updatedInvoice = await runTransactionWithRetry(async (session) => {
//         const supplierInvoice =
//           await SupplierInvoice.findById(id).session(session);
//         if (!supplierInvoice) {
//           throw new AppError(
//             `Failed to find supplier invoice with the ID: ${id}`,
//             404,
//           );
//         }

//         // Lock 1: Financial Lock
//         if (supplierInvoice.paymentStatus !== "unpaid") {
//           throw new AppError(
//             "Cannot edit this invoice because payments have already been made. Please issue a refund first.",
//             400,
//           );
//         }

//         // Lock 2: Fulfillment Lock (Audit Trail Protection)
//         if (supplierInvoice.fulfillmentStatus !== "pending") {
//           throw new AppError(
//             "Cannot edit this invoice because items have already been received. Please use a Supplier Return or Debit/Credit Note for post-receipt adjustments.",
//             400,
//           );
//         }
//         // We do allow the admin to add new items into the invoice after they have been created in that controller, there is another controller called 'addBoughtItem' which does that.
//         if (
//           req.body.items &&
//           req.body.items.length !== supplierInvoice.items.length
//         ) {
//           // Assuming you have an error handling class like AppError
//           throw new AppError(
//             "Adding or removing items from an existing invoice is not allowed from this endpoint.",
//             400,
//           );
//         }

//         const activeItems = supplierInvoice.items.filter(
//           (item) => !item.isReturned,
//         );
//         const itemsIds = Array.from(
//           new Set(supplierInvoice.items.map((i) => i.product.toString())),
//         );
//         const dbProducts = await Product.find({
//           _id: { $in: itemsIds },
//         }).session(session);

//         if (dbProducts.length !== itemsIds.length) {
//           throw new AppError("One or more products are not found", 404);
//         }
//         const productMap = new Map(
//           dbProducts.map((p) => [p._id.toString(), p]),
//         );

//         // Core State Transitions
//         const currentFulfillmentStatus = supplierInvoice.fulfillmentStatus;
//         const targetFulfillmentStatus =
//           body.fulfillmentStatus || supplierInvoice.fulfillmentStatus;

//         const isAlreadyInactive = ["returned", "canceled"].includes(
//           currentFulfillmentStatus,
//         );
//         const isEnteringInactive = ["returned", "canceled"].includes(
//           targetFulfillmentStatus,
//         );

//         if (isAlreadyInactive && isEnteringInactive)
//           throw new AppError(
//             `Action denied: Cannot change status to '${targetFulfillmentStatus}' because this invoice is already permanently marked as '${currentFulfillmentStatus}'.`,
//             400,
//           );
//         // Extract raw shipping metrics
//         const oldShippingAndFees = supplierInvoice.shippingAndFees || 0;
//         // If entering a cancellation/return state, active shipping charges drop to 0
//         const newShippingAndFees = isEnteringInactive
//           ? 0
//           : typeof body.shippingAndFees === "number"
//             ? body.shippingAndFees
//             : oldShippingAndFees;

//         const deltaShipping = newShippingAndFees - oldShippingAndFees;

//         // Filter active items that are part of the target calculations

//         const totalItemQuantity = activeItems.reduce((acc, item) => {
//           const incomingItem = body.items?.find(
//             (i) => i._id.toString() === item._id.toString(),
//           );
//           const finalOrderedQty =
//             incomingItem?.orderedQuantity !== undefined
//               ? Number(incomingItem.orderedQuantity)
//               : item.orderedQuantity;
//           return acc + finalOrderedQty;
//         }, 0);

//         const oldShippingPerUnit =
//           totalItemQuantity > 0 ? oldShippingAndFees / totalItemQuantity : 0;
//         const targetShippingPerUnit =
//           totalItemQuantity > 0 ? newShippingAndFees / totalItemQuantity : 0;
//         const deltaShippingPerUnit = targetShippingPerUnit - oldShippingPerUnit;

//         const updatePayload: Record<string, any> = { ...body };
//         const productBulkOps: any[] = [];
//         const stockLogs: any[] = [];

//         let calcSubTotal = 0,
//           calcTax = 0,
//           calcDiscount = 0,
//           calcGrand = 0;

//         let totalOrderedQty = 0,
//           totalReceivedQty = 0;
//         // Process every line item cleanly in a single execution loop

//         const finalItems: IInvoiceItem[] = [];
//         for (let i = 0; i < supplierInvoice.items.length; i++) {
//           const invoiceItem = supplierInvoice.items[i] as IInvoiceItem;

//           const itemCopy = { ...invoiceItem };
//           const db = productMap.get(itemCopy.product.toString());
//           if (!db)
//             throw new AppError(
//               "Associated product database mapping missing",
//               404,
//             );
//           // We allow the admin to put the acutal received quantity > ordered quantity, but if that is the case i think it's good to not count the acess quantity into the WAC, since it's probably not paid for

//           const incomingInputItem = body.items?.find(
//             (i) => i._id.toString() === itemCopy._id.toString(),
//           );

//           const finalRetailPrice =
//             incomingInputItem?.newRetailPrice ?? db.listPrice;
//           const finalSalePrice =
//             incomingInputItem?.newSalePrice ?? db.salePrice;
//           const finalNote = incomingInputItem?.note ?? itemCopy.note;
//           const finalExpiresAt = incomingInputItem?.expiresAt
//             ? new Date(incomingInputItem.expiresAt)
//             : itemCopy.expiresAt;
//           const isNewRetailPrice = itemCopy.newRetailPrice !== finalRetailPrice;
//           const isNewSalePrice = itemCopy.newSalePrice !== finalSalePrice;

//           const itemQty = Number(itemCopy.orderedQuantity) || 0;
//           const rawNextReceivedQty = incomingInputItem // 7
//             ? Number(incomingInputItem.receivedQuantity)
//             : Number(itemCopy.receivedQuantity);

//           const rawNextOrderedQty = incomingInputItem
//             ? Number(incomingInputItem.orderedQuantity)
//             : Number(itemCopy.orderedQuantity);
//           const oldReceivedQty = isAlreadyInactive
//             ? 0
//             : Number(itemCopy.receivedQuantity) || 0; // 0
//           const targetReceivedQty = isEnteringInactive ? 0 : rawNextReceivedQty;
//           const deltaReceivedQty = targetReceivedQty - oldReceivedQty; //  7 - 0

//           const isTouched = await isStockTouched({
//             productId: itemCopy.product.toString(),
//             date: supplierInvoice.createdAt,
//           });
//           if (isTouched && deltaReceivedQty !== 0)
//             throw new AppError(
//               "Cannot modify quantity or cost details. Stock from this batch has already been consumed (e.g., sold or adjusted). Please use a 'Return to Supplier' instead.",
//               403,
//             );
//           if (finalSalePrice > 0 && finalSalePrice >= finalRetailPrice) {
//             throw new AppError(
//               `Validation failed: The sale price cannot be greater than or equal to the retail price for product ID ${db._id}.`,
//               400,
//             );
//           }
//           if (rawNextReceivedQty > rawNextOrderedQty)
//             throw new AppError(
//               `Quantity error: The received quantity can't be bigger then the ordered quantity on '${db.name}'`,
//               400,
//             );
//           // Step 1: Manage Core Stock Corrections
//           let stockChange = deltaReceivedQty;

//           let reason: StockChangeReason = "supplier-restock";

//           if (
//             ["returned", "canceled"].includes(targetFulfillmentStatus) ||
//             stockChange < 0
//           )
//             reason = "supplier-return";

//           // Mutate subdocument properties
//           // Although up there we check if the new received amount > ordered qty, and if that is the case we don't want to calculate the access amout
//           itemCopy.orderedQuantity = rawNextOrderedQty;
//           itemCopy.newRetailPrice = finalRetailPrice;
//           itemCopy.newSalePrice = finalSalePrice;
//           itemCopy.expiresAt = finalExpiresAt;
//           itemCopy.note = finalNote;
//           itemCopy.receivedQuantity = targetReceivedQty;
//           itemCopy.isReturned =
//             invoiceItem.isReturned ||
//             ["returned", "canceled"].includes(targetFulfillmentStatus);

//           const newStock = db.stock + stockChange;

//           if (newStock < 0) {
//             throw new AppError(
//               `Cannot reduce quantity: Not enough current stock on the shelf to absorb this correction. #${db._id}: ${db.name},  new stock ${newStock}`,
//               400,
//             );
//           }
//           const itemCostPerUnit = itemCopy.costPriceBeforeTax;
//           const itemDiscPerUnit =
//             (itemCostPerUnit * (itemCopy.discountPercentage || 0)) / 100;
//           const itemTaxPerUnit =
//             ((itemCostPerUnit - itemDiscPerUnit) *
//               (itemCopy.taxRatePercentage || 0)) /
//             100;
//           // Step 2: Compute Pure Financial Line Metrics
//           const lineGross = itemCostPerUnit * itemQty;
//           const lineDisc = itemDiscPerUnit * itemQty;
//           const lineTax = itemTaxPerUnit * itemQty;

//           const allocatedShipping = itemCopy.isReturned
//             ? 0
//             : itemQty * targetShippingPerUnit;

//           itemCopy.netLineTotal = formatNumberToFixed(
//             lineGross - lineDisc + lineTax + allocatedShipping,
//             2,
//           );

//           if (!itemCopy.isReturned) {
//             calcSubTotal += lineGross;
//             calcDiscount += lineDisc;
//             calcTax += lineTax;
//             calcGrand += itemCopy.netLineTotal;
//           }

//           // Step 3: Recalculate Product Weighted Average Cost (WAC)
//           const lineGrossRec = itemCostPerUnit * deltaReceivedQty;
//           const lineDiscRec = itemDiscPerUnit * deltaReceivedQty;
//           const lineTaxRec = itemTaxPerUnit * deltaReceivedQty;
//           const allocatedShippingRec = targetShippingPerUnit * deltaReceivedQty;
//           const netLineTotalRec =
//             lineGrossRec - lineDiscRec + lineTaxRec + allocatedShippingRec;

//           // 1. The base cost of the units added or removed (Cost - Discount + Tax)
//           const baseCostPerUnit =
//             itemCostPerUnit - itemDiscPerUnit + itemTaxPerUnit;
//           const valueOfQuantityChange = baseCostPerUnit * deltaReceivedQty;

//           // 2. The shipping cost applied ONLY to the added or removed units
//           const shippingForNewUnits = targetShippingPerUnit * deltaReceivedQty;

//           // 3. The difference in shipping applied to the units that were ALREADY there
//           const shippingAdjustmentForOldUnits =
//             deltaShippingPerUnit * oldReceivedQty;

//           // THE MAGIC NUMBER: The exact dollar amount moving in or out of the warehouse
//           const totalFinancialDelta =
//             valueOfQuantityChange +
//             shippingForNewUnits +
//             shippingAdjustmentForOldUnits;
//           const currentWarehouseValue = db.weightedAverageCost * db.stock;

//           if (currentWarehouseValue - valueOfQuantityChange < 0) {
//             throw new AppError(
//               "Cannot reduce quantity: Extracting this cost would corrupt inventory valuation. Please use a manual adjustment.",
//               400,
//             );
//           }

//           let finalWac = db.weightedAverageCost;
//           if (totalFinancialDelta !== 0) {
//             if (stockChange < 0) {
//               // Your existing protection logic for negative stock
//               const isStockTouchedBol = await isStockTouched({
//                 productId: itemCopy.product.toString(),
//                 date: supplierInvoice.createdAt,
//               });

//               if (!isStockTouchedBol && newStock > 0) {
//                 finalWac =
//                   (db.weightedAverageCost * db.stock + totalFinancialDelta) /
//                   newStock;
//               }
//             } else if (newStock > 0) {
//               // Positive stock change, or purely a shipping change!
//               finalWac =
//                 (db.weightedAverageCost * db.stock + totalFinancialDelta) /
//                 newStock;
//             }
//           }
//           // Safe clamping constraints
//           if (finalWac < 0 || isNaN(finalWac))
//             throw new AppError(
//               `WAC calculation produced an invalid result (${finalWac}) for product ${db._id}. This likely indicates a data integrity issue — aborting to protect inventory valuation.`,
//               500,
//             );
//           const formatedWac = formatNumberToFixed(finalWac);
//           // Step 4: Aggregate updates and history ledgers

//           const setFields: Record<string, any> = {};
//           const incFields: Record<string, any> = {};

//           if (stockChange !== 0) {
//             incFields.stock = stockChange;
//           }

//           if (formatedWac !== db.weightedAverageCost) {
//             setFields.weightedAverageCost = formatedWac;
//           }

//           const willBeAvailable = newStock > 0;
//           if (willBeAvailable !== db.isAvailable) {
//             setFields.isAvailable = willBeAvailable;
//           }
//           if (isNewSalePrice) {
//             setFields.salePrice = finalSalePrice;
//           }
//           if (isNewRetailPrice) {
//             setFields.listPrice = finalRetailPrice;
//           }

//           const hasIncChange = Object.keys(incFields).length > 0;
//           const hasSetChange = Object.keys(setFields).length > 0;
//           if (
//             hasIncChange ||
//             hasSetChange ||
//             (deltaShipping !== 0 && !itemCopy.isReturned)
//           ) {
//             productBulkOps.push({
//               updateOne: {
//                 filter: { _id: db._id },
//                 update: {
//                   $inc: incFields,
//                   $set: setFields,
//                 },
//               },
//             });
//           }

//           if (stockChange !== 0) {
//             const costPerMovedUnit =
//               deltaReceivedQty !== 0
//                 ? Math.abs(netLineTotalRec / deltaReceivedQty)
//                 : 0; // The cost of the units that were added or removed, including shipping and adjustments

//             stockLogs.push({
//               product: db._id.toString(),
//               previousStock: db.stock,
//               change: stockChange,
//               currentStock: newStock,
//               unitCost: formatNumberToFixed(costPerMovedUnit, 2),
//               previousWac: db.weightedAverageCost,
//               currentWac: formatedWac,
//               totalValueChange: formatNumberToFixed(totalFinancialDelta, 2), // the total value change from the previous log stock.
//               user: user._id,
//               referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
//               referenceId: supplierInvoice._id,
//               reason,
//             });
//           }

//           totalReceivedQty += rawNextReceivedQty;

//           const finalOrderedQtyForLine =
//             incomingInputItem?.orderedQuantity !== undefined
//               ? Number(incomingInputItem.orderedQuantity)
//               : Number(itemCopy.orderedQuantity);

//           totalOrderedQty += finalOrderedQtyForLine;

//           finalItems.push({ ...itemCopy });
//           db.stock = newStock;
//           db.weightedAverageCost = formatedWac;
//         }

//         // Write changes down to DB
//         if (stockLogs.length > 0) {
//           await StockLogs.create(stockLogs, { ordered: true, session });
//         }
//         if (productBulkOps.length > 0) {
//           await Product.bulkWrite(productBulkOps, { session, ordered: true });
//         }

//         // Update Payload Mapping Constants
//         updatePayload.items = finalItems;
//         updatePayload.subTotal = Number(calcSubTotal.toFixed(2));
//         updatePayload.totalDiscount = Number(calcDiscount.toFixed(2));
//         updatePayload.totalTax = Number(calcTax.toFixed(2));
//         updatePayload.grandTotal = Number(calcGrand.toFixed(2));
//         updatePayload.shippingAndFees = newShippingAndFees;

//         const amountPaid =
//           typeof body.amountPaid === "number"
//             ? body.amountPaid
//             : supplierInvoice.amountPaid;
//         updatePayload.paymentStatus = determinePaymentStatus(
//           updatePayload.grandTotal,
//           amountPaid,
//         );

//         let fulfillmentStatus: FulfillmentStatus = targetFulfillmentStatus;
//         if (!isEnteringInactive) {
//           if (totalReceivedQty === 0) {
//             fulfillmentStatus = "pending";
//           } else if (totalOrderedQty <= totalReceivedQty) {
//             fulfillmentStatus = "received";
//           } else {
//             fulfillmentStatus = "partially-received";
//           }
//         }

//         updatePayload.fulfillmentStatus = fulfillmentStatus;
//         updatePayload.fulfilledAt =
//           fulfillmentStatus === "received" ? new Date() : null;

//         const updatedInvoice = await SupplierInvoice.findByIdAndUpdate(
//           id,
//           { $set: updatePayload },
//           { new: true, session },
//         );

//         return updatedInvoice;
//       });

//       return res.status(200).json({
//         status: "success",
//         data: updatedInvoice,
//       });
//     } catch (err) {
//       next(err);
//     }
//   },
// );
//! IMPORTANT NOTE: Even though we created the 'deleteSupplierInvoice' controller, we shouldn't actually use it because if you created a supplier invoice i.e a recipt of the items ordered or bought and then you wanted to "return/cancel" the order you can just do that in the 'updateSupplierInvoice' controller by just switching the status to (canceled, returned). And even though we do reverse the WAC on the deleted items, i think we shouldn't allow complete deletion on received or partailly reacived products, but we allow it anyways.
export const deleteSupplierInvoice = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { id } = req.params;
    const user = req.user;

    if (!user) {
      return next(
        new AppError(
          "Unauthorized action. Please make sure you are logged in",
          401,
        ),
      );
    }

    try {
      await runTransactionWithRetry(async (session) => {
        const supplierInvoice =
          await SupplierInvoice.findById(id).session(session);

        if (!supplierInvoice) {
          throw new AppError(
            "Failed to find the supplier invoice you want to delete",
            404,
          );
        }

        // 1. Add Financial Lock
        if (supplierInvoice.paymentStatus !== "unpaid") {
          throw new AppError(
            "Cannot delete items from an invoice that has already been paid. Use a debit note/refund workflow instead.",
            400,
          );
        }

        // A short-closed line has a credit note pointing at this invoice.
        // Deleting the invoice would leave that note referencing a document
        // that no longer exists.
        if (supplierInvoice.items.some((i) => i.isShortClosed)) {
          throw new AppError(
            "Cannot delete this invoice: one or more lines were short-closed, and the credit notes raised for them reference it.",
            400,
          );
        }

        const someIsReceived = supplierInvoice.items.some(
          (i) => i.receivedQuantity > 0,
        );
        if (someIsReceived)
          throw new AppError(
            "Cannot delete items from an invoice that has already been received. Use a return workflow instead.",
            400,
          );

        // --- TIME LOCK CHECK ---
        // const invoiceAgeInMs =
        //   Date.now() - new Date(supplierInvoice.createdAt).getTime();
        // const twentyFourHoursInMs = 24 * 60 * 60 * 1000;

        // if (invoiceAgeInMs > twentyFourHoursInMs) {
        //   throw new AppError(
        //     "Invoices older than 24 hours cannot be deleted to protect accounting records. Please process a Return instead.",
        //     403,
        //   );
        // }
        // -----------------------

        //! NOTE: this block is currently unreachable. The `someIsReceived`
        // guard above throws whenever anything was received, and
        // `activeItems` below only keeps received lines. It used to check
        // `fulfillmentStatus` for "approved", a value that enum never holds.
        // Kept (and corrected) so it behaves if that guard is ever relaxed.
        const isLive = supplierInvoice.status === "approved";

        // Filter out returned items  and the items with quantityReceived set to 0 so we don't accidentally reverse their stock twice
        const activeItems = supplierInvoice.items.filter(
          (i) => !i.isReturned && i.receivedQuantity > 0,
        );

        const itemsIds = activeItems.map((i) => i.product.toString());
        const uniqueIds = new Set(itemsIds);

        if (uniqueIds.size !== itemsIds.length) {
          throw new Error("Duplicate products detected");
        }

        // If the invoice is live and has items, we MUST remove the stock to prevent "Ghost Stock"

        // Loop over unreturned items that have the receivedQuantity property greater than 0 only, because those are the only items that needs processing.
        if (isLive && activeItems.length) {
          const dbProducts = await Product.find({
            _id: { $in: itemsIds },
          }).session(session);

          if (dbProducts.length !== itemsIds.length) {
            throw new AppError(
              "One or more products were not found while trying to delete the supplier invoice",
              404,
            );
          }

          const productMap = new Map(
            dbProducts.map((p) => [p._id.toString(), p]),
          );

          const productStockUpdates: UpdateStock[] = [];
          const logs: any[] = [];

          for (let x = 0; x < activeItems.length; x++) {
            const item = activeItems[x] as IInvoiceItem;
            const db = productMap.get(item.product.toString());

            if (!db) {
              throw new AppError(
                "One or more of the bought products doesn't exist",
                404,
              );
            }

            const isTouched = await isStockTouched({
              productId: db._id.toString(),
              date: supplierInvoice.createdAt,
              session,
            });

            // Should we check if the received quantity is < than product stock along with the isTouched check? and only block the deletion if the product is touched and the current product stock is smaller than the received quantity
            if (isTouched) {
              throw new AppError(
                `Stock for product ${db._id} has been touched since the supplier invoice was created. Deletion is not allowed to protect data integrity.`,
                403,
              );
            }
            // Since we filtered out returned items above, we no longer need the ternary check
            const lineReceivedQty = item.receivedQuantity;

            const itemTotalCostBeforeTax =
              item.costPriceBeforeTax * lineReceivedQty;
            const itemTotalDiscountAmount =
              (itemTotalCostBeforeTax * (item.discountPercentage || 0)) / 100;
            const itemTotalTaxAmount =
              ((itemTotalCostBeforeTax - itemTotalDiscountAmount) *
                (item.taxRatePercentage || 0)) /
              100;
            // Reverse the freight these units actually froze on arrival, not a
            // rate recomputed today (which would be wrong whenever the invoice
            // was received in more than one batch).
            const totalLineShippingCost = Number(item.shippingAbsorbed) || 0;

            const totalItemCost =
              itemTotalCostBeforeTax -
              itemTotalDiscountAmount +
              itemTotalTaxAmount +
              totalLineShippingCost;

            const newStock = db.stock - lineReceivedQty;

            if (newStock < 0) {
              throw new AppError(
                `Cannot reverse stock: Inventory for product ${db._id} would become negative. This means some of these items have already been sold. You cannot delete this invoice.`,
                400,
              );
            }

            let finalCalculatedWac = db.weightedAverageCost;

            if (newStock !== 0) {
              finalCalculatedWac =
                (db.stock * db.weightedAverageCost - totalItemCost) / newStock;
            }

            //  Handle floating point precision errors (e.g. -0.0000000004)
            if (finalCalculatedWac > -0.001 && finalCalculatedWac < 0) {
              finalCalculatedWac = 0;
            }

            if (finalCalculatedWac < 0 || isNaN(finalCalculatedWac)) {
              throw new AppError(
                `WAC calculation produced an invalid result (${finalCalculatedWac}) for product ${db._id}. Aborting to protect inventory valuation.`,
                500,
              );
            }

            const formattedWac = formatNumberToFixed(finalCalculatedWac, 4);
            productStockUpdates.push({
              id: db._id.toString(),
              change: -lineReceivedQty,
              currentStock: newStock,
              newWeightedAverageCost: formattedWac,
            });

            logs.push({
              product: db._id,
              previousStock: db.stock,
              change: -lineReceivedQty,
              currentStock: newStock,
              unitCost:
                lineReceivedQty > 0
                  ? Math.abs(totalItemCost / lineReceivedQty)
                  : 0,
              previousWac: db.weightedAverageCost,
              currentWac: formattedWac,
              totalValueChange: -totalItemCost,
              user: user._id,
              referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
              referenceId: supplierInvoice._id,
              reason: "supplier-delete",
              isDeleted: true,
            });

            db.stock = newStock;
            db.weightedAverageCost = formattedWac;
          }

          await StockLogs.create(logs, { ordered: true, session });
          await updateProductsStock(productStockUpdates, session);
        }

        await SupplierInvoice.findByIdAndDelete(id).session(session);

        // Supplier balance: the invoice no longer exists, so remove whatever
        // it was contributing. (Previously this was `$inc: { invoices }`, a
        // field that does not exist, which strict mode silently dropped.)
        await syncSupplierBalances(
          supplierInvoice.supplierId,
          { unpaidInvoices: -invoiceUnpaidContribution(supplierInvoice) },
          session,
        );
      });

      return res.status(200).json({ status: "success", data: null });
    } catch (err) {
      return next(err);
    }
  },
);

// Here we need to make sure that the product is not already in the invoice, if it is then we need to tell the user to use the update supplier item instead of adding a new one.

export const addBoughtItem = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { id } = req.params;
    const {
      newRetailPrice,
      newSalePrice,
      ...rest
    }: AddSupplierInvoiceItemInput = req.body;
    const user = req.user;
    if (!user)
      return next(new AppError("Unauthorized execution contextual block", 401));

    try {
      const updatedSupplierInvoice = await runTransactionWithRetry(
        async (session) => {
          const supplierInvoice =
            await SupplierInvoice.findById(id).session(session);

          if (!supplierInvoice)
            throw new AppError("Supplier invoice sheet mismatch", 404);

          // Snapshot what this invoice owes BEFORE any change (see supplierBalance.service).
          const unpaidBefore = invoiceUnpaidContribution(supplierInvoice);

          if (
            supplierInvoice.status === "draft" ||
            supplierInvoice.status === "submitted"
          ) {
            if (rest.receivedQuantity > 0) {
              throw new AppError(
                "Cannot record received quantities on a Draft or Submitted purchase order. Switch status to Approved or use Direct Receive.",
                400,
              );
            }
          }

          //! Should we allow the admin to add a new item if the invoice is paid or partailly paid?. It is a real scenario where the admin paid but later on the day the admin forgot one item into the same invoice, so we allow them to add it.
          // // Lock 1: Financial Lock
          //     if (supplierInvoice.paymentStatus !== "unpaid") {
          //       throw new AppError(
          //         "Cannot edit this invoice because payments have already been made. Please issue a refund first.",
          //         400
          //       );
          //     }

          //     // Lock 2: Fulfillment Lock (Audit Trail Protection)
          //     if (supplierInvoice.fulfillmentStatus !== "pending") {
          //       throw new AppError(
          //         "Cannot edit this invoice because items have already been received. Please use a Supplier Return or Debit/Credit Note for post-receipt adjustments.",
          //         400
          //       );
          //     }

          const newProductId = rest.product;
          // 1. Prevent duplicate active items
          const activeItemsBefore = supplierInvoice.items.filter(
            (i) => !i.isReturned,
          );
          const productIds = [
            ...activeItemsBefore.map((i) => i.product),
            newProductId,
          ];

          const uniqueProIds = Array.from(new Set(productIds));

          const dbProducts = await Product.find({
            _id: { $in: uniqueProIds },
          }).session(session);

          if (dbProducts.length !== uniqueProIds.length) {
            throw new AppError(
              "One or more product does not exist inside the product catalog",
              404,
            );
          }
          const productMap = new Map(
            dbProducts.map((p) => [p._id.toString(), p]),
          );

          const targetNewProduct = productMap.get(newProductId);
          if (!targetNewProduct)
            throw new AppError("Target inventory catalog index missing", 404);

          // This legacy endpoint shares `addBoughtItemSchema` with
          // `addInvoiceItem`, so the unit-of-measure check has to be here too:
          // the schema no longer forces `receivedQuantity` to a whole number
          // (it cannot know the product's unit), and leaving this route out
          // would turn that into a way in for a fractional brake pad.
          assertQuantityFitsUnit(
            targetNewProduct,
            Number(rest.orderedQuantity) || 0,
          );
          assertQuantityFitsUnit(
            targetNewProduct,
            Number(rest.receivedQuantity) || 0,
          );

          const workingItems = supplierInvoice.items;

          workingItems.push({
            ...rest,
            product: targetNewProduct._id,
            netLineTotal: 0,
            isReturned: false,
          } as IInvoiceItem);

          const totalShippingAndFees = supplierInvoice.shippingAndFees || 0;
          // FREIGHT: adding a line does NOT re-price goods that already
          // arrived. The new line's unreceived units simply join the pool of
          // units waiting to absorb whatever freight is still unabsorbed, and
          // if the new line is received immediately it freezes its share at
          // that rate. See services/invoiceShipping.service.ts.
          //
          // Note the consequence: if every earlier line was already received,
          // all the freight is already frozen and the new line absorbs none.
          // That is correct — the freight paid belonged to the goods that
          // actually shipped. Freight for a later delivery belongs on that
          // delivery's invoice (or on a corrected shippingAndFees).
          //
          // The new line's units are counted as still-to-arrive when working
          // out the rate, even if they are being received in this same request.
          // They have not absorbed anything yet, so leaving them out of the
          // denominator would hand them a share meant for other open units.
          const freightRate = currentFreightRate({
            shippingAndFees: totalShippingAndFees,
            items: workingItems.map((i) =>
              i.product.toString() === newProductId
                ? { ...i, receivedQuantity: 0 }
                : i,
            ),
          });

          // let calcSubTotal = 0,
          //   calcTax = 0,
          //   calcDiscount = 0;
          // calcGrand = 0;

          const productBulkOps: any[] = [];
          const stockLogs: any[] = [];

          const finalItems = workingItems.map((i) => {
            if (i.isReturned) return i; // We don't want to do anything different if the item is already returned
            const dbP = productMap.get(i.product.toString());
            // Because we allow the admin to add the same product more than once in multiple lines, we can't just check by using the productId of the item being added, but we need to also check if the current item has an _id, if it does have an _id then this item is not the new item.
            const isNewItem = i.product.toString() === newProductId && !i._id;
            if (!dbP) {
              throw new AppError(
                "One or more selected products do not exist.",
                404,
              );
            }

            const finalRetailPrice = newRetailPrice ?? dbP.listPrice;
            const finalSalePrice = newSalePrice ?? dbP.salePrice;

            if (finalSalePrice > 0 && finalSalePrice >= finalRetailPrice) {
              throw new AppError(
                `Validation failed: The sale price cannot be greater than or equal to the retail price for product ID ${dbP._id}.`,
                400,
              );
            }

            const itemReceivedQty = Number(i.receivedQuantity) || 0;

            // Only the brand-new line absorbs freight here; existing lines keep
            // exactly what they froze when their goods arrived.
            if (isNewItem) {
              i.shippingAbsorbed = freightToAbsorb(
                itemReceivedQty,
                freightRate,
              );
            }

            const lineReceivedTotal = receivedLineValue(i);

            i.netLineTotal = lineNetTotal(i);

            // calcSubTotal += itemCostPerUnit * itemOrderedQty;
            // calcDiscount += itemDiscPerUnit * itemOrderedQty;
            // calcTax += itemTaxPerUnit * itemOrderedQty;
            // calcGrand += lineOrderedTotal;

            let updatedWac = dbP.weightedAverageCost;

            const totalQty = isNewItem
              ? dbP.stock + itemReceivedQty
              : dbP.stock;

            const unitMovingCost =
              itemReceivedQty > 0 ? lineReceivedTotal / itemReceivedQty : 0;
            if (isNewItem) {
              if (totalQty < 0)
                throw new AppError(
                  `The product you are trying to add to the invoice will result on a negative stock on the main associated product, check the received quantity you have entered `,
                  400,
                );

              if (totalQty > 0) {
                updatedWac =
                  (dbP.weightedAverageCost * dbP.stock + lineReceivedTotal) /
                  totalQty;
              }

              stockLogs.push({
                product: dbP._id,
                unitCost: formatNumberToFixed(unitMovingCost, 2),
                previousWac: dbP.weightedAverageCost,
                currentWac: formatNumberToFixed(updatedWac, 4),
                totalValueChange: formatNumberToFixed(lineReceivedTotal, 2),
                change: itemReceivedQty,
                previousStock: dbP.stock,
                currentStock: totalQty,
                reason: "supplier-restock",
                user: user._id,
                referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
                referenceId: supplierInvoice._id,
              });
            }
            // NOTE: there is deliberately no "else" branch any more. Adding a
            // line used to shift freight onto every other line and rewrite
            // their WAC, which corrupted the valuation of goods that were
            // already received (and sometimes already sold). Frozen freight
            // means existing lines are simply left alone.

            if (updatedWac < 0 || isNaN(updatedWac)) {
              throw new AppError(
                `WAC calculation produced an invalid result (${updatedWac}) for product ${dbP._id}. Aborting to protect inventory valuation.`,
                500,
              );
            }

            const productUpdateData: Record<string, any> = {
              weightedAverageCost: formatNumberToFixed(updatedWac, 4),
              stock: totalQty,
              isAvailable: totalQty > 0,
            };

            if (isNewItem) {
              if (newRetailPrice) {
                productUpdateData.listPrice = newRetailPrice;
                i.originalRetailPriceBaseline = dbP.listPrice;
              }
              if (newSalePrice) productUpdateData.salePrice = newSalePrice;
            }
            productBulkOps.push({
              updateOne: {
                filter: { _id: dbP._id },
                update: {
                  $set: productUpdateData,
                },
              },
            });
            dbP.stock = totalQty;
            dbP.weightedAverageCost = formatNumberToFixed(updatedWac, 4);
            dbP.isAvailable = totalQty > 0;
            return i;
          });
          // 5. Commit operational records down to DB Collections
          if (stockLogs.length > 0) {
            await StockLogs.create(stockLogs, { session, ordered: true });
          }
          if (productBulkOps.length > 0) {
            await Product.bulkWrite(productBulkOps, { session, ordered: true });
          }

          // Update Parent Invoice Document state aggregates
          supplierInvoice.fulfillmentStatus =
            determineSupplierInvoiceFulfillmentStatus(finalItems);
          if (supplierInvoice.fulfillmentStatus === "received") {
            supplierInvoice.fulfilledAt = new Date();
          } else {
            supplierInvoice.fulfilledAt = undefined;
          }
          supplierInvoice.items = finalItems;

          // Totals from the shared helper. grandTotal stays
          // subTotal - discount + tax + shippingAndFees (the FIX 3 formula),
          // which is also why adding a line never changes what is owed.
          const addedTotals = computeInvoiceTotals(
            finalItems,
            totalShippingAndFees,
          );
          supplierInvoice.subTotal = addedTotals.subTotal;
          supplierInvoice.totalDiscount = addedTotals.totalDiscount;
          supplierInvoice.totalTax = addedTotals.totalTax;
          supplierInvoice.grandTotal = addedTotals.grandTotal;

          // What happens if the amount paid exeeds the amout due?
          // We flag the payment status as "overpaid" and the user can issue a refund or credit note to the supplier.
          supplierInvoice.paymentStatus = determinePaymentStatus(
            supplierInvoice.amountPaid,
            supplierInvoice.grandTotal,
          );

          const updatedSupplierInvoice = await supplierInvoice.save({
            session,
          });

          // Supplier balance. Uses (grandTotal - amountPaid), so adding an
          // item to an already-paid invoice re-opens only the new amount.
          await syncSupplierBalances(
            updatedSupplierInvoice.supplierId,
            {
              unpaidInvoices:
                invoiceUnpaidContribution(updatedSupplierInvoice) -
                unpaidBefore,
            },
            session,
          );
          return updatedSupplierInvoice;
        },
      );

      return res.status(200).json({
        message: "success",
        data: updatedSupplierInvoice,
      });
    } catch (err) {
      return next(err);
    }
  },
);

/*

A note on your comment: //! i don't know what is direct receive here btw.
I noticed that comment in your code! In inventory management software, there are usually two ways to receive stock:

The PO Workflow (What this controller does):
Draft PO -> Submitted PO -> Approved PO -> Receive Items -> Pay Invoice.

"Direct Receive" (or "Blind Receipt"):
A separate feature where a warehouse worker just scans a barcode and types in a quantity because a delivery truck showed up unexpectedly. It bypasses the Draft/Approval process and instantly creates a fulfilled invoice/receipt.

The error message is essentially telling the user: "You are trying to receive items on a Draft document. If you want to skip the approval process, go use the Direct Receive feature instead of editing this draft." If your application doesn't have a "Direct Receive" feature yet, you might want to reword that error message to just: "Cannot record received quantities on a Draft or Submitted purchase order. Switch status to Approved first."
*/
/**
 * Adds ONE line to an existing invoice. This is the targeted version of
 * `addBoughtItem`, which is left in place untouched.
 *
 * The difference is scope. `addBoughtItem` loads every product the invoice
 * references and then walks every line, but the only line whose stock, WAC or
 * freight can move is the one being added - frozen freight means existing
 * lines keep exactly what they absorbed, and nothing else about them changes.
 * So that walk did three things it should not:
 *
 *   - one `Product.bulkWrite` entry PER PRODUCT, re-writing `stock`,
 *     `weightedAverageCost` and `isAvailable` to the values they already
 *     held. On a thirty-line invoice that is thirty no-op writes inside the
 *     transaction, each one a chance to clobber a concurrent update.
 *   - `netLineTotal` recomputed on every line, a number that cannot have
 *     changed because nothing about those lines moved.
 *   - the retail/sale sanity check run with the NEW line's `newRetailPrice`
 *     and `newSalePrice` against EVERY existing product, so the request can
 *     be rejected while naming a product the admin never touched.
 *
 * Two more things are fixed here rather than carried over:
 *
 *   - **The freight rate is computed with the new line actually in the
 *     denominator.** The old call passed `{ ...subdocument, receivedQuantity: 0 }`,
 *     and spreading a Mongoose subdocument yields its `$__`/`_doc` internals,
 *     NOT the schema fields - so `orderedQuantity` arrived as `undefined`, the
 *     line contributed 0 open units, and the rate was computed over the other
 *     lines only. Where the new line was the sole open one, `openQuantity`
 *     reached 0 and `currentFreightRate` returned 0, so the line absorbed no
 *     freight at all even with freight sitting unabsorbed. `.toObject()` and
 *     an index match fix both.
 *   - **The line is matched by position, not by product id.** The old
 *     `i.product.toString() === newProductId` also matched EXISTING lines for
 *     the same product - legitimate, since a product may appear on several
 *     lines - and zeroed their received quantity too, inflating the open-unit
 *     denominator and under-rating the new units.
 *
 * Stock goes through the shared `updateProductsStock` helper, so it is a
 * guarded `$inc` rather than an absolute `$set` of a figure read earlier in
 * the request.
 */
export const addInvoiceItem = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const {
      newRetailPrice,
      newSalePrice,
      ...rest
    }: AddSupplierInvoiceItemInput = req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const supplierInvoice =
        await SupplierInvoice.findById(id).session(session);
      if (!supplierInvoice)
        throw new AppError("Supplier invoice not found", 404);

      // Snapshot what this invoice owes BEFORE any change (see
      // supplierBalance.service).
      const unpaidBefore = invoiceUnpaidContribution(supplierInvoice);

      const receivedQty = Number(rest.receivedQuantity) || 0;
      const orderedQty = Number(rest.orderedQuantity) || 0;

      if (
        (supplierInvoice.status === "draft" ||
          supplierInvoice.status === "submitted") &&
        receivedQty > 0
      ) {
        throw new AppError(
          "Cannot record received quantities on a Draft or Submitted purchase order. Switch status to Approved first.",
          400,
        );
      }

      if (receivedQty > orderedQty) {
        throw new AppError(
          "Quantity error: the received quantity cannot be greater than the ordered quantity.",
          400,
        );
      }

      // The ONE product this request can touch.
      const dbProduct = await Product.findById(rest.product).session(session);
      if (!dbProduct)
        throw new AppError(
          "The selected product does not exist in the catalog",
          404,
        );

      const finalRetailPrice = newRetailPrice ?? dbProduct.listPrice;
      const finalSalePrice = newSalePrice ?? dbProduct.salePrice;

      if (finalSalePrice > 0 && finalSalePrice >= finalRetailPrice) {
        throw new AppError(
          `Validation failed: the sale price cannot be greater than or equal to the retail price for '${dbProduct.name}'.`,
          400,
        );
      }

      // See the note in createSupplierInvoice: the unit of measure decides
      // whether a fractional quantity is a real measurement or a typo, and
      // only the product document knows.
      assertQuantityFitsUnit(dbProduct, Number(rest.orderedQuantity) || 0);
      assertQuantityFitsUnit(dbProduct, receivedQty);

      supplierInvoice.items.push({
        ...rest,
        product: dbProduct._id,
        netLineTotal: 0,
        shippingAbsorbed: 0,
        isReturned: false,
        ...(newRetailPrice !== undefined
          ? { originalRetailPriceBaseline: dbProduct.listPrice }
          : {}),
      } as IInvoiceItem);

      // The live subdocument Mongoose cast and appended - mutating the plain
      // object handed to push() would change nothing.
      const addedIndex = supplierInvoice.items.length - 1;
      const addedLine = supplierInvoice.items[addedIndex] as IInvoiceItem;

      const totalShippingAndFees = supplierInvoice.shippingAndFees || 0;

      // FREIGHT: adding a line does NOT re-price goods that already arrived.
      // The new line's unreceived units join the pool of units waiting to
      // absorb whatever is still unabsorbed, and if the line is received in
      // this same request it freezes its share at that rate.
      //
      // The new line's units count as still-to-arrive while the rate is
      // worked out, even when they are being received right now: they have
      // absorbed nothing yet, so leaving them out of the denominator would
      // hand them a share meant for other open units. `.toObject()` is what
      // makes that actually true - see the note on this function.
      const freightRate = currentFreightRate({
        shippingAndFees: totalShippingAndFees,
        items: supplierInvoice.items.map((i, index) =>
          index === addedIndex
            ? { ...(i as any).toObject(), receivedQuantity: 0 }
            : i,
        ),
      });

      addedLine.shippingAbsorbed = freightToAbsorb(receivedQty, freightRate);
      addedLine.netLineTotal = lineNetTotal(addedLine);

      // ---- stock and WAC, for this product only ----
      const lineReceivedValue = receivedLineValue(addedLine);
      const newStock = dbProduct.stock + receivedQty;

      let updatedWac = dbProduct.weightedAverageCost;
      if (receivedQty > 0 && newStock > 0) {
        updatedWac =
          (dbProduct.weightedAverageCost * dbProduct.stock +
            lineReceivedValue) /
          newStock;
      }

      if (updatedWac < 0 || isNaN(updatedWac)) {
        throw new AppError(
          `WAC calculation produced an invalid result (${updatedWac}) for product ${dbProduct._id}. Aborting to protect inventory valuation.`,
          500,
        );
      }

      const formattedWac = formatNumberToFixed(updatedWac, 4);

      if (receivedQty > 0) {
        // Guarded $inc through the shared helper, not an absolute $set of a
        // stock figure read earlier in this request.
        await updateProductsStock(
          [
            {
              id: dbProduct._id.toString(),
              change: receivedQty,
              currentStock: newStock,
              newWeightedAverageCost: formattedWac,
            },
          ],
          session,
        );

        // A MOVEMENT row: unitCost is the landed cost of the units that
        // arrived, as a positive magnitude, and change * unitCost reproduces
        // totalValueChange. See the StockLog contract in CLAUDE.md.
        await StockLogs.create(
          [
            {
              product: dbProduct._id,
              change: receivedQty,
              previousStock: dbProduct.stock,
              currentStock: newStock,
              unitCost: formatNumberToFixed(lineReceivedValue / receivedQty, 2),
              previousWac: dbProduct.weightedAverageCost,
              currentWac: formattedWac,
              totalValueChange: formatNumberToFixed(lineReceivedValue, 2),
              reason: "supplier-restock",
              referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
              referenceId: supplierInvoice._id,
              user: user._id,
            },
          ],
          { session, ordered: true },
        );
      }

      // Catalogue prices are a separate concern from stock, and only move if
      // the admin actually sent new ones.
      const priceUpdate: Record<string, any> = {};
      if (
        newRetailPrice !== undefined &&
        newRetailPrice !== dbProduct.listPrice
      )
        priceUpdate.listPrice = newRetailPrice;
      if (newSalePrice !== undefined && newSalePrice !== dbProduct.salePrice)
        priceUpdate.salePrice = newSalePrice;

      if (Object.keys(priceUpdate).length > 0) {
        await Product.updateOne(
          { _id: dbProduct._id },
          { $set: priceUpdate },
          { session },
        );
      }

      // ---- invoice-level figures, over the full line-up ----
      // Freight and the totals are properties of the whole document, so these
      // still READ every line - they just never write to one.
      supplierInvoice.fulfillmentStatus =
        determineSupplierInvoiceFulfillmentStatus(supplierInvoice.items);
      supplierInvoice.fulfilledAt =
        supplierInvoice.fulfillmentStatus === "received"
          ? new Date()
          : undefined;

      const totals = computeInvoiceTotals(
        supplierInvoice.items,
        totalShippingAndFees,
      );
      supplierInvoice.subTotal = totals.subTotal;
      supplierInvoice.totalDiscount = totals.totalDiscount;
      supplierInvoice.totalTax = totals.totalTax;
      supplierInvoice.grandTotal = totals.grandTotal;

      supplierInvoice.paymentStatus = determinePaymentStatus(
        supplierInvoice.amountPaid,
        supplierInvoice.grandTotal,
      );

      const saved = await supplierInvoice.save({ session });

      // (grandTotal - amountPaid), so adding a line to an already-paid
      // invoice re-opens only the new amount.
      await syncSupplierBalances(
        saved.supplierId,
        {
          unpaidInvoices: invoiceUnpaidContribution(saved) - unpaidBefore,
        },
        session,
      );

      return saved;
    });

    return res.status(200).json({
      status: "success",
      message: "Item added to the invoice",
      data: result,
    });
  },
);

export const updateSupplierItem = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { invoiceId, itemId } = req.params;
    const {
      newRetailPrice,
      newSalePrice,
      ...rest
    }: UpdateSupplierInvoiceItemInput = req.body;

    const user = req.user;
    if (!user)
      return next(new AppError("Unauthorized action, Please log in", 401));

    try {
      const finalSupplierInvoice = await runTransactionWithRetry(
        async (session) => {
          const supplierInvoice =
            await SupplierInvoice.findById(invoiceId).session(session);
          if (!supplierInvoice)
            throw new AppError("Supplier invoice mismatch", 404);

          // Snapshot what this invoice owes BEFORE any change (see supplierBalance.service).
          const unpaidBefore = invoiceUnpaidContribution(supplierInvoice);

          const itemBeingUpdated = supplierInvoice.items.find(
            (i) => i._id.toString() === itemId,
          );
          if (!itemBeingUpdated)
            throw new AppError("Failed to find item inside invoice", 404);

          if (supplierInvoice.status === "canceled")
            throw new AppError(
              "Cannot update an item on a canceled invoice.",
              400,
            );

          if (itemBeingUpdated.isReturned) {
            throw new AppError(
              "Cannot modify an item that has already been marked as returned.",
              400,
            );
          }

          // A short-closed line is settled: its undelivered units were credited
          // out on a note. Changing the quantities or the cost now would leave
          // that note describing something that no longer matches the line.
          if (itemBeingUpdated.isShortClosed) {
            throw new AppError(
              `This line was short-closed (${itemBeingUpdated.shortClosedQuantity ?? 0} undelivered unit(s) credited), so it is settled and can no longer be edited. If goods unexpectedly arrived, receive them on a new invoice; to change the cost of the units you kept, use the cost adjustment endpoint.`,
              400,
            );
          }

          // 1. Capture old state based strictly on RECEIVED values before applying payload
          const oldOrderedQty = itemBeingUpdated.orderedQuantity || 0;
          const oldReceivedQty = itemBeingUpdated.receivedQuantity || 0;
          const oldIsReturned = itemBeingUpdated.isReturned;

          // FREIGHT: units arriving in this request absorb from whatever is
          // still unabsorbed; units that already arrived keep what they froze.
          // Rate is read from the invoice as it stands BEFORE this edit.
          // See services/invoiceShipping.service.ts.
          const freightRate = currentFreightRate(supplierInvoice);

          const oldCostPerUnit = itemBeingUpdated.costPriceBeforeTax;
          const oldDiscPerUnit =
            (oldCostPerUnit * (itemBeingUpdated.discountPercentage || 0)) / 100;
          const oldTaxPerUnit =
            ((oldCostPerUnit - oldDiscPerUnit) *
              (itemBeingUpdated.taxRatePercentage || 0)) /
            100;
          // Value this line's received units currently contribute to stock:
          // base cost plus the freight they actually froze (NOT a freshly
          // recomputed shipping rate).
          const oldFreightAbsorbed =
            Number(itemBeingUpdated.shippingAbsorbed) || 0;
          const oldLineReceivedTotal = oldIsReturned
            ? 0
            : (oldCostPerUnit - oldDiscPerUnit + oldTaxPerUnit) *
                oldReceivedQty +
              oldFreightAbsorbed;

          // --- FINANCIAL BARRIER ---
          // Determine if the payload is attempting to alter financial/stock fields
          // --- FINANCIAL BARRIER ---

          // 1. Separate Liability/Cost changes from Receiving changes
          const isLiabilityOrCostUpdate =
            (rest.costPriceBeforeTax !== undefined &&
              rest.costPriceBeforeTax !== oldCostPerUnit) ||
            (rest.discountPercentage !== undefined &&
              rest.discountPercentage !==
                (itemBeingUpdated.discountPercentage || 0)) ||
            (rest.taxRatePercentage !== undefined &&
              rest.taxRatePercentage !==
                (itemBeingUpdated.taxRatePercentage || 0)) ||
            (rest.orderedQuantity !== undefined &&
              rest.orderedQuantity !== oldOrderedQty);

          const isQuantityReceivedUpdate =
            rest.receivedQuantity !== undefined &&
            rest.receivedQuantity !== oldReceivedQty;

          const isReceivingLess =
            isQuantityReceivedUpdate && rest.receivedQuantity < oldReceivedQty;

          // 2. Draft/Submitted Status Lock
          if (
            (supplierInvoice.status === "draft" ||
              supplierInvoice.status === "submitted") &&
            rest.receivedQuantity > 0
          ) {
            throw new AppError(
              "Cannot record received quantities on a Draft or Submitted purchase order. Switch status to Approved.",
              400,
            );
          }

          // 3. Accounting Lock: Only blocks changing the invoice totals if money has changed hands
          //! The cost adjustment process can be done by using the 'adjustSupplierItemCost' controller, that way the invoice history doesn't change but the admin still has a way to update the cost.
          if (
            isLiabilityOrCostUpdate &&
            supplierInvoice.paymentStatus !== "unpaid"
          ) {
            throw new AppError(
              "Cannot modify ordered quantities or costs because payments have already been made against this invoice. Please issue a refund or use Debit/Credit notes.",
              400,
            );
          }

          // NOTE: changing `orderedQuantity` / `isReturned` used to need an
          // invoice-wide lock, because it changed the shipping denominator and
          // therefore re-priced every other received line. With freight frozen
          // at receipt that can no longer happen, so the lock is gone: a
          // quantity change now only moves the freight that is still
          // unabsorbed, over units that have not arrived yet.

          // 4. Inventory Valuation Lock: Protects historical COGS and prevents negative stock corrections
          // We trigger this if they change costs, OR if they try to reduce the received quantity.
          // (We ALLOW them to receive MORE stock even if previous stock was touched).
          if (isLiabilityOrCostUpdate || isReceivingLess) {
            const touchedLog = await isStockTouched({
              productId: itemBeingUpdated.product.toString(),
              date: itemBeingUpdated.createdAt,
              session,
            });

            if (touchedLog) {
              throw new AppError(
                "Cannot modify cost details or reduce received quantities. Stock from this batch has already been consumed (e.g., sold or adjusted). Please use a 'Return to Supplier' or 'Debit/Credit Note' instead.",
                403,
              );
            }
          }

          // 5. Note Lock: once a note DESCRIBES this line, its cost and
          //    billable quantity are settled, exactly as they are for a
          //    short-closed line.
          //
          //    An APPROVED but UNPAID invoice leaves both correction routes
          //    open at once - this handler (which moves `grandTotal`) and
          //    `adjustSupplierItemCost` (which leaves `grandTotal` alone and
          //    raises a note for the difference). Using them in turn
          //    double-counts the same correction: raise a 100 credit note on
          //    an unpaid 1,000 invoice and AP is correctly 900, then edit the
          //    cost here and the invoice drops to 900 while the note still
          //    stands, for 800.
          //
          //    Worse, it corrupts the arithmetic permanently.
          //    `adjustSupplierItemCost` reads `originalNetUnitCost` off this
          //    line and assumes it is still the AS-APPROVED figure, adding
          //    the notes since as deltas; it never writes the line itself,
          //    which is the whole point of the note. Editing the stored cost
          //    underneath makes that baseline count the same difference
          //    twice, and every later adjustment inherits the error.
          //
          //    Receiving goods is still allowed - that moves quantity, not
          //    price, and no note describes it.
          if (isLiabilityOrCostUpdate) {
            const describingNote = await DebitCreditNote.findOne({
              referenceInvoice: supplierInvoice._id,
              "items.invoiceItemId": itemBeingUpdated._id,
              status: { $ne: "voided" },
            })
              .select("noteNumber type cause")
              .lean()
              .session(session);

            if (describingNote) {
              throw new AppError(
                `Cannot change the cost or ordered quantity of this line: ${describingNote.type} note ${describingNote.noteNumber} already describes it. Correct it with another note via the cost adjustment endpoint, which keeps the invoice and the notes in agreement.`,
                400,
              );
            }
          }

          // ----------------------------------

          // 2. Apply updates (Safe to do now, as we blocked invalid financial changes above)
          // `isReturned` is not assignable from a request: see the note on the
          // validator. `oldIsReturned` below is still read, because a line in
          // the database may already carry it from the cancel path or from
          // before this was closed off - it just cannot change here any more.
          if (typeof rest.orderedQuantity === "number")
            itemBeingUpdated.orderedQuantity = rest.orderedQuantity;
          if (typeof rest.receivedQuantity === "number")
            itemBeingUpdated.receivedQuantity = rest.receivedQuantity;
          if (typeof rest.costPriceBeforeTax === "number")
            itemBeingUpdated.costPriceBeforeTax = rest.costPriceBeforeTax;
          if (typeof rest.discountPercentage === "number")
            itemBeingUpdated.discountPercentage = rest.discountPercentage;
          if (typeof rest.taxRatePercentage === "number")
            itemBeingUpdated.taxRatePercentage = rest.taxRatePercentage;
          if (rest.expiresAt instanceof Date)
            itemBeingUpdated.expiresAt = new Date(rest.expiresAt);
          if (typeof rest.note === "string" && rest.note.length > 0)
            itemBeingUpdated.note = rest.note;

          // 3. Determine Stock Deltas based purely on RECEIVED limits
          const effectiveOldReceivedQty = oldIsReturned ? 0 : oldReceivedQty;
          const effectiveNewReceivedQty = itemBeingUpdated.isReturned
            ? 0
            : itemBeingUpdated.receivedQuantity || 0;
          const changeInStock =
            effectiveNewReceivedQty - effectiveOldReceivedQty;

          let stockReason: StockChangeReason = "cost-adjustment";
          if (changeInStock > 0) stockReason = "supplier-restock";

          //!  Becasue above we already block the admin from changing the received quantity if the stock has been touched, so if the stock is being reduced it means the admin is just adjusting the stock and not returning it to the supplier. So we can change the reason to 'manual correction' instead of 'supplier-return', If the admin wants to return something they would have to issue a supplier return instead of just reducing the stock from the invoice.

          if (changeInStock < 0) stockReason = "manual-correction";

          // 4. The ONE product this edit can touch.
          //
          // Only the line being edited moves stock, and a product's WAC is a
          // POOLED figure - total value over total units - so moving this
          // line's contribution by `receivedValueDelta` moves the pool by
          // exactly that, whatever the invoice's other lines contributed and
          // in whatever order they did it. Patching the delta therefore lands
          // on the same number a full re-run of `createSupplierInvoice`
          // would: 10 units at 40, plus a line of 5 at 45, plus a line of 12
          // at 30 gives 36.4815, and correcting that first line to 40 gives
          // 35.5556 by either route (960/27). The sequential walk is
          // order-dependent in its INTERMEDIATE values only; the result is a
          // sum, and addition commutes.
          //
          // That equivalence holds only while nothing LEFT the shelf between
          // the receipts. With a sale in between, the COGS already posted on
          // the units that went was computed at the old average and no WAC
          // patch can reach it - which is exactly what the `isStockTouched`
          // check above refuses, and what `adjustSupplierItemCost` handles
          // properly by splitting the variance into `inventoryVariance` and
          // `cogsVariance`.
          const dbProduct = await Product.findById(
            itemBeingUpdated.product,
          ).session(session);
          if (!dbProduct)
            throw new AppError("Database master catalog asset dropped", 404);

          // A quantity has to fit how the product is measured: 2.5 litres of
          // coolant is real, 2.5 brake pads is a typo. The payload carries only
          // an id, so Zod cannot answer this - the rule needs the product
          // document, which is why it is a controller check. Both figures are
          // tested: ordered is the commitment, received is what landed.
          assertQuantityFitsUnit(
            dbProduct,
            itemBeingUpdated.orderedQuantity || 0,
          );
          assertQuantityFitsUnit(
            dbProduct,
            itemBeingUpdated.receivedQuantity || 0,
          );

          // Freeze freight for whatever arrived in this request. A negative
          // change releases freight back to the pool at the rate those units
          // originally froze it at, not at today's rate.
          if (changeInStock > 0) {
            itemBeingUpdated.shippingAbsorbed = formatNumberToFixed(
              oldFreightAbsorbed + freightToAbsorb(changeInStock, freightRate),
              2,
            );
          } else if (changeInStock < 0 && oldReceivedQty > 0) {
            const absorbedPerUnit = oldFreightAbsorbed / oldReceivedQty;
            itemBeingUpdated.shippingAbsorbed = Math.max(
              0,
              formatNumberToFixed(absorbedPerUnit * effectiveNewReceivedQty, 2),
            );
          }
          if (itemBeingUpdated.isReturned) {
            itemBeingUpdated.shippingAbsorbed = 0;
          }

          const stockLogs: any[] = [];
          // let calcSubTotal = 0,
          //   calcDiscount = 0,
          //   calcTax = 0,
          //   calcGrand = 0;

          // 5. Apply the edit - to this line, and to this line only.
          //
          // The other lines are deliberately untouched. Frozen freight means
          // editing one line cannot re-price goods that already arrived on
          // another, and their `netLineTotal` cannot have moved either, so a
          // walk over the whole array had nothing to do on any of them. What
          // it did instead was push one `Product` write per line setting
          // `stock`, `weightedAverageCost` and `isAvailable` back to the
          // values they already held - and when the same product appeared on
          // two lines, the stale write only lost to the real one because
          // `bulkWrite` happens to be ordered. One line, one product, one
          // write.

          // What the supplier billed for this line: base cost only. Freight
          // lives on shippingAbsorbed; see invoiceShipping.service.ts.
          itemBeingUpdated.netLineTotal = lineNetTotal(itemBeingUpdated);
          const newLineReceivedTotal = receivedLineValue(itemBeingUpdated);

          // --- WAC & Stock Math ---
          const finalStockPool = dbProduct.stock + changeInStock;

          if (finalStockPool < 0) {
            throw new AppError(
              `Cannot process update: Stock for product ${dbProduct._id} would become negative.`,
              400,
            );
          }

          // Because of the Financial Barrier above, we know for a fact that
          // if receivedValueDelta changed, stock was untouched.
          const receivedValueDelta =
            newLineReceivedTotal - oldLineReceivedTotal;

          const updatedWac =
            finalStockPool > 0
              ? (dbProduct.weightedAverageCost * dbProduct.stock +
                  receivedValueDelta) /
                finalStockPool
              : dbProduct.weightedAverageCost; // NEVER set to 0

          if (updatedWac < 0 || isNaN(updatedWac)) {
            throw new AppError(
              `WAC calculation produced an invalid result (${updatedWac}) for product ${dbProduct._id}. Aborting to protect inventory valuation.`,
              500,
            );
          }

          if (changeInStock !== 0 || receivedValueDelta !== 0) {
            // RECEIVING UNITS AND RE-PRICING THE LINE ARE TWO ECONOMIC
            // EVENTS, and nothing here stops the admin doing both in one
            // request: the financial barrier above only blocks a cost
            // edit once money has moved or the stock has been consumed,
            // so on an unpaid, untouched invoice `costPriceBeforeTax` and
            // `receivedQuantity` can change together.
            //
            // When they do, `receivedValueDelta` mixes the new units
            // arriving at the NEW cost with the re-pricing of the units
            // already on the shelf. Dividing that blend by the arriving
            // quantity reports a per-unit cost no unit ever had - the
            // same fault `updateSupplierInvoice` had for a freight
            // correction made alongside a receipt.
            //
            // Splitting it is exact, and the two terms sum back to
            // `receivedValueDelta`:
            //
            //   movement    = newBase * changeInStock + freight delta
            //   revaluation = oldReceivedQty * (newBase - oldBase)
            //
            // ALL of this line's freight delta belongs to the movement,
            // because `updateSupplierItem` never re-stamps freight on
            // units already received - arrivals absorb at the current
            // rate, departures release exactly what they froze, and
            // re-rating the shelf is a bill correction, which lives in
            // `updateSupplierInvoice`.
            const newBasePerUnit = baseUnitCost(itemBeingUpdated);
            const newFreightAbsorbed =
              Number(itemBeingUpdated.shippingAbsorbed) || 0;

            const movementValue =
              newBasePerUnit * changeInStock +
              (newFreightAbsorbed - oldFreightAbsorbed);
            const revaluationValue = formatNumberToFixed(
              receivedValueDelta - movementValue,
              2,
            );

            // Value moves in two steps, so the rows chain:
            // previousWac -> wacAfterMovement -> updatedWac.
            const wacAfterMovement =
              finalStockPool > 0
                ? formatNumberToFixed(
                    (dbProduct.weightedAverageCost * dbProduct.stock +
                      movementValue) /
                      finalStockPool,
                    4,
                  )
                : dbProduct.weightedAverageCost;

            if (changeInStock !== 0) {
              // A MOVEMENT row. `unitCost` is the cost of the units that
              // moved, as a positive magnitude (`change` carries the
              // direction), so change * unitCost === totalValueChange.
              // The line's post-update AVERAGE is not it: that describes
              // what remains, while the log describes what moved.
              stockLogs.push({
                product: dbProduct._id,
                change: changeInStock,
                previousStock: dbProduct.stock,
                currentStock: finalStockPool,
                unitCost: formatNumberToFixed(
                  Math.abs(movementValue / changeInStock),
                  2,
                ),
                previousWac: dbProduct.weightedAverageCost,
                currentWac: wacAfterMovement,
                totalValueChange: formatNumberToFixed(movementValue, 2),
                reason: stockReason,
                referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
                referenceId: supplierInvoice._id,
                user: user._id,
              });
            }

            if (Math.abs(revaluationValue) >= 0.01) {
              // A REVALUATION row. No units moved, so there is no
              // moved-unit cost and the identity cannot hold for any
              // value. Same convention as `adjustSupplierItemCost`:
              // `unitCost` is the NEW per-unit cost, and the WAC pair
              // plus the signed `totalValueChange` carry the movement.
              stockLogs.push({
                product: dbProduct._id,
                change: 0,
                previousStock: finalStockPool,
                currentStock: finalStockPool,
                unitCost:
                  effectiveNewReceivedQty > 0
                    ? formatNumberToFixed(
                        newLineReceivedTotal / effectiveNewReceivedQty,
                        2,
                      )
                    : 0,
                previousWac:
                  changeInStock !== 0
                    ? wacAfterMovement
                    : dbProduct.weightedAverageCost,
                currentWac: formatNumberToFixed(updatedWac, 4),
                totalValueChange: revaluationValue,
                reason: "cost-adjustment",
                referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
                referenceId: supplierInvoice._id,
                user: user._id,
              });
            }
          }

          const setPayload: Record<string, any> = {
            weightedAverageCost: formatNumberToFixed(updatedWac, 4),
            isAvailable: finalStockPool > 0,
          };

          // The baseline records what the catalogue price was BEFORE this
          // invoice moved it, so it is read before the new price is staged.
          if (newRetailPrice !== undefined) {
            itemBeingUpdated.originalRetailPriceBaseline = dbProduct.listPrice;
            setPayload.listPrice = newRetailPrice;
          }
          if (newSalePrice !== undefined) {
            setPayload.salePrice = newSalePrice;
          }

          // ONE write, and `stock` moves RELATIVELY.
          //
          // `$set: { stock: finalStockPool }` was not actually wrong here:
          // the figure comes from this transaction's own read, and a
          // concurrent writer would collide on the document, hand us a
          // WriteConflict carrying TransientTransactionError, and
          // runTransactionWithRetry would re-run the callback against the
          // committed value. The transaction is what protects it, not the
          // operator.
          //
          // `$inc` is used anyway because it costs nothing: `$inc` and `$set`
          // travel in the same update document, so this is still a single
          // round trip - `deleteSupplierItem` already writes stock and WAC
          // together this way. What it buys is that the write stays correct
          // on its own terms, rather than only while every path that moves
          // stock happens to be inside a transaction. The guard filter is the
          // same oversell protection the shared `updateProductsStock` helper
          // applies; the helper itself is not used here only because it
          // cannot carry `listPrice`/`salePrice`, and routing those through a
          // second write is the extra round trip worth avoiding.
          const productFilter: Record<string, any> = { _id: dbProduct._id };
          const productUpdate: Record<string, any> = { $set: setPayload };

          if (changeInStock !== 0) {
            productUpdate.$inc = { stock: changeInStock };
            if (changeInStock < 0) {
              productFilter.stock = { $gte: -changeInStock };
            }
          }

          const productWrite = await Product.updateOne(
            productFilter,
            productUpdate,
            { session },
          );

          // A filter that matched nothing means the shelf moved under us, so
          // abort rather than commit an invoice edit whose stock never landed.
          if (productWrite.matchedCount !== 1) {
            throw new AppError(
              changeInStock < 0
                ? `Cannot reduce the received quantity for '${dbProduct.name}': the shelf no longer holds the ${-changeInStock} unit(s) this correction takes back.`
                : `Failed to update the stock for '${dbProduct.name}'.`,
              changeInStock < 0 ? 409 : 500,
            );
          }

          if (stockLogs.length > 0) {
            await StockLogs.create(stockLogs, { session, ordered: true });
          }

          supplierInvoice.fulfillmentStatus =
            determineSupplierInvoiceFulfillmentStatus(supplierInvoice.items);
          if (supplierInvoice.fulfillmentStatus === "received") {
            supplierInvoice.fulfilledAt = new Date();
          } else {
            supplierInvoice.fulfilledAt = undefined;
          }

          const itemTotals = computeInvoiceTotals(
            supplierInvoice.items,
            supplierInvoice.shippingAndFees || 0,
          );
          supplierInvoice.subTotal = itemTotals.subTotal;
          supplierInvoice.totalDiscount = itemTotals.totalDiscount;
          supplierInvoice.totalTax = itemTotals.totalTax;
          supplierInvoice.grandTotal = itemTotals.grandTotal;

          supplierInvoice.paymentStatus = determinePaymentStatus(
            supplierInvoice.amountPaid,
            supplierInvoice.grandTotal,
          );

          const finalSavedInvoice = await supplierInvoice.save({ session });

          // Supplier balance. This path recomputes grandTotal but previously
          // never told the supplier, so AP silently diverged on every edit.
          await syncSupplierBalances(
            finalSavedInvoice.supplierId,
            {
              unpaidInvoices:
                invoiceUnpaidContribution(finalSavedInvoice) - unpaidBefore,
            },
            session,
          );
          return finalSavedInvoice;
        },
      );

      return res.status(200).json({
        message: "success",
        data: finalSupplierInvoice,
      });
    } catch (err) {
      return next(err);
    }
  },
);

export const deleteSupplierItem = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { invoiceId, itemId } = req.params;
    const user = req.user;

    if (!invoiceId || !itemId) {
      return next(new AppError("Invoice ID and Item ID are required", 400));
    }
    if (!user) {
      return next(new AppError("Unauthorized action", 401));
    }

    try {
      const updatedInvoice = await runTransactionWithRetry(async (session) => {
        const supplierInvoice =
          await SupplierInvoice.findById(invoiceId).session(session);

        if (!supplierInvoice) {
          throw new AppError(
            `Failed to find supplier invoice with ID: ${invoiceId}`,
            404,
          );
        }

        // Snapshot what this invoice owes BEFORE any change (see supplierBalance.service).
        const unpaidBefore = invoiceUnpaidContribution(supplierInvoice);

        // 1. Add Financial Lock
        if (supplierInvoice.paymentStatus !== "unpaid") {
          throw new AppError(
            "Cannot delete items from an invoice that has already been paid. Use a debit note/refund workflow instead.",
            400,
          );
        }

        // NOTE: deletion used to need a blanket "pending only" lock, because
        // removing a line re-spread freight onto every other received line.
        // With freight frozen at receipt that can no longer happen: this line
        // takes its own absorbed freight with it, the other lines are
        // untouched, and any freight left with nothing to attach to is recorded
        // as unallocatedShipping. The per-item isStockTouched check below still
        // guards the deleted line's own stock.

        // 1. Find the target item
        const itemIndex = supplierInvoice.items.findIndex(
          (i) => i._id.toString() === itemId,
        );
        if (itemIndex === -1) {
          throw new AppError("Item not found in this invoice", 404);
        }

        const itemToRemove = supplierInvoice.items[itemIndex];
        if (!itemToRemove) {
          throw new AppError(
            `The item you are trying to delete doesn't exist`,
            404,
          );
        }

        // A short-closed line has a credit note attached to it. Deleting the
        // line would orphan that note: the credit would still be on the
        // supplier with nothing on the invoice explaining it.
        if (itemToRemove.isShortClosed) {
          throw new AppError(
            `This line was short-closed, so a credit note was raised against it and it must stay on the invoice as the record of what was billed and credited.`,
            400,
          );
        }

        const oldReceivedQty = Number(itemToRemove.receivedQuantity) || 0;
        const oldOrderedQty = Number(itemToRemove.orderedQuantity) || 0;

        // 2. Check if the stock has been touched
        if (oldReceivedQty > 0) {
          const isTouched = await isStockTouched({
            productId: itemToRemove.product.toString(),
            date: supplierInvoice.createdAt,
            session,
          });

          if (isTouched) {
            throw new AppError(
              "Cannot delete this item. Stock from this batch has already been consumed (e.g., sold or adjusted). Please use a 'supplier returns' instead.",
              403,
            );
          }
        }

        // 3. Calculate Financial and Stock Reversals
        let stockChange = 0;
        let totalFinancialDelta = 0;

        const activeItems = supplierInvoice.items.filter(
          (item) => !item.isReturned,
        );

        const uniqueIds = Array.from(
          new Set(activeItems.map((active) => active.product)),
        );

        const products = await Product.find({
          _id: { $in: uniqueIds },
        }).session(session);

        if (uniqueIds.length !== products.length) {
          throw new AppError(
            "Associated catalog metrics are missing or mismatched",
            404,
          );
        }

        //  We will add a tracking flag `_isModified` to aggregate bulk writes safely
        const productMap = new Map(
          products.map((p) => [
            p._id.toString(),
            {
              ...p.toObject(),
              _isModified: false,
              stockChange: 0,
              originalDoc: p,
            },
          ]),
        );

        const mappedDbProduct = productMap.get(itemToRemove.product.toString());
        if (!mappedDbProduct) {
          throw new AppError(
            "Associated product not found in the database",
            404,
          );
        }

        const dbProduct = mappedDbProduct.originalDoc;

        if (oldReceivedQty > 0 && !itemToRemove.isReturned) {
          stockChange = -oldReceivedQty;

          const itemCostPerUnit = itemToRemove.costPriceBeforeTax;
          const itemDiscPerUnit =
            (itemCostPerUnit * (itemToRemove.discountPercentage || 0)) / 100;
          const itemTaxPerUnit =
            ((itemCostPerUnit - itemDiscPerUnit) *
              (itemToRemove.taxRatePercentage || 0)) /
            100;

          const baseCostPerUnit =
            itemCostPerUnit - itemDiscPerUnit + itemTaxPerUnit;

          // Reverse exactly what these units put into stock: their base cost
          // plus the freight THEY froze. Not a freshly recomputed rate — the
          // rate may well have been different when they arrived.
          totalFinancialDelta = -(
            baseCostPerUnit * oldReceivedQty +
            (Number(itemToRemove.shippingAbsorbed) || 0)
          );
        }

        const newStock = dbProduct.stock + stockChange;

        if (newStock < 0) {
          throw new AppError(
            `Cannot delete item: Removing \(${oldReceivedQty} units would result in negative stock for\)${dbProduct.name}.`,
            400,
          );
        }

        const stockLogs: any[] = [];

        // 4. Recalculate WAC for the deleted item
        let finalWac = dbProduct.weightedAverageCost;
        if (stockChange !== 0) {
          if (newStock > 0) {
            const currentWarehouseValue =
              dbProduct.weightedAverageCost * dbProduct.stock;
            finalWac = (currentWarehouseValue + totalFinancialDelta) / newStock;
          } else {
            finalWac = dbProduct.weightedAverageCost;
          }
        }

        const formattedWac = Number(formatNumberToFixed(finalWac, 4));

        // Mark product as modified in our map instead of pushing to productUpdates immediately
        if (
          stockChange !== 0 ||
          formattedWac !== dbProduct.weightedAverageCost
        ) {
          mappedDbProduct.stock = newStock;
          mappedDbProduct.weightedAverageCost = formattedWac;
          mappedDbProduct.isAvailable = newStock > 0;
          mappedDbProduct._isModified = true;
          mappedDbProduct.stockChange = stockChange; // Keep track of the $inc amount

          stockLogs.push({
            product: dbProduct._id.toString(),
            previousStock: dbProduct.stock,
            change: stockChange,
            currentStock: newStock,
            // `totalFinancialDelta` is already NEGATIVE here (value leaving),
            // so dividing it gave a negative unit cost and
            // `change * unitCost` came out POSITIVE while
            // `totalValueChange` was negative - the two fields disagreeing on
            // the direction of the same movement. A unit cost is a magnitude;
            // `change` carries the sign. This is what the Math.abs() in
            // deleteSupplierInvoice is for, and it was missing here.
            unitCost: Math.abs(
              formatNumberToFixed(
                totalFinancialDelta / (oldReceivedQty || 1),
                2,
              ),
            ),
            previousWac: dbProduct.weightedAverageCost,
            currentWac: formattedWac,
            totalValueChange: formatNumberToFixed(totalFinancialDelta, 2),
            user: user._id,
            referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
            referenceId: supplierInvoice._id,
            reason: "supplier-delete",
          });
        }

        // 7. Remove item from invoice array
        supplierInvoice.items.splice(itemIndex, 1);

        // 8. Recalculate Invoice Totals Cleanly
        //
        // The removed line took its own frozen freight with it. Every other
        // line keeps exactly what it absorbed, so no WAC on this invoice moves
        // — that whole re-spread loop is gone. The freight that belonged to the
        // deleted line is returned to the pool: if units are still expected it
        // will be absorbed by them, and if nothing is left to receive it is
        // recorded as unallocatedShipping below.
        for (const item of supplierInvoice.items) {
          if (!item.isReturned) {
            item.netLineTotal = lineNetTotal(item);
          }
        }

        //  Build productUpdates safely without duplicate ID conflicts
        const productUpdates: any[] = [];
        for (const mappedProd of Array.from(productMap.values())) {
          if (mappedProd._isModified) {
            const updateDoc: any = {
              $set: {
                weightedAverageCost: mappedProd.weightedAverageCost,
                isAvailable: mappedProd.isAvailable,
              },
            };
            // Safely use $inc for stock change if applicable
            if (mappedProd.stockChange !== 0) {
              updateDoc.$inc = { stock: mappedProd.stockChange };
            }

            productUpdates.push({
              updateOne: {
                filter: { _id: mappedProd.originalDoc._id },
                update: updateDoc,
              },
            });
          }
        }

        // Execute Batch Database Writes
        if (productUpdates.length > 0) {
          await Product.bulkWrite(productUpdates, { session, ordered: true });
        }
        if (stockLogs.length > 0) {
          await StockLogs.create(stockLogs, { session, ordered: true });
        }

        const deletedTotals = computeInvoiceTotals(
          supplierInvoice.items,
          supplierInvoice.shippingAndFees || 0,
        );
        supplierInvoice.subTotal = deletedTotals.subTotal;
        supplierInvoice.totalDiscount = deletedTotals.totalDiscount;
        supplierInvoice.totalTax = deletedTotals.totalTax;
        supplierInvoice.grandTotal = deletedTotals.grandTotal;

        // 8. Re-evaluate Fulfillment & Payment Status
        supplierInvoice.fulfillmentStatus =
          determineSupplierInvoiceFulfillmentStatus(supplierInvoice.items);

        if (supplierInvoice.fulfillmentStatus === "received") {
          supplierInvoice.fulfilledAt = new Date();
        } else {
          supplierInvoice.fulfilledAt = undefined;
        }

        supplierInvoice.paymentStatus = determinePaymentStatus(
          supplierInvoice.amountPaid,
          supplierInvoice.grandTotal,
        );

        await supplierInvoice.save({ session });

        // Supplier balance. Only approved invoices count, so deleting a line
        // from a draft no longer subtracts money that was never added. No
        // clamp at 0: a negative result exposes drift instead of hiding it.
        await syncSupplierBalances(
          supplierInvoice.supplierId,
          {
            unpaidInvoices:
              invoiceUnpaidContribution(supplierInvoice) - unpaidBefore,
          },
          session,
        );
        return supplierInvoice;
      });

      return res.status(200).json({
        status: "success",
        data: updatedInvoice,
      });
    } catch (err) {
      next(err);
    }
  },
);

// export const deleteSupplierItem = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {

//     const { invoiceId, itemId } = req.params;
//     const user = req.user;

//     if (!invoiceId || !itemId) {
//       return next(new AppError("Invoice ID and Item ID are required", 400));
//     }
//     if (!user) {
//       return next(new AppError("Unauthorized action", 401));
//     }

//     try {
//       const updatedInvoice = await runTransactionWithRetry(async (session) => {
//         const supplierInvoice =
//           await SupplierInvoice.findById(invoiceId).session(session);

//         if (!supplierInvoice) {
//           throw new AppError(
//             `Failed to find supplier invoice with ID: ${invoiceId}`,
//             404,
//           );
//         }

//         // 1. Add Financial Lock
//         if (supplierInvoice.paymentStatus !== "unpaid") {
//           throw new AppError(
//             "Cannot delete items from an invoice that has already been paid. Use a debit note/refund workflow instead.",
//             400,
//           );
//         }
// //! should we block the controller from finishing if the current item has been already received? and ask the admin to use the supplier return controller instead? even thought we are handling the stock chnage correctly down below?
//         // 1. Find the target item
//         const itemIndex = supplierInvoice.items.findIndex(
//           (i) => i._id.toString() === itemId,
//         );
//         if (itemIndex === -1) {
//           throw new AppError("Item not found in this invoice", 404);
//         }

//         const itemToRemove = supplierInvoice.items[itemIndex];
//         if (!itemToRemove)
//           throw new AppError(
//             `The item you are trying to delete doesn't exist`,
//             404,
//           );
//         const oldReceivedQty = Number(itemToRemove.receivedQuantity) || 0;
//         const oldOrderedQty = Number(itemToRemove.orderedQuantity) || 0;

//         // 2. Check if the stock has been touched (only matters if we actually received some)
//         if (oldReceivedQty > 0) {
//           const isTouched = await isStockTouched({
//             productId: itemToRemove.product.toString(),
//             date: supplierInvoice.createdAt, // Using invoice creation date is usually safest
//             session,
//           });

//           if (isTouched) {
//             throw new AppError(
//               "Cannot delete this item. Stock from this batch has already been consumed (e.g., sold or adjusted). Please use a 'supplier returns' instead.",
//               403,
//             );
//           }
//         }

//         // 3. Calculate Financial and Stock Reversals
//         let stockChange = 0;
//         let totalFinancialDelta = 0;

//         // Determine how much shipping was allocated to this specific item
//         const activeItems = supplierInvoice.items.filter(
//           (item) => !item.isReturned,
//         );

//         const uniqueIds = Array.from(
//           new Set(activeItems.map((active) => active.product)),
//         );
//         const products = await Product.find({
//           _id: { $in: uniqueIds },
//         }).session(session);
//         if (uniqueIds.length !== products.length)
//           throw new AppError(
//             "Associated catalog metrics are missing or mismatched",
//             404,
//           );

//         const productMap = new Map(products.map((p) => [p._id.toString(), p]));

//         const dbProduct = productMap.get(itemToRemove.product.toString());
//         if (!dbProduct) {
//           throw new AppError(
//             "Associated product not found in the database",
//             404,
//           );
//         }
//         const oldTotalOrderedQty = activeItems.reduce(
//           (acc, i) => acc + (Number(i.orderedQuantity) || 0),
//           0,
//         );

//         const oldShippingPerUnit =
//           oldTotalOrderedQty > 0
//             ? (supplierInvoice.shippingAndFees || 0) / oldTotalOrderedQty
//             : 0;

//         if (oldReceivedQty > 0 && !itemToRemove.isReturned) {
//           stockChange = -oldReceivedQty;

//           const itemCostPerUnit = itemToRemove.costPriceBeforeTax;
//           const itemDiscPerUnit =
//             (itemCostPerUnit * (itemToRemove.discountPercentage || 0)) / 100;
//           const itemTaxPerUnit =
//             ((itemCostPerUnit - itemDiscPerUnit) *
//               (itemToRemove.taxRatePercentage || 0)) /
//             100;

//           const baseCostPerUnit =
//             itemCostPerUnit - itemDiscPerUnit + itemTaxPerUnit;

//           // The exact value this item added to the warehouse valuation
//           totalFinancialDelta = -(
//             (baseCostPerUnit + oldShippingPerUnit) *
//             oldReceivedQty
//           );
//         }

//         const newStock = dbProduct.stock + stockChange;

//         if (newStock < 0) {
//           throw new AppError(
//             `Cannot delete item: Removing ${oldReceivedQty} units would result in negative stock for ${dbProduct.name}.`,
//             400,
//           );
//         }

//         const productUpdates: any[] = [];
//         const stockLogs: any[] = [];
//         // 4. Recalculate WAC
//         let finalWac = dbProduct.weightedAverageCost;
//         if (stockChange !== 0) {
//           if (newStock > 0) {
//             const currentWarehouseValue =
//               dbProduct.weightedAverageCost * dbProduct.stock;
//             finalWac = (currentWarehouseValue + totalFinancialDelta) / newStock;
//           } else {
//             // If stock reaches 0, WAC traditionally remains as the last known cost
//             finalWac = dbProduct.weightedAverageCost;
//           }
//         }

//         const formattedWac = formatNumberToFixed(finalWac, 4);

//         // 5. Update Product Database
//         if (
//           stockChange !== 0 ||
//           formattedWac !== dbProduct.weightedAverageCost
//         ) {
//           productUpdates.push({
//             updateOne: {
//               filter: { _id: dbProduct._id },
//               update: {
//                 $inc: { stock: stockChange },
//                 $set: {
//                   weightedAverageCost: formattedWac,
//                   isAvailable: newStock > 0,
//                 },
//               },
//             },
//           });

//           // 6. Log Stock Change
//           stockLogs.push({
//             product: dbProduct._id.toString(),
//             previousStock: dbProduct.stock,
//             change: stockChange,
//             currentStock: newStock,
//             unitCost: formatNumberToFixed(
//               Math.abs(totalFinancialDelta / oldReceivedQty),
//               2,
//             ),
//             previousWac: dbProduct.weightedAverageCost,
//             currentWac: formattedWac,
//             totalValueChange: formatNumberToFixed(totalFinancialDelta, 2),
//             user: user._id,
//             referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
//             referenceId: supplierInvoice._id,
//             reason: "supplier-delete", // Or 'supplier-return' depending on your preference
//           });
//         }

//         // 7. Remove item from invoice array
//         supplierInvoice.items.splice(itemIndex, 1);

//         // 8. Recalculate Invoice Totals Cleanly
//         let calcSubTotal = 0,
//           calcTax = 0,
//           calcDiscount = 0,
//           calcGrand = 0;

//         const activeItemsAfter = supplierInvoice.items.filter(
//           (i) => !i.isReturned,
//         );

//         const newTotalOrderedQty = activeItemsAfter.reduce(
//           (acc, item) => acc + (Number(item.orderedQuantity) || 0),
//           0,
//         );
//         const newShippingPerUnit =
//           newTotalOrderedQty > 0
//             ? supplierInvoice.shippingAndFees / newTotalOrderedQty
//             : 0;
//         const deltaShippingPerUnit = newShippingPerUnit - oldShippingPerUnit;

//         // I noticed that we aren't doing any returnes here, is javascript returning the items anyways by default here?
//         supplierInvoice.items.map((item) => {
//           if (!item.isReturned) {
//             const dbProduct = productMap.get(item.product.toString());
//             if (!dbProduct)
//               throw new AppError(
//                 "Associated product not found in the database",
//                 404,
//               );

//             // Those number are per unit
//             const itemQty = Number(item.orderedQuantity) || 0;
//             const itemCost = item.costPriceBeforeTax;
//             const itemDisc = (itemCost * (item.discountPercentage || 0)) / 100;
//             const itemTax =
//               ((itemCost - itemDisc) * (item.taxRatePercentage || 0)) / 100;

//             const baseLineTotal =
//               itemCost - itemDisc + itemTax + newShippingPerUnit;
//             item.netLineTotal = formatNumberToFixed(baseLineTotal * itemQty, 4);

//             const itemReceived = Number(item.receivedQuantity) || 0;
//             if (deltaShippingPerUnit !== 0 && itemReceived > 0) {
//               const nonTargetShippingAdjustment =
//                 item.receivedQuantity * deltaShippingPerUnit;

//               // Should we throw an error if the dbProduct stock is 0 here? or should we just set reset it with the current WAC as we are currently doing.
//               const wac =
//                 dbProduct.stock > 0
//                   ? (dbProduct.stock * dbProduct.weightedAverageCost +
//                       nonTargetShippingAdjustment) /
//                     dbProduct.stock
//                   : dbProduct.weightedAverageCost;
//               const formattedNewWac = formatNumberToFixed(wac, 4);
//               if (formattedNewWac !== dbProduct.weightedAverageCost) {
//                 // Update in-memory map so subsequent items use the latest value if needed
//                 dbProduct.weightedAverageCost = Number(formattedNewWac);

//                 //! We set the originalRetailPriceBaseline upon creating the invoice for each item, but what happens after we update or delete an item do we reset the property again?.

//                 //! Answer: No, do not reset it.
//                 //! originalRetailPriceBaseline exists so you know what the margin looked like at the exact moment the items were received. If you retroactively update it now just because shipping was redistributed, you destroy your historical snapshot.
//                 // item.originalRetailPriceBaseline = dbProduct.weightedAverageCost

//                 productUpdates.push({
//                   updateOne: {
//                     filter: { _id: dbProduct._id },
//                     update: {
//                       $set: { weightedAverageCost: formattedNewWac },
//                     },
//                   },
//                 });

//                 stockLogs.push({
//                   product: dbProduct._id,
//                   unitCost: 0,
//                   previousWac: dbProduct.weightedAverageCost,
//                   currentWac: formattedNewWac,
//                   totalValueChange: formatNumberToFixed(
//                     nonTargetShippingAdjustment,
//                     2,
//                   ),
//                   change: 0,
//                   previousStock: dbProduct.stock,
//                   currentStock: dbProduct.stock,
//                   reason: "cost-adjustment",
//                   user: user._id,
//                   referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
//                   referenceId: supplierInvoice._id,
//                 });
//               }
//             }

//             calcSubTotal += itemCost * itemQty;
//             calcDiscount += itemDisc * itemQty;
//             calcTax += itemTax * itemQty;
//             calcGrand += baseLineTotal * itemQty; // netLineTotal remains valid since we aren't redistributing shipping
//           }
//         });

//         // 7. Execute Batch Database Writes
//         if (productUpdates.length > 0) {
//           await Product.bulkWrite(productUpdates, { session, ordered: true });
//         }
//         if (stockLogs.length > 0) {
//           await StockLogs.create(stockLogs, { session, ordered: true });
//         }

//         // Calculate Grand Total cleanly at the header level to avoid rounding fractions
//         const invoiceGrandTotal =
//           calcSubTotal -
//           calcDiscount +
//           calcTax +
//           (supplierInvoice.shippingAndFees || 0);

//         supplierInvoice.subTotal = formatNumberToFixed(calcSubTotal, 2);
//         supplierInvoice.totalDiscount = formatNumberToFixed(calcDiscount, 2);
//         supplierInvoice.totalTax = formatNumberToFixed(calcTax, 2);
//         supplierInvoice.grandTotal = formatNumberToFixed(invoiceGrandTotal, 2);

//         // 8. Re-evaluate Fulfillment & Payment Status
//         supplierInvoice.fulfillmentStatus =
//           determineSupplierInvoiceFulfillmentStatus(supplierInvoice.items);
//         if (supplierInvoice.fulfillmentStatus === "received") {
//           supplierInvoice.fulfilledAt = new Date();
//         } else {
//           supplierInvoice.fulfilledAt = undefined;
//         }

//         supplierInvoice.paymentStatus = determinePaymentStatus(
//           supplierInvoice.amountPaid,
//           supplierInvoice.grandTotal,
//         );

//         await supplierInvoice.save({ session });
//         return supplierInvoice;
//       });

//       return res.status(200).json({
//         status: "success",
//         data: updatedInvoice,
//       });
//     } catch (err) {
//       next(err);
//     }
//   },
// );

export const adjustSupplierItemCost = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const result = await runTransactionWithRetry(async (session) => {
      const { invoiceId, itemId } = req.params;

      const {
        newCostPriceBeforeTax,
        newDiscountPercentage,
        newTaxPercentage,
        newRetailPrice,
        newSalePrice,
        notes,
        correction,
        refundMethod,
      }: AdjustSupplierItemCostInput = req.body;

      const user = req.user;
      if (!user) throw new AppError("Unauthorized", 401);
      if (newCostPriceBeforeTax === undefined || newCostPriceBeforeTax < 0) {
        throw new AppError("A valid new cost price must be provided", 400);
      }

      // 1. Fetch Invoice & Item
      const invoice =
        await SupplierInvoice.findById(invoiceId).session(session);
      if (!invoice) throw new AppError("Invoice not found", 404);

      // Notes exist to correct an invoice that is already a liability.
      // Before approval, edit the line directly (updateSupplierItem) instead.
      if (invoice.status !== "approved") {
        throw new AppError(
          `Cost adjustments via debit/credit notes are only for approved invoices. This invoice is '${invoice.status}'; edit the item directly instead.`,
          400,
        );
      }

      const item = invoice.items.find((i) => i._id.toString() === itemId);
      if (!item) throw new AppError("Line item not found", 404);

      const orderedQty = Number(item.orderedQuantity) || 0;
      const receivedQty = Number(item.receivedQuantity) || 0;

      if (orderedQty === 0) {
        throw new AppError(
          "Cannot adjust cost for an item with 0 ordered quantity.",
          400,
        );
      }

      // ===================================================================
      // WHOSE CORRECTION IS THIS, AND IS OUR ENTRY STILL AMENDABLE?
      // ===================================================================
      //
      // A note is a document that passes between two parties, so it is the
      // right instrument whenever a real obligation exists - and that is NOT
      // the same question as whose mistake it was.
      //
      //   supplier_issued -> always a note. The invoice must keep what they
      //     actually billed, and the note carries the difference. This is why
      //     the guard here is NOT the mirror of `updateSupplierItem`'s: that
      //     handler refuses once money has moved or stock was consumed,
      //     because history must not be rewritten, whereas refusing a
      //     supplier's credit memo merely because the invoice is unpaid would
      //     force the admin to falsify the invoice to match it.
      //
      //   entry_error -> depends entirely on whether our own entry can still
      //     be put right. While the invoice is unpaid AND none of the batch
      //     has been consumed, nothing has happened yet that a note needs to
      //     describe: just correct the line so our record matches their paper.
      //     Raising a note instead would mint `availableStoreCredit` the
      //     supplier never granted, which `allocateSupplierStoreCredit` would
      //     then spend on a DIFFERENT invoice - the books net out and one
      //     document silently overpays while another underpays.
      //
      //     Once it IS paid, or the goods are sold, that window is shut and
      //     the mistake has become a genuine obligation: we overpaid them, or
      //     we costed sold stock wrongly and the COGS is already posted. A
      //     note is then correct, not a consolation - it is the only thing
      //     that can split the variance into `inventoryVariance` and
      //     `cogsVariance`, which amending the line cannot do. What it still
      //     is NOT is something the supplier knows about, so it is stamped
      //     `origin: "entry_error"` for reconciliation.
      if (correction === "entry_error") {
        const stillUnpaid = invoice.paymentStatus === "unpaid";
        const touchedLog = stillUnpaid
          ? await isStockTouched({
              productId: item.product.toString(),
              date: item.createdAt ?? invoice.createdAt,
              session,
            })
          : null;

        if (stillUnpaid && !touchedLog) {
          throw new AppError(
            `No note is owed here. Nothing has been paid on this invoice and none of this batch has been consumed, so a mis-keyed line is still just our entry: correct it with PATCH /supplierInvoices/${invoice._id}/items/${itemId} so the invoice matches the supplier's paper. Raising a note would record credit the supplier never granted.`,
            400,
          );
        }
        // Otherwise fall through: the window has shut, so this really is an
        // obligation now and a note is the right way to carry it.
      }

      // 2. Extract EXACT old shipping per unit
      const oldItemCost = item.costPriceBeforeTax;
      const oldItemDisc = (oldItemCost * (item.discountPercentage || 0)) / 100;
      const oldItemTax =
        ((oldItemCost - oldItemDisc) * (item.taxRatePercentage || 0)) / 100;
      const oldCostWithoutShipping = oldItemCost - oldItemDisc + oldItemTax;

      // Freight per unit for this line comes from what its received units
      // actually FROZE (absorbed / received), not from reverse-engineering
      // netLineTotal — that figure now mixes frozen freight with the current
      // rate on units still to come. Falls back to the invoice's current rate
      // when nothing has arrived yet.
      //
      // Note the shipping term cancels out of `differencePerUnit` below (both
      // the old and the new net unit cost include it), so it only affects the
      // net-unit-cost figures stored on the note and the WAC math.
      const shippingPerUnit =
        receivedQty > 0
          ? (Number(item.shippingAbsorbed) || 0) / receivedQty
          : currentFreightRate(invoice);

      const originalNetUnitCost = oldCostWithoutShipping + shippingPerUnit;

      // 2.5 FETCH PREVIOUS PRICE ADJUSTMENTS
      //
      // Only notes that changed this line's UNIT COST compose into a running
      // baseline. Two kinds had to be excluded, and both were being counted:
      //
      //   - SHORT-CLOSE notes, which credit out undelivered QUANTITY. Their
      //     `differencePerUnit` is the whole unit cost, not a delta against
      //     it, so summing one drove the effective cost to about zero. On a
      //     line of 10 at 100 with 7 received and 3 short-closed, correcting
      //     the kept units from 100 to 90 then computed a baseline of 0, a
      //     differencePerUnit of +90 and a DEBIT note for 630 - when the
      //     truth is a credit for 70. And this is the documented flow:
      //     `billableQty` exists precisely to price an adjustment on a
      //     short-closed line.
      //
      //   - VOIDED notes. `reopenShortClosedItem` voids rather than deletes,
      //     and a voided note contributes 0 everywhere else
      //     (`noteContribution`, the balance aggregations), so it must
      //     contribute 0 here too. Otherwise reopening left a ghost in the
      //     baseline for ever.
      //
      // `$ne: "short_close"` rather than `=== "price_adjustment"` so notes
      // written before `cause` existed still count: a schema default does not
      // write itself into documents already stored.
      const previousNotes = await DebitCreditNote.find({
        referenceInvoice: invoice._id,
        "items.invoiceItemId": item._id, // Match the exact line item
        cause: { $ne: "short_close" },
        status: { $ne: "voided" },
      }).session(session);

      // Sum up all previous variance per unit
      let historicalVariancePerUnit = 0;
      for (const note of previousNotes) {
        const noteItem = note.items.find(
          (i) => i.invoiceItemId.toString() === item._id.toString(),
        );
        if (noteItem) {
          // If it was a debit note (cost went up), add it. If credit note (cost went down), subtract it.
          const direction = note.type === "debit" ? 1 : -1;
          historicalVariancePerUnit += noteItem.differencePerUnit * direction;
        }
      }

      const currentEffectiveNetUnitCost =
        originalNetUnitCost + historicalVariancePerUnit;

      // 3. Calculate New Unit Cost (Including preserved shipping)
      const discountPct = newDiscountPercentage ?? item.discountPercentage;
      const taxPct = newTaxPercentage ?? item.taxRatePercentage;

      const newItemDisc = (newCostPriceBeforeTax * discountPct) / 100;
      const newItemTax = ((newCostPriceBeforeTax - newItemDisc) * taxPct) / 100;

      const rawNewNetUnitCost =
        newCostPriceBeforeTax - newItemDisc + newItemTax + shippingPerUnit;
      const formattedNewNetUnitCost = formatNumberToFixed(rawNewNetUnitCost, 4);

      //! This fomratting might cause problems btw, if the could somehow fails on trial check the formatted values.
      // It won't but i will leave the comment here until testing
      if (
        formatNumberToFixed(currentEffectiveNetUnitCost, 4) ===
        formattedNewNetUnitCost
      ) {
        console.log(
          `Formmated number of current effective net unit cost ${currentEffectiveNetUnitCost}`,
          `new formmated net unit cost ${formattedNewNetUnitCost}`,
        );
        throw new AppError("The net cost per unit remains unchanged.", 400);
      }

      // 4. The Math Setup
      const differencePerUnit =
        formattedNewNetUnitCost - currentEffectiveNetUnitCost;

      // Financial difference is based on what we are actually being billed for.
      //
      // Normally that is orderedQty. On a SHORT-CLOSED line the undelivered
      // units were already credited out on their own note, so only the units
      // that arrived are still billable — correcting the price of units you
      // were credited for would double-count the difference.
      const billableQty = item.isShortClosed ? receivedQty : orderedQty;

      if (billableQty === 0) {
        throw new AppError(
          "This line was short-closed with nothing received, so there is no billable quantity left to adjust.",
          400,
        );
      }

      const supplierFinancialVariance = differencePerUnit * billableQty;

      // WAC and COGS are based on physical inventory (receivedQty)
      const receivedTotalVariance = differencePerUnit * receivedQty;

      // 5. Fetch Master Product & Update Master Selling Prices
      const product = await Product.findById(item.product).session(session);
      if (!product) throw new AppError("Product not found", 404);

      const finalListPrice = newRetailPrice ?? product.listPrice;
      const finalSalePrice = newSalePrice ?? product.salePrice;
      if (finalListPrice < finalSalePrice) {
        throw new AppError(
          `The sale price can't be greater than the list price`,
          400,
        );
      }
      if (newRetailPrice !== undefined) {
        item.originalRetailPriceBaseline = product.listPrice;
        product.listPrice = newRetailPrice;
      }
      if (newSalePrice !== undefined) product.salePrice = newSalePrice;

      // 6. The "Split Variance" Logic for Inventory & COGS
      let inventoryVariance = 0;
      let cogsVariance = 0;
      const previousWac = product.weightedAverageCost || 0;

      if (receivedQty > 0) {
        if (product.stock >= receivedQty) {
          inventoryVariance = receivedTotalVariance;
        } else {
          inventoryVariance = product.stock * differencePerUnit;
          cogsVariance = (receivedQty - product.stock) * differencePerUnit;
        }
      }

      // 7. Update WAC
      let newWac = previousWac;
      if (product.stock > 0 && inventoryVariance !== 0) {
        const currentTotalValue = product.stock * previousWac;
        const newTotalValue = currentTotalValue + inventoryVariance;
        newWac = formatNumberToFixed(newTotalValue / product.stock, 4);
        product.weightedAverageCost = newWac;
      }
      await product.save({ session });

      // 8. Create the Stock Log (Only if WAC changed)
      if (inventoryVariance !== 0) {
        await StockLogs.create(
          [
            {
              product: product._id,
              change: 0,
              previousStock: product.stock,
              currentStock: product.stock,
              unitCost: formattedNewNetUnitCost,
              previousWac,
              currentWac: newWac,
              totalValueChange: formatNumberToFixed(inventoryVariance, 2),
              reason: "cost-adjustment",
              referenceId: invoice._id,
              referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
              user: user._id,
            },
          ],
          { session },
        );
      }

      // =====================================================================
      // NEW ERP LOGIC: DO NOT ALTER THE INVOICE. CREATE A NOTE INSTEAD.
      // =====================================================================

      const isCostIncrease = differencePerUnit > 0;
      const noteType = isCostIncrease ? "debit" : "credit";
      const totalNoteAmount = Math.abs(supplierFinancialVariance);

      // 9. Create the Debit/Credit Note

      // Snapshot what this invoice owes BEFORE the note touches it (see
      // supplierBalance.service).
      const unpaidBefore = invoiceUnpaidContribution(invoice);

      const note = new DebitCreditNote({
        type: noteType,
        cause: "price_adjustment",
        // Whose correction this is. Changes no arithmetic; it records whether
        // the supplier already knows about the note.
        origin: correction,
        // Only consulted on a CREDIT note, and only for whatever is left
        // after the invoice's own balance is offset below. The model hook
        // clears it on a debit note.
        refundMethod,
        supplier: invoice.supplierId,
        referenceInvoice: invoice._id,
        items: [
          {
            product: item.product,
            quantityAffected: billableQty,
            invoiceItemId: item._id,
            oldNetUnitCost: currentEffectiveNetUnitCost,
            newNetUnitCost: formattedNewNetUnitCost,
            differencePerUnit: Math.abs(differencePerUnit),
            lineTotalDifference: totalNoteAmount,
          },
        ],
        totalAmount: totalNoteAmount,
        status: "open",
        reason: notes || "Retroactive price adjustment",
        createdBy: user._id,
      });

      // 10. A CREDIT NOTE OFFSETS THIS INVOICE BEFORE IT BECOMES CREDIT.
      //
      //     A credit note does not mean "the supplier owes us cash". It means
      //     "we owe them less than the invoice says". Which of those it turns
      //     into depends on whether there is still a balance to cancel:
      //
      //       balance outstanding -> it offsets, and no cash moves either way
      //       nothing outstanding -> they genuinely owe us, and `refundMethod`
      //                              decides whether that comes back as cash
      //                              or as credit to spend next time
      //
      //     Paying the whole amount straight into `availableStoreCredit` got
      //     the NET right (`unpaid - credit`) but the COMPOSITION wrong, and
      //     the composition is what does the damage: the invoice still showed
      //     its full balance, so `paySupplierInvoice` would take the full
      //     amount in cash, while the credit sat around spendable on a
      //     different document.
      //
      //     Cash is never earmarked to a line, so there is nothing to work out
      //     per item - the invoice's outstanding balance is the only figure
      //     that matters, and a partly paid invoice falls out of it for free.
      //     Invoice 1,000 with 800 paid and a 300 credit: 200 cancels the
      //     balance, 100 is real drawable value. Same shape as a short-close.
      let appliedToInvoice = 0;
      let creditApplicationTransaction = null;

      if (!isCostIncrease) {
        const outstanding: any = formatNumberToFixed(
          invoice.grandTotal - (invoice.amountPaid || 0),
          2,
        );
        appliedToInvoice = formatNumberToFixed(
          Math.max(0, Math.min(totalNoteAmount, outstanding)),
          2,
        );
      }

      // The hook derives open / partially_settled / settled from this.
      note.amountSettled = appliedToInvoice;
      await note.save({ session });

      if (appliedToInvoice > 0) {
        invoice.amountPaid = formatNumberToFixed(
          (invoice.amountPaid || 0) + appliedToInvoice,
          2,
        );
        invoice.paymentStatus = determinePaymentStatus(
          invoice.amountPaid,
          invoice.grandTotal,
        );
        await invoice.save({ session });

        // A settlement with no cash behind it, traceable to the note it was
        // drawn from - exactly how spending credit is recorded elsewhere, so
        // `reverseFinancialTransaction` can walk it back.
        [creditApplicationTransaction] = await FinancialTransaction.create(
          [
            {
              transactionType: "expense",
              amount: appliedToInvoice,
              paymentMethod: "supplier_credit",
              referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
              referenceId: invoice._id,
              appliedCreditDocumentType: MODEL_NAMES.DEBIT_CREDIT_NOTE,
              appliedCreditDocumentId: note._id,
              description: `Credit note ${note.noteNumber} applied to invoice ${invoice.invoiceNumber}.`,
              notes,
              recordedBy: user._id,
            },
          ],
          { session },
        );
      }

      // 11. Supplier balances. The invoice delta covers whatever the credit
      //     cancelled; the note's own contribution covers the rest - a debit
      //     note's whole amount as a new payable, or a credit note's
      //     remainder as store credit or as cash we are waiting on, which
      //     `noteContribution()` decides from `refundMethod` so this can
      //     never disagree with a full recompute.
      const noteDelta = noteContribution(note);
      await syncSupplierBalances(
        invoice.supplierId,
        {
          unpaidInvoices:
            invoiceUnpaidContribution(invoice) -
            unpaidBefore +
            noteDelta.unpaidInvoices,
          storeCredit: noteDelta.storeCredit,
          pendingRefunds: noteDelta.pendingRefunds,
        },
        session,
      );

      // Notice: We NO LONGER update the invoice subTotal/grandTotal.
      // Notice: We NO LONGER create a FinancialTransaction for COGS.
      //! IMPORANT: shouldn't we change the payment status of the invoice if we are creating a debit note? or is that handled by the debit note itself?
      //! Answer
      /*
No, you should strictly leave the invoice's payment status exactly as it is.

If the original invoice was marked "paid", it must remain "paid". Here is the professional accounting logic behind why you do not reopen or change the invoice status:

1. The Math Would Break
Think about what the original invoice document looks like in your database right now:

Grand Total: $1,000

Amount Paid: $1,000

Status: Paid

If you retroactively change the status to "partially_paid", but you leave the Grand Total at $1,000 and Amount Paid at $1,000 (which we agreed we must do to preserve history), the admin will look at the invoice and be completely confused. The math won't make sense.

2. The Debit Note Is the New Invoice
When you create a Debit Note because you owe the supplier more money, that Debit Note essentially acts as a mini-invoice.

The new debt lives on the Note, not the old Invoice.

The Original Invoice remains a closed, historical record of what was originally billed and paid.

The Debit Note becomes the new "open" document that needs to be paid.

The Supplier's totalUnpaidInvoices balance increases because the Debit Note tells it to, not because the old invoice reopened.

3. How the Admin Pays the Difference
When the admin eventually hands the supplier the extra money to settle this new debt, they will create a new FinancialTransaction.

But instead of the referenceId pointing to the original SupplierInvoice, the referenceId will point directly to the DebitCreditNote.

The Flow:

Original Invoice #100 is closed and Paid.

We realize we owe $50 more. We generate Debit Note #DN-001 for $50. Status is "open".

The Admin hands the supplier $50 cash.

System creates FinancialTransaction -> referenceType: "DebitCreditNote", referenceId: "DN-001".

The Debit Note status changes to "paid".
*/
      // Hand the figures back rather than responding from in here. Replying
      // inside the callback answers BEFORE the commit, and a transient-error
      // retry would then send a second time on the same request.
      return {
        note,
        newWac,
        cogsVarianceReported: formatNumberToFixed(cogsVariance, 2),
        // What the credit cancelled on this invoice versus what is left over
        // as drawable value, because the two mean different things to the
        // admin: the first moved no cash, the second is owed.
        appliedToInvoice,
        remainder: formatNumberToFixed(totalNoteAmount - appliedToInvoice, 2),
        storeCreditCreated: noteDelta.storeCredit,
        cashRefundExpected: noteDelta.pendingRefunds,
        creditApplicationTransaction,
      };
    });

    return res.status(200).json({
      status: "success",
      message: `Item cost adjusted. Generated ${result.note.type.toUpperCase()} note ${result.note.noteNumber}.`,
      data: result,
    });
  },
);

// ============================================================================
// SHORT-CLOSE A LINE
// ============================================================================
/**
 * The supplier will never deliver the rest of a line: you ordered 10, 7 came,
 * and the other 3 are not coming. Without this, the invoice sits at
 * `partially-received` forever, and at `partially_paid` forever if anything was
 * paid, because `determinePaymentStatus` compares against a grandTotal that
 * still includes the 3 undelivered units.
 *
 * APPROVED INVOICES ONLY. On a draft or submitted invoice there is no liability
 * yet, so the admin simply edits `orderedQuantity` down with
 * `updateSupplierItem`. Once approved, `grandTotal` is what the supplier billed
 * and never changes, so the correction has to live on another document.
 *
 * What this does:
 *  1. Flags the line `isShortClosed`, which makes fulfillment treat it as done
 *     at `receivedQuantity` and drops its undelivered units out of the freight
 *     pool. The freight that was waiting for them can no longer be capitalised,
 *     so it surfaces as `invoice.unallocatedShipping`.
 *  2. Raises a CREDIT note for the goods value of the undelivered units (base
 *     cost only: the freight shipped with the goods that did arrive, so it is
 *     not credited back).
 *  3. Applies that credit to THIS invoice, up to whatever is still outstanding
 *     on it, which is what lets the document reach `paid`. The same
 *     "apply first, spill the remainder" rule returns follow.
 *
 * `refundMethod` decides what happens to the remainder only:
 *   - "supplier_credit" (default): spendable store credit on any future
 *     invoice from this supplier.
 *   - cash-like: the supplier pays it back. It is NOT counted as store credit
 *     until the money lands, which `receiveCreditNoteRefund` records.
 *
 * It never changes what is offset against this invoice, because that part is
 * simply not paying for goods that never came. A cash refund is only
 * meaningful for value you already handed over, which is exactly the
 * remainder: choosing cash on an unpaid invoice therefore does nothing, and
 * that is correct.
 *
 * Stock is never touched, because these units never arrived.
 */
export const shortCloseSupplierItem = catchAsync(
  async (req: Request, res: Response) => {
    const { invoiceId, itemId } = req.params;
    const { refundMethod, notes }: ShortCloseSupplierItemInput = req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized action, Please log in", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const invoice =
        await SupplierInvoice.findById(invoiceId).session(session);
      if (!invoice) throw new AppError("Supplier invoice not found", 404);

      if (invoice.status !== "approved") {
        throw new AppError(
          `Short-closing is only for approved invoices. This invoice is '${invoice.status}', so edit the ordered quantity directly instead.`,
          400,
        );
      }

      const item = invoice.items.find((i) => i._id.toString() === itemId);
      if (!item) throw new AppError("Item not found in this invoice", 404);

      if (item.isReturned) {
        throw new AppError(
          "This line is marked as returned, so there is nothing outstanding to close.",
          400,
        );
      }
      if (item.isShortClosed) {
        throw new AppError("This line has already been short-closed.", 400);
      }

      const ordered = Number(item.orderedQuantity) || 0;
      const received = Number(item.receivedQuantity) || 0;
      const undelivered = ordered - received;

      if (undelivered <= 0) {
        throw new AppError(
          "Nothing to short-close: this line has been received in full.",
          400,
        );
      }

      // Snapshot what this invoice owes BEFORE any change (see supplierBalance.service).
      const unpaidBefore = invoiceUnpaidContribution(invoice);

      // 1. Value of the goods that will never arrive. Base cost only: the
      //    freight belonged to the shipment that did turn up, and the share
      //    these units were holding becomes unallocated instead.
      const unitCost = baseUnitCost(item);
      const creditValue = formatNumberToFixed(unitCost * undelivered, 2);

      if (creditValue <= 0) {
        throw new AppError(
          "The undelivered units carry no value to credit, so there is nothing to short-close.",
          400,
        );
      }

      // 2. Close the line.
      item.isShortClosed = true;
      item.shortClosedQuantity = undelivered;
      item.shortClosedAt = new Date();

      // 3. Credit note for the undelivered goods.
      const note = new DebitCreditNote({
        type: "credit",
        cause: "short_close",
        supplier: invoice.supplierId,
        referenceInvoice: invoice._id,
        items: [
          {
            product: item.product,
            invoiceItemId: item._id,
            quantityAffected: undelivered,
            // The unit cost did not change here, the quantity did. So the
            // "new" cost of these units is nil: they are not being paid for.
            oldNetUnitCost: formatNumberToFixed(unitCost, 4),
            newNetUnitCost: 0,
            differencePerUnit: formatNumberToFixed(unitCost, 4),
            lineTotalDifference: creditValue,
          },
        ],
        totalAmount: creditValue,
        // How the supplier makes good anything left after offsetting this
        // invoice: spendable store credit, or money back.
        refundMethod,
        reason:
          notes ||
          `Short-closed ${undelivered} undelivered unit(s) on invoice ${invoice.invoiceNumber}`,
        createdBy: user._id,
      });

      // 4. Apply the credit to this invoice first, up to what is still owed.
      const outstanding = formatNumberToFixed(
        invoice.grandTotal - (invoice.amountPaid || 0),
        2,
      );
      const appliedToInvoice = formatNumberToFixed(
        Math.max(0, Math.min(creditValue, outstanding)),
        2,
      );
      const spillover = formatNumberToFixed(creditValue - appliedToInvoice, 2);

      // The hook derives open / partially_settled / settled from this.
      note.amountSettled = appliedToInvoice;
      await note.save({ session });

      // Link the line to its note so a reopen can find exactly this one.
      item.shortCloseNoteId = note._id;

      let transaction = null;
      if (appliedToInvoice > 0) {
        invoice.amountPaid = formatNumberToFixed(
          (invoice.amountPaid || 0) + appliedToInvoice,
          2,
        );

        // A settlement with no cash behind it, traceable to the note it was
        // drawn from, exactly how spending store credit is recorded elsewhere.
        [transaction] = await FinancialTransaction.create(
          [
            {
              transactionType: "expense",
              amount: appliedToInvoice,
              paymentMethod: "supplier_credit",
              referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
              referenceId: invoice._id,
              appliedCreditDocumentType: MODEL_NAMES.DEBIT_CREDIT_NOTE,
              appliedCreditDocumentId: note._id,
              description: `Credit note ${note.noteNumber} applied to invoice ${invoice.invoiceNumber} for ${undelivered} undelivered unit(s).`,
              notes,
              recordedBy: user._id,
            },
          ],
          { session },
        );
      }

      // 5. Both statuses can resolve now.
      invoice.fulfillmentStatus = determineSupplierInvoiceFulfillmentStatus(
        invoice.items,
      );
      if (invoice.fulfillmentStatus === "received") {
        invoice.fulfilledAt = new Date();
      }
      invoice.paymentStatus = determinePaymentStatus(
        invoice.amountPaid,
        invoice.grandTotal,
      );

      await invoice.save({ session });

      // 6. Supplier balances. AP drops by whatever the credit settled. The
      //    spillover only becomes spendable store credit when that is how the
      //    supplier is making it good; if they are refunding cash it stays off
      //    the balances until the money lands (receiveCreditNoteRefund).
      //    The note is brand new, so its own contribution IS the delta: the
      //    unspent remainder lands in store credit or in pending cash
      //    depending on refundMethod. Read from noteContribution() so this can
      //    never disagree with what derive mode would recompute.
      const noteDelta = noteContribution(note);
      await syncSupplierBalances(
        invoice.supplierId,
        {
          unpaidInvoices: invoiceUnpaidContribution(invoice) - unpaidBefore,
          storeCredit: noteDelta.storeCredit,
          pendingRefunds: noteDelta.pendingRefunds,
        },
        session,
      );

      return {
        invoice,
        creditNote: note,
        undeliveredQuantity: undelivered,
        creditValue,
        appliedToInvoice,
        refundMethod,
        remainder: spillover,
        storeCreditCreated: noteDelta.storeCredit,
        cashRefundExpected: noteDelta.pendingRefunds,
        unallocatedShipping: invoice.unallocatedShipping,
        transaction,
      };
    });

    return res.status(200).json({
      status: "success",
      message: `Line short-closed. ${result.undeliveredQuantity} undelivered unit(s) credited.`,
      data: result,
    });
  },
);

/**
 * UNDO A SHORT-CLOSE RAISED IN ERROR.
 * PATCH /supplierInvoices/:invoiceId/items/:itemId/reopen-short-close
 *
 * The admin closed a line as "never arriving" and was wrong - the goods are
 * coming after all, or they picked the wrong line. This is NOT the way to
 * correct a short-close whose NUMBERS were wrong: amounts are corrected by
 * raising another note, never by rewriting one. This says the event itself
 * never happened.
 *
 * WHY THE NOTE IS VOIDED AND NOT DELETED. `noteNumber` comes from a counter,
 * so deleting leaves a gap in a numbered sequence issued against a supplier -
 * exactly what an audit looks for, and indistinguishable from a note that was
 * issued and then hidden. A voided note says "this number exists, and it is
 * void". It contributes 0 to every balance, because `noteContribution()` and
 * the aggregations in `computeSupplierBalances()` both count only `open` /
 * `partially_settled` notes.
 *
 * WHY THE LEDGER ROW MUST BE REVERSED FIRST, by the admin, rather than here.
 * If the credit was applied to this invoice, a `FinancialTransaction` recorded
 * that settlement, and the ledger is append-only: the way to undo a row is
 * `POST /financialTransactions/:transactionId/reverse`, which writes the
 * mirror row and walks back the invoice, the note and the balances. Doing it
 * implicitly here would hide a ledger movement inside an inventory endpoint,
 * and would duplicate logic that already exists and is already audited. So
 * this handler refuses while anything is settled, and names the row to
 * reverse.
 *
 * Once the line is reopened its undelivered units rejoin the freight pool
 * automatically: `openQuantity()` counts them again, so freight that had
 * surfaced as `unallocatedShipping` becomes allocatable to them. That works
 * only because `unallocatedShipping` is derived and was never committed.
 */
export const reopenShortClosedItem = catchAsync(
  async (req: Request, res: Response) => {
    const { invoiceId, itemId } = req.params;
    const { notes }: ReopenShortClosedItemInput = req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized action, Please log in", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const invoice =
        await SupplierInvoice.findById(invoiceId).session(session);
      if (!invoice) throw new AppError("Supplier invoice not found", 404);

      const item = invoice.items.find((i) => i._id.toString() === itemId);
      if (!item) throw new AppError("Item not found in this invoice", 404);

      if (!item.isShortClosed) {
        throw new AppError("This line is not short-closed.", 400);
      }

      // Snapshot before anything moves (see supplierBalance.service).
      const unpaidBefore = invoiceUnpaidContribution(invoice);

      // The note the short-close raised. Older lines closed before
      // `shortCloseNoteId` existed have no link; there is nothing to void for
      // them, so the line is simply reopened.
      let note = null;
      let noteCreditBefore = 0;
      let notePendingBefore = 0;

      if (item.shortCloseNoteId) {
        note = await DebitCreditNote.findById(item.shortCloseNoteId).session(
          session,
        );

        if (note && note.status !== "voided") {
          const settled = note.amountSettled || 0;

          if (settled > 0) {
            // A short-close note usually carries TWO SETTLEMENTS THAT MEAN
            // DIFFERENT THINGS, and the admin has to be able to tell them
            // apart before undoing anything. Invoice of 1,000 with 800 paid
            // and 300 of goods never delivered:
            //
            //   1. $200 applied to THIS invoice - the outstanding balance.
            //      No cash ever moved; this only cancelled what was still
            //      owed. Reversing it makes this invoice owe $200 again.
            //   2. $100 of spillover, which is value already paid for in
            //      cash. Spent on ANOTHER invoice, reversing it reopens a debt
            //      on a document that looks settled today; handed back by the
            //      supplier, reversing it means that cash has to go to them
            //      again. Either way it is the row worth warning about: the
            //      garage drew $100 the supplier turns out never to have owed.
            //
            // So every live row is listed with its amount and what it settled,
            // instead of handing back whichever one findOne happened to pick.
            //
            // BOTH KINDS HAVE TO BE QUERIED, because they name the note on
            // opposite sides of the row. Credit SPENT names it in
            // `appliedCreditDocumentId` - the source it was drawn from, with
            // `referenceId` pointing at the invoice it settled. A cash refund
            // RECEIVED against the note (receiveCreditNoteRefund) names it in
            // `referenceId`, because the note itself is what was settled, and
            // sets no `appliedCreditDocumentId` at all. Matching one field
            // only lists part of the settlement and silently omits the rest,
            // which is the very thing this itemisation exists to prevent.
            const liveRows = await FinancialTransaction.find({
              reversedByTransaction: { $exists: false },
              $or: [
                { appliedCreditDocumentId: note._id },
                {
                  referenceType: MODEL_NAMES.DEBIT_CREDIT_NOTE,
                  referenceId: note._id,
                },
              ],
            })
              .select("_id amount transactionType referenceType referenceId")
              .lean()
              .session(session);

            const otherInvoiceIds = liveRows
              .filter(
                (r: any) =>
                  r.referenceType === MODEL_NAMES.SUPPLIER_INVOICE &&
                  String(r.referenceId) !== String(invoice._id),
              )
              .map((r: any) => r.referenceId);

            const referenced = otherInvoiceIds.length
              ? await SupplierInvoice.find({ _id: { $in: otherInvoiceIds } })
                  .select("invoiceNumber")
                  .lean()
                  .session(session)
              : [];
            const numberById = new Map(
              referenced.map((inv: any) => [
                String(inv._id),
                inv.invoiceNumber,
              ]),
            );

            // Branch on referenceType FIRST: a refund row points at the note,
            // so treating "not this invoice" as "another invoice" would print
            // the note's id where an invoice number belongs.
            const lines = liveRows.map((r: any) => {
              let what: string;
              if (
                r.referenceType === MODEL_NAMES.DEBIT_CREDIT_NOTE &&
                String(r.referenceId) === String(note!._id)
              ) {
                what = `cash the supplier refunded against note ${note!.noteNumber}; reversing it puts that money back on their account, so it has to be returned to them`;
              } else if (String(r.referenceId) === String(invoice._id)) {
                what = `closed out this invoice (${invoice.invoiceNumber}); no cash moved, reversing it makes this invoice owe $${r.amount} again`;
              } else {
                what = `spent as credit on invoice ${numberById.get(String(r.referenceId)) || r.referenceId}; reversing it makes THAT invoice owe $${r.amount} again`;
              }
              return `  - $${r.amount}: ${what}. POST /financialTransactions/${r._id}/reverse`;
            });

            throw new AppError(
              `Cannot reopen this line: $${settled} of credit note ${note.noteNumber} has already been settled. Reverse each of these first, then reopen:\n${
                lines.join("\n") ||
                "  (no live transaction found - it may already be reversed; check the note's amountSettled)"
              }`,
              400,
            );
          }

          noteCreditBefore = noteContribution(note).storeCredit;
          notePendingBefore = noteContribution(note).pendingRefunds;

          note.status = "voided";
          note.reason =
            `${note.reason || ""}\n[VOIDED] Short-close reopened${notes ? `: ${notes}` : ""}`.trim();
          await note.save({ session });
        }
      }

      // Reopen the line. The ordered quantity was never touched by the
      // short-close, so there is nothing to restore there.
      item.isShortClosed = false;
      item.shortClosedQuantity = 0;
      item.shortClosedAt = undefined;
      item.shortCloseNoteId = undefined;

      // Both statuses go back to reflecting an outstanding line.
      invoice.fulfillmentStatus = determineSupplierInvoiceFulfillmentStatus(
        invoice.items,
      );
      if (invoice.fulfillmentStatus !== "received") {
        invoice.fulfilledAt = undefined;
      }
      invoice.paymentStatus = determinePaymentStatus(
        invoice.amountPaid,
        invoice.grandTotal,
      );

      await invoice.save({ session });

      // Voiding the note withdraws whatever it was still contributing.
      const noteAfter = note
        ? noteContribution(note)
        : { storeCredit: 0, pendingRefunds: 0 };

      await syncSupplierBalances(
        invoice.supplierId,
        {
          unpaidInvoices: invoiceUnpaidContribution(invoice) - unpaidBefore,
          storeCredit: noteAfter.storeCredit - noteCreditBefore,
          pendingRefunds: noteAfter.pendingRefunds - notePendingBefore,
        },
        session,
      );

      return { invoice, voidedNote: note };
    });

    return res.status(200).json({
      status: "success",
      message: "Short-close reopened; the line is outstanding again.",
      data: { data: result },
    });
  },
);

// export const adjustSupplierItemCost = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     await runTransactionWithRetry(async (session) => {
//       const { invoiceId, itemId } = req.params;

//       const {
//         newCostPriceBeforeTax,
//         newDiscountPercentage,
//         newTaxPercentage,
//         newRetailPrice,
//         newSalePrice,
//         notes,
//       }: AdjustSupplierItemCostInput = req.body;

//       const user = req.user;

//       if (!user) throw new AppError("Unauthorized", 401);
//       if (newCostPriceBeforeTax === undefined || newCostPriceBeforeTax < 0) {
//         throw new AppError("A valid new cost price must be provided", 400);
//       }

//       // 1. Fetch Invoice & Item
//       const invoice = await SupplierInvoice.findById(invoiceId).session(session);
//       if (!invoice) throw new AppError("Invoice not found", 404);

//       const item = invoice.items.find((i) => i._id.toString() === itemId);
//       if (!item) throw new AppError("Line item not found", 404);

//       const orderedQty = Number(item.orderedQuantity) || 0;
//       const receivedQty = Number(item.receivedQuantity) || 0;

//       if (orderedQty === 0) {
//         throw new AppError("Cannot adjust cost for an item with 0 ordered quantity.", 400);
//       }

//       // 2. Extract EXACT old shipping per unit
//       // We do this by reconstructing the old base cost and subtracting it from the known net total
//       const oldItemCost = item.costPriceBeforeTax;
//       const oldItemDisc = (oldItemCost * (item.discountPercentage || 0)) / 100;
//       const oldItemTax = ((oldItemCost - oldItemDisc) * (item.taxRatePercentage || 0)) / 100;
//       const oldCostWithoutShipping = oldItemCost - oldItemDisc + oldItemTax;

//       const oldNetUnitCost = Number(item.netLineTotal) / orderedQty;
//       const shippingPerUnit = oldNetUnitCost - oldCostWithoutShipping; // Preserves exact shipping!

//       // 3. Calculate New Unit Cost (Including preserved shipping)
//       const discountPct = newDiscountPercentage ?? item.discountPercentage;
//       const taxPct = newTaxPercentage ?? item.taxRatePercentage;

//       const newItemDisc = (newCostPriceBeforeTax * discountPct) / 100;
//       const newItemTax = ((newCostPriceBeforeTax - newItemDisc) * taxPct) / 100;

//       const rawNewNetUnitCost = newCostPriceBeforeTax - newItemDisc + newItemTax + shippingPerUnit;
//       const formattedNewNetUnitCost = formatNumberToFixed(rawNewNetUnitCost, 4);

//       console.log("Old Net Unit Cost:", oldNetUnitCost);
//       console.log("New cost", formattedNewNetUnitCost)
//       if (formatNumberToFixed(oldNetUnitCost, 4) === formattedNewNetUnitCost) {
//         throw new AppError("The net cost per unit remains unchanged.", 400);
//       }

//       // 4. The Math Setup
//       // WAC and COGS Variance are driven by physically RECEIVED quantities, not ordered.
//       const differencePerUnit = formattedNewNetUnitCost - oldNetUnitCost;
//       const totalVariance = differencePerUnit * receivedQty;

//       // 5. Fetch Master Product & Update Master Selling Prices
//       const product = await Product.findById(item.product).session(session);
//       if (!product) throw new AppError("Product not found", 404);

//       const finalListPrice = newRetailPrice ?? product.listPrice;
//       const finalSalePrice = newSalePrice ?? product.salePrice;
//       if (finalListPrice < finalSalePrice) {
//         throw new AppError(
//           `The sale price can't be greater than the list price (${finalSalePrice} > ${finalListPrice})`,
//           400
//         );
//       }
//       if (newRetailPrice !== undefined) product.listPrice = newRetailPrice;
//       if (newSalePrice !== undefined) product.salePrice = newSalePrice;

//       // 6. The "Split Variance" Logic
//       let inventoryVariance = 0;
//       let cogsVariance = 0;
//       const previousWac = product.weightedAverageCost || 0;

//       // Only calculate WAC/COGS if we actually received items
//       if (receivedQty > 0) {
//         if (product.stock >= receivedQty) {
//           inventoryVariance = totalVariance;
//         } else {
//           inventoryVariance = product.stock * differencePerUnit;
//           cogsVariance = (receivedQty - product.stock) * differencePerUnit;
//         }
//       }

//       // 7. Update WAC
//       let newWac = previousWac;
//       if (product.stock > 0 && inventoryVariance !== 0) {
//         const currentTotalValue = product.stock * previousWac;
//         const newTotalValue = currentTotalValue + inventoryVariance;
//         newWac = Number(formatNumberToFixed(newTotalValue / product.stock, 4));
//         product.weightedAverageCost = newWac;
//       }

//       await product.save({ session });

//       // 8. Create the Stock Log (Only if WAC changed)
//       if (inventoryVariance !== 0) {
//         await StockLogs.create(
//           [{
//             product: product._id,
//             change: 0,
//             previousStock: product.stock,
//             currentStock: product.stock,
//             unitCost: formattedNewNetUnitCost,
//             previousWac,
//             currentWac: newWac,
//             totalValueChange: formatNumberToFixed(inventoryVariance, 2),
//             reason: "cost-adjustment",
//             referenceId: invoice._id,
//             referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
//             user: user._id,
//           }],
//           { session }
//         );
//       }

//       // 9. Write the COGS Variance to Ledger
//       if (cogsVariance !== 0) {
//         await FinancialTransaction.create(
//           [{
//             transactionType: cogsVariance > 0 ? "expense" : "income",
//             amount: Math.abs(cogsVariance),
//             // Highly recommend splitting this enum into two in your model
//             paymentMethod: cogsVariance > 0 ? "supplier_debit_note" : "supplier_credit_note",
//             referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
//             referenceId: invoice._id,
//             description: `Retroactive Cost Variance for sold units of ${product.name}. ${notes || ""}`,
//             recordedBy: user._id,
//           }],
//           { session }
//         );
//       }

//       // 10. Update the Invoice Item Values (Using ORDERED qty for the invoice total)
//       item.costPriceBeforeTax = newCostPriceBeforeTax;
//       if (newDiscountPercentage !== undefined) item.discountPercentage = newDiscountPercentage;
//       if (newTaxPercentage !== undefined) item.taxRatePercentage = newTaxPercentage;

//       item.netLineTotal = formatNumberToFixed(formattedNewNetUnitCost * orderedQty, 4);

//       // 11. Recalculate Invoice Grand Total
//       let calcSubTotal = 0,
//           calcDisTotal = 0,
//           calcTaxTotal = 0,
//           calcGrand = 0;

//       invoice.items.forEach((i) => {
//         const iOrderedQty = Number(i.orderedQuantity) || 0;
//         const itemCostPerUnit = i.costPriceBeforeTax;
//         const itemDiscPerUnit = (itemCostPerUnit * (i.discountPercentage || 0)) / 100;
//         const itemTaxPerUnit = ((itemCostPerUnit - itemDiscPerUnit) * (i.taxRatePercentage || 0)) / 100;

//         calcSubTotal += itemCostPerUnit * iOrderedQty;
//         calcDisTotal += itemDiscPerUnit * iOrderedQty;
//         calcTaxTotal += itemTaxPerUnit * iOrderedQty;
//       });

//       // Calculate Grand total cleanly at header level to avoid shipping fractional loss
//       calcGrand = calcSubTotal - calcDisTotal + calcTaxTotal + (invoice.shippingAndFees || 0);

//       invoice.subTotal = formatNumberToFixed(calcSubTotal, 2);
//       invoice.totalDiscount = formatNumberToFixed(calcDisTotal, 2);
//       invoice.totalTax = formatNumberToFixed(calcTaxTotal, 2);
//       invoice.grandTotal = formatNumberToFixed(calcGrand, 2);

//       // 12. Adjust Payment Status
//       if (invoice.amountPaid >= Number(invoice.grandTotal) - 0.01) {
//         invoice.paymentStatus = "paid";
//       } else if (invoice.amountPaid > 0) {
//         invoice.paymentStatus = "partially_paid";
//       } else {
//         invoice.paymentStatus = "unpaid";
//       }

//       await invoice.save({ session });

//       return res.status(200).json({
//         message: "Item cost retroactively adjusted successfully",
//         data: {
//           invoice,
//           newWac,
//           cogsVarianceWrittenOff: formatNumberToFixed(cogsVariance, 2),
//         },
//       });
//     });
//   }
// );

// export const adjustSupplierItemCost = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     await runTransactionWithRetry(async (session) => {
//       const { invoiceId, itemId } = req.params;

//       // Now accepting taxes, discounts, and retail price updates from the frontend
//       const {
//         newCostPriceBeforeTax,
//         newDiscountPercentage,
//         newTaxPercentage,
//         newRetailPrice, // Optional: Admin wants to update selling price
//         newSalePrice, // Optional: Admin wants to update selling price
//         notes,
//       }: AdjustSupplierItemCostInput = req.body;

//       const user = req.user;

//       // Should we use the isTouched function here to prevent the price update if the batch is already tocuhed?
//       if (!user) throw new AppError("Unauthorized", 401);
//       if (newCostPriceBeforeTax === undefined || newCostPriceBeforeTax < 0) {
//         throw new AppError("A valid new cost price must be provided", 400);
//       }

//       // 1. Fetch Invoice & Item
//       const invoice =
//         await SupplierInvoice.findById(invoiceId).session(session);
//       if (!invoice) throw new AppError("Invoice not found", 404);

//       const item = invoice.items.find((i) => i._id.toString() === itemId);
//       if (!item) throw new AppError("Line item not found", 404);

//       // 2. Calculate Old vs New NET Unit Cost (This is what actually hits the WAC)
//       const oldNetUnitCost = item.netLineTotal / item.receivedQuantity;

//       // Use provided percentages, or fallback to what's already on the item
//       const discountPct = newDiscountPercentage ?? item.discountPercentage;
//       const taxPct = newTaxPercentage ?? item.taxRatePercentage;

//       // Need explaination of the formula below: (1 - discountPct) here, if the discount is 14 perscent the nwe are doing 1 - 14 = 13 / 100 .13, which means we decreased the discount amount by one percent.
//       const costAfterDiscount = newCostPriceBeforeTax * (1 - discountPct / 100);
//       // Here as well why are we adding a 1 percent onto the taxPct here?
//       const newNetUnitCost = costAfterDiscount * (1 + taxPct / 100);

//       console.log(`Old net unit cost: ${oldNetUnitCost}`); // the item.netLineTotal is a formatted value, we are dividing it on the total receivedQuantity should we format the newUnitCost before we compare it to the oldNetUnitCost
//       console.log(`New net unit cost: ${newNetUnitCost}`);
//       if (oldNetUnitCost === newNetUnitCost) {
//         throw new AppError("The net cost per unit remains unchanged.", 400);
//       }

//       // 3. The Math Setup
//       const differencePerUnit = newNetUnitCost - oldNetUnitCost;
//       const totalVariance = differencePerUnit * item.receivedQuantity;

//       // 4. Fetch Master Product
//       const product = await Product.findById(item.product).session(session);
//       if (!product) throw new AppError("Product not found", 404);

//       // --- OPTIONAL: Update Master Selling Prices ---
//       const finalListPrice = newRetailPrice ?? product.listPrice;
//       const finalSalePrice = newSalePrice ?? product.salePrice;
//       if (finalListPrice < finalSalePrice)
//         throw new AppError(
//           `The sale price can't be greater than the list price, product: ${product.name} sale price ${finalSalePrice} > list price ${finalListPrice}`,
//           400,
//         );
//       if (newRetailPrice !== undefined) product.listPrice = newRetailPrice;
//       if (newSalePrice !== undefined) product.salePrice = newSalePrice;

//       // 5. The "Split Variance" Logic
//       const previousWac = product.weightedAverageCost || 0;
//       let inventoryVariance = 0;
//       let cogsVariance = 0;

//       //! Should we add a time lock here, if we allow the admin to use that controller they can update an item in an old invoice that is for sure sold out, but because we are just checking if the amount is still there or checking for the remaining amout regardless.
//       //! Also this controller doesn't differ that much from the updateSupplierItem above.

//       // Note: Because we use Weighted Average Cost (WAC), we do NOT track individual
//       // batches (FIFO/LIFO). All items of this product are mixed into one giant pool.
//       // Therefore, `product.stock` represents the GLOBAL total on the shelf today,
//       // not the specific leftovers from this particular invoice.

//       if (product.stock >= item.receivedQuantity) {
//         // SCENARIO A: The global stock on the shelf is GREATER THAN OR EQUAL TO
//         // the amount we originally bought on this invoice.
//         //
//         // Financial Result: We have enough physical inventory to safely absorb 100%
//         // of this price change. The total value of the inventory will go up/down,
//         // and the WAC will adjust accordingly. No historical profit is affected.
//         inventoryVariance = totalVariance;
//       } else {
//         // SCENARIO B: The global stock is LESS THAN the amount we bought on this invoice.
//         // This means some (or all) of the items from this timeframe have already been
//         // sold to customers and the profit was calculated using the OLD, incorrect WAC.

//         // 1. We apply the price difference to whatever is physically left on the shelf.
//         // This will adjust the current WAC for future sales.
//         inventoryVariance = product.stock * differencePerUnit;

//         // 2. We calculate the difference for the items that are ALREADY GONE.
//         // Since we cannot rewrite history (customer receipts), this amount becomes
//         // COGS Variance. It will be sent to the Financial Ledger as a Debit/Credit
//         // Note to balance the books.
//         cogsVariance =
//           (item.receivedQuantity - product.stock) * differencePerUnit;
//       }
//       // 6. Update WAC
//       let newWac = previousWac;
//       if (product.stock > 0) {
//         const currentTotalValue = product.stock * previousWac;
//         const newTotalValue = currentTotalValue + inventoryVariance;
//         newWac = newTotalValue / product.stock;

//         product.weightedAverageCost = newWac;
//       }

//       await product.save({ session }); // Saves WAC and the new Retail/Sale prices!

//       // 7. Create the Stock Log
//       await StockLogs.create(
//         [
//           {
//             product: product._id,
//             change: 0,
//             previousStock: product.stock,
//             currentStock: product.stock,
//             unitCost: newNetUnitCost,
//             previousWac,
//             currentWac: formatNumberToFixed(newWac, 4),
//             totalValueChange: inventoryVariance,
//             reason: "cost-adjustment",
//             referenceId: invoice._id,
//             referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
//             user: user._id,
//           },
//         ],
//         { session },
//       );

//       // 8. Write the COGS Variance to Ledger
//       if (cogsVariance !== 0) {
//         await FinancialTransaction.create(
//           [
//             {
//               // correct me if i am wrong here, but we are checking if the cogsVariance > 0 becasue if it is that means that the new price is greater than the old price and to the product that are already sold, that means they are sold at a loss, other wise it would be income, right?
//               transactionType: cogsVariance > 0 ? "expense" : "income",
//               amount: Math.abs(cogsVariance),
//               paymentMethod: "supplier_credit_debit_note", // Ensure this exists in your enum! // should we have supplier_credit and supplier_debit as a sperate enum or keep it like that?
//               referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
//               referenceId: invoice._id,
//               description: `Retroactive Cost Variance for sold units of ${product.name}. ${notes || ""}`,
//               recordedBy: user._id,
//             },
//           ],
//           { session },
//         );
//       }

//       // 9. Update the Invoice Item Values
//       item.costPriceBeforeTax = newCostPriceBeforeTax;
//       if (newDiscountPercentage !== undefined)
//         item.discountPercentage = newDiscountPercentage;
//       if (newTaxPercentage !== undefined)
//         item.taxRatePercentage = newTaxPercentage;

//       // Save the new calculated net total
//       item.netLineTotal = formatNumberToFixed(
//         newNetUnitCost * item.receivedQuantity,
//         2,
//       );

//       let calcSubTotal = 0,
//         calcDisTotal = 0,
//         calcTaxTotal = 0,
//         calcGrand = 0;

//       // 10. Recalculate Invoice Grand Total
//       invoice.items.forEach((i) => {
//         const orderedQty = i.orderedQuantity || 0;
//         const itemCostPerUnit = i.costPriceBeforeTax;
//         const itemDiscPerUnit =
//           (itemCostPerUnit * (i.discountPercentage || 0)) / 100;
//         const itemTaxPerUnit =
//           ((itemCostPerUnit - itemDiscPerUnit) * (i.taxRatePercentage || 0)) /
//           100;

//         calcSubTotal += itemCostPerUnit * orderedQty;
//         calcDisTotal += itemDiscPerUnit * orderedQty;
//         calcTaxTotal += itemTaxPerUnit * orderedQty;
//         calcGrand += i.netLineTotal;
//       });
//       invoice.subTotal = formatNumberToFixed(calcSubTotal, 2);
//       invoice.totalDiscount = formatNumberToFixed(calcDisTotal, 2);
//       invoice.totalTax = formatNumberToFixed(calcTaxTotal, 2);
//       invoice.grandTotal = formatNumberToFixed(calcGrand, 2);

//       // 11. Adjust Payment Status
//       if (invoice.amountPaid >= invoice.grandTotal - 0.01) {
//         invoice.paymentStatus = "paid";
//       } else if (invoice.amountPaid > 0) {
//         invoice.paymentStatus = "partially_paid";
//       } else {
//         invoice.paymentStatus = "unpaid";
//       }

//       await invoice.save({ session });

//       return res.status(200).json({
//         message: "Item cost retroactively adjusted successfully",
//         data: {
//           invoice,
//           newWac,
//           cogsVarianceWrittenOff: cogsVariance,
//           updatedPrices: {
//             listPrice: product.listPrice,
//             salePrice: product.salePrice,
//           },
//         },
//       });
//     });
//   },
// );

// export const updateSupplierInvoice = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     const body: UpdateSupplierInvoiceInput = req.body;
//     const { id } = req.params;
//     const user = req.user;

//     if (!id) return next(new AppError("Invaild id", 400));
//     if (!user) {
//       return next(
//         new AppError(
//           "Unauthorized action, Please make sure you are logged in",
//           401,
//         ),
//       );
//     }

//     const session = await mongoose.startSession();
//     session.startTransaction();

//     try {
//       const supplierInvoice =
//         await SupplierInvoice.findById(id).session(session);

//       if (!supplierInvoice)
//         throw new AppError(
//           `Failed to find supplier invoice with the ID: ${id}`,
//           404,
//         );

//       const itemsIds = supplierInvoice.items.map((i) => i.product.toString());
//       const dbProducts = await Product.find({ _id: { $in: itemsIds } }).session(
//         session,
//       );
//       const uniqueIds = new Set(itemsIds);

//       if (dbProducts.length !== itemsIds.length) {
//         throw new AppError("One or more products are not found", 404);
//       }
//       if (uniqueIds.size !== itemsIds.length) {
//         throw new Error("Duplicate products detected");
//       }
//       const productMap = new Map(dbProducts.map((p) => [p._id.toString(), p]));

//       const amountPaid = body.amountPaid || supplierInvoice.amountPaid;
//       const oldShippingAndFees = supplierInvoice.shippingAndFees || 0;
//       const newShippingAndFees = body.shippingAndFees || 0;
//       const deltaShippingAndFees = newShippingAndFees - oldShippingAndFees;
//       const totalUnitsBought = supplierInvoice.items.reduce(
//         (acc, item) => acc + item.quantity,
//         0,
//       );
//       const shippingCostPerUnit =
//         totalUnitsBought > 0 ? deltaShippingAndFees / totalUnitsBought : 0;

//       const currentFulfillmentStatus = supplierInvoice.fulfillmentStatus;
//       const targetFulfillmentStatus =
//         body.fulfillmentStatus || supplierInvoice.fulfillmentStatus;

//       const isAlreadyReturnedOrCanceled =
//         currentFulfillmentStatus === "returned" ||
//         currentFulfillmentStatus === "canceled";
//       const isEnteringReturnedOrCanceled =
//         targetFulfillmentStatus === "returned" ||
//         targetFulfillmentStatus === "canceled";

//       const isStatusChanged =
//         targetFulfillmentStatus !== currentFulfillmentStatus;

//       const isAlreadyReturnedAndEnteingUnreturned =
//         isAlreadyReturnedOrCanceled && !isEnteringReturnedOrCanceled;
//       const isAlreadyUnreturnedAndEnteringReturned =
//         !isAlreadyReturnedOrCanceled && isEnteringReturnedOrCanceled;

//       // Get all the items depending on the new fulfillment status
//       const items = supplierInvoice.items.filter(
//         (item) => item.isReturned !== isEnteringReturnedOrCanceled,
//       );

//       const totalItemQuantity = items.reduce(
//         (acc, item) => (acc += item.quantity),
//         0,
//       );
//       const shippingAndFeePerUnit =
//         totalItemQuantity > 0
//           ? supplierInvoice.shippingAndFees / totalItemQuantity
//           : 0;

//       const updatePayload: Record<string, any> = { ...body };

//       if (isStatusChanged) {
//         if (
//           isAlreadyReturnedAndEnteingUnreturned ||
//           isAlreadyUnreturnedAndEnteringReturned
//         ) {
//           let calcSubTotal = 0,
//             calcTax = 0,
//             calcDiscount = 0,
//             calcGrand = 0;

//           const updatedItems: IInvoiceItem[] = [];
//           const logs: any[] = [];

//           const updatedProducts: UpdateStock[] = [];

//           items.forEach((i) => {
//             const db = productMap.get(i.product.toString());
//             if (!db)
//               throw new AppError(
//                 "One of the bought products doesn't exist",
//                 404,
//               );
//             const itemQty = Number(i.quantity) || 0;
//             const change = isEnteringReturnedOrCanceled
//               ? -i.quantity
//               : i.quantity;
//             const currentStock = db.stock + change;

//             const reason = isEnteringReturnedOrCanceled
//               ? "supplier-return"
//               : "restock";

//             // 1. Push the new logs depending on the new fulfillment status
//             logs.push({
//               product: db._id.toString(),
//               previousStock: db.stock,
//               change,
//               currentStock,
//               user: user._id,
//               referenceId: supplierInvoice._id,
//               reason,
//             });

//             // 2. Push the new updated items
//             updatedItems.push({
//               ...i,
//               isReturned: isEnteringReturnedOrCanceled,
//             });

//             // 3. Calculate the new WAC of each prodcut depending on the new fulfillment status

//             const itemTotalCostBeforeTax = i.costPriceBeforeTax * itemQty;
//             const itemTotalDiscountAmount =
//               (itemTotalCostBeforeTax * (i.discountPercentage || 0)) / 100;
//             const itemTotalTaxAmount =
//               ((itemTotalCostBeforeTax - itemTotalDiscountAmount) *
//                 (i.taxRatePercentage || 0)) /
//               100;
//             const totalLineShippingCost = itemQty * shippingAndFeePerUnit;
//             const totalItemCost =
//               itemTotalCostBeforeTax -
//               itemTotalDiscountAmount +
//               itemTotalTaxAmount +
//               totalLineShippingCost;

//             let finalCalculatedWac = db.weightedAverageCost;
//             if (isEnteringReturnedOrCanceled) {
//               // Reversing/Subtracting inventory value
//               if (currentStock > 0) {
//                 finalCalculatedWac =
//                   (db.weightedAverageCost * db.stock - totalItemCost) /
//                   currentStock;
//               } else {
//                 finalCalculatedWac = 0; // Guard against division by zero if stock hits absolute zero
//               }
//             } else {
//               // Re-adding inventory stock value safely
//               if (currentStock > 0) {
//                 finalCalculatedWac =
//                   (db.weightedAverageCost * db.stock + totalItemCost) /
//                   currentStock;
//               }
//             }

//             // Fallback guard to handle any potential variance anomalies
//             if (finalCalculatedWac < 0 || isNaN(finalCalculatedWac)) {
//               finalCalculatedWac = 0;
//             }
//             updatedProducts.push({
//               id: i.product.toString(),
//               change: change,
//               currentStock: currentStock,
//               newWeightedAverageCost: Number(finalCalculatedWac.toFixed(2)),
//             });
//             // 4. Calculate the new matrics of the supplier invoice based on the fulfillment status
//             const lineGross = i.costPriceBeforeTax * i.quantity;
//             const lineDisc = (lineGross * i.discountPercentage) / 100;
//             const lineTax =
//               ((lineGross - lineDisc) * i.taxRatePercentage) / 100;
//             if (!isEnteringReturnedOrCanceled) {
//               calcSubTotal += lineGross;
//               calcDiscount += lineDisc;
//               calcTax += lineTax;
//               calcGrand += i.netLineTotal;
//             }
//           });

//           // Save logs
//           await StockLogs.create(logs, { ordered: true, session });

//           //  dynamic product updates against the DB
//           await updateProductsStock(updatedProducts, session);

//           // Update the invoice items while keeping their original order
//           updatePayload.items = supplierInvoice.items.map((invoiceItem) => {
//             const oneOfTheUpdatedItems = updatedItems.find(
//               (i) => i.product === invoiceItem.product,
//             );
//             return oneOfTheUpdatedItems ?? invoiceItem;
//           });
//           updatePayload.subTotal = Number(calcSubTotal.toFixed(2));
//           updatePayload.totalDiscount = Number(calcDiscount.toFixed(2));
//           updatePayload.totalTax = Number(calcTax.toFixed(2));
//           updatePayload.grandTotal = Number(calcGrand.toFixed(2));
//         }
//       }

//       // Check if the user updated the shipping and fees cost, if so we need to update the grand total of the invoice and also update the weighted average cost of each product in the invoice.

//       if (
//         deltaShippingAndFees !== 0 &&
//         shippingCostPerUnit > 0 &&
//         isEnteringReturnedOrCanceled === false
//       ) {
//         //! BTW the whole logic won't becasue if the user updated the shipping cost to be wayyyy higher than it used to be that might make the list prices of the related items unprofitable or even losing money. to make it work you have to allow the user to also update the items too along side the supplier invoice to make sure that things acutally match.
//         const productUpdates: any[] = [];
//         const updatedItems: IInvoiceItem[] = [];
//         let calcSubTotal = 0,
//           calcTax = 0,
//           calcDiscount = 0,
//           calcGrand = 0;

//         items.forEach((i) => {
//           const db = productMap.get(i.product.toString());
//           if (!db)
//             throw new AppError("One of the bought products doesn't exist", 404);

//           const itemQty = Number(i.quantity) || 0;

//           const itemTotalCostBeforeTax = i.costPriceBeforeTax * itemQty;
//           const itemTotalDiscountAmount =
//             (itemTotalCostBeforeTax * (i.discountPercentage || 0)) / 100;
//           const itemTotalTaxAmount =
//             ((itemTotalCostBeforeTax - itemTotalDiscountAmount) *
//               (i.taxRatePercentage || 0)) /
//             100;
//           const totalLineShippingCost = itemQty * shippingAndFeePerUnit;
//           const totalQty = itemQty + db.stock;
//           const totalItemCost =
//             itemTotalCostBeforeTax -
//             itemTotalDiscountAmount +
//             itemTotalTaxAmount +
//             totalLineShippingCost;

//           const previousWeightedAverageCost = db.weightedAverageCost;
//           const previousTotalStockValue =
//             previousWeightedAverageCost * db.stock;
//           const wac =
//             totalQty > 0
//               ? (previousTotalStockValue + totalItemCost) / totalQty
//               : 0;

//           const deltaWac = wac - previousWeightedAverageCost;
//           const newWeightedAverageCost = previousWeightedAverageCost + deltaWac;

//           productUpdates.push({
//             updateOne: {
//               filter: { _id: db._id },
//               update: {
//                 $set: {
//                   weightedAverageCost: Number(
//                     newWeightedAverageCost.toFixed(2),
//                   ),
//                 },
//               },
//             },
//           });

//           updatedItems.push({
//             ...i,
//             netLineTotal: totalItemCost,
//           });
//           calcSubTotal += itemTotalCostBeforeTax;
//           calcDiscount += itemTotalDiscountAmount;
//           calcTax += itemTotalTaxAmount;
//           calcGrand += i.netLineTotal;
//         });

//         updatePayload.items = supplierInvoice.items.map((invoiceItem) => {
//           const oneOfTheUpdatedItems = updatedItems.find(
//             (i) => i.product === invoiceItem.product,
//           );
//           return oneOfTheUpdatedItems ?? invoiceItem;
//         });
//         updatePayload.subTotal = Number(calcSubTotal.toFixed(2));
//         updatePayload.totalDiscount = Number(calcDiscount.toFixed(2));
//         updatePayload.totalTax = Number(calcTax.toFixed(2));
//         updatePayload.grandTotal = Number(calcGrand.toFixed(2));
//       }

//       // Update product stocks and log the changes

//       const finalGrandTotal =
//         typeof updatePayload.grandTotal === "number"
//           ? updatePayload.grandTotal
//           : supplierInvoice.grandTotal;

//       const paymentStatus = determinePaymentStatus(
//         finalGrandTotal,
//         amountPaid || 0,
//       );
//       const updatedInvoice = await SupplierInvoice.findByIdAndUpdate(
//         id,
//         {
//           ...updatePayload,
//           paymentStatus,
//           fulfilledAt:
//             isStatusChanged && targetFulfillmentStatus === "received"
//               ? new Date()
//               : null,
//         },
//         {
//           new: true,
//           session,
//         },
//       );
//       await session.commitTransaction();

//       res.status(200).json({
//         message: "success",
//         data: updatedInvoice,
//       });
//     } catch (err) {
//       await session.abortTransaction();
//       next(err);
//     } finally {
//       session.endSession();
//     }
//   },
// );
// export const deleteSupplerInvoice = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     const { id } = req.params;
//     const { shouldRemoveStock } = req.body;
//     const user = req.user;
//     if (!user) {
//       return next(
//         new AppError(
//           "Unauthorized action, Please make sure you are logged in",
//           401,
//         ),
//       );
//     }

//     try {
//       await runTransactionWithRetry(async (session) => {
//         const supplierInvoice =
//           await SupplierInvoice.findById(id).session(session);
//         if (!supplierInvoice)
//           throw new AppError(
//             "Failed to find the supplier invoice you want delete",
//             404,
//           );
//         const isLive = ["received", "partially-received"].includes(
//           supplierInvoice.fulfillmentStatus,
//         );

//         const items = supplierInvoice.items.filter((i) => !i.isReturned);

//         const itemsIds = items.map((i) => i.product.toString());
//         const uniqueIds = new Set(itemsIds);

//         if (uniqueIds.size !== itemsIds.length) {
//           throw new Error("Duplicate products detected");
//         }

//         const totalOrderedQty = items.reduce(
//           (acc, item) => (acc += item.orderedQuantity),
//           0,
//         );

//         const shippingAndFeePerUnit =
//           totalOrderedQty > 0
//             ? supplierInvoice.shippingAndFees / totalOrderedQty
//             : 0;

//         if (isLive && shouldRemoveStock && items.length) {
//           const dbProducts = await Product.find({
//             _id: { $in: itemsIds },
//           }).session(session);

//           if (dbProducts.length !== itemsIds.length)
//             throw new AppError(
//               "One ore more products were not found while trying to delete the supplier invoice",
//               404,
//             );

//           const productMap = new Map(
//             dbProducts.map((p) => [p._id.toString(), p]),
//           );

//           const productStockUpdates: UpdateStock[] = [];
//           const logs: any[] = [];
//           for (let x = 0; x < items.length; x++) {
//             const item = items[x] as IInvoiceItem;
//             const db = productMap.get(item.product.toString());
//             if (!db)
//               throw new AppError(
//                 "One of the bought products doesn't exist",
//                 404,
//               );

//             const lineReceivedQty =  item.receivedQuantity;

//             // Math based on RECEIVED quantity
//             const itemTotalCostBeforeTax =
//               item.costPriceBeforeTax * lineReceivedQty;
//             const itemTotalDiscountAmount =
//               (itemTotalCostBeforeTax * (item.discountPercentage || 0)) / 100;
//             const itemTotalTaxAmount =
//               ((itemTotalCostBeforeTax - itemTotalDiscountAmount) *
//                 (item.taxRatePercentage || 0)) /
//               100;
//             const totalLineShippingCost =
//               lineReceivedQty * shippingAndFeePerUnit;

//             const totalItemCost =
//               itemTotalCostBeforeTax -
//               itemTotalDiscountAmount +
//               itemTotalTaxAmount +
//               totalLineShippingCost;

//             const newStock = db.stock - lineReceivedQty;

//             // FIX: Prevent negative stock entirely
//             if (newStock < 0) {
//               throw new AppError(
//                 `Cannot remove the stock amount from the product pile: Stock for product ${db._id} would become negative. Try to unmark the 'shouldRemoveStock' option or try deleting the item on it's own instead of trying to delete the whole invoice.`,
//                 400,
//               );
//             }

//             let finalCalculatedWac = db.weightedAverageCost;

//             if (newStock !== 0) {
//               finalCalculatedWac =
//                 (db.stock * db.weightedAverageCost - totalItemCost) / newStock;
//             }

//             // Clamp calculation boundary array against breaking below zero
//             if (finalCalculatedWac < 0 || isNaN(finalCalculatedWac))
//               throw new AppError(
//                 `WAC calculation produced an invalid result (${finalCalculatedWac}) for product ${db._id}. This likely indicates a data integrity issue — aborting to protect inventory valuation.`,
//                 500,
//               );

//             productStockUpdates.push({
//               id: db._id.toString(),
//               change: -lineReceivedQty,
//               currentStock: newStock,
//               newWeightedAverageCost: formatNumberToFixed(finalCalculatedWac),
//             });

//             logs.push({
//               product: db._id,
//               previousStock: db.stock,
//               change: -lineReceivedQty,
//               currentStock: newStock,
//               unitCost:
//                 lineReceivedQty > 0
//                   ? Math.abs(totalItemCost / lineReceivedQty)
//                   : 0,
//               previousWac: db.weightedAverageCost,
//               currentWac: formatNumberToFixed(finalCalculatedWac),
//               totalValueChange: -totalItemCost, // do we add the minus here to indicate loss of value?
//               user: user._id,
//               referenceId: supplierInvoice._id,
//               reason: "supplier-delete",
//               isDeleted: true,
//             });
//             db.stock = newStock;
//             db.weightedAverageCost = formatNumberToFixed(finalCalculatedWac);
//           }

//           await StockLogs.create(logs, { ordered: true, session });

//           await updateProductsStock(productStockUpdates, session);
//         }

//         await SupplierInvoice.findByIdAndDelete(id).session(session);
//       });

//       return res.status(200).json({ status: "success", data: null });
//     } catch (err) {
//       return next(err);
//     }
//   },
// );
// export const updateSupplierItem = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     const { id, product } = req.params;
//     const { newRetailPrice, newSalePrice, ...rest } = req.body;

//     const user = req.user;
//     if (!user)
//       return next(new AppError("Unauthorized action, Please log in", 401));

//     try {
//       const finalSupplierInvoice = await runTransactionWithRetry(
//         async (session) => {
//           const supplierInvoice =
//             await SupplierInvoice.findById(id).session(session);
//           if (!supplierInvoice)
//             throw new AppError("Supplier invoice mismatch", 404);

//           const itemBeingUpdated = supplierInvoice.items.find(
//             (i) => i._id.toString() === product,
//           );
//           if (!itemBeingUpdated)
//             throw new AppError("Failed to find item inside invoice", 404);

//           // 1. Capture old state based strictly on RECEIVED values before applying payload
//           const oldOrderedQty = itemBeingUpdated.orderedQuantity || 0;
//           const oldReceivedQty = itemBeingUpdated.receivedQuantity || 0;
//           const oldIsReturned = itemBeingUpdated.isReturned;

//           const activeItemsBefore = supplierInvoice.items.filter(
//             (i) => !i.isReturned,
//           );
//           const totalShippingAndFees = supplierInvoice.shippingAndFees || 0;
//           const oldTotalInvoiceQty = activeItemsBefore.reduce(
//             (acc, item) => acc + (item.orderedQuantity || 0),
//             0,
//           );
//           const oldShippingPerUnit =
//             oldTotalInvoiceQty > 0
//               ? totalShippingAndFees / oldTotalInvoiceQty
//               : 0;

//           // Calculate the exact financial value this line previously contributed to inventory
//           const oldCostPerUnit = itemBeingUpdated.costPriceBeforeTax;
//           const oldDiscPerUnit =
//             (oldCostPerUnit * (itemBeingUpdated.discountPercentage || 0)) / 100;
//           const oldTaxPerUnit =
//             ((oldCostPerUnit - oldDiscPerUnit) *
//               (itemBeingUpdated.taxRatePercentage || 0)) /
//             100;
//           const oldLineNetPerUnit =
//             oldCostPerUnit -
//             oldDiscPerUnit +
//             oldTaxPerUnit +
//             oldShippingPerUnit;

//           const oldLineReceivedTotal = oldIsReturned
//             ? 0
//             : oldLineNetPerUnit * oldReceivedQty;

//           // 2. Apply updates
//           if (typeof rest.isReturned === "boolean")
//             itemBeingUpdated.isReturned = rest.isReturned;
//           if (typeof rest.orderedQuantity === "number")
//             itemBeingUpdated.orderedQuantity = rest.orderedQuantity;
//           if (typeof rest.receivedQuantity === "number")
//             itemBeingUpdated.receivedQuantity = rest.receivedQuantity;
//           if (typeof rest.costPriceBeforeTax === "number")
//             itemBeingUpdated.costPriceBeforeTax = rest.costPriceBeforeTax;
//           if (typeof rest.discountPercentage === "number")
//             itemBeingUpdated.discountPercentage = rest.discountPercentage;
//           if (typeof rest.taxRatePercentage === "number")
//             itemBeingUpdated.taxRatePercentage = rest.taxRatePercentage;
//           if (
//             typeof rest.expiresAt === "string" ||
//             rest.expiresAt instanceof Date
//           )
//             itemBeingUpdated.expiresAt = new Date(rest.expiresAt);
//           if (typeof rest.note === "string") itemBeingUpdated.note = rest.note;

//           // 3. Determine Stock Deltas based purely on RECEIVED limits
//           const effectiveOldReceivedQty = oldIsReturned ? 0 : oldReceivedQty;
//           const effectiveNewReceivedQty = itemBeingUpdated.isReturned
//             ? 0
//             : itemBeingUpdated.receivedQuantity || 0;
//           const changeInStock =
//             effectiveNewReceivedQty - effectiveOldReceivedQty;

//           let stockReason: StockChangeReason = "cost-adjustment";
//           if (changeInStock > 0) stockReason = "supplier-restock";
//           if (changeInStock < 0) stockReason = "supplier-return";

//           // 4. Setup product cache & global shipping recalculations
//           const productIds = Array.from(
//             new Set(supplierInvoice.items.map((i) => i.product.toString())),
//           );
//           const dbProducts = await Product.find({
//             _id: { $in: productIds },
//           }).session(session);
//           if (dbProducts.length !== productIds.length) {
//             throw new AppError(
//               "Associated catalog metrics are missing or mismatched",
//               404,
//             );
//           }

//           const productMap = new Map(
//             dbProducts.map((p) => [p._id.toString(), p]),
//           );
//           const dbProduct = productMap.get(itemBeingUpdated.product.toString());
//           if (!dbProduct)
//             throw new AppError("Database master catalog asset dropped", 404);
//           // The active items after is now different than th activeItemsBefore, because we mutated the itemBeingUpdated object right?
//           const activeItemsAfter = supplierInvoice.items.filter(
//             (i) => !i.isReturned,
//           );
//           const newTotalInvoiceQty = activeItemsAfter.reduce(
//             (acc, item) => acc + (item.orderedQuantity || 0),
//             0,
//           );
//           const newShippingPerUnit =
//             newTotalInvoiceQty > 0
//               ? totalShippingAndFees / newTotalInvoiceQty
//               : 0;
//           const deltaShippingPerUnit = newShippingPerUnit - oldShippingPerUnit;

//           const isTouched = await isStockTouched({
//             productId: itemBeingUpdated.product.toString(),
//             date: itemBeingUpdated.createdAt,
//           });

//           const productsUpdate: any[] = [];
//           const stockLogs: any[] = [];
//           let calcSubTotal = 0,
//             calcDiscount = 0,
//             calcTax = 0,
//             calcGrand = 0;

//           // 5. Loop Map Calculations
//           const finalItems = supplierInvoice.items.map((i) => {
//             const isSameItemBeingUpdated = i._id.toString() === product;

//             // If it's returned and NOT the item we are updating, skip it entirely
//             if (i.isReturned && !isSameItemBeingUpdated) return i;

//             const dbP = productMap.get(i.product.toString());
//             if (!dbP)
//               throw new AppError(
//                 "One of the bought products doesn't exist",
//                 404,
//               );

//             const itemOrderedQty = Number(i.orderedQuantity) || 0;
//             const itemReceivedQty = i.isReturned
//               ? 0
//               : Number(i.receivedQuantity) || 0;

//             const itemCostPerUnit = i.costPriceBeforeTax;
//             const itemDiscPerUnit =
//               (itemCostPerUnit * (i.discountPercentage || 0)) / 100;
//             const itemTaxPerUnit =
//               ((itemCostPerUnit - itemDiscPerUnit) *
//                 (i.taxRatePercentage || 0)) /
//               100;
//             const lineNetPerUnit =
//               itemCostPerUnit -
//               itemDiscPerUnit +
//               itemTaxPerUnit +
//               newShippingPerUnit;

//             i.netLineTotal = formatNumberToFixed(
//               lineNetPerUnit * itemOrderedQty,
//               2,
//             );
//             const newLineReceivedTotal = lineNetPerUnit * itemReceivedQty;

//             // Only aggregate financial totals for active items
//             if (!i.isReturned) {
//               calcSubTotal += itemCostPerUnit * itemOrderedQty;
//               calcDiscount += itemDiscPerUnit * itemOrderedQty;
//               calcTax += itemTaxPerUnit * itemOrderedQty;
//               calcGrand += i.netLineTotal;
//             }

//             // --- WAC & Stock Math ---
//             let updatedWac = dbP.weightedAverageCost;
//             const finalStockPool = isSameItemBeingUpdated
//               ? dbP.stock + changeInStock
//               : dbP.stock;

//             if (finalStockPool < 0) {
//               throw new AppError(
//                 `Cannot process update: Stock for product ${dbP._id} would become negative.`,
//                 400,
//               );
//             }

//             if (isSameItemBeingUpdated) {
//               // The Value Delta handles increases, decreases, and price changes automatically
//               if (!isTouched) {
//                 // i know we shouldn't allow the editing of the received quantity if it is touched, but the same thign stand if the admin just want to update some of the cost/discount/tax percentage ?
//                 const receivedValueDelta =
//                   newLineReceivedTotal - oldLineReceivedTotal;

//                 updatedWac =
//                   finalStockPool > 0 && !isTouched
//                     ? (dbP.weightedAverageCost * dbP.stock +
//                         receivedValueDelta) /
//                       finalStockPool
//                     : dbP.weightedAverageCost; // NEVER set to 0

//                 if (changeInStock !== 0 || receivedValueDelta !== 0) {
//                   changeInStock < 0 && isTouched
//                     ? null
//                     : stockLogs.push({
//                         product: dbProduct._id,
//                         change: changeInStock,
//                         previousStock: dbP.stock,
//                         currentStock: finalStockPool,
//                         unitCost:
//                           effectiveNewReceivedQty > 0
//                             ? formatNumberToFixed(
//                                 newLineReceivedTotal / effectiveNewReceivedQty,
//                                 2,
//                               )
//                             : 0,
//                         previousWac: dbProduct.weightedAverageCost,
//                         currentWac: formatNumberToFixed(updatedWac),
//                         totalValueChange: formatNumberToFixed(
//                           receivedValueDelta,
//                           2,
//                         ),
//                         reason:
//                           changeInStock === 0 ? "cost-adjustment" : stockReason,
//                         referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
//                         referenceId: supplierInvoice._id,
//                         user: user._id,
//                       });
//                 }
//               }
//             } else if (dbP.stock > 0 && deltaShippingPerUnit !== 0) {
//               // Non-target items only shift WAC if the global shipping cost shifted
//               const nonTargetShippingAdjustment =
//                 itemReceivedQty * deltaShippingPerUnit;
//               updatedWac =
//                 (dbP.weightedAverageCost * dbP.stock +
//                   nonTargetShippingAdjustment) /
//                 finalStockPool;

//               stockLogs.push({
//                 product: dbP._id,
//                 unitCost: 0, // 0 because no new units were actually moved
//                 previousWac: dbP.weightedAverageCost,
//                 currentWac: formatNumberToFixed(updatedWac, 4),
//                 totalValueChange: formatNumberToFixed(
//                   nonTargetShippingAdjustment,
//                   2,
//                 ),
//                 change: 0, // No physical movement
//                 previousStock: dbP.stock,
//                 currentStock: dbP.stock,
//                 reason: "cost-adjustment", // Indicates a financial shift, not a physical one
//                 user: user._id,
//                 referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
//                 referenceId: supplierInvoice._id,
//               });
//             }

//             if (updatedWac < 0 || isNaN(updatedWac)) {
//               throw new AppError(
//                 `WAC calculation produced an invalid result (${updatedWac}) for product ${dbP._id}. Aborting to protect inventory valuation.`,
//                 500,
//               );
//             }

//             // Update memory map for duplicates
//             dbP.stock = finalStockPool;
//             dbP.weightedAverageCost = formatNumberToFixed(updatedWac);
//             dbP.isAvailable = finalStockPool > 0;

//             const setPayload: Record<string, any> = {
//               stock: dbP.stock,
//               weightedAverageCost: dbP.weightedAverageCost,
//               isAvailable: dbP.isAvailable,
//             };

//             if (isSameItemBeingUpdated) {
//               if (newRetailPrice) {
//                 dbP.listPrice = newRetailPrice;
//                 setPayload.listPrice = newRetailPrice;
//               }
//               if (newSalePrice) {
//                 dbP.salePrice = newSalePrice;
//                 setPayload.salePrice = newSalePrice;
//               }
//             }

//             productsUpdate.push({
//               updateOne: {
//                 filter: { _id: dbP._id },
//                 update: { $set: setPayload },
//               },
//             });

//             return i;
//           });

//           if (productsUpdate.length > 0) {
//             await Product.bulkWrite(productsUpdate, { session, ordered: true });
//           }

//           if (stockLogs.length > 0) {
//             await StockLogs.create(stockLogs, { session, ordered: true });
//           }

//           supplierInvoice.fulfillmentStatus =
//             determineSupplierInvoiceFulfillmentStatus(finalItems);
//           if (supplierInvoice.fulfillmentStatus === "received") {
//             supplierInvoice.fulfilledAt = new Date();
//           } else {
//             supplierInvoice.fulfilledAt = undefined;
//           }

//           supplierInvoice.items = finalItems;
//           supplierInvoice.subTotal = formatNumberToFixed(calcSubTotal, 2);
//           supplierInvoice.totalDiscount = formatNumberToFixed(calcDiscount, 2);
//           supplierInvoice.totalTax = formatNumberToFixed(calcTax, 2);
//           supplierInvoice.grandTotal = formatNumberToFixed(calcGrand, 2);

//           supplierInvoice.paymentStatus = determinePaymentStatus(
//             supplierInvoice.amountPaid,
//             supplierInvoice.grandTotal,
//           );

//           const finalSupplierInvoice = await supplierInvoice.save({ session });
//           return finalSupplierInvoice;
//         },
//       );

//       return res.status(200).json({
//         message: "success",
//         data: finalSupplierInvoice,
//       });
//     } catch (err) {
//       return next(err);
//     }
//   },
// );
// export const updateSupplierItem = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     const { id, prodcut } = req.params; // id = invoiceId, prodcut = target product
//     const {
//       newRetailPrice,
//       newSalePrice,
//       ...rest
//     }: UpdateSupplierInvoiceItemInput = req.body;

//     const user = req.user;
//     if (!user)
//       return next(new AppError("Unauthorized action, Please log in", 401));

//     const session = await mongoose.startSession();
//     session.startTransaction();
//     try {
//       const supplierInvoice =
//         await SupplierInvoice.findById(id).session(session);
//       if (!supplierInvoice)
//         throw new AppError("Supplier invoice mismatch", 404);

//       // 1. Locate the row targeted for adjustments safely without mutating array references
//       const itemBeingUpdated = supplierInvoice.items.find(
//         (i) => i.product.toString() === prodcutId,
//       );
//       if (!itemBeingUpdated)
//         throw new AppError("Failed to find item inside invoice", 404);

//       // Capture operational parameters before modification
//       const oldQty = itemBeingUpdated.quantity;
//       const oldIsReturned = itemBeingUpdated.isReturned;
//       const oldNetLineTotal = itemBeingUpdated.netLineTotal || 0;

//       // 2. Map payload parameters cleanly using strict type verification guards
//       if (typeof rest.isReturned === "boolean")
//         itemBeingUpdated.isReturned = rest.isReturned;
//       if (typeof rest.quantity === "number")
//         itemBeingUpdated.quantity = rest.quantity;
//       if (typeof rest.costPriceBeforeTax === "number")
//         itemBeingUpdated.costPriceBeforeTax = rest.costPriceBeforeTax;
//       if (typeof rest.discountPercentage === "number")
//         itemBeingUpdated.discountPercentage = rest.discountPercentage;
//       if (typeof rest.taxRatePercentage === "number")
//         itemBeingUpdated.taxRatePercentage = rest.taxRatePercentage;

//       // Determine stock movement deltas
//       let changeInStock = 0;
//       let stockReason = "restock";

//       if (oldIsReturned && !itemBeingUpdated.isReturned) {
//         changeInStock = itemBeingUpdated.quantity;
//       } else if (!oldIsReturned && itemBeingUpdated.isReturned) {
//         changeInStock = -oldQty;
//         stockReason = "supplier-return";
//       } else if (!itemBeingUpdated.isReturned) {
//         changeInStock = itemBeingUpdated.quantity - oldQty;
//         if (changeInStock < 0) stockReason = "supplier-return";
//       }

//       // 3. Setup product catalog cache boundaries
//       const activeItemsBefore = supplierInvoice.items.filter(
//         (i) => !i.isReturned,
//       );
//       const productIds = Array.from(
//         new Set(supplierInvoice.items.map((i) => i.product.toString())),
//       );

//       const dbProducts = await Product.find({
//         _id: { $in: productIds },
//       }).session(session);
//       if (dbProducts.length !== productIds.length) {
//         throw new AppError(
//           "Associated catalog metrics are missing or mismatched",
//           404,
//         );
//       }
//       const productMap = new Map(dbProducts.map((p) => [p._id.toString(), p]));

//       const dbProduct = productMap.get(itemBeingUpdated.product.toString());
//       if (!dbProduct)
//         throw new AppError("Database master catalog asset dropped", 404);

//       // 4. Calculate Shipping Allocations Across Global Matrix
//       const totalShippingAndFees = supplierInvoice.shippingAndFees || 0;
//       const oldTotalInvoiceQty = activeItemsBefore.reduce(
//         (acc, item) => acc + item.quantity,
//         0,
//       );
//       const oldShippingPerUnit =
//         oldTotalInvoiceQty > 0 ? totalShippingAndFees / oldTotalInvoiceQty : 0;

//       const activeItemsAfter = supplierInvoice.items.filter(
//         (i) => !i.isReturned,
//       );
//       const newTotalInvoiceQty = activeItemsAfter.reduce(
//         (acc, item) => acc + item.quantity,
//         0,
//       );
//       const newShippingPerUnit =
//         newTotalInvoiceQty > 0 ? totalShippingAndFees / newTotalInvoiceQty : 0;
//       const deltaShippingPerUnit = newShippingPerUnit - oldShippingPerUnit;

//       const productsUpdate: any[] = [];
//       let calcSubTotal = 0,
//         calcDiscount = 0,
//         calcTax = 0,
//         calcGrand = 0;

//       // 5. Apply Single Loop Row Map Calculations
//       const finalItems = supplierInvoice.items.map((i) => {
//         if (i.isReturned) return i;

//         const dbP = productMap.get(i.product.toString());
//         if (!dbP)
//           throw new AppError("One of the bought products doesn't exist", 404);

//         const isSameItemBeingUpdated =
//           i.product.toString() === itemBeingUpdated.product.toString();
//         const itemQty = Number(i.quantity) || 0;

//         const lineGross = i.costPriceBeforeTax * itemQty;
//         const lineDisc = (lineGross * (i.discountPercentage || 0)) / 100;
//         const lineTax =
//           ((lineGross - lineDisc) * (i.taxRatePercentage || 0)) / 100;
//         const lineShipping = itemQty * newShippingPerUnit;

//         const currentItemNetLineTotal =
//           lineGross - lineDisc + lineTax + lineShipping;

//         // Retain original net total value state for the calculation engine update step
//         const localItemDeltaNetLineTotal =
//           currentItemNetLineTotal -
//           (isSameItemBeingUpdated ? oldNetLineTotal : i.netLineTotal || 0);
//         i.netLineTotal = Number(currentItemNetLineTotal.toFixed(2));

//         calcSubTotal += lineGross;
//         calcDiscount += lineDisc;
//         calcTax += lineTax;
//         calcGrand += i.netLineTotal;

//         // WAC Calculation Logic Rules Engine
//         let updatedWac = dbP.weightedAverageCost;
//         const finalStockPool =
//           dbP.stock + (isSameItemBeingUpdated ? changeInStock : 0);

//         if (isSameItemBeingUpdated) {
//           if (changeInStock > 0) {
//             const addedStockValue = (i.netLineTotal / itemQty) * changeInStock;
//             updatedWac =
//               finalStockPool > 0
//                 ? (dbP.weightedAverageCost * dbP.stock + addedStockValue) /
//                   finalStockPool
//                 : 0;
//           } else if (changeInStock < 0) {
//             updatedWac =
//               finalStockPool > 0
//                 ? (dbP.weightedAverageCost * dbP.stock - oldNetLineTotal) /
//                   finalStockPool
//                 : dbP.weightedAverageCost; // why are we setting it to the old WAC?  and above we are setting it to 0 if the change is stock is positive?
//           } else {
//             if (dbP.stock > 0) {
//               updatedWac =
//                 (dbP.weightedAverageCost * dbP.stock +
//                   localItemDeltaNetLineTotal) /
//                 dbP.stock;
//             }
//           }
//         } else {
//           // Adjust non-updated active items for global shipping changes
//           if (dbP.stock > 0 && deltaShippingPerUnit !== 0) {
//             const nonTargetShippingAdjustment = itemQty * deltaShippingPerUnit;
//             updatedWac =
//               (dbP.weightedAverageCost * dbP.stock +
//                 nonTargetShippingAdjustment) /
//               dbP.stock;
//           }
//         }

//         if (updatedWac < 0 || isNaN(updatedWac)) updatedWac = 0;

//         // Build Product Updates With Correct Sibling Operators Block Formats
//         const setPayload: Record<string, any> = {
//           weightedAverageCost: Number(updatedWac.toFixed(2)),
//           isAvailable: finalStockPool > 0,
//         };

//         if (isSameItemBeingUpdated) {
//           if (newRetailPrice) setPayload.listPrice = newRetailPrice;
//           if (newSalePrice) setPayload.salePrice = newSalePrice;

//           productsUpdate.push({
//             updateOne: {
//               filter: { _id: dbP._id },
//               update: {
//                 $inc: { stock: changeInStock },
//                 $set: setPayload,
//               },
//             },
//           });
//         } else if (deltaShippingPerUnit !== 0) {
//           productsUpdate.push({
//             updateOne: {
//               filter: { _id: dbP._id },
//               update: { $set: setPayload },
//             },
//           });
//         }

//         return i;
//       });

//       // 6. Bulk write down changes to database
//       if (productsUpdate.length > 0) {
//         await Product.bulkWrite(productsUpdate, { session, ordered: true });
//       }

//       if (changeInStock !== 0) {
//         await StockLogs.create(
//           [
//             {
//               product: dbProduct._id,
//               change: changeInStock,
//               previousStock: dbProduct.stock,
//               currentStock: dbProduct.stock + changeInStock,
//               reason: stockReason,
//               referenceId: supplierInvoice._id,
//               user: user._id,
//             },
//           ],
//           { session, ordered: true },
//         );
//       }

//       // 7. Save calculated invoice fields (FIXED: Overwrote += with direct assignments)
//       supplierInvoice.items = finalItems;
//       supplierInvoice.subTotal = Number(calcSubTotal.toFixed(2));
//       supplierInvoice.totalDiscount = Number(calcDiscount.toFixed(2));
//       supplierInvoice.totalTax = Number(calcTax.toFixed(2));
//       supplierInvoice.grandTotal = Number(calcGrand.toFixed(2));

//       supplierInvoice.paymentStatus = determinePaymentStatus(
//         supplierInvoice.grandTotal,
//         supplierInvoice.amountPaid,
//       );

//       const finalSupplierInvoice = await supplierInvoice.save({ session });
//       await session.commitTransaction();

//       return res.status(200).json({
//         message: "success",
//         data: finalSupplierInvoice,
//       });
//     } catch (err) {
//       await session.abortTransaction();
//       return next(err);
//     } finally {
//       session.endSession();
//     }
//   },
// );
// export const addBoughtItem = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     const { id } = req.params;
//     const {
//       newRetailPrice,
//       newSalePrice,
//       ...rest
//     }: AddSupplierInvoiceItemInput = req.body;

//     const user = req.user;
//     if (!user)
//       return next(new AppError("Unauthorized execution contextual block", 401));

//     const session = await mongoose.startSession();
//     session.startTransaction();
//     try {
//       const supplierInvoice =
//         await SupplierInvoice.findById(id).session(session);
//       if (!supplierInvoice)
//         throw new AppError("Supplier invoice sheet mismatch", 404);

//       // if the same items do exist inside the supplier invoice but they are returned you can still add the item into the invoice. BUT you have to add a feature on the 'updateSupplierItem' controller as to when the user clicked to unreturned the same item it should add the 2 in one entry.
//       const items = supplierInvoice.items.filter((i) => !i.isReturned);
//       // Check if the product is already exists inside the supplier invoice, if so the admin should have used the updateSupplierItem instead of trying to froce add and item.
// const newProductId = rest.product.toString();
//       if (items.some((i) => i.product.toString() === rest.product)) {
//         throw new AppError(
//           "You can't re-add an item that exists in the supplier invoce, instead you should update the supplier invoice item itself",
//           400,
//         );
//       }
// // 2. Fetch all products on the invoice + the new product to update their WAC adjustments
//       const allProductIds = Array.from(new Set([
//         ...supplierInvoice.items.map((i) => i.product.toString()),
//         newProductId
//       ]));

//       const dbProducts = await Product.find({ _id: { $in: allProductIds } }).session(session);
//       const productMap = new Map(dbProducts.map((p) => [p._id.toString(), p]));

//       const targetNewProduct = productMap.get(newProductId);
//       if (!targetNewProduct) throw new AppError("Target inventory catalog index missing", 404);
//  ;

//       const totalUnitsBought = items.reduce(
//         (acc, item) => acc + item.quantity,
//         0,
//       );
//       const itemQty = Number(rest.quantity) || 0;
//       const totalQty = itemQty + totalUnitsBought;
//       const newShippingCostPerUnit =
//         totalQty > 0 ? supplierInvoice.shippingAndFees / totalQty : 0;

//       const totalQuantityOfProduct = targetNewProduct.stock + itemQty;
//       const totalItemGrossPrice = rest.costPriceBeforeTax * rest.quantity;

//       const totalItemDiscountPrice =
//         (totalItemGrossPrice * (rest.discountPercentage || 0)) / 100;

//       const totalItemTaxAmount =
//         ((totalItemGrossPrice - totalItemDiscountPrice) *
//           (rest.taxRatePercentage || 0)) /
//         100;

//       const itemGrandTotal =
//         totalItemGrossPrice - totalItemDiscountPrice + totalItemTaxAmount;
//       const netLineTotal = itemGrandTotal + itemQty * newShippingCostPerUnit;

//       const newWac =
//         totalQuantityOfProduct > 0
//           ? (targetNewProduct.weightedAverageCost * targetNewProduct.stock + netLineTotal) /
//             totalQuantityOfProduct
//           : 0;

//       const updatedData: Record<string, any> = {
//         stock: targetNewProduct.stock + rest.quantity,
//         weightedAverageCost: newWac,
//       };

//       if (newRetailPrice) updatedData.listPrice = newRetailPrice;
//       if (newSalePrice) updatedData.salePrice = newSalePrice;

//       await Product.findByIdAndUpdate(targetNewProduct._id, updatedData).session(
//         session,
//       );

//       await StockLogs.create(
//         [
//           {
//             product: targetNewProduct._id,
//             change: rest.quantity,
//             previousStock: targetNewProduct.stock,
//             currentStock: targetNewProduct.stock + rest.quantity,
//             reason: "restock",
//             user: user._id,
//           },
//         ],
//         { session, ordered: true },
//       );

//       const finalSupplierInvoiceItems = supplierInvoice.items.map((item) => {
//         const isReturned = item.isReturned;

//         const qty = Number(item.quantity) || 0;
//         const totalCostBeforeTax = item.costPriceBeforeTax * qty;
//         const totalDiscountPrice =
//           (totalCostBeforeTax * (item.discountPercentage || 0)) / 100;
//         const costPrice = totalCostBeforeTax - totalDiscountPrice;
//         const totalTaxAmount =
//           (costPrice * (item.taxRatePercentage || 0)) / 100;
//         const netLineShipping = newShippingCostPerUnit * qty;
//         const netLineTotal = costPrice + totalTaxAmount + netLineShipping;

//         return isReturned ? item : { ...item, netLineTotal };
//       });

//       supplierInvoice.items = [
//         ...finalSupplierInvoiceItems,
//         {
//           ...rest,
//           product: targetNewProduct._id,
//           netLineTotal,
//         },
//       ];
//       supplierInvoice.subTotal += Number(netLineTotal.toFixed(2));
//       supplierInvoice.totalDiscount += Number(
//         totalItemDiscountPrice.toFixed(2),
//       );
//       supplierInvoice.totalTax += Number(totalItemTaxAmount.toFixed(2));
//       supplierInvoice.grandTotal += Number(itemGrandTotal.toFixed(2));
//       const updatedSupplierInvoice = await supplierInvoice.save({ session });

//       await session.commitTransaction();
//       res.status(200).json({
//         message: "success",
//         data: updatedSupplierInvoice,
//       });
//     } catch (err) {
//       await session.abortTransaction();
//       return next(err);
//     } finally {
//       session.endSession();
//     }
//   },
// );

// export const updateSupplierItem = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     const { id, prodcutId } = req.params;
//     const {
//       newRetailPrice,
//       newSalePrice,
//       ...rest
//     }: UpdateSupplierInvoiceItemInput = req.body;

//     const user = req.user;
//     if (!user) {
//       return next(
//         new AppError(
//           "Unauthorized action, Please make sure you are logged in",
//           401,
//         ),
//       );
//     }
//     const session = await mongoose.startSession();
//     session.startTransaction();
//     try {
//       const supplierInvoice =
//         await SupplierInvoice.findById(id).session(session);
//       if (!supplierInvoice)
//         throw new AppError(
//           "Target base document reference assignment down",
//           404,
//         );

//       const itemBeingUpdated = supplierInvoice.items.find(
//         (i) => i.product.toString() === prodcutId,
//       );
//       if (!itemBeingUpdated)
//         throw new AppError(
//           "Failed to find the related item you are looking to update inside the supplier invoice",
//           404,
//         );

//       const activeItems = supplierInvoice.items.filter((i) => !i.isReturned);

//       const productIds = Array.from(
//         new Set(activeItems.map((i) => i.product.toString())),
//       );

//       if (activeItems.length !== productIds.length)
//         throw new AppError(
//           "Either you added duplicates of the same product in the main supplier invoice, or one or more product don't exist anymore",
//           404,
//         );

//       const dbProducts = await Product.find({
//         _id: { $in: productIds },
//       }).session(session);
//       if (!dbProducts)
//         throw new AppError(
//           "Failed to grab the associated products for the supplier invoce",
//           400,
//         );

//       if (!dbProducts)
//         throw new AppError("Database master catalogue asset dropped", 404);

//       const productMap = new Map(dbProducts.map((p) => [p._id.toString(), p]));

//       const dbProduct = productMap.get(itemBeingUpdated.product.toString());

//       if (!dbProduct)
//         throw new AppError(
//           "Failed to find the related product you are looking to update inside the product catalog",
//           404,
//         );

//       // Old item values

//       const finalIsReturned =
//         typeof rest.isReturned === "boolean"
//           ? rest.isReturned
//           : itemBeingUpdated.isReturned;

//       const finalCostBeforeTax =
//         typeof rest.costPriceBeforeTax === "number"
//           ? rest.costPriceBeforeTax
//           : itemBeingUpdated.costPriceBeforeTax;

//       const finalDiscountPercentage =
//         typeof rest.discountPercentage === "number"
//           ? rest.discountPercentage
//           : itemBeingUpdated.discountPercentage;

//       const finalTaxRatePercentage =
//         typeof rest.taxRatePercentage === "number"
//           ? rest.taxRatePercentage
//           : itemBeingUpdated.taxRatePercentage;

//       const finalQuantity =
//         typeof rest.quantity === "number"
//           ? rest.quantity
//           : itemBeingUpdated.quantity;

//       const oldTotalGrossPrice = itemBeingUpdated.isReturned
//         ? 0
//         : itemBeingUpdated.costPriceBeforeTax * itemBeingUpdated.quantity;
//       const oldTotalDiscountPrice = itemBeingUpdated.isReturned
//         ? 0
//         : (oldTotalGrossPrice * itemBeingUpdated.discountPercentage) / 100;
//       const oldTotalTaxAmount = itemBeingUpdated.isReturned
//         ? 0
//         : ((oldTotalGrossPrice - oldTotalDiscountPrice) *
//             itemBeingUpdated.taxRatePercentage) /
//           100;
//       const oldGrandTotal =
//         oldTotalGrossPrice - oldTotalDiscountPrice + oldTotalTaxAmount;

//       // New itemBeingUpdated values

//       const newTotalGrossPrice = finalIsReturned
//         ? 0
//         : finalCostBeforeTax * finalQuantity;
//       const newTotalDiscountPrice = finalIsReturned
//         ? 0
//         : (newTotalGrossPrice * finalDiscountPercentage) / 100;
//       const newTotalTaxAmount = finalIsReturned
//         ? 0
//         : ((newTotalGrossPrice - newTotalDiscountPrice) *
//             finalTaxRatePercentage) /
//           100;

//       const isReturnedAndEnteringNotReturned =
//         finalIsReturned === false && itemBeingUpdated.isReturned === true;
//       const newGrandTotal =
//         newTotalGrossPrice - newTotalDiscountPrice + newTotalTaxAmount;

//       const changeInStock = finalQuantity - itemBeingUpdated.quantity;

//       const deltaGrossPrice = newTotalGrossPrice - oldTotalGrossPrice;

//       const deltaDiscount = newTotalDiscountPrice - oldTotalDiscountPrice;

//       const deltaGrandTotal = newGrandTotal - oldGrandTotal;

//       const oldTotalInvoiceQty = activeItems.reduce(
//         (acc, item) => (acc += item.quantity),
//         0,
//       );
//       const newTotalInvoiceQty = oldTotalInvoiceQty + changeInStock;
//       const oldShippingPerUnit =
//         oldTotalInvoiceQty > 0
//           ? supplierInvoice.shippingAndFees / oldTotalInvoiceQty
//           : 0;
//       const newShippingPerUnit =
//         newTotalInvoiceQty > 0
//           ? supplierInvoice.shippingAndFees / newTotalInvoiceQty
//           : 0;
//       const deltaShippingPerUnit = newShippingPerUnit - oldShippingPerUnit;

//       const workingItems = supplierInvoice.items;

//       workingItems.push(itemBeingUpdated);

//       const productsUpdate: any[] = [];

//       let calcSubTotal = 0,
//         calcDiscount = 0,
//         calcTax = 0,
//         calcGrand = 0;
//       const finalItems = workingItems.map((i) => {
//         if (i.isReturned) return i;
//         const dbP = productMap.get(i.product.toString());
//         if (!dbP) throw new Error("One of the bought products doesn't exist");

//         const isSameItemBeingUpdated =
//           i.product.toString() === itemBeingUpdated.product.toString();

//         const itemQty = Number(i.quantity) || 0;
//         const lineGross = i.costPriceBeforeTax * itemQty;
//         const lineDisc = (lineGross * (i.discountPercentage || 0)) / 100;
//         const lineTax =
//           ((lineGross - lineDisc) * (i.taxRatePercentage || 0)) / 100;
//         const lineShipping = itemQty * newShippingPerUnit;
//         const netLineTotal = lineGross - lineDisc + lineTax + lineShipping;
//         // This will be used to calculate the delta of the net line total for the item being updated, so we can adjust the grand total of the supplier invoice accordingly.
//         const deltaNetLineTotal = netLineTotal - i.netLineTotal;
//         i.netLineTotal = Number(netLineTotal.toFixed(2)) || 0;

//         let updatedWac = dbP.weightedAverageCost;
//         const totalQty = isSameItemBeingUpdated
//           ? dbP.stock + changeInStock
//           : dbP.stock;

//         // The only time we need to update the weighted average cost is when there is a change in stock and the shipping per unit has changed, otherwise we don't need to update the weighted average cost for the whole supplier invoice products and you just need to update WAC for the product reltated to the item being updated.

//         if (totalQty > 0) {
//           if (isSameItemBeingUpdated) {
//             updatedWac =
//               (dbP.weightedAverageCost * dbP.stock + deltaNetLineTotal) /
//               totalQty;
//           } else {
//             updatedWac =
//               (dbP.weightedAverageCost * dbP.stock +
//                 deltaShippingPerUnit * itemQty) /
//               totalQty;
//           }
//         } else {
//           // Should we set the weighted average cost to zero if the stock is zero? This might be a business decision, but for now, let's set it to zero to avoid negative or NaN values.
//           updatedWac = 0;
//         }

//         if (updatedWac < 0 || isNaN(updatedWac)) updatedWac = 0;
//         if (
//           changeInStock &&
//           deltaShippingPerUnit !== 0 &&
//           !isSameItemBeingUpdated
//         ) {
//           productsUpdate.push({
//             updateOne: {
//               filter: { _id: dbP._id },
//               update: {
//                 $set: {
//                   weightedAverageCost: Number(updatedWac.toFixed(2)),
//                   isAvailable: totalQty > 0,
//                 },
//               },
//             },
//           });
//         } else if (isSameItemBeingUpdated) {
//           productsUpdate.push({
//             updateOne: {
//               filter: { _id: dbP._id },
//               update: {
//                              $inc: { stock: changeInStock },
//                 $set: {

//                   weightedAverageCost: Number(updatedWac.toFixed(2)),
//                   isAvailable: totalQty > 0,
//                 },
//               },
//             },
//           });
//         }

//         calcSubTotal += lineGross;
//         calcDiscount += lineDisc;
//         calcTax += lineTax;
//         calcGrand += i.netLineTotal;

//         return i;
//       });

//       await Product.bulkWrite(productsUpdate, { session, ordered: true });

//       if (changeInStock !== 0) {
//         await StockLogs.create(
//           [
//             {
//               product: dbProduct._id,
//               change: changeInStock,
//               previousStock: dbProduct.stock,
//               currentStock: dbProduct.stock + changeInStock,
//               reason: finalIsReturned ? "supplier-return" : "restock",
//               referenceId: supplierInvoice._id,
//               user: user._id,
//             },
//           ],
//           { session, ordered: true },
//         );
//       }

//       supplierInvoice.items = finalItems;
//       supplierInvoice.subTotal = Number(calcSubTotal.toFixed(2));
//       supplierInvoice.totalDiscount = Number(calcDiscount.toFixed(2));
//       supplierInvoice.grandTotal = Number(calcGrand.toFixed(2));
//       const finalSupplierInvoice = await supplierInvoice.save({ session });

//       await session.commitTransaction();
//       res.status(200).json({
//         message: "success",
//         data: finalSupplierInvoice,
//       });
//     } catch (err) {
//       await session.abortTransaction();
//       return next(err);
//     } finally {
//       session.endSession();
//     }
//   },
// );

// ! When you refactor this controller you need to adjust the stock and the weighted average cost with the shipping cost inmind, so you will have to recalculate the wac based on the units again the product when an item is deleted from the supplier invoice.
// export const deleteSupplierItem = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     const { id, productId } = req.params;
//     const { shouldRemoveStock } = req.body;
//     const user = req.user;
//     if (!user) {
//       return next(
//         new AppError(
//           "Unauthorized action, Please make sure you are logged in",
//           401,
//         ),
//       );
//     }
//     const session = await mongoose.startSession();
//     session.startTransaction();

//     try {
//       const supplierInvoice =
//         await SupplierInvoice.findById(id).session(session);

//       if (!supplierInvoice)
//         throw new AppError(`Failed to find supplier invoice`, 404);

//       const itemBeingDeleted = supplierInvoice.items.find(
//         (i) => i.product.toString() === productId,
//       );

//       if (!itemBeingDeleted)
//         throw new AppError(
//           `Failed to find the item you are trying to delete inside the supplier invoice`,
//           404,
//         );
//       const activeItemsBefore = supplierInvoice.items.filter(
//         (i) => !i.isReturned,
//       );
//       const productIds = Array.from(
//         new Set(activeItemsBefore.map((i) => i.product.toString())),
//       );

//       const dbProducts = await Product.find({
//         _id: { $in: productIds },
//       }).session(session);

//       if (dbProducts.length !== productIds.length) {
//         throw new AppError(
//           "Associated catalog metrics are missing or mismatched",
//           404,
//         );
//       }
//       const productMap = new Map(dbProducts.map((p) => [p._id.toString(), p]));

//       const dbProduct = productMap.get(itemBeingDeleted.product.toString());
//       if (!dbProduct)
//         throw new AppError("Database master catalog asset dropped", 404);

//       if (!dbProduct)
//         throw new AppError(
//           `Failed to find a product with the ID: ${productId}`,
//           404,
//         );

//       const oldTotalInvoiceQty = activeItemsBefore.reduce(
//         (acc, item) => acc + item.quantity,
//         0,
//       );
//       const oldShippingCostPerUnit =
//         oldTotalInvoiceQty > 0
//           ? supplierInvoice.shippingAndFees / oldTotalInvoiceQty
//           : 0;

//       const newTotalInvoiceQty =
//         oldTotalInvoiceQty -
//         (shouldRemoveStock ? itemBeingDeleted.quantity : 0);

//       const newShippingCostPerUnit =
//         newTotalInvoiceQty > 0
//           ? supplierInvoice.shippingAndFees / newTotalInvoiceQty
//           : 0;

//       const deltaShippingPerUnit =
//         newShippingCostPerUnit - oldShippingCostPerUnit;

//       const productsUpdate: any[] = [];
//       let calcSubTotal = 0,
//         calcDiscount = 0,
//         calcTax = 0,
//         calcGrand = 0;
//       const finalItems = supplierInvoice.items.map((i) => {
//         if (i.isReturned) return i;

//         const isSameItemBeingDelete = i.product === itemBeingDeleted.product;
//         const dbP = productMap.get(i.product.toString());
//         if (!dbP)
//           throw new AppError(
//             "One of the bought products doesn't exist in the database",
//             404,
//           );

//         const itemQty = Number(i.quantity) || 0;
//         const lineGross = i.costPriceBeforeTax * itemQty;
//         const lineDisc = (lineGross * (i.discountPercentage || 0)) / 100;
//         const lineTax =
//           ((lineGross - lineDisc) * (i.taxRatePercentage || 0)) / 100;
//         const lineShipping = itemQty * newShippingCostPerUnit;
//         const netLineTotal = lineGross - lineDisc + lineTax + lineShipping;

//         const oldNetLineTotal = i.netLineTotal || 0;

//         i.netLineTotal = Number(netLineTotal.toFixed(2)) || 0;
//         const deltaNetLineTotal = netLineTotal - oldNetLineTotal;

//         if (shouldRemoveStock) {
//           calcSubTotal += isSameItemBeingDelete ? lineGross : 0;
//           calcDiscount += isSameItemBeingDelete ? lineDisc : 0;
//           calcTax += isSameItemBeingDelete ? lineTax : 0;
//           calcGrand += isSameItemBeingDelete ? i.netLineTotal : 0;
//         }

//         let updatedWac = dbP.weightedAverageCost;
//         const totalQty = shouldRemoveStock ? dbP.stock - itemQty : dbP.stock;

//         if (deltaNetLineTotal !== 0 && shouldRemoveStock) {
//           const setPayload: Record<string, any> = {
//             weightedAverageCost: Number(updatedWac.toFixed(2)),
//             isAvailable: totalQty > 0,
//           };

//           if (totalQty > 0) {
//             updatedWac =
//               (dbP.weightedAverageCost + deltaNetLineTotal * itemQty) /
//               totalQty;
//           } else {
//             updatedWac = 0;
//           }

//           if (updatedWac < 0 || isNaN(updatedWac)) updatedWac = 0;

//           if (isSameItemBeingDelete) {
//             productsUpdate.push({
//               updateOne: {
//                 filter: { _id: dbP._id },
//                 update: {
//                   $inc: { stock: -itemQty },
//                   $set: setPayload,
//                 },
//               },
//             });
//           } else {
//             productsUpdate.push({
//               updateOne: {
//                 filter: { _id: dbP._id },
//                 update: {
//                   $set: setPayload,
//                 },
//               },
//             });
//           }
//         }

//         return isSameItemBeingDelete ? null : i;
//       });

//       if (productsUpdate.length > 0) {
//         await Product.bulkWrite(productsUpdate, { session, ordered: true });
//       }

//       if (shouldRemoveStock) {
//         await StockLogs.create(
//           [
//             {
//               product: dbProduct._id,
//               change: -itemBeingDeleted.quantity,
//               previousStock: dbProduct.stock,
//               currentStock: dbProduct.stock - itemBeingDeleted.quantity,
//               reason: "supplier-delete",
//               referenceId: supplierInvoice._id,
//               user: user._id,
//             },
//           ],
//           { session, ordered: true },
//         );
//       }
//       supplierInvoice.items = finalItems.filter((i) => i !== null);
//       supplierInvoice.subTotal = Number(calcSubTotal.toFixed(2));
//       supplierInvoice.totalDiscount = Number(calcDiscount.toFixed(2));
//       supplierInvoice.totalTax = Number(calcTax.toFixed(2));
//       supplierInvoice.grandTotal = Number(calcGrand.toFixed(2));
//       const updatedSupplierInvoice = await supplierInvoice.save({ session });
//       await session.commitTransaction();

//       res.status(200).json({
//         message: "success",
//         data: updatedSupplierInvoice,
//       });
//     } catch (err) {
//       await session.abortTransaction();
//       return next(err);
//     } finally {
//       session.endSession();
//     }
//   },
// );
