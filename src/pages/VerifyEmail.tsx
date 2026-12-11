import React, { useEffect, useState } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { CheckCircle2, XCircle, Loader2, Mail } from 'lucide-react';
import { api, setToken } from '../lib/api';

// M3: página aberta pelo link de confirmação do e-mail do registro público
// (`/verificar-email?token=...`). Confirma, guarda a sessão e entra no painel.
export default function VerifyEmail() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [message, setMessage] = useState('');

  useEffect(() => {
    const token = params.get('token');
    if (!token) {
      setStatus('error');
      setMessage('Link de confirmação inválido. Solicite um novo link na tela de cadastro.');
      return;
    }
    api.verifyEmail(token)
      .then(res => {
        if (res.token) setToken(res.token);
        setStatus('ok');
        setMessage(res.message || 'E-mail confirmado! Sua conta está ativa.');
        setTimeout(() => navigate('/'), 2000);
      })
      .catch(err => {
        setStatus('error');
        setMessage(err.message || 'Link de confirmação inválido ou expirado.');
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="min-h-screen bg-stone-900 text-stone-100 flex flex-col items-center justify-center p-4 sm:p-8">
      <div className="max-w-md w-full bg-stone-950/80 border border-stone-800/80 p-8 rounded-3xl shadow-2xl text-center">
        {status === 'loading' && (
          <>
            <Loader2 className="w-12 h-12 text-orange-400 mx-auto mb-4 animate-spin" />
            <h1 className="text-2xl font-black text-white mb-2">Confirmando seu e-mail...</h1>
            <p className="text-sm text-stone-400">Só um instante.</p>
          </>
        )}
        {status === 'ok' && (
          <>
            <CheckCircle2 className="w-12 h-12 text-emerald-400 mx-auto mb-4" />
            <h1 className="text-2xl font-black text-white mb-2">E-mail confirmado!</h1>
            <p className="text-sm text-stone-400 leading-relaxed">{message}</p>
            <p className="text-xs text-stone-500 mt-3">Redirecionando para o painel...</p>
          </>
        )}
        {status === 'error' && (
          <>
            <XCircle className="w-12 h-12 text-red-400 mx-auto mb-4" />
            <h1 className="text-2xl font-black text-white mb-2">Não foi possível confirmar</h1>
            <p className="text-sm text-stone-400 leading-relaxed">{message}</p>
            <div className="flex items-center justify-center gap-1 text-xs text-stone-500 mt-3">
              <Mail className="w-3.5 h-3.5" /> Peça um novo link na tela de cadastro.
            </div>
            <Link to="/cadastrar" className="block mt-6 py-3 bg-gradient-to-r from-orange-500 to-amber-500 text-stone-950 font-black text-sm rounded-2xl">
              Voltar ao cadastro
            </Link>
            <Link to="/login" className="block mt-4 text-sm font-bold text-stone-400 hover:text-white transition">
              Fazer login
            </Link>
          </>
        )}
      </div>
    </div>
  );
}
