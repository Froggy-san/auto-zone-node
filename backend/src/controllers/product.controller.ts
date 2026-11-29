import { MODEL_NAMES } from "../@types/modelNames";
import { Request, Response, NextFunction } from "express";
import { Product } from "../models/product.model";
import { catchAsync } from "../utils/catchAsync";

import { AppError } from "../utils/appError";
import sharp from "sharp";

import { ProductImage } from "../@types";
import { deleteFiles, processReqQuery } from "../utils/helper";
import APIFeatures from "../utils/apiFeatures";
import multer from "multer";
import mongoose from "mongoose";
import StockLogs, { IStockLog } from "../models/stockLogsModel";
import { SupplierInvoice } from "../models/supplierInvoice.model";
import { SupplierReturn } from "../models/supplierReturn.model";
import { StockAdjustment } from "../models/stockAdjustment.model";
import { DebitCreditNote } from "../models/debitCreditNote.model";
import { ProductSold } from "../models/productSold.model";

/**
 * WHY A REFERENCED PRODUCT CANNOT BE DELETED
 * ------------------------------------------
 * Every document below stores a product id and prices itself from it. Delete
 * the product and the id stops resolving: an invoice line, a return line, a
 * sold line and a stock log all keep their numbers but lose the name of what
 * the numbers were about, so a priced, auditable history turns into blanks -
 * and `isStockTouched`, every valuation report and the WAC arithmetic lose the
 * rows they depend on. Nothing here is recoverable afterwards, which is why
 * the delete is refused rather than cascaded.
 *
 * The admin almost always wants `isArchived` instead: stop offering the part,
 * keep everything it was involved in. The refusal says so.
 *
 * One query per collection, each filtered to the ids in hand and projected to
 * the product path alone, so a delete of one product does not load the
 * garage's entire trading history. `distinct` returns the values of an array
 * path from every MATCHED document, which for `items.product` includes the
 * other products sharing a document - hence the intersection below.
 */
const PRODUCT_REFERENCE_SOURCES: {
  model: mongoose.Model<any>;
  path: string;
  label: string;
}[] = [
  { model: StockLogs, path: "product", label: "stock movement history" },
  {
    model: SupplierInvoice,
    path: "items.product",
    label: "supplier invoices",
  },
  { model: SupplierReturn, path: "items.product", label: "supplier returns" },
  {
    model: StockAdjustment,
    path: "items.product",
    label: "stock adjustments",
  },
  { model: ProductSold, path: "product", label: "sold / service lines" },
  {
    model: DebitCreditNote,
    path: "items.product",
    label: "debit / credit notes",
  },
];

/**
 * Maps each of `ids` that is referenced to the human labels of what references
 * it. An id absent from the map is free to delete.
 */
const findProductReferences = async (ids: string[]) => {
  const wanted = new Set(ids.map(String));
  const blocked = new Map<string, string[]>();

  await Promise.all(
    PRODUCT_REFERENCE_SOURCES.map(async ({ model, path, label }) => {
      const found: any[] = await model.distinct(path, {
        [path]: { $in: ids },
      });
      for (const value of found) {
        const key = String(value);

        if (!wanted.has(key)) continue; // a sibling line on the same document

        const labels = blocked.get(key) || [];

        if (!labels.includes(label)) labels.push(label);
        blocked.set(key, labels);
      }
    }),
  );

  return blocked;
};

/**
 * Throws a 409 naming every product that cannot go and why. All-or-nothing on
 * purpose for the bulk route: deleting the deletable half of a selection and
 * reporting the rest leaves the admin unsure what actually happened, and the
 * files are already gone by then.
 */
