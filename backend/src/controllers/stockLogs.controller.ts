import mongoose from "mongoose";
import { ReferenceType } from "../@types/modelNames";
import StockLogs, {
  IStockLog,
  StockChangeReason,
} from "../models/stockLogsModel";

interface IsStockTouchedProps {
  productId: string;
  // referenceId: string;
  // referenceType: ReferenceType;
  date: Date;
  session?: mongoose.mongo.ClientSession;
}

const consumingReasons = [
  "service-sale",
  "supplier-delete",
  "retail-sale",
  "adjustment",
  "manual-correction",
  "service-deleted",
  "sale-quantity-updated",
  "product-sold-deleted",
];
export async function isStockTouched({
  productId,
  date,
  session,
}: IsStockTouchedProps): Promise<IStockLog | null> {
  const currentSession = session ?? null;
  const stockLog = await StockLogs.findOne({
    product: productId, // Only care about the product
    reason: { $in: consumingReasons },
    createdAt: { $gt: date }, // After the invoice date
    change: { $lt: 0 }, // That consumed stock
    isDeleted: false,
  }).session(currentSession);

  return stockLog;
}
