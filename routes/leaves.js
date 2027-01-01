import { Router } from 'express';
import { Leave, AuditLog } from '../models/index.js';
import { auth, fail } from '../middleware/index.js';

const r = Router();
r.use(auth());

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Superadmin sees all leave requests; admin and employee see their own
r.get('/', async (req, res) => {
  if (req.user.role === 'superadmin') {
    const list = await Leave.find()
      .populate('userId', 'fullName employeeId role branch branches')
      .populate('repliedBy', 'fullName role')
      .sort({ createdAt: -1 });
    return res.json(list);
  }
  const list = await Leave.find({ userId: req.user._id })
    .populate('repliedBy', 'fullName role')
    .sort({ createdAt: -1 });
  res.json(list);
});

r.get('/unread-count', auth('superadmin'), async (req, res) => {
  const count = await Leave.countDocuments({ seenBySuperAt: null });
  res.json({ count });
});

r.post('/mark-seen', auth('superadmin'), async (req, res) => {
  await Leave.updateMany({ seenBySuperAt: null }, { $set: { seenBySuperAt: new Date() } });
  res.json({ count: 0 });
});

// Admin and Employee submit a leave request
r.post('/', auth('admin', 'employee'), async (req, res) => {
  const fromDate = String(req.body.fromDate || '').trim();
  const toDate = String(req.body.toDate || '').trim();
  const reason = String(req.body.reason || '').trim();
  if (!DATE_RE.test(fromDate) || !DATE_RE.test(toDate)) fail(400, 'Select valid From and To dates');
  if (toDate < fromDate) fail(400, 'To date must be on or after From date');
  if (!reason) fail(400, 'Please enter a reason for leave');

  const leave = await Leave.create({
    userId: req.user._id,
    fromDate,
    toDate,
    reason,
    status: 'pending'
  });
  await AuditLog.create({
    adminId: req.user._id,
    action: 'APPLY_LEAVE',
    affectedUserId: req.user._id,
    description: `${fromDate} to ${toDate}: ${reason}`
  });
  res.status(201).json(leave);
});

// Superadmin replies to a leave request and updates status
r.post('/:id/reply', auth('superadmin'), async (req, res) => {
  const reply = String(req.body.reply || '').trim();
  const status = String(req.body.status || 'approved').trim();
  if (!['pending', 'approved', 'rejected'].includes(status)) fail(400, 'Invalid status');
  if (!reply) fail(400, 'Please write a reply message');

  const leave = await Leave.findByIdAndUpdate(
    req.params.id,
    { status, reply, repliedBy: req.user._id, repliedAt: new Date() },
    { new: true }
  )
    .populate('userId', 'fullName employeeId role branch branches')
    .populate('repliedBy', 'fullName role');
  if (!leave) fail(404, 'Leave request not found');

  await AuditLog.create({
    adminId: req.user._id,
    action: 'REPLY_LEAVE',
    affectedUserId: leave.userId?._id,
    description: `[${status}] ${reply}`
  });
  res.json(leave);
});

// Superadmin can delete any; admin/employee can cancel only their own pending request
r.delete('/:id', async (req, res) => {
  const filter = req.user.role === 'superadmin'
    ? { _id: req.params.id }
    : { _id: req.params.id, userId: req.user._id, status: 'pending' };
  const removed = await Leave.findOneAndDelete(filter);
  if (!removed) fail(404, 'Leave request not found or already reviewed');
  res.json({ ok: true });
});

export default r;