const assertProductsAreDeletable = async (
  products: { _id: any; name: string; stock: number }[],
) => {
  const withStock = products.filter((p) => (p.stock || 0) > 0);
  if (withStock.length) {
    throw new AppError(
      `${withStock
        .map((p) => `${p.name} (${p.stock} in stock)`)
        .join(", ")} still ${
        withStock.length === 1 ? "has" : "have"
      } stock on hand. Deleting would write that inventory value off with no record of where it went - adjust the stock to zero first, or archive the product to take it off the catalogue and keep it.`,
      409,
    );
  }

  const blocked = await findProductReferences(
    products.map((p) => String(p._id)),
  );
  if (!blocked.size) return;

  const detail = products
    .filter((p) => blocked.has(String(p._id)))
    .map((p) => `${p.name} (${blocked.get(String(p._id))!.join(", ")})`)
    .join("; ");

  throw new AppError(
    `Cannot delete ${detail}. A product named by any document has to stay, or that document's history stops resolving. Archive it instead (PATCH /api/v1/products/:id with isArchived: true) to take it off the catalogue and keep every record it appears on.`,
    409,
  );
};

export async function updateAndLogProductStocks(
  logs: IStockLog[],
  session?: mongoose.mongo.ClientSession,
) {
  const bulkOps = logs.map((item) => {
    // 1. Mathematically deduce what the final stock will be
    // const expectedNewStock = item.currentStock + item.change;

    // 2. Base availability strictly on whether the new total is greater than 0
    const isAvailable = item.currentStock > 0;

    // 3. Defensive Filtering: If we are reducing stock (change is negative),
    // ensure the database currently has at least enough stock to fulfill it.
    const filter: Record<string, any> = { _id: item.product };
    if (item.change < 0) {
      filter.stock = { $gte: Math.abs(item.change) };
    }

    return {
      updateOne: {
        filter,
        update: {
          $inc: { stock: item.change },
          $set: { isAvailable },
        },
      },
    };
  });

  // Run the batch operation safely
  const updatedStocks = await Product.bulkWrite(bulkOps, {
    session,
    ordered: true, // Stops execution early if any item in the array fails safety checks
  });

  // 4. Safety Check: Verify that every single item requested was actually updated
  if (updatedStocks.matchedCount !== logs.length) {
    throw new Error(
      "Stock update failed. One or more products may be out of stock or could not be found.",
    );
  }

  // 5. Log the stock chnages into the database
  const stockChanges = await StockLogs.create(logs, { session, ordered: true });

  return { updatedStocks, stockChanges };
}

export type UpdateStock = {
  id: string;
  change: number;
  currentStock: number;
  newWeightedAverageCost?: number;
};

export async function updateProductsStock(
  newStocks: UpdateStock[],
  session?: mongoose.mongo.ClientSession,
) {
  const bulkOps = newStocks.map((item) => {
    // 1. Mathematically deduce what the final stock will be
    // const expectedNewStock = item.currentStock + item.change;

    // 2. Base availability strictly on whether the new total is greater than 0
    const isAvailable = item.currentStock > 0;

    // 3. Defensive Filtering: If we are reducing stock (change is negative),
    // ensure the database currently has at least enough stock to fulfill it.
    const filter: Record<string, any> = { _id: item.id };
    if (item.change < 0) {
      filter.stock = { $gte: Math.abs(item.change) };
    }
    const updatedData: Record<string, any> = { isAvailable };
    if (typeof item.newWeightedAverageCost === "number") {
      updatedData.weightedAverageCost = item.newWeightedAverageCost;
    }

    return {
      updateOne: {
        filter,
        update: {
          $inc: { stock: item.change },
          $set: updatedData,
        },
      },
    };
  });

  // Run the batch operation safely
  const updatedStocks = await Product.bulkWrite(bulkOps, {
    session,
    ordered: true, // Stops execution early if any item in the array fails safety checks
  });

  // 4. Safety Check: Verify that every single item requested was actually updated
  if (updatedStocks.matchedCount !== newStocks.length) {
    throw new Error(
      "Stock update failed. One or more products may be out of stock or could not be found.",
    );
  }

  return updatedStocks;
}

// export const getProducts = catchAsync(
//   async (req: Request, res: Response, next: NextFunction) => {
//     // 1. Filtering Logic

//     const queryObj = { ...req.query };

//     const excludedFields = ["page", "sort", "limit", "fields"];
//     excludedFields.forEach((el) => delete queryObj[el]);

//     // 2. Advanced Filtering (gte, gt, etc.)
//     let queryStr = JSON.stringify(queryObj);
//     queryStr = queryStr.replace(/\b(gte|gt|lte|lt)\b/g, (match) => `$${match}`);

