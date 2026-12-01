const express = require('express');
const multer = require('multer');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();

const UPLOADS_DIR = path.join(__dirname, '../uploads');

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = file.originalname.match(/\.(webm|ogg|wav|mp3|m4a)$/i)?.[0] || '.webm';
    cb(null, `${uuidv4()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB
  fileFilter: (_req, file, cb) => {
    const allowed = /audio\/(webm|ogg|wav|mpeg|mp4|x-m4a)/i;
    const extOk = /\.(webm|ogg|wav|mp3|m4a)$/i.test(file.originalname);
    if (allowed.test(file.mimetype) || extOk) cb(null, true);
    else cb(new Error('Unsupported audio format'));
  },
});

const exportStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = file.originalname.match(/\.(webm|mp4)$/i)?.[0] || '.webm';
    cb(null, `${uuidv4()}${ext}`);
  },
});

const exportUpload = multer({
  storage: exportStorage,
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = /^(video\/webm|video\/mp4)$/i;
    const extOk = /\.(webm|mp4)$/i.test(file.originalname);
    if (allowed.test(file.mimetype) || extOk) cb(null, true);
    else cb(new Error('Unsupported export format'));
  },
});

const jwt = require('jsonwebtoken');
const JWT_SECRET = process.env.JWT_SECRET || 'beatcollab-secret-2024';

function authMiddleware(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
  try { jwt.verify(auth.slice(7), JWT_SECRET); next(); }
  catch { res.status(401).json({ error: 'Invalid token' }); }
}

router.post('/upload', authMiddleware, upload.single('audio'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio file uploaded' });
  res.json({ url: `/uploads/${req.file.filename}` });
});

// Beat upload — same endpoint, just a semantic alias
router.post('/upload-beat', authMiddleware, upload.single('beat'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No beat file uploaded' });
  res.json({ url: `/uploads/${req.file.filename}` });
});

router.post('/upload-export', authMiddleware, exportUpload.single('export'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No export file uploaded' });
  res.json({ url: `/uploads/${req.file.filename}` });
});

module.exports = router;
