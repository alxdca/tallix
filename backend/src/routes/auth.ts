import { Router, type Router as RouterType } from 'express';
import { VALID_LANGUAGE_CODES } from '../constants/languages.js';
import logger from '../logger.js';
import { requireAuth } from '../middleware/auth.js';
import { changePassword, login, updateUser } from '../services/auth.js';

const router: RouterType = Router();

// Login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const result = await login(email, password);
    logger.info({ email }, 'User logged in');
    res.json(result);
  } catch (error) {
    logger.warn({ error }, 'Login failed');
    res.status(401).json({ error: 'Invalid email or password' });
  }
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

router.get('/setup', (_req, res) => {
  res.json({ demoMode: process.env.MODE === 'demo' });
});

// Update user settings
router.patch('/me', requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;

    const { name, language, country } = req.body;

    // Validate language if provided
    if (language && !VALID_LANGUAGE_CODES.includes(language)) {
      return res.status(400).json({ error: `Invalid language. Supported: ${VALID_LANGUAGE_CODES.join(', ')}` });
    }

    // Validate country if provided (ISO 3166-1 alpha-2)
    if (country !== undefined && country !== '' && (typeof country !== 'string' || country.length !== 2)) {
      return res.status(400).json({ error: 'Invalid country code. Use ISO 3166-1 alpha-2 format (e.g., FR, CH).' });
    }

    const user = await updateUser(userId, { name, language, country });
    logger.info({ userId, language, country }, 'User settings updated');
    res.json({ user });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to update user';
    logger.warn({ error }, 'User update failed');
    res.status(400).json({ error: message });
  }
});

// Change password
router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;

    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    await changePassword(userId, currentPassword, newPassword);
    logger.info({ userId }, 'Password changed');
    res.json({ success: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to change password';
    logger.warn({ error }, 'Password change failed');
    res.status(400).json({ error: message });
  }
});

export default router;
