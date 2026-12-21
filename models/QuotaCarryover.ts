import mongoose, { Schema, Document } from 'mongoose';

// What survives an account deletion for the rest of the calendar month: a keyed hash of the
// email (lib/quota-carryover.ts) and how many trips that account had created this month.
// Deliberately no reference to User — the user is gone; this exists so that signing up again
// with the same email doesn't hand out a fresh free-tier allowance. MongoDB's TTL monitor
// removes each row once expireAt (the end of that month) passes.
export interface IQuotaCarryover extends Document {
  key: string;
  periodStart: Date;
  count: number;
  expireAt: Date;
}

const QuotaCarryoverSchema = new Schema<IQuotaCarryover>({
  key: { type: String, required: true },
  periodStart: { type: Date, required: true },
  count: { type: Number, required: true },
  expireAt: { type: Date, required: true },
});

QuotaCarryoverSchema.index({ key: 1, periodStart: 1 }, { unique: true });
QuotaCarryoverSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

export default (mongoose.models.QuotaCarryover as mongoose.Model<IQuotaCarryover>) || mongoose.model<IQuotaCarryover>('QuotaCarryover', QuotaCarryoverSchema);
