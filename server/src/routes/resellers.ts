import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { v4 as uuid } from 'uuid';
import { z } from 'zod';
import db from '../db/schema.js';
import { authMiddleware, roleGuard } from '../middleware/auth.js';
import { validate } from '../lib/validate.js';
import { isMegaAdmin } from '../lib/roles.js';
import { env } from '../lib/env.js';

const router = Router();

function audit(userId: string, action: string, entityId: string, details: Record<string, unknown> = {}) {
  db.prepare('INSERT INTO audit_log (id, user_id, action, entity_type, entity_id, details_json) VALUES (?,?,?,?,?,?)')
    .run(uuid(), userId, action, 'reseller', entityId, JSON.stringify(details));
}

const slug = z.string().min(2).regex(/^[a-z0-9-]+$/, 'Slug deve conter apenas letras minúsculas, números e hífens');
const password = z.string().min(8).regex(/[A-Za-z]/).regex(/[0-9]/);

const createResellerSchema = z.object({
  name: z.string().min(2),
  slug,
  domain: z.string().min(3).optional(),
  logo_url: z.string().url().optional().or(z.literal('')),
  primary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  commission_pct: z.number().min(0).max(100).default(0),
  contact_name: z.string().optional(),
  contact_email: z.string().email().optional(),
  contact_phone: z.string().optional(),
  admin_name: z.string().min(2),
  admin_email: z.string().email(),
  admin_password: password,
});

const createTenantSchema = z.object({
  name: z.string().min(2),
  slug,
  admin_name: z.string().min(2),
  admin_email: z.string().email(),
  admin_password: password,
  plan_slug: z.string().default('pro'),
  trial_days: z.number().int().min(0).max(90).default(14),
});

/** Tema white-label público: front resolve a marca pelo domínio/slug. */
router.get('/theme', (req: Request, res: Response) => {
  const domain = String(req.query.domain || '').toLowerCase();
  const slugParam = String(req.query.slug || '').toLowerCase();
  const row = domain
    ? db.prepare("SELECT name, slug, domain, logo_url, primary_color FROM resellers WHERE lower(domain) = ? AND status = 'active'").get(domain)
    : slugParam
      ? db.prepare("SELECT name, slug, domain, logo_url, primary_color FROM resellers WHERE slug = ? AND status = 'active'").get(slugParam)
      : null;
  if (!row) { res.status(404).json({ error: 'Revenda não encontrada' }); return; }
  res.json(row);
});

router.use(authMiddleware);

/** Painel da revenda: só os restaurantes/comissões dela. */
router.get('/me', roleGuard('reseller_admin'), (req: Request, res: Response) => {
  const resellerId = req.user!.reseller_id;
  if (!resellerId) { res.status(403).json({ error: 'Usuário sem revenda' }); return; }
  const reseller = db.prepare('SELECT id, name, slug, domain, logo_url, primary_color, commission_pct, status FROM resellers WHERE id = ?').get(resellerId);
  if (!reseller) { res.status(404).json({ error: 'Revenda não encontrada' }); return; }
  const tenants = db.prepare(`
    SELECT e.id, e.name, e.slug, e.active, e.created_at,
      s.status AS subscription_status, p.name AS plan_name, p.price_monthly
    FROM establishments e
    LEFT JOIN saas_subscriptions s ON s.establishment_id = e.id
    LEFT JOIN saas_plans p ON p.id = s.plan_id
    WHERE e.reseller_id = ? ORDER BY e.created_at DESC
  `).all(resellerId) as any[];
  const mrr = tenants
    .filter(t => t.subscription_status === 'active')
    .reduce((sum, t) => sum + Number(t.price_monthly || 0), 0);
  const commissions = db.prepare('SELECT * FROM reseller_commissions WHERE reseller_id = ? ORDER BY period DESC LIMIT 24').all(resellerId);
  res.json({ reseller, tenants, mrr, commissions });
});