//     const filtersObj = JSON.parse(queryStr);

//     // 3. IMPROVEMENT: Make string filters case-insensitive (Regex)
//     // This allows searching 'bosch' to find 'Bosch'
//     Object.keys(filtersObj).forEach((key) => {
//       if (typeof filtersObj[key] === "string") {
//         filtersObj[key] = { $regex: filtersObj[key], $options: "i" };
//       }
//     });

//     let query = Product.find(filtersObj);

//     // 4. Sorting
//     if (req.query.sort && typeof req.query.sort === "string") {
//       const sortBy = req.query.sort.split(",").join(" ");
//       query = query.sort(sortBy);
//     } else {
//       query = query.sort("-createdAt");
//     }

//     // 5. Field Limiting
//     if (req.query.fields && typeof req.query.fields === "string") {
//       const selectFields = req.query.fields.split(",").join(" ");
//       query = query.select(selectFields);
//     } else {
//       query = query.select("-__v");
//     }

//     // 6. Pagination
//     const pageNum = parseInt(req.query.page as string, 10) || 1;
//     const limitNum = parseInt(req.query.limit as string, 10) || 100; // Default to 100 for better performance
//     const skip = (pageNum - 1) * limitNum;

//     query = query.skip(skip).limit(limitNum);

//     // 7. Execution & Meta Data
//     const products = await query;
//     const totalCount = await Product.countDocuments(filtersObj);
//     const totalPages = Math.ceil(totalCount / limitNum);

//     // After you calculate totalPages
//     if (pageNum > totalPages && totalCount > 0) {
//       return next(new AppError("This page does not exist", 404));
//     }
//     res.status(200).json({
//       status: "success",
//       results: products.length,
//       data: {
//         products,
//         pagination: {
//           totalCount,
//           totalPages,
//           currentPage: pageNum,
//           limit: limitNum,
//         },
//       },
//     });
//   },
// );

export const getProducts = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    // 1. Filtering Logic

    const features = new APIFeatures(Product.find(), req.query)
      .filter()
      .sort()
      .limitFields()
      .paginate();

    // 6. Pagination
    const pageNum = parseInt(req.query.page as string, 1) || 1;
    const limitNum = parseInt(req.query.limit as string, 100) || 100; // Default to 100 for better performance

    // 7. Execution & Meta Data
    const products = await features.query.populate("category");
    const totalCount = await Product.countDocuments(features.filtersObj);
    const totalPages = Math.ceil(totalCount / limitNum);

    // After you calculate totalPages
    if (pageNum > totalPages && totalCount > 0) {
      return next(new AppError("This page does not exist", 404));
    }
    res.status(200).json({
      status: "success",
      results: products.length,
      data: {
        products,
        pagination: {
          totalCount,
          totalPages,
          currentPage: pageNum,
          limit: limitNum,
        },
      },
    });
  },
);

// !---------- If we are not processing the image before uploading it we would store the image in the memeory instead of the storage but here we are not procesing it thus we are storing it on desk
// // 1. Define where and how to store the files
// const storage = multer.diskStorage({
//   destination: (req, file, cb) => {
//     cb(null, 'public/uploads/products'); // The folder we just created
//   },
//   filename: (req, file, cb) => {
//     // Result: product-clientID-timestamp.jpg
//     const ext = path.extname(file.originalname);
//     const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
//     cb(null, `product-${uniqueSuffix}${ext}`);
//   }
// });

// // 2. Filter: Only allow images
// const fileFilter = (req: any, file: Express.Multer.File, cb: any) => {
//   if (file.mimetype.startsWith('image')) {
//     cb(null, true);
//   } else {
//     cb(new AppError('Not an image! Please upload only images.', 400), false);
//   }
// };

// export const upload = multer({
//   storage: storage,
//   fileFilter: fileFilter,
//   limits: { fileSize: 1024 * 1024 * 5 } // 5MB limit
// });

// !---------- If we are not processing the image before uploading it we would store the image in the memeory instead of the storage but here we are not procesing it thus we are storing it on desk

const multerStorage = multer.memoryStorage();

