import { MODEL_NAMES } from "../@types/modelNames";
import mongoose, { Schema, model, Document, Query } from "mongoose";
import { MoreDetail, ProductImage } from "../@types";
import { NextFunction } from "express";

export const UNITS_OF_MEASUREMENTS = ["unit", "kg", "liter"];

export type UnitsOfMeasurement = "unit" | "kg" | "liter";
export interface IProduct extends Document {
  name: string;
  description: string;
  listPrice: number;
  salePrice: number;
  minStockLevel: number;
  weightedAverageCost: number; // Tracks current asset value for margin tracking.
  unitOfMeasurement: UnitsOfMeasurement;
  stock: number;
  // costPrice: number; This got replaced with the weightedAverageCost
  isAvailable: boolean;
  /**
   * RETIRED FROM THE CATALOGUE - not deleted.
   *
   * A product that any document references cannot be deleted (see
   * `assertProductsAreDeletable`): an invoice line, a stock log or a sold line
   * naming an id that no longer resolves turns a priced, auditable history
   * into blanks. Archiving is what the admin actually wants in that case -
   * "stop offering this, keep the history" - and it is reversible.
   *
   * DISTINCT FROM `isAvailable`, which answers "is there stock to sell right
   * now?" and is derived from `stock`. A product can be available and archived
   * (units left on the shelf of a line being discontinued) or unarchived and
   * unavailable (ordinary stock-out), so one flag cannot carry both.
   *
   * Deliberately NOT filtered out by a query hook. Mongoose runs `pre("find")`
   * hooks for populate too, so a default filter here would blank the product
   * on every invoice line, return line and stock log that references an
   * archived part - exactly the history archiving exists to protect. The flag
   * is a plain queryable field and the catalogue screen filters on it
   * (`?isArchived=false`).
   */
  isArchived: boolean;
  /** When it was retired, for the "discontinued this year" view. */
  archivedAt?: Date;
  generations: mongoose.Types.ObjectId[];
  moreDetails: MoreDetail[];
  category: mongoose.Types.ObjectId;
  productType: mongoose.Types.ObjectId;
  productBrand: mongoose.Types.ObjectId;
  carMaker: mongoose.Types.ObjectId;
  carModel: mongoose.Types.ObjectId;
  productImages: ProductImage[];
  mainImageName?: string; // This is only used during creation, not stored in DB
  createdAt: Date;
  updatedAt: Date;
}

const moreDetailSchema = new Schema(
  {
    title: { type: String, required: true },
    description: String,
    table: [
      {
        title: String,
        description: String,
      },
    ],
  },
  { _id: false },
); // <--- IMPORTANT: Prevents Mongoose from giving every detail a random ID

const productImageSchema = new Schema({
  imageUrl: { type: String, required: true },
  filename: { type: String, required: true },
  isMain: { type: Boolean, default: false },
});