/** Revenda cria restaurante dela (admin nasce dentro do escopo dela). */
router.post('/me/tenants', roleGuard('reseller_admin'), validate(createTenantSchema), (req: Request, res: Response) => {
  const resellerId = req.user!.reseller_id;
  if (!resellerId) { res.status(403).json({ error: 'Usuário sem revenda' }); return; }
  const { name, slug: tenantSlug, admin_name, admin_email, admin_password, plan_slug, trial_days } = req.body;
  if (db.prepare('SELECT id FROM establishments WHERE slug = ?').get(tenantSlug)) {
    res.status(400).json({ error: 'Slug já em uso' }); return;
  }
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(admin_email)) {
    res.status(400).json({ error: 'E-mail já cadastrado' }); return;
  }
  const plan = db.prepare('SELECT id FROM saas_plans WHERE slug = ? AND active = 1').get(plan_slug) as any;
  if (!plan) { res.status(400).json({ error: 'Plano não encontrado' }); return; }

  const estId = uuid();
  db.transaction(() => {
    db.prepare('INSERT INTO establishments (id, name, slug, active, reseller_id) VALUES (?, ?, ?, 1, ?)').run(estId, name, tenantSlug, resellerId);
    db.prepare('INSERT INTO establishment_settings (establishment_id, name) VALUES (?, ?)').run(estId, name);
    db.prepare("INSERT INTO users (id, establishment_id, reseller_id, name, email, password_hash, role, status) VALUES (?, ?, ?, ?, ?, ?, 'admin', 'active')")
      .run(uuid(), estId, resellerId, admin_name, admin_email, bcrypt.hashSync(admin_password, 10));
    db.prepare(`INSERT INTO saas_subscriptions (id, establishment_id, plan_id, status, trial_ends_at, current_period_end, billing_cycle)
      VALUES (?, ?, ?, 'trial', datetime('now', '+${trial_days} days'), datetime('now', '+${trial_days} days'), 'monthly')`)
      .run(uuid(), estId, plan.id);
  })();
  audit(req.user!.id, 'reseller_tenant_created', resellerId, { establishment_id: estId });
  res.status(201).json({ success: true, id: estId });
});

/** Impersonation da revenda: só restaurante dela, sempre auditada. */
router.post('/me/tenants/:id/impersonate', roleGuard('reseller_admin'), (req: Request, res: Response) => {
  const est = db.prepare('SELECT id, reseller_id FROM establishments WHERE id = ?').get(req.params.id) as any;
  if (!est || est.reseller_id !== req.user!.reseller_id) {
    res.status(403).json({ error: 'Estabelecimento de outra revenda' }); return;
  }
  const adminUser = db.prepare("SELECT id, name, email, role, establishment_id, reseller_id FROM users WHERE establishment_id = ? AND role = 'admin' LIMIT 1").get(req.params.id) as any;
  if (!adminUser) { res.status(404).json({ error: 'Admin não encontrado' }); return; }
  audit(req.user!.id, 'reseller_impersonation', req.user!.reseller_id!, { establishment_id: req.params.id, target_user_id: adminUser.id });
  const token = jwt.sign(
    { id: adminUser.id, email: adminUser.email, role: 'admin', establishment_id: adminUser.establishment_id, reseller_id: adminUser.reseller_id, name: adminUser.name, is_impersonated: true, impersonated_by: req.user!.id },
    env.JWT_SECRET,
    { expiresIn: '4h' },
  );
  res.json({ success: true, token, user: adminUser });
});

// ---- Mega Admin ----
router.get('/', roleGuard('mega_admin'), (_req: Request, res: Response) => {
  const rows = db.prepare(`
    SELECT r.*,
      (SELECT COUNT(*) FROM establishments e WHERE e.reseller_id = r.id) AS tenant_count
    FROM resellers r ORDER BY r.created_at DESC
  `).all();
  res.json(rows);
});

