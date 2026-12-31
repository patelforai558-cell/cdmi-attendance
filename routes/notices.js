import { Router } from 'express';
import { Notice, User, AuditLog } from '../models/index.js';
import { auth, fail } from '../middleware/index.js';

const r = Router();
r.use(auth());

const canSend = u => u.role === 'superadmin' || (u.role === 'admin' && Boolean(u.canSendNotice));
const adminBranches = u => {
  const arr = Array.isArray(u?.branches) && u.branches.length
    ? u.branches
    : u?.branch ? [u.branch] : [];
  return [...new Set(arr.map(b => String(b).trim().toLowerCase()).filter(Boolean))];
};

// Superadmin sees all sent notices.
// Permitted branch admin with ?box=sent sees notices they sent.
// Admin / Employee default sees notices sent to them (inbox).
r.get('/', async (req, res) => {
  if (req.user.role === 'superadmin') {
    const list = await Notice.find()
      .populate('recipientId', 'fullName employeeId role branch branches')
      .populate('senderId', 'fullName role')
      .sort({ createdAt: -1 });
    return res.json(list);
  }
  if (req.query.box === 'sent') {
    if (!canSend(req.user)) fail(403, 'Not allowed to send notices');
    const list = await Notice.find({ senderId: req.user._id })
      .populate('recipientId', 'fullName employeeId role branch branches')
      .populate('senderId', 'fullName role')
      .sort({ createdAt: -1 });
    return res.json(list);
  }
  const list = await Notice.find({ recipientId: req.user._id })
    .populate('senderId', 'fullName role')
    .sort({ createdAt: -1 });
  res.json(list);
});

r.post('/', auth('superadmin', 'admin'), async (req, res) => {
  if (!canSend(req.user)) fail(403, 'You do not have permission to send notices');
  const recipientId = String(req.body.recipientId || '').trim();
  const title = String(req.body.title || '').trim();
  const body = String(req.body.body || '').trim();
  if (!recipientId) fail(400, 'Please search and select an employee');
  if (!title) fail(400, 'Notice title is required');
  if (!body) fail(400, 'Notice message is required');
  const recipient = await User.findById(recipientId).select('fullName employeeId role branch');
  if (!recipient) fail(404, 'Selected employee not found');
  if (req.user.role === 'admin') {
    const allowed = new Set(adminBranches(req.user));
    if (recipient.role !== 'employee' || !allowed.has(String(recipient.branch || '').trim().toLowerCase())) {
      fail(403, 'You can only send notices to employees in your assigned branch(es)');
    }
  }
  const notice = await Notice.create({
    recipientId: recipient._id,
    senderId: req.user._id,
    title,
    body
  });
  await AuditLog.create({
    adminId: req.user._id,
    action: 'SEND_NOTICE',
    affectedUserId: recipient._id,
    description: `${title} -> ${recipient.employeeId}`
  });
  const populated = await Notice.findById(notice._id)
    .populate('recipientId', 'fullName employeeId role branch branches')
    .populate('senderId', 'fullName role');
  res.status(201).json(populated);
});

r.get('/unread-count', auth('admin', 'employee'), async (req, res) => {
  const count = await Notice.countDocuments({ recipientId: req.user._id, readAt: null });
  res.json({ count });
});

r.post('/mark-seen', auth('admin', 'employee'), async (req, res) => {
  await Notice.updateMany({ recipientId: req.user._id, readAt: null }, { $set: { readAt: new Date() } });
  res.json({ count: 0 });
});

r.delete('/:id', auth('superadmin', 'admin'), async (req, res) => {
  if (!canSend(req.user)) fail(403, 'Not allowed');
  const filter = req.user.role === 'superadmin'
    ? { _id: req.params.id }
    : { _id: req.params.id, senderId: req.user._id };
  const removed = await Notice.findOneAndDelete(filter);
  if (!removed) fail(404, 'Notice not found');
  await AuditLog.create({
    adminId: req.user._id,
    action: 'DELETE_NOTICE',
    affectedUserId: removed.recipientId,
    description: removed.title
  });
  res.json({ ok: true });
});

export default r;
