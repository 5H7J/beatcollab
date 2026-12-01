const express = require('express');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();

const JWT_SECRET = process.env.JWT_SECRET || 'beatcollab-secret-2024';

router.post('/guest', async (req, res) => {
  const rawUsername = req.body?.username;
  const username = typeof rawUsername === 'string' ? rawUsername.trim() : '';
  if (!username)
    return res.status(400).json({ error: 'Username is required' });
  if (username.length < 3 || username.length > 20)
    return res.status(400).json({ error: 'Username must be 3–20 characters' });
  if (!/^[a-zA-Z0-9_]+$/.test(username))
    return res.status(400).json({ error: 'Username may only contain letters, numbers, and _' });

  const userId = uuidv4();
  const token = jwt.sign({ userId, username }, JWT_SECRET, { expiresIn: '7d' });
  res.status(201).json({ token, user: { userId, username } });
});

router.get('/me', (req, res) => {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer '))
    return res.status(401).json({ error: 'Unauthorized' });
  try {
    const decoded = jwt.verify(auth.slice(7), JWT_SECRET);
    res.json({ user: { userId: decoded.userId || null, username: decoded.username } });
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
});

module.exports = router;