const multerFilter = (req: Request, file: Express.Multer.File, cb: any) => {
  // Check for "image/" (e.g., image/png, image/jpeg)

  if (
    file.mimetype.startsWith("image") ||
    file.mimetype === "application/octet-stream"
  ) {
    cb(null, true);
  } else {
    cb(new AppError("Not an image! Please upload only images.", 400), false);
  }
};
const upload = multer({
  storage: multerStorage,
  fileFilter: multerFilter,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB safety limit
  // dest: "uploads/products", // This is where multer will temporarily store the uploaded files
});

// Matches the field name 'productImages' from your frontend
export const uploadProductImages = upload.array("productImages", 30);

export const convertProductImages = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    // 1. Better check for files
    const files = req.files as Express.Multer.File[];
    if (!files || files.length === 0) return next();

    req.body.productImages = [];

    // 2. Process images

    for (const file of files) {
      const imageName = `product-${Date.now()}-${Math.round(Math.random() * 1e9)}.jpeg`;

      await sharp(file.buffer)
        // .resize(800, 800) // Recommended to keep your garage catalog looking uniform
        .toFormat("jpeg")
        // .jpeg({ quality: 90 })
        .toFile(`public/uploads/products/${imageName}`);

      // 3. Robust isMain logic
      // It's main if: it matches the name OR if it's the first image and no name was provided
      let isMain = file.originalname === req.body.mainImageName;

      req.body.productImages.push({
        imageUrl: `/uploads/products/${imageName}`,
        filename: file.originalname,
        isMain: isMain,
      });
    }

    next();
  },
);

export const createProduct = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const createdProduct = await Product.create(req.body);

    if (!createdProduct) {
      // If creation failed, delete any uploaded images to prevent orphan files
      if (req.body.productImages) {
        const imagesToDelete = (req.body.productImages as ProductImage[]).map(
          (img) => img.imageUrl,
        );
        deleteFiles(imagesToDelete);
      }
      res.status(500).json({
        status: "error",
        message: "Failed to create product",
      });
      return;
    }

    res.status(201).json({
      status: "success",
      data: {
        data: createdProduct,
      },
    });
  },
);

export const getProduct = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const product = await Product.findById(req.params.id).populate([
      { path: "category", model: MODEL_NAMES.CATEGORIES },
      { path: "productType", model: MODEL_NAMES.PRODUCT_TYPES },
      { path: "productBrand", model: MODEL_NAMES.PRODUCT_BRANDS },
      { path: "carMaker", model: MODEL_NAMES.CAR_MAKERS },
      { path: "carModel", model: MODEL_NAMES.CAR_MODELS },
      { path: "generations", model: MODEL_NAMES.CAR_GENERATIONS },
    ]);
    if (!product) {
      return next(new AppError("No product found with that ID", 404));
    }

    const filtersObj = processReqQuery({
      query: req.query,
      excludedFields: ["page", "sort", "limit", "fields", "size"],
      fieldsToPreventRegex: [
        "category",
        "productType",
        "generations",
        "productBrand",
        "carMaker",
        "carModel",
        "_id",
      ],
    });

    // 1. Ensure product has the timestamp
    const currentTS = product.createdAt;

    // NEXT PRODUCT: Should be the first product OLDER than this one
    const nextDoc = await Product.findOne({
      ...filtersObj,
      $or: [
        { createdAt: { $lt: currentTS } },
        { createdAt: currentTS, _id: { $lt: product._id } }, // Tie-breaker for same-second uploads
      ],
    })
      .sort({ createdAt: -1, _id: -1 }) // Sort exactly like the gallery
      .select("_id");

    // PREVIOUS PRODUCT: Should be the first product NEWER than this one
    const prevDoc = await Product.findOne({
      ...filtersObj,
      $or: [
        { createdAt: { $gt: currentTS } },
        { createdAt: currentTS, _id: { $gt: product._id } }, // Tie-breaker
      ],
    })
      .sort({ createdAt: 1, _id: 1 }) // Reversed sort to find the "closest" newer item
      .select("_id");
    res.status(200).json({
      status: "success",
      data: {
        product,
        nextDoc: nextDoc || null,
        prevDoc: prevDoc || null,
      },
    });
  },
);

