import { Router } from 'express';
import multer from 'multer';
import { Placement, AuditLog } from '../models/index.js';
import { auth, fail } from '../middleware/index.js';
import { uploadImageBuffer, deleteCloudinaryImage } from '../services/cloudinary.js';

const r = Router();
r.use(auth());

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const branchRegex = b => new RegExp(`^${esc(b)}$`, 'i');
const userBranches = u => {
  const arr = Array.isArray(u?.branches) && u.branches.length
    ? u.branches
    : u?.branch ? [u.branch] : [];
  return [...new Set(arr.map(b => String(b).trim()).filter(Boolean))];
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp|gif)$/i.test(file.mimetype)) cb(null, true);
    else cb(Object.assign(new Error('Please upload a valid image (JPG, PNG, WEBP, or GIF)'), { status: 400 }));
  }
});

// Superadmin: all branches (with optional ?branch= filter)
// Admin: all placements in their assigned branch(es) (with optional ?branch= inside their assigned list)
// Employee: ALL placements in their assigned branch (not just the ones they added)
r.get('/', async (req, res) => {
  const requested = String(req.query.branch || '').trim();
  const filter = {};

  if (req.user.role === 'superadmin') {
    if (requested) filter.branch = branchRegex(requested);
  } else {
    const allowed = userBranches(req.user);
    if (!allowed.length) return res.json([]);
    const allowedLower = new Set(allowed.map(b => b.toLowerCase()));
    if (requested) {
      if (!allowedLower.has(requested.toLowerCase())) return res.json([]);
      filter.branch = branchRegex(requested);
    } else {
      filter.branch = { $in: allowed.map(branchRegex) };
    }
  }

  const list = await Placement.find(filter)
    .populate('addedBy', 'fullName employeeId role')
    .sort({ createdAt: -1 });
  res.json(list);
});

r.post('/', upload.single('image'), async (req, res) => {
  const studentName = String(req.body.studentName || '').trim();
  const companyName = String(req.body.companyName || '').trim();
  const position = String(req.body.position || '').trim();
  const packageAmount = String(req.body.packageAmount ?? req.body.package ?? '').trim();

  if (!studentName) fail(400, 'Student name is required');
  if (!companyName) fail(400, 'Company name is required');
  if (!position) fail(400, 'Position is required');
  if (!packageAmount) fail(400, 'Package is required');
  if (!req.file?.buffer) fail(400, 'Student image is required');

  let branch = '';
  if (req.user.role === 'superadmin') {
    branch = String(req.body.branch || '').trim();
    if (!branch) fail(400, 'Select a branch');
  } else if (req.user.role === 'admin') {
    const allowed = userBranches(req.user);
    if (!allowed.length) fail(403, 'No branch assigned to your account');
    const requested = String(req.body.branch || allowed[0]).trim();
    const match = allowed.find(b => b.toLowerCase() === requested.toLowerCase());
    if (!match) fail(403, 'You can only add placements for your assigned branch(es)');
    branch = match;
  } else {
    branch = String(req.user.branch || '').trim();
    if (!branch) fail(403, 'No branch assigned to your account');
  }

  const uploaded = await uploadImageBuffer(req.file.buffer, 'success-placed');
  let placement;
  try {
    placement = await Placement.create({
      studentName,
      companyName,
      position,
      packageAmount,
      branch,
      imageUrl: uploaded.url,
      imagePublicId: uploaded.publicId,
      addedBy: req.user._id
    });
  } catch (err) {
    await deleteCloudinaryImage(uploaded.publicId);
    throw err;
  }

  await AuditLog.create({
    adminId: req.user._id,
    action: 'ADD_PLACEMENT',
    description: `${studentName} -> ${companyName} (${branch})`
  });

  const populated = await Placement.findById(placement._id)
    .populate('addedBy', 'fullName employeeId role');
  res.status(201).json(populated);
});

r.delete('/:id', async (req, res) => {
  const existing = await Placement.findById(req.params.id);
  if (!existing) fail(404, 'Placement record not found');

  if (req.user.role === 'admin') {
    const allowedLower = new Set(userBranches(req.user).map(b => b.toLowerCase()));
    if (!allowedLower.has(String(existing.branch || '').toLowerCase())) {
      fail(403, 'You can only delete placements from your assigned branch(es)');
    }
  } else if (req.user.role === 'employee') {
    if (String(existing.addedBy) !== String(req.user._id)) {
      fail(403, 'You can only delete placements that you added');
    }
  }

  await Placement.findByIdAndDelete(existing._id);
  await deleteCloudinaryImage(existing.imagePublicId);
  await AuditLog.create({
    adminId: req.user._id,
    action: 'DELETE_PLACEMENT',
    description: `${existing.studentName} (${existing.branch})`
  });
  res.json({ ok: true });
});

export default r;