const productSchema = new Schema<IProduct>(
  {
    name: {
      type: String,
      required: [true, "Product name is required"],
      trim: true, // Professional touch: removes accidental whitespace
      maxlength: [100, "Name cannot exceed 100 characters"],
      minlength: [3, "Name must be at least 3 characters"],
    },
    description: {
      type: String,
      default: "",
    },
    listPrice: {
      type: Number,
      required: [true, "List price is required"],
    },
    salePrice: {
      type: Number,
      default: 0,
      // validate: {
      //   // This only works on .create() and .save()
      //   validator: function (this: any, val: number) {

      //     return val <= this.listPrice;
      //   },
      //   message:
      //     "Sale price ({VALUE}) must be lower than or equal to list price",
      // },
    },
    minStockLevel: { type: Number, default: 2 },
    // constPrice: { type: Number, default: 0 },
    weightedAverageCost: {
      type: Number,
      default: 0,
    },
    unitOfMeasurement: {
      type: String,
      enum: UNITS_OF_MEASUREMENTS,
      default: "unit",
    },
    stock: {
      type: Number,
      default: 0,
      min: 0,
    },
    isAvailable: {
      type: Boolean,
      default: true,
    },
    // See IProduct.isArchived: retire from the catalogue, keep the history.
    isArchived: {
      type: Boolean,
      default: false,
    },
    archivedAt: { type: Date },

    moreDetails: [moreDetailSchema],
    // Relationships (SQL Foreign Keys -> MongoDB References)
    category: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.CATEGORIES,
    },
    productType: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.PRODUCT_TYPES,
    },
    productBrand: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.PRODUCT_BRANDS,
    },
    carMaker: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.CAR_MAKERS,
      required: false,
    },
    carModel: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.CAR_MODELS,
      required: false,
    },
    generations: [
      {
        type: Schema.Types.ObjectId,
        ref: MODEL_NAMES.CAR_GENERATIONS, // Ensure this matches your Generation model name
      },
    ],
    productImages: [productImageSchema], // This is an array of subdocuments, not references
    mainImageName: {
      type: String,
      select: false, // This field is only used during creation, not stored in DB
    },
  },
  {
    timestamps: true, // This automatically creates 'createdAt' and 'updatedAt'
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

productSchema.pre("save", function () {
  // Archiving is a dated event, so the date is derived from the flag rather
  // than accepted alongside it - two sources of truth for one fact otherwise,
  // and unarchiving would leave a stale `archivedAt` behind.
  if (this.isModified("isArchived")) {
    this.archivedAt = this.isArchived ? new Date() : undefined;
  }

  if (this.isModified("isAvailable")) return; // if the user explicitly sets the is available on the front end, then use that value.
  if (this.isModified("stock")) {
    this.isAvailable = this.stock > 0;
  }
});

/**
 * The same stamp for the PATCH path. `updateProduct` goes through
 * `findByIdAndUpdate`, which does not run `pre("save")` at all, so without
 * this the flag would flip from the API and leave `archivedAt` empty - the
 * one field that makes the flag reportable.
 */
productSchema.pre("findOneAndUpdate", function () {
  const update = this.getUpdate() as Record<string, any> | null;
  if (!update) return;

  const next = update.isArchived ?? update.$set?.isArchived;
  if (next === undefined) return;

  const archived = next === true || next === "true";
  this.set("archivedAt", archived ? new Date() : undefined);
});

// The catalogue screen's main filter, and the only field it is ever combined
// with is the name search.
productSchema.index({ isArchived: 1, name: 1 });

// productSchema.pre("findOne", function (this: Query<any, any>, next : NextFunction) {
//   // Get the fields being selected in the query
//   const selectedFields = this.getOptions().projection;

//   // If we are only fetching the _id (like in our neighbor search), don't populate
//   if (
//     selectedFields &&
//     Object.keys(selectedFields).length === 1 &&
//     selectedFields._id
//   ) {
//     return next();
//   }

//   this.populate({ path: "category", model: "Category" })
//     .populate({ path: "productType", model: "ProductType" })
//     .populate({ path: "productBrand", model: "ProductBrand" })
//     .populate({ path: "carMaker", model: "CarMaker" })
//     .populate({ path: "carModel", model: "CarModel" })
//     .populate({
//       path: "generations",
//       model: "CarGeneration",
//     });
// });

export const Product = model<IProduct>(MODEL_NAMES.PRODUCT, productSchema);

/*
ok, i like the idea alot but am forced to put it aside along with the other middlewares where we set the serviceStatus and the isAvailable middleware, becasue currently i have alot to do in the front, but i want you to put those in mind for later, i will diffidently do them later, but for now, i can't seem to access this route router.get(

  "getCarAndRelated/:userId",

  validate(

    z.object({

      params: z.object({ userId: objectIdSchema }),

    }),

  ),

  getCarAndRelated,

);, /api/v1/cars/getCarAndRelated/69f6a2092502128b46337f4a?carId=69fe43efc8a6b5b03a60cc2e 404
*/
