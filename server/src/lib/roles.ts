export const ROLES = [
  'superadmin', // legado = mega_admin (aceito na leitura durante a transição)
  'mega_admin',
  'reseller_admin',
  'admin',
  'manager',
  'cashier',
  'waiter',
  'kitchen',
  'pantry',
  'courier',
  'attendant',
  'door',
  'promoter',
] as const;

export type Role = (typeof ROLES)[number];

export const ROLES_SQL = ROLES.map(role => `'${role}'`).join(',');

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** Mega Admin é o dono da plataforma. `superadmin` é o nome legado do cargo. */
export function isMegaAdmin(role: string | undefined): boolean {
  return role === 'mega_admin' || role === 'superadmin';
}

export function isResellerAdmin(role: string | undefined): boolean {
  return role === 'reseller_admin';
}

/** Papéis que um 'admin' de restaurante pode criar/editar. */
export const ASSIGNABLE_BY_ADMIN: readonly Role[] = [
  'admin',
  'manager',
  'cashier',
  'waiter',
  'kitchen',
  'pantry',
  'courier',
  'attendant',
  'door',
  'promoter',
];

/** Papéis que uma revenda pode criar: só o admin dos restaurantes dela. */
export const ASSIGNABLE_BY_RESELLER: readonly Role[] = ['admin'];

/**
 * Verifica se o papel `target` pode ser atribuído por quem tem `actorRole`.
 * Ninguém atribui cargo acima do próprio escopo: mega_admin/reseller_admin
 * só o Mega Admin cria; revenda só cria admin; admin só cargos do restaurante.
 */
export function canAssignRole(actorRole: string | undefined, target: unknown): target is Role {
  if (!isRole(target)) return false;
  if (isMegaAdmin(actorRole)) return true;
  if (isResellerAdmin(actorRole)) return ASSIGNABLE_BY_RESELLER.includes(target);
  if (actorRole === 'admin') return ASSIGNABLE_BY_ADMIN.includes(target);
  return false;
}
