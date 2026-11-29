import { MODEL_NAMES } from "../@types/modelNames";
import mongoose, { Document, model, Schema } from "mongoose";

export interface IProductSold extends Document {
  createdAt: Date;
  updatedAt: Date;
  product: mongoose.Types.ObjectId;
  service: mongoose.Types.ObjectId;

  // Although each product being added to the productSold has a pre-set (pricePerUnit and discountPerUnit) the admin is allowed to changed that values in the input field it self, so we need those 2 fields to know if the admin did put other values or not.
  unitCostAtSale: number;
  originalPricePerUnit: number;
  originalDiscountPerUnit: number;
  pricePerUnit: number;
  discountPerUnit: number;
  totalPriceAfterDiscount: number;
  count: number;
  isReturned: boolean;
  note: string;
}

const ProductSoldSchema = new Schema<IProductSold>(
  {
    service: {
      type: mongoose.Types.ObjectId,
      ref: MODEL_NAMES.SERVICES,
      required: true,
    },

    product: {
      type: mongoose.Types.ObjectId,
      ref: MODEL_NAMES.PRODUCT,
      required: true,
    },
    unitCostAtSale: {
      type: Number,
      required: true,
      // This will be populated by the backend controller grabbing Product.weightedAverageCost
    },
    pricePerUnit: {
      type: Number,
      required: true,
    },

    // The origianl pirce/discount properties don't make much sense, because if the admin wants to sell at a discount they can just increase the discount per unit. It only makes sense if the adim wants to over charge the customer.
    originalPricePerUnit: {
      type: Number,
      required: true,
    },
    originalDiscountPerUnit: {
      type: Number,
      required: true,
    },
    discountPerUnit: {
      type: Number,
      required: true,
    },
    totalPriceAfterDiscount: {
      type: Number,
      required: true,
    },
    count: {
      type: Number,
      required: true,
    },
    isReturned: {
      type: Boolean,
      default: false,
    },
    note: String,
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

export const ProductSold = model<IProductSold>(
  "ProductSold",
  ProductSoldSchema,
);
