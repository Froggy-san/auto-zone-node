import { MODEL_NAMES } from "../@types/modelNames";
import mongoose, { model, Schema } from "mongoose";
import { SERVICE_STATUS_DONE_ID } from "../constants";
import { Counter } from "./counter.model";

export type PaymentStatus = "unpaid" | "partially-paid" | "paid" | "refunded";
export interface IService {
  serviceNumber: string;
  id: string;

  user: mongoose.Types.ObjectId; // The Client/Owner
  car: mongoose.Types.ObjectId;
  serviceStatus: mongoose.Types.ObjectId;
  technician: mongoose.Types.ObjectId[]; // The Worker

  odometer: string;

  // Financials
  subTotal: number; // Sum of all items/fees before discounts/tax
  taxRate: number;
  taxAmount: number; // VAT/Sales tax
  totalDiscount: number; // Total amount subtracted
  grandTotal: number; // The final amount the customer sees (subTotal - discount + tax)
  amountReceived: number; // How much the customer has actually paid so far

  // Times
  serviceDate: Date; // The "Business Date" (can be backdated)
  laborTime: number; // Total minutes spent on the job
  completedAt?: Date; // Only set when status becomes 'finished'

  // Status & Metadata
  paymentStatus: PaymentStatus;
  priority: "low" | "medium" | "high";
  note: string;
  // isReturned: boolean;  // Removed this property since the service status does the same job and it was causing confusion in the codebase. We can always add it back if we find a use case for it.
  // System handled
  createdAt: Date;
  updatedAt: Date;
}

const ServiceSchema = new Schema<IService>(
  {
    serviceNumber: {
      type: String,
      unique: true,
      // e.g., "INV-10042"
    },
    user: {
      type: mongoose.Types.ObjectId,
      ref: MODEL_NAMES.USERS,
      required: true,
    },

    car: {
      type: mongoose.Types.ObjectId,
      ref: MODEL_NAMES.CARS,
      required: true,
    },
    serviceStatus: {
      type: mongoose.Types.ObjectId,
      ref: MODEL_NAMES.SERVICE_STATUSES,
      required: true,
    },
    odometer: {
      type: String,
      required: true,
    },
    technician: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: MODEL_NAMES.USERS, // 👈 Make sure this matches your exact Model name string!
      },
    ],
    subTotal: {
      type: Number,
      default: 0,
    },
    taxRate: {
      type: Number,
      default: 0,
    },
    taxAmount: {
      type: Number,
      default: 0,
    },
    totalDiscount: {
      type: Number,
      default: 0,
    },
    grandTotal: {
      type: Number,
      default: 0,
    },

    amountReceived: {
      type: Number,
      default: 0,
    },
    paymentStatus: {
      type: String,
      enum: ["unpaid", "partially-paid", "paid", "refunded"],
      default: "unpaid",
    },
    priority: {
      type: String,
      enum: ["low", "medium", "high"],
      message: "Priority must be either low, medium, or high",
      default: "low",
    },
    serviceDate: {
      type: Date,
      default: Date.now,
    },
    laborTime: {
      type: Number,
      default: 0,
    },
    // isReturned: {
    //   type: Boolean,
    //   default: false,
    // },
    completedAt: {
      type: Date,
      default: Date.now,
    },
    note: String,
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

ServiceSchema.virtual("serviceFees", {
  ref: MODEL_NAMES.SERVICE_FEES,
  foreignField: "service",
  localField: "_id",
});

ServiceSchema.virtual("productsSold", {
  ref: MODEL_NAMES.PRODUCT_SOLD,
  foreignField: "service",
  localField: "_id",
});

ServiceSchema.pre("validate", async function () {
  if (this.isNew && !this.serviceNumber) {
    const currentYear = new Date().getFullYear();
    const counterName = `serviceNumber_${currentYear}`;
    const session = this.$session();

    const counter = await Counter.findByIdAndUpdate(
      counterName,
      { $inc: { seq: 1 } },
      { new: true, upsert: true, session },
    );

    if (counter) {
      const formattedSeq = counter.seq.toString().padStart(4, "0");
      this.serviceNumber = `SER-${currentYear}-${formattedSeq}`;
    }
  }
});

// ServiceSchema.pre("save", function () {
//   if (this.paymentStatus === "refunded") {
//     // If it's already marked as refunded, don't let the payment math overwrite it!
//     return;
//   }
//   if (this.isReturned) {
//   }

//   if (this.amountReceived === 0) {
//     this.paymentStatus = "unpaid";
//   } else if (this.amountReceived >= this.grandTotal) {
//     this.paymentStatus = "paid";
//   } else {
//     this.paymentStatus = "partially-paid";
//   }

//   // Only set completedAt when status becomes 'finished' and it's not already set
//   if (
//     this.isModified("serviceStatus") &&
//     this.serviceStatus.toString() === SERVICE_STATUS_DONE_ID &&
//     !this.completedAt
//   ) {
//     this.completedAt = new Date();
//   }
// });

export const Service = model<IService>(MODEL_NAMES.SERVICES, ServiceSchema);
