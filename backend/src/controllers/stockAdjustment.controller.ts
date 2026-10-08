import { Request, Response, NextFunction } from "express";
import { catchAsync } from "../utils/catchAsync";
import { runTransactionWithRetry } from "../utils/transactionRetry";
import { AppError } from "../utils/appError";
import { Product } from "../models/product.model";
import StockLogs from "../models/stockLogsModel";
import { FinancialTransaction } from "../models/financialTransaction.model";
import { CreateStockAdjustmentInputs } from "../validators/stockAdjustment.validator";
import { StockAdjustment } from "../models/stockAdjustment.model";
import { formatNumberToFixed } from "../utils/helper";
import { MODEL_NAMES } from "../@types/modelNames";

//! There are alot of missing controller here

export const createStockAdjustment = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    await runTransactionWithRetry(async (session) => {
      const {
        adjustmentType,
        reason,
        items,
        notes,
      }: CreateStockAdjustmentInputs = req.body;
      const user = req.user;

      if (!user) throw new AppError("Unauthorized", 401);

      // 1. Process items to fetch current WAC
      const processedItems = [];
      let totalAdjustmentValue = 0;
      const productIds = items.map((item) => item.product);
      const productIdsSet = Array.from(
        new Set(productIds.map((id: any) => id.toString())),
      );
      const products = await Product.find({
        _id: { $in: productIdsSet },
      }).session(session);
      const productsMap = new Map(products.map((p) => [p._id.toString(), p]));
      for (const item of items) {
        const product = productsMap.get(item.product.toString());
        if (!product) {
          throw new AppError(`Product ${item.product} not found`, 404);
        }

        const totalValue = item.quantity * (product.weightedAverageCost || 0);

        totalAdjustmentValue += totalValue;
        processedItems.push({
          product: product._id,
          quantity: item.quantity, // Absolute number (e.g., 2)
          unitCost: product.weightedAverageCost || 0, // Snapshot current WAC
          totalValue: formatNumberToFixed(totalValue, 2),
        });
      }

      // 2. Create the document
      const stockAdjustment = new StockAdjustment({
        adjustmentType, // "increase" or "decrease"
        reason,
        status: "pending_approval", // Skips draft, goes straight to manager
        items: processedItems,
        totalAdjustmentValue,
        notes,
        adjustedBy: user._id,
      });

      await stockAdjustment.save({ session });

      return res.status(201).json({
        message: "Stock adjustment created and pending approval",
        data: stockAdjustment,
      });
    });
  },
);

export const approveStockAdjustment = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    await runTransactionWithRetry(async (session) => {
      const { id } = req.params;
      const user = req.user;

      if (!user) throw new AppError("Unauthorized", 401);

      // 1. Fetch the Adjustment
      const adjustment = await StockAdjustment.findById(id).session(session);
      if (!adjustment) throw new AppError("Adjustment not found", 404);
      if (adjustment.status === "completed") {
        throw new AppError("This adjustment is already completed", 400);
      }

      const isIncrease = adjustment.adjustmentType === "increase";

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

      const financialEntries = [];
      const productUpdates: any[] = [];
      const stockLogs: any[] = [];

      // 2. Loop through items and update physical stock
      for (const item of adjustment.items) {
        const product = productsMap.get(item.product.toString());
        if (!product)
          throw new AppError(`Product ${item.product} not found`, 404);

        // Calculate exact change with sign (- or +)
        const changeAmount = isIncrease ? item.quantity : -item.quantity;

        if (product.stock + changeAmount < 0) {
          throw new AppError(
            `Approving this would result in negative stock for ${product.name}. Current stock: ${product.stock}`,
            400,
          );
        }

        const previousStock = product.stock;
        const previousWac = product.weightedAverageCost;

        // NOTE: Standard accounting rule -> Shrinkage/Found stock happens at CURRENT WAC.
        // Therefore, WAC itself does NOT change during an adjustment, only the quantity changes!
        const currentWac = previousWac;

        // Update Product

        product.stock += changeAmount;
        productUpdates.push({
          updateOne: {
            filter: { _id: product._id },
            update: {
              $inc: { stock: changeAmount },
              $set: {
                isAvailable: product.stock > 0,
              },
            },
          },
        });

        // 3. Create the Detailed Stock Log
        const totalValueChange = changeAmount * previousWac;

        stockLogs.push({
          product: product._id,
          change: changeAmount,
          previousStock,
          currentStock: product.stock,
          unitCost: previousWac, // Cost used for this movement
          previousWac,
          currentWac,
          totalValueChange,
          reason: "stock-adjustment", // Matches your STOCK_CHANGE_REASON enum
          referenceId: adjustment._id,
          referenceType: MODEL_NAMES.STOCK_ADJUSTMENT,
          user: user._id,
        });
      }

      // 4. Create Financial Ledger Entry (if there is a financial value)
      if (adjustment.totalAdjustmentValue > 0) {
        financialEntries.push({
          // If decrease (shrinkage/damaged), it's an expense.
          // If increase (found stock), it's income/asset gain.
          //! if the amount being adjusted is in the positive, how come the transaction type is an income here? shouldn't it be an expense in both case if the stock adjustment is increasing or decreasing?
          transactionType: isIncrease ? "income" : "expense",
          amount: adjustment.totalAdjustmentValue,
          paymentMethod: "system-adjustment",
          referenceType: MODEL_NAMES.STOCK_ADJUSTMENT,
          referenceId: adjustment._id,
          description: `Inventory ${isIncrease ? "Gain" : "Shrinkage"} - Ref: ${adjustment.adjustmentNumber} - Reason: ${adjustment.reason}`,
          recordedBy: user._id,
        });
      }

      if (productUpdates.length > 0) {
        await Product.bulkWrite(productUpdates, {
          session,
          ordered: true,
        });
      }
      if (stockLogs.length) {
        await StockLogs.create(stockLogs, { session, ordered: true });
      }
      if (financialEntries.length) {
        await FinancialTransaction.create(financialEntries, {
          session,
          ordered: true,
        });
      }
      // 5. Finalize the Adjustment Document
      adjustment.status = "completed";
      adjustment.approvedBy = user._id;
      await adjustment.save({ session });

      return res.status(200).json({
        message: "Stock adjustment approved and stock updated",
        data: adjustment,
      });
    });
  },
);