router.post('/', roleGuard('mega_admin'), validate(createResellerSchema), (req: Request, res: Response) => {
  const b = req.body;
  if (db.prepare('SELECT id FROM resellers WHERE slug = ?').get(b.slug)) {
    res.status(400).json({ error: 'Slug já em uso' }); return;
  }
  if (b.domain && db.prepare('SELECT id FROM resellers WHERE lower(domain) = lower(?)').get(b.domain)) {
    res.status(400).json({ error: 'Domínio já em uso' }); return;
  }
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(b.admin_email)) {
    res.status(400).json({ error: 'E-mail já cadastrado' }); return;
  }
  const resellerId = uuid();
  const adminId = uuid();
  db.transaction(() => {
    db.prepare(`INSERT INTO resellers (id, name, slug, domain, logo_url, primary_color, commission_pct, contact_name, contact_email, contact_phone)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(resellerId, b.name, b.slug, b.domain || null, b.logo_url || null, b.primary_color || null, b.commission_pct, b.contact_name || null, b.contact_email || null, b.contact_phone || null);
    db.prepare("INSERT INTO users (id, establishment_id, reseller_id, name, email, password_hash, role, status) VALUES (?, NULL, ?, ?, ?, ?, 'reseller_admin', 'active')")
      .run(adminId, resellerId, b.admin_name, b.admin_email, bcrypt.hashSync(b.admin_password, 10));
  })();
  audit(req.user!.id, 'reseller_created', resellerId, { slug: b.slug });
  res.status(201).json({ success: true, id: resellerId, admin_id: adminId });
});

router.patch('/:id', roleGuard('mega_admin'), (req: Request, res: Response) => {
  const allowed = ['name', 'domain', 'logo_url', 'primary_color', 'commission_pct', 'status', 'contact_name', 'contact_email', 'contact_phone'];
  const sets: string[] = [];
  const vals: any[] = [];
  for (const field of allowed) {
    if (req.body[field] !== undefined) { sets.push(`${field} = ?`); vals.push(req.body[field]); }
  }
  if (req.body.status !== undefined && !['active', 'suspended'].includes(req.body.status)) {
    res.status(400).json({ error: 'Status inválido' }); return;
  }
  if (!sets.length) { res.status(400).json({ error: 'Nada a atualizar' }); return; }
  sets.push("updated_at = datetime('now')");
  vals.push(req.params.id);
  const result = db.prepare(`UPDATE resellers SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  if (!result.changes) { res.status(404).json({ error: 'Revenda não encontrada' }); return; }
  audit(req.user!.id, 'reseller_updated', req.params.id, {});
  res.json({ success: true });
});

/** Gera comissão do período a partir da mensalidade ativa (idempotente). */
router.post('/:id/commissions/generate', roleGuard('mega_admin'), (req: Request, res: Response) => {
  const period = String(req.body.period || '');
  if (!/^\d{4}-\d{2}$/.test(period)) { res.status(400).json({ error: 'Período deve ser YYYY-MM' }); return; }
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(req.params.id) as any;
  if (!reseller) { res.status(404).json({ error: 'Revenda não encontrada' }); return; }
  const tenants = db.prepare(`
    SELECT e.id, p.price_monthly FROM establishments e
    JOIN saas_subscriptions s ON s.establishment_id = e.id AND s.status = 'active'
    JOIN saas_plans p ON p.id = s.plan_id
    WHERE e.reseller_id = ?
  `).all(req.params.id) as any[];
  let created = 0;
  db.transaction(() => {
    for (const t of tenants) {
      const base = Number(t.price_monthly || 0);
      const amount = Math.round(base * Number(reseller.commission_pct || 0)) / 100;
      const r = db.prepare(`INSERT OR IGNORE INTO reseller_commissions
        (id, reseller_id, establishment_id, period, base_amount, commission_pct, commission_amount)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(uuid(), req.params.id, t.id, period, base, reseller.commission_pct, amount);
      created += r.changes;
    }
  })();
  audit(req.user!.id, 'reseller_commissions_generated', req.params.id, { period, created });
  res.json({ success: true, period, created });
});

export default router;
