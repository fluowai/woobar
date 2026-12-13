import React, { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Store, Eye, EyeOff } from 'lucide-react';
import { api } from '../lib/api';

export default function ResetPassword() {
  const navigate = useNavigate();
  const initialToken = useMemo(() => {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const query = new URLSearchParams(window.location.search);
    return hash.get('token') || query.get('token') || '';
  }, []);
  const [token, setToken] = useState(initialToken);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (password.length < 12) {
      setError('A senha deve ter no mínimo 12 caracteres.');
      return;
    }
    if (password !== confirmation) {
      setError('As senhas não conferem.');
      return;
    }
    setLoading(true);
    try {
      await api.resetPassword(token.trim(), password);
      window.history.replaceState(null, '', '/redefinir-senha');
      setDone(true);
      window.setTimeout(() => navigate('/login'), 1200);
    } catch (err: any) {
      setError(err.message || 'Não foi possível redefinir a senha.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-stone-50 flex items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <div className="w-16 h-16 bg-orange-500 rounded-2xl flex items-center justify-center mx-auto mb-4 shadow-lg shadow-orange-200">
            <Store className="w-8 h-8 text-white" />
          </div>
          <h1 className="text-3xl font-bold font-display text-stone-900">Woobar</h1>
          <p className="text-stone-500 mt-1">Redefinir senha</p>
        </div>

        <form onSubmit={handleSubmit} className="bg-white rounded-3xl shadow-xl border border-stone-100 p-8 space-y-6">
          <div>
            <h2 className="text-xl font-bold text-stone-900 text-center">Nova senha</h2>
            <p className="text-sm text-stone-500 text-center mt-2">
              Use o código de uso único recebido. Ele expira em 30 minutos.
            </p>
          </div>

          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl text-sm font-medium">
              {error}
            </div>
          )}
          {done && (
            <div className="bg-emerald-50 border border-emerald-200 text-emerald-700 px-4 py-3 rounded-xl text-sm font-medium">
              Senha redefinida. Redirecionando para o login…
            </div>
          )}

          <div>
            <label className="block text-sm font-medium text-stone-600 mb-2">Código de redefinição</label>
            <input value={token} onChange={e => setToken(e.target.value)} autoComplete="one-time-code"
              className="w-full px-4 py-3 rounded-xl bg-stone-50 border border-stone-200 focus:ring-2 focus:ring-orange-500/20 focus:border-orange-500 transition-all"
              placeholder="Cole o código recebido" required />
          </div>

          <div>
            <label className="block text-sm font-medium text-stone-600 mb-2">Nova senha</label>
            <div className="relative">
              <input type={showPassword ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)}
                autoComplete="new-password" minLength={12}
                className="w-full px-4 py-3 pr-12 rounded-xl bg-stone-50 border border-stone-200 focus:ring-2 focus:ring-orange-500/20 focus:border-orange-500 transition-all"
                placeholder="Mínimo de 12 caracteres" required />
              <button type="button" onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-600">
                {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
              </button>
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-stone-600 mb-2">Confirmar nova senha</label>
            <input type={showPassword ? 'text' : 'password'} value={confirmation} onChange={e => setConfirmation(e.target.value)}
              autoComplete="new-password" minLength={12}
              className="w-full px-4 py-3 rounded-xl bg-stone-50 border border-stone-200 focus:ring-2 focus:ring-orange-500/20 focus:border-orange-500 transition-all"
              placeholder="Repita a nova senha" required />
          </div>

          <button type="submit" disabled={loading || done}
            className="w-full py-3 bg-stone-900 text-white rounded-xl font-bold hover:bg-stone-800 disabled:opacity-50 transition-all shadow-lg shadow-stone-200">
            {loading ? 'Redefinindo…' : 'Redefinir senha'}
          </button>

          <div className="text-center">
            <Link to="/login" className="text-xs font-bold text-orange-600 hover:text-orange-700 hover:underline">
              Voltar para o login
            </Link>
          </div>
        </form>
      </div>
    </div>
  );
}
