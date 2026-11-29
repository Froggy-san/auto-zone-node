import express, { Request, Response } from "express";
import cookieParser from "cookie-parser";
import morgan from "morgan";
import cors from "cors";
import expressRateLimit from "express-rate-limit";
import helmet from "helmet";
import ExpressMongoSanitize from "express-mongo-sanitize";
import { globalErrorHandler } from "./controllers/error.controller";

import path from "path";
import productRouter from "./routes/product.routes";

import productBrandRouter from "./routes/productBrand.routes";
import productTypeRouter from "./routes/productType.routes";
import carMakerRouter from "./routes/carMaker.routes";
import carModelRouter from "./routes/carModel.routes";
import categoryRouter from "./routes/category.routes";
import userRouter from "./routes/user.routes";
import carRouter from "./routes/car.routes";
import carGenerationRouter from "./routes/carGeneration.routes";
import productSoldRoueter from "./routes/productSold.routes";
import serviceStatusesRouter from "./routes/serviceStatus.routes";
import serviceFeesRouter from "./routes/serviceFee.routes";
import serviceRouter from "./routes/service.routes";
import supplierInvoicesRouter from "./routes/supplierInvoice.routes";
import supplierRouter from "./routes/supplier.routes";
import supplierReturnRouter from "./routes/supplierReturn.routes";
import stockAdjustmentRouter from "./routes/stockAdjustment.routes";
import financialTransactionRouter from "./routes/financialTransaction.routes";
import financialAccountRouter from "./routes/financialAccount.routes";
import qs from "qs";

const app = express();
// Override Express default query parser with explicit, powerful native 'qs' parsing
// app.use((req, res, next) => {
//   if (req.url.includes("?")) {
//     const rawQuery = req.url.split("?")[1];
//     Object.defineProperty(req, "query", {
//       value: { ...qs.parse(rawQuery || "") },
//       writable: true,
//       configurable: true,
//       enumerable: true,
//     });
//     req.query = qs.parse(rawQuery || ""); // Perfectly rebuilds deep objects and arrays!
//   }
//   next();
// });
/**
 * QUERY PARSING. `APIFeatures` is built on nested query params - the frontend
 * sends `?price[gte]=100&carModel[in][]=a&carModel[in][]=b` - so the parser
 * has to rebuild objects and arrays out of the query string. That is what qs
 * does and Express's own simple parser does not.
 *
 * It is set as a FUNCTION rather than the "extended" string so that
 * `arrayLimit` can be raised. qs defaults it to 20, and the limit is not a
 * rejection: past it, qs silently hands back an OBJECT keyed by index
 * ({ "0": …, "21": … }) instead of an array. Mongo then receives
 * `{ $in: { "0": "…" } }`, which matches nothing, so a filter over 21 ids
 * returns an empty list while a filter over 20 works - a bug that only shows
 * up once a real catalogue is loaded and looks like missing data, not like a
 * parsing fault.
 *
 * `depth` is left at the qs default of 5 on purpose. Our deepest legitimate
 * shape is two levels (`field[operator]=value`), and an unbounded depth is a
 * cheap way for a request to make the parser allocate.
 */
app.set("query parser", (str: string) =>
  qs.parse(str, { arrayLimit: 200, allowPrototypes: false }),
);
// // Middlewares
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);

const limiter = expressRateLimit({
  max: 100, // 100 request limit
  windowMs: 60 * 60 * 1000, // 100 per hour
  message: "Too many requests from this IP, please try again in an hour!",
});
// app.use("/api", limiter);
app.use(
  cors({
    origin: process.env.FRONTEND_URL, // Your React URL
    credentials: true, // The backend must also say "Yes, I allow cookies"
  }),
); // Crucial for your React frontend!
app.use(cookieParser());

app.use(express.json({ limit: "10kb" })); // Body parser

// Ensure this is in your app.ts
app.use("/uploads", express.static(path.join(__dirname, "public/uploads")));

// app.use(ExpressMongoSanitize());

if (process.env.NODE_ENV === "development") {
  app.use(morgan("dev"));
}
// This line tells Express: "If someone asks for /uploads, look inside the public/uploads folder"
app.use("/uploads", express.static(path.join(__dirname, "../public/uploads")));

app.use("/api/v1/products", productRouter);
app.use("/api/v1/productBrands", productBrandRouter);
app.use("/api/v1/productTypes", productTypeRouter);
app.use("/api/v1/categories", categoryRouter);
app.use("/api/v1/carMakers", carMakerRouter);
app.use("/api/v1/carModels", carModelRouter);
app.use("/api/v1/carGenerations", carGenerationRouter);
app.use("/api/v1/users", userRouter);
app.use("/api/v1/cars", carRouter);

app.use("/api/v1/productSold", productSoldRoueter);
app.use("/api/v1/serviceFees", serviceFeesRouter);
app.use("/api/v1/serviceStatuses", serviceStatusesRouter);
app.use("/api/v1/services", serviceRouter);
app.use("/api/v1/supplierInvoices", supplierInvoicesRouter);
app.use("/api/v1/suppliers", supplierRouter);
app.use("/api/v1/supplierReturns", supplierReturnRouter);
app.use("/api/v1/stockAdjustments", stockAdjustmentRouter);
app.use("/api/v1/financialTransactions", financialTransactionRouter);
app.use("/api/v1/financialAccounts", financialAccountRouter);
// 2) HEALTH CHECK ROUTE
app.get("/health", (req: Request, res: Response) => {
  res.status(200).json({
    status: "success",
    message: "Auto-Zone API is running smoothly",
  });
});
app.use(globalErrorHandler);
export default app;
