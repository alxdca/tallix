import { Router, type Router as RouterType } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import { createUser, deleteUser, listUsers, resetUserPassword } from '../services/auth.js';

const router: RouterType = Router();

router.use(requireAuth, (req, _res, next) => {
  if (!req.user?.isAdmin || process.env.MODE === 'demo') {
    return next(new AppError(403, 'Administrator access required'));
  }
  next();
});

router.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json({ users: await listUsers() });
  })
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const { email, password, name } = req.body;
    const user = await createUser(email, password, name);
    res.status(201).json({ user });
  })
);

router.param('id', (req, _res, next, id: string) => {
  if (!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id)) {
    return next(new AppError(400, 'Invalid user ID'));
  }
  if (id.toLowerCase() === req.user!.id) {
    return next(new AppError(403, 'Cannot manage your own account here'));
  }
  next();
});

router.patch(
  '/:id/password',
  asyncHandler(async (req, res) => {
    await resetUserPassword(req.params.id, req.body.newPassword);
    res.json({ success: true });
  })
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    await deleteUser(req.params.id);
    res.json({ success: true });
  })
);

export default router;
