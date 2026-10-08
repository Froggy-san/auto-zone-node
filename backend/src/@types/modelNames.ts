// modelNames.ts
export const MODEL_NAMES = {
  FINANCIAL_TRANSACTION: "financialTransaction",
  SUPPLIER: "supplier",
  SUPPLIER_RETURN: "supplierReturn",
  SUPPLIER_INVOICE: "supplierInvoices",
  SERVICE_STATUSES: "serviceStatuses",
  SERVICES: "services",
  SERVICE_FEES: "serviceFees",
  SALE: "sales",
  PRODUCT: "products",
  PRODUCT_TYPES: "productTypes",
  PRODUCT_SOLD: "productsSold",
  PRODUCT_BRANDS: "productBrands",
  STOCK_LOGS: "StockLog",
  STOCK_ADJUSTMENT: "stockAdjustment",
  USERS: "users",
  CATEGORIES: "categories",
  CARS: "cars",
  CAR_MAKERS: "carMakers",
  CAR_MODELS: "carModels",
  CAR_GENERATIONS: "carGenerations",
  DEBIT_CREDIT_NOTE: "DebitCreditNote",
} as const;

export type ReferenceType = (typeof MODEL_NAMES)[keyof typeof MODEL_NAMES];
