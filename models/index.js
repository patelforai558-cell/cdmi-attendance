import mongoose from 'mongoose';
const { Schema, model } = mongoose;
const str = { type: String, trim: true };
const req = { ...str, required: true };
const ref = { type: Schema.Types.ObjectId, ref: 'User', required: true };
const hhmm = d => ({ type: String, default: d, match: /^([01]\d|2[0-3]):[0-5]\d$/ });

export const DEFAULT_BRANCHES = ['Yogichock', 'Adajan', 'Katargam'];

const locationPoint = new Schema({
  name: String,
  lat: Number,
  lng: Number,
  accuracy: Number,
  distance: Number
}, { _id: false });

export const User = model('User', new Schema({
  employeeId: { ...req, unique: true }, fullName: req,
  email: { ...req, unique: true, lowercase: true }, phone: str,
  password: { type: String, required: true, select: false },
  branch: str,
  branches: { type: [String], default: [] },
  canSendNotice: { type: Boolean, default: false },
  monthlySalary: { type: Number, default: 0, min: 0 },
  officeStartTime: hhmm('08:00'), officeEndTime: hhmm('20:00'),
  lastLoginIP: str, lastLoginAt: Date,
  lastLoginLocation: locationPoint,
  role: { type: String, enum: ['superadmin', 'admin', 'employee'], default: 'employee' },
  isActive: { type: Boolean, default: true },
  tokenVersion: { type: Number, default: 0 },
  challenge: { value: String, action: String, expires: Date }
}, { timestamps: true }));

export const Credential = model('WebAuthnCredential', new Schema({
  userId: ref, credentialID: { ...req, unique: true }, publicKey: { type: Buffer, required: true },
  counter: Number, transports: [String], deviceType: String, backedUp: Boolean
}, { timestamps: true }));

const attendance = new Schema({
  userId: ref, attendanceDate: req, checkIn: Date, checkOut: Date,
  totalWorkingMinutes: { type: Number, default: 0 }, lateMinutes: { type: Number, default: 0 },
  earlyDepartureMinutes: { type: Number, default: 0 }, overtimeMinutes: { type: Number, default: 0 },
  status: { type: String, enum: ['present', 'full-day', 'half-day', 'absent', 'missed-checkout'] },
  checkInIP: String, checkOutIP: String,
  checkInLocation: locationPoint, checkOutLocation: locationPoint
}, { timestamps: true });
attendance.index({ userId: 1, attendanceDate: 1 }, { unique: true });
export const Attendance = model('Attendance', attendance);

const branchIP = new Schema({
  branch: req,
  ips: { type: [String], default: [] },
  latitude: { type: Number, min: -90, max: 90 },
  longitude: { type: Number, min: -180, max: 180 },
  radius: { type: Number, default: 30, min: 10, max: 1000 }
}, { _id: false });

export const Settings = model('InstituteSettings', new Schema({
  authorizedIPs: [String],
  branchIPs: {
    type: [branchIP],
    default: () => DEFAULT_BRANCHES.map(branch => ({ branch, ips: [] }))
  },
  officeStartTime: hhmm('09:00'), officeEndTime: hhmm('17:00'),
  gracePeriod: { type: Number, default: 10, min: 0 },
  requiredWorkingMinutes: { type: Number, default: 480, min: 1 },
  halfDayWorkingMinutes: { type: Number, default: 240, min: 1 },
  weeklyOffDays: { type: [Number], default: [7] }, // 1=Mon ... 7=Sun
  paidHolidays: { type: [String], default: [] }, // YYYY-MM-DD official paid holidays
  timezone: { type: String, default: 'Asia/Kolkata' }
}));
const noticeSchema = new Schema({
  recipientId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  senderId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  title: req,
  body: req,
  quickNoticeDate: { type: String, trim: true }, // YYYY-MM-DD for daily Live Dashboard quick notices
  readAt: Date
}, { timestamps: true });
noticeSchema.index(
  { recipientId: 1, quickNoticeDate: 1 },
  { unique: true, partialFilterExpression: { quickNoticeDate: { $type: 'string' } } }
);
export const Notice = model('Notice', noticeSchema);

export const Leave = model('Leave', new Schema({
  userId: ref,
  fromDate: { ...req, match: /^\d{4}-\d{2}-\d{2}$/ },
  toDate: { ...req, match: /^\d{4}-\d{2}-\d{2}$/ },
  reason: req,
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  reply: str,
  repliedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  repliedAt: Date,
  seenBySuperAt: Date
}, { timestamps: true }));

export const Placement = model('Placement', new Schema({
  studentName: req,
  imageUrl: req,
  imagePublicId: str,
  companyName: req,
  position: req,
  packageAmount: req,
  branch: req,
  addedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true }
}, { timestamps: true }));

export const Position = model('Position', new Schema({
  name: { ...req, unique: true }
}, { timestamps: true }));

export const AuditLog = model('AuditLog', new Schema({
  adminId: ref, action: req, affectedUserId: { type: Schema.Types.ObjectId, ref: 'User' }, description: req
}, { timestamps: true }));
