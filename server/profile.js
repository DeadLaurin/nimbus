import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { config } from './config.js';
import { db, nowIso, publicUser } from './db.js';
import { requireSession } from './auth.js';
import { randomId } from './security.js';
import { logger } from './logger.js';

const profileLog = logger.child('profile');
const avatarsDir = path.join(config.dataDir, 'avatars');
fs.mkdirSync(avatarsDir, { recursive: true });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

export const profileRouter = Router();

profileRouter.post('/profile/avatar', requireSession, upload.single('avatar'), async (req, res) => {
  if (!req.file?.buffer?.length) {
    res.status(400).json({ error: 'choose an image to upload' });
    return;
  }
  if (!String(req.file.mimetype || '').startsWith('image/')) {
    res.status(400).json({ error: 'avatar must be an image' });
    return;
  }
  const filename = `${req.user.id}-${randomId(8)}.webp`;
  const destination = path.join(avatarsDir, filename);
  try {
    await sharp(req.file.buffer, { limitInputPixels: 64_000_000, sequentialRead: true })
      .rotate()
      .resize(256, 256, { fit: 'cover', position: 'centre' })
      .webp({ quality: 86 })
      .toFile(destination);
  } catch {
    res.status(400).json({ error: 'that image could not be processed' });
    return;
  }
  const previous = db.prepare('SELECT avatar FROM users WHERE id = ?').get(req.user.id)?.avatar;
  db.prepare('UPDATE users SET avatar = ?, avatar_updated_at = ?, updated_at = ? WHERE id = ?').run(
    filename,
    nowIso(),
    nowIso(),
    req.user.id,
  );
  if (previous && previous !== filename) {
    await fsp.rm(path.join(avatarsDir, path.basename(previous)), { force: true }).catch(() => {});
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  profileLog.info('avatar updated', { userId: req.user.id });
  res.json({ user: publicUser(user) });
});

profileRouter.delete('/profile/avatar', requireSession, async (req, res) => {
  const previous = db.prepare('SELECT avatar FROM users WHERE id = ?').get(req.user.id)?.avatar;
  db.prepare('UPDATE users SET avatar = NULL, avatar_updated_at = NULL, updated_at = ? WHERE id = ?').run(
    nowIso(),
    req.user.id,
  );
  if (previous) {
    await fsp.rm(path.join(avatarsDir, path.basename(previous)), { force: true }).catch(() => {});
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user) });
});

profileRouter.get('/avatars/:id', (req, res) => {
  const user = db.prepare('SELECT avatar FROM users WHERE id = ?').get(req.params.id);
  if (!user?.avatar) {
    res.status(404).type('text/plain').send('No avatar');
    return;
  }
  const target = path.join(avatarsDir, path.basename(user.avatar));
  if (!fs.existsSync(target)) {
    res.status(404).type('text/plain').send('No avatar');
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(target, { dotfiles: 'allow' });
});

export { avatarsDir };
