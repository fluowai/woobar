import React from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { Building2, LayoutDashboard, LogOut, Store, Layers3, ShieldCheck, MessageSquare } from 'lucide-react';
import { useAuth } from '../lib/auth';
import { cn } from '../lib/utils';

const navigation = [
  { path: '/mega-admin', label: 'Visão geral', icon: LayoutDashboard, end: true },
  { path: '/mega-admin/estabelecimentos', label: 'Restaurantes', icon: Building2 },
  { path: '/mega-admin/planos', label: 'Planos e recursos', icon: Layers3 },
  { path: '/mega-admin/suporte', label: 'Suporte aos clientes', icon: MessageSquare },
];

export default function MegaAdminLayout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  if (user?.role !== 'superadmin' && user?.role !== 'mega_admin') {
    navigate('/');
    return null;
  }

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  return (
    <div className="min-h-screen bg-stone-100 text-stone-900 flex">
      <aside className="hidden md:flex w-72 shrink-0 flex-col border-r border-stone-200 bg-white">
        <div className="px-6 py-7 border-b border-stone-200">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-orange-500 text-white flex items-center justify-center">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <p className="font-black tracking-tight text-lg">Woobar Mega Admin</p>
              <p className="text-xs text-stone-500">Gestão da plataforma</p>
            </div>
          </div>
        </div>

        <nav className="flex-1 px-4 py-6 space-y-2">
          <p className="px-3 mb-3 text-[11px] uppercase tracking-[0.18em] text-stone-400 font-bold">Administração</p>
          {navigation.map(({ path, label, icon: Icon, end }) => (
            <NavLink
              key={path}
              to={path}
              end={end}
              className={({ isActive }) => cn(
                'flex items-center gap-3 px-3 py-3 rounded-xl text-sm font-semibold transition-colors',
                isActive ? 'bg-orange-500 text-white' : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
              )}
            >
              <Icon className="w-4 h-4" />
              {label}
            </NavLink>
          ))}
        </nav>

        <div className="p-4 border-t border-stone-200 space-y-2">
          <button onClick={() => navigate('/')} className="w-full flex items-center gap-3 px-3 py-3 rounded-xl text-sm font-semibold text-stone-600 hover:bg-stone-100 hover:text-stone-900">
            <Store className="w-4 h-4" /> Abrir painel do restaurante
          </button>
          <button onClick={handleLogout} className="w-full flex items-center gap-3 px-3 py-3 rounded-xl text-sm font-semibold text-rose-600 hover:bg-rose-50">
            <LogOut className="w-4 h-4" /> Sair
          </button>
        </div>
      </aside>

      <main className="flex-1 min-w-0 bg-stone-100 text-stone-900">
        <div className="md:hidden flex items-center justify-between px-4 py-4 bg-white text-stone-900 border-b border-stone-200">
          <span className="font-black">Mega Admin</span>
          <button onClick={() => navigate('/')} className="text-xs font-semibold text-orange-600">Painel restaurante</button>
        </div>
        <div className="min-h-screen">
          <Outlet key={location.pathname} />
        </div>
      </main>
    </div>
  );
}
