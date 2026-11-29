import { MODEL_NAMES } from "../@types/modelNames";
import mongoose, { Schema, Document } from "mongoose";

export interface ICounter {
  _id: string; // The name of the sequence (e.g., 'returnNumber_2026')
  seq: number; // The actual incrementing number
}

const counterSchema = new Schema<ICounter>({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

export const Counter = mongoose.model<ICounter>(MODEL_NAMES.COUNTER, counterSchema);