export const updateProduct = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const id = req.params.id;
    // 1) Get the current product
    const productBeingUpdated = await Product.findById(id);
    if (!productBeingUpdated) {
      return next(new AppError(`No product found with ID: ${id}`, 404));
    }

    // 2) Handle imagesToDelete (Safe Parse)
    let imagesToDelete: string[] = [];
    if (typeof req.body.imagesToDelete === "string") {
      imagesToDelete = JSON.parse(req.body.imagesToDelete);
    } else if (Array.isArray(req.body.imagesToDelete)) {
      imagesToDelete = req.body.imagesToDelete;
    }

    // 3) Calculate the merged image array
    const newImages = (req.body.productImages as ProductImage[]) || [];

    const remainingImages = (productBeingUpdated.productImages || []).filter(
      (img) => !imagesToDelete.includes(img.imageUrl),
    );

    // Overwrite the body with the final merged list
    req.body.productImages = [...remainingImages, ...newImages].map((img) => {
      // 1. Check if the image is a Mongoose document (it has a .toObject method)
      // If it's a new image from req.body, it's already a plain object.
      const cleanImg =
        typeof (img as any).toObject === "function"
          ? (img as any).toObject()
          : img;

      // 2. Return the clean object with the updated isMain logic
      return {
        ...cleanImg,
        isMain: cleanImg.filename === req.body.mainImageName,
      };
    });
    // console.log(req.body, "UPDATED DATA");

    // 4) Update the product
    const updatedProduct = await Product.findByIdAndUpdate(id, req.body, {
      new: true,
      runValidators: true,
    });

    // 5) FAILSAFE: If update fails, only delete the NEWLY uploaded files
    if (!updatedProduct) {
      deleteFiles(newImages.map((m) => m.imageUrl));
      // newImages.forEach((img: ProductImage) => {
      //   const filePath = path.join(__dirname, "../../public", img.imageUrl);
      //   fs.unlink(filePath, () => {});
      // });
      return next(new AppError("No product found with that ID", 500));
    }

    // 6) SUCCESS: Now delete the files the user specifically marked for removal
    if (imagesToDelete.length > 0) {
      deleteFiles(imagesToDelete);
      // imagesToDelete.forEach((imgUrl) => {
      //   const filePath = path.join(__dirname, "../../public", imgUrl);
      //   fs.unlink(filePath, (err) => {
      //     if (err) console.error(`Could not delete file: ${filePath}`);
      //   });
      // });
    }

    res.status(200).json({
      status: "success",
      data: { data: updatedProduct },
    });
  },
);

export const deleteProduct = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { id } = req.params;

    const product = await Product.findById(id);

    if (!product) return next(new AppError(`Failed to find Id ${id}`, 404));

    // Before anything is unlinked from disk: the images go with the product,
    // and a refusal after they are gone is not a refusal.
    await assertProductsAreDeletable([product]);

    if (product.productImages?.length) {
      const imagesToDelete = product.productImages?.map((img) => img.imageUrl);
      deleteFiles(imagesToDelete);
    }

    await Product.findByIdAndDelete(req.params.id);

    res.status(204).json({
      status: "success",
      data: null,
    });
  },
);

export const deleteMultipleProducts = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { ids } = req.body; // Expecting ['id1', 'id2', ...]

    // 1. Find all products to get their image paths before they are gone
    const productsToDelete = await Product.find({
      _id: { $in: ids },
    });

    if (!productsToDelete.length) {
      return next(new AppError("No products found with those IDs", 404));
    }

    // 2. All or nothing, and before the files are deleted.
    await assertProductsAreDeletable(productsToDelete);

    // 3. Extract all image URLs safely
    // .flatMap handles the nested arrays, .map grabs the specific string
    const allImgs = productsToDelete.flatMap((product) =>
      product.productImages.map((img) => img.imageUrl),
    );

    // 4. Delete physical files
    if (allImgs.length > 0) {
      deleteFiles(allImgs);
    }

    // 5. Delete from Database
    await Product.deleteMany({ _id: { $in: ids } });

    res.status(204).json({
      status: "success",
      data: null,
    });
  },
);
