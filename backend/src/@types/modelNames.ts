// modelNames.ts
//
// MODEL NAME vs COLLECTION NAME
// -----------------------------
// The strings below are Mongoose MODEL names: the JS-level label passed to
// mongoose.model(name, schema) and the only thing `ref` / `refPath` /
// populate({ model }) ever resolve against. They are case sensitive.
//
// The COLLECTION name is derived by Mongoose, which lowercases the model name
// and pluralizes it, so the capitalization here never reaches MongoDB:
//
//   Product          -> products          SupplierInvoice -> supplierinvoices
//   Supplier         -> suppliers         SupplierReturn  -> supplierreturns
//   Category         -> categories        ServiceStatus   -> servicestatuses
//   Car              -> cars              ServiceFee      -> servicefees
//   CarMaker         -> carmakers         Service         -> services
//   CarModel         -> carmodels         ProductType     -> producttypes
//   CarGeneration    -> cargenerations    ProductBrand    -> productbrands
//   User             -> users             ProductSold     -> productsolds
//   StockLog         -> stocklogs         StockAdjustment -> stockadjustments
//   DebitCreditNote  -> debitcreditnotes  FinancialTransaction -> financialtransactions
//
// Convention: PascalCase singular for the model, which is the Mongoose/MongoDB
// norm, and lets the collection name stay the lowercase plural it already is.
//
// WARNING when changing any value here: these strings are PERSISTED inside
// documents by the polymorphic fields StockLog.referenceType,
// FinancialTransaction.referenceType and
// FinancialTransaction.appliedCreditDocumentType. A rename therefore needs a
// data migration of those fields, or populate on existing rows throws
// MissingSchemaError. See src/scripts/migrateModelNameRefs.ts.
export const MODEL_NAMES = {
  FINANCIAL_TRANSACTION: "FinancialTransaction",
  SUPPLIER: "Supplier",
  SUPPLIER_RETURN: "SupplierReturn",
  SUPPLIER_INVOICE: "SupplierInvoice",
  SERVICE_STATUSES: "ServiceStatus",
  SERVICES: "Service",
  SERVICE_FEES: "ServiceFee",
  SALE: "Sale", // No model registered yet; reserved for the retail-sale feature.
  PRODUCT: "Product",
  PRODUCT_TYPES: "ProductType",
  PRODUCT_SOLD: "ProductSold",
  PRODUCT_BRANDS: "ProductBrand",
  STOCK_LOGS: "StockLog",
  STOCK_ADJUSTMENT: "StockAdjustment",
  USERS: "User",
  CATEGORIES: "Category",
  CARS: "Car",
  CAR_MAKERS: "CarMaker",
  CAR_MODELS: "CarModel",
  CAR_GENERATIONS: "CarGeneration",
  DEBIT_CREDIT_NOTE: "DebitCreditNote",
  FINANCIAL_ACCOUNT: "FinancialAccount",
  // Not a domain entity: the per-year sequence documents the numbering
  // hooks $inc. Listed so nothing registers it by a bare string either.
  COUNTER: "Counter",
} as const;

export type ReferenceType = (typeof MODEL_NAMES)[keyof typeof MODEL_NAMES];
