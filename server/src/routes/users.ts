import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import db from '../db/schema.js';
import { authMiddleware, roleGuard } from '../middleware/auth.js';
import { validate, schemas } from '../lib/validate.js';
import { canAssignRole, isMegaAdmin, isResellerAdmin } from '../lib/roles.js';

const router = Router();
router.use(authMiddleware);

const USER_COLUMNS = 'id, name, email, role, status, avatar, current_location_lat, current_location_lng, is_available, created_at';

router.get('/', (req: Request, res: Response) => {
  const isSuper = isMegaAdmin(req.user!.role);
  const users = isSuper
    ? db.prepare(`SELECT ${USER_COLUMNS} FROM users ORDER BY name`).all()
    : isResellerAdmin(req.user!.role)
      ? db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE reseller_id = ? OR establishment_id IN (SELECT id FROM establishments WHERE reseller_id = ?) ORDER BY name`).all(req.user!.reseller_id, req.user!.reseller_id)
      : db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE establishment_id = ? ORDER BY name`).all(req.user!.establishment_id);
  res.json(users);
});

router.get('/couriers', (_req: Request, res: Response) => {
  const couriers = db.prepare('SELECT id, name, email, role, status, avatar, current_location_lat, current_location_lng, is_available FROM users WHERE role = ? AND establishment_id = ?').all('courier', _req.user!.establishment_id);
  res.json(couriers);
});

router.post('/', roleGuard('admin', 'reseller_admin'), validate(schemas.createUser), (req: Request, res: Response) => {
  const { name, email, password, role, establishment_id } = req.body;

  if (!canAssignRole(req.user!.role, role)) {
    res.status(403).json({ error: 'Você não pode atribuir este papel' });
    return;
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) { res.status(409).json({ error: 'Email já existe' }); return; }

  const isSuper = isMegaAdmin(req.user!.role);
  const targetEst = isSuper || isResellerAdmin(req.user!.role)
    ? (establishment_id ?? req.user!.establishment_id ?? null)
    : req.user!.establishment_id;
  if (targetEst) {
    const est = db.prepare('SELECT id, reseller_id FROM establishments WHERE id = ?').get(targetEst) as any;
    if (!est) { res.status(400).json({ error: 'Estabelecimento não encontrado' }); return; }
    if (isResellerAdmin(req.user!.role) && est.reseller_id !== req.user!.reseller_id) {
      res.status(403).json({ error: 'Estabelecimento de outra revenda' }); return;
    }
  }

  const hash = bcrypt.hashSync(password, 10);
  const id = uuid();
  db.prepare('INSERT INTO users (id, establishment_id, name, email, password_hash, role) VALUES (?,?,?,?,?,?)').run(id, targetEst, name, email, hash, role || 'attendant');
  res.status(201).json({ id, name, email, role, establishment_id: targetEst });
});

router.patch('/:id', roleGuard('admin', 'reseller_admin'), (req: Request, res: Response) => {
  if (req.body.role !== undefined && !canAssignRole(req.user!.role, req.body.role)) {
    res.status(403).json({ error: 'Papel inválido ou não permitido' });
    return;
  }
  if (req.body.status !== undefined && !['active', 'inactive', 'pending_verification'].includes(req.body.status)) {
    res.status(400).json({ error: 'Status inválido' });
    return;
  }

  const isSuper = isMegaAdmin(req.user!.role);
  const target = db.prepare('SELECT id, role, establishment_id, reseller_id FROM users WHERE id = ?').get(req.params.id) as any;
  if (!target) { res.status(404).json({ error: 'Usuário não encontrado' }); return; }
  // Isolamento de tenant: admin só edita usuários do próprio estabelecimento
  if (!isSuper && isResellerAdmin(req.user!.role)) {
    const est = target.establishment_id
      ? db.prepare('SELECT reseller_id FROM establishments WHERE id = ?').get(target.establishment_id) as any
      : null;
    if (target.reseller_id !== req.user!.reseller_id && est?.reseller_id !== req.user!.reseller_id) {
      res.status(403).json({ error: 'Usuário de outra revenda' });
      return;
    }
  } else if (!isSuper && target.establishment_id !== req.user!.establishment_id) {
    res.status(403).json({ error: 'Usuário de outro estabelecimento' });
    return;
  }
  // Admin não edita superadmin de outro escopo
  if (!isSuper && isMegaAdmin(target.role)) {
    res.status(403).json({ error: 'Acesso não autorizado' });
    return;
  }

  const allowed = ['name', 'role', 'status'];
  const sets: string[] = [];
  const vals: any[] = [];
  for (const field of allowed) {
    if (req.body[field] !== undefined) {
      sets.push(`${field} = ?`);
      vals.push(req.body[field]);
    }
  }
  if (req.body.is_available !== undefined) {
    sets.push('is_available = ?');
    vals.push(req.body.is_available ? 1 : 0);
  }
  if (sets.length === 0) { res.status(400).json({ error: 'Nada a atualizar' }); return; }
  vals.push(req.params.id);
  const scoped = !isSuper && !isResellerAdmin(req.user!.role);
  if (scoped) vals.push(req.user!.establishment_id);
  const where = scoped ? 'WHERE id = ? AND establishment_id = ?' : 'WHERE id = ?';
  const result = db.prepare(`UPDATE users SET ${sets.join(', ')} ${where}`).run(...vals);
  if (result.changes === 0) { res.status(404).json({ error: 'Usuário não encontrado' }); return; }
  res.json({ success: true });
});

router.patch('/:id/location', (req: Request, res: Response) => {
  if (req.params.id !== req.user!.id && !['admin', 'mega_admin', 'superadmin'].includes(req.user!.role)) {
    res.status(403).json({ error: 'Você só pode atualizar sua própria localização' });
    return;
  }
  const { lat, lng } = req.body;
  db.prepare('UPDATE users SET current_location_lat = ?, current_location_lng = ? WHERE id = ? AND establishment_id = ?').run(lat, lng, req.params.id, req.user!.establishment_id);
  res.json({ success: true });
});

export default router;
